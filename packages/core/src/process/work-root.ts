import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { z } from 'zod';
import { readProcessInstanceSync } from '../internal/process-instance';
import {
  isPackageSelfInvocation,
  packageSelfCommand,
  packageSelfEntry,
  preparePackageSelfEnv,
  RESTORE_BUN_BE_BUN_FLAG,
  restorePackageSelfEnv,
} from './package-entry';

/** Marks the private invocation that turns this process into the recorded root of a piece of work. */
export const WORK_ROOT_FLAG = '--stitchkit-work-root-v1';

/** The exit code of a root that could not become its command, as a shell reports a missing one. */
export const WORK_ROOT_UNAVAILABLE_EXIT = 127;

const OriginPrefixSchema = z.record(z.string(), z.unknown());

export interface WorkRootLaunch {
  readonly command: [string, ...string[]];
  readonly env: Record<string, string>;
}

function workRootArgv(
  entry: string,
  input: {
    variable: string;
    origin: Readonly<Record<string, unknown>>;
    executable: string;
    args: readonly string[];
    restoreBunBeBun?: boolean;
  },
): [string, ...string[]] {
  return packageSelfCommand(entry, [
    WORK_ROOT_FLAG,
    input.variable,
    JSON.stringify(input.origin),
    ...(input.restoreBunBeBun ? [RESTORE_BUN_BE_BUN_FLAG] : []),
    '--',
    input.executable,
    ...input.args,
  ]);
}

/**
 * Argv that starts `executable` as a recorded process root: the package-owned entry measures
 * its own process instance, writes `origin` plus that root into the variable `variable`, and
 * replaces itself with the command — same pid, same start, no process left in between.
 */
export function workRootCommand(input: {
  variable: string;
  origin: Readonly<Record<string, unknown>>;
  executable: string;
  args: readonly string[];
  restoreBunBeBun?: boolean;
}): [string, ...string[]] {
  return workRootArgv(workRootEntry(), input);
}

/** Prepare both the work-root argv and self-invocation env so `BUN_BE_BUN` stays off the root. */
export function prepareWorkRootLaunch(input: {
  variable: string;
  origin: Readonly<Record<string, unknown>>;
  executable: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}): WorkRootLaunch {
  const entry = workRootEntry();
  const prepared = preparePackageSelfEnv(entry, input.env);
  return {
    command: workRootArgv(entry, {
      variable: input.variable,
      origin: input.origin,
      executable: input.executable,
      args: input.args,
      restoreBunBeBun: prepared.restoreBunBeBun,
    }),
    env: { ...prepared.env },
  };
}

export interface ParsedWorkRootArgs {
  readonly variable: string;
  readonly origin: string;
  readonly restoreBunBeBun: boolean;
  readonly executable: string;
  readonly args: string[];
}

/** Parse the arguments following {@link WORK_ROOT_FLAG} up to `--` in any option order. */
export function parseWorkRootArgs(argv: readonly string[]): ParsedWorkRootArgs {
  const [variable, origin] = argv;
  if (variable === undefined || origin === undefined)
    throw new Error('Work root received an invalid invocation');
  let index = 2;
  let restoreBunBeBun = false;
  while (index < argv.length && argv[index] !== '--') {
    if (argv[index] === RESTORE_BUN_BE_BUN_FLAG && !restoreBunBeBun) {
      restoreBunBeBun = true;
      index += 1;
      continue;
    }
    throw new Error('Work root received an invalid invocation');
  }
  const separator = argv[index];
  const executable = argv[index + 1];
  if (separator !== '--' || executable === undefined)
    throw new Error('Work root received an invalid invocation');
  return {
    variable,
    origin,
    restoreBunBeBun,
    executable,
    args: argv.slice(index + 2),
  };
}

/** `execve` takes a path, never a name: a bare name is found on the command's own `PATH`. */
function resolveExecutable(executable: string, path: string | undefined): string {
  if (executable.includes('/')) return executable;
  for (const directory of (path ?? '').split(delimiter)) {
    if (directory.length === 0) continue;
    const candidate = join(directory, executable);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; the next directory of PATH may hold it.
    }
  }
  throw new Error(`Command not found on PATH: ${executable}`);
}

function becomeWorkRoot(argv: readonly string[]): never {
  const { variable, origin, restoreBunBeBun, executable, args } = parseWorkRootArgs(argv);
  if (typeof process.execve !== 'function')
    throw new Error('Work root requires a runtime with process.execve');
  const instance = readProcessInstanceSync(process.pid);
  if (instance === null)
    throw new Error('Work root could not observe its own process instance');
  const baseEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) baseEnv[key] = value;
  const env = restorePackageSelfEnv(baseEnv, restoreBunBeBun);
  env[variable] = JSON.stringify({
    ...OriginPrefixSchema.parse(JSON.parse(origin)),
    boundary: { kind: 'process-root', root: { pid: process.pid, instance } },
  });
  return process.execve(
    resolveExecutable(executable, env.PATH),
    [executable, ...args],
    env,
  );
}

let workRootInvocation = false;

function startWorkRootEntry(): void {
  if (!isPackageSelfInvocation(import.meta.url, WORK_ROOT_FLAG)) return;
  workRootInvocation = true;
  try {
    becomeWorkRoot(process.argv.slice(3));
  } catch (cause) {
    // The command never started: say why on the channel it would have used, and exit as a
    // shell does for a command it could not run.
    process.stderr.write(
      `stitchkit work root: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    process.exitCode = WORK_ROOT_UNAVAILABLE_EXIT;
  }
}

/** Whether this process was started as a work root and could not become its command. */
export function workRootStarted(): boolean {
  return workRootInvocation;
}

/** The built or source module that becomes a work root when launched directly. */
export function workRootEntry(): string {
  return packageSelfEntry(import.meta.url);
}

// Inert on an ordinary import: only the deliberately launched invocation reads its own location.
startWorkRootEntry();
