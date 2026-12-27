import { z } from 'zod';
import { readProcessInstanceSync } from '../internal/process-instance';
import { becomeCommand } from './become-command';
import { carryEnv, requireCarriedEnv } from './carried-env';
import { commandEnv } from './own-rights-args';
import {
  isPackageSelfInvocation,
  packageSelfCommand,
  packageSelfEntry,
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

/**
 * What starts `executable` as a recorded process root: the package-owned entry measures its own process
 * instance, writes `origin` plus that root into the variable `variable`, and replaces itself with the
 * command — same pid, same start, no process left in between. `env` acts on the command and not on the
 * root.
 */
export function prepareWorkRootLaunch(input: {
  variable: string;
  origin: Readonly<Record<string, unknown>>;
  executable: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}): WorkRootLaunch {
  const entry = workRootEntry();
  return {
    command: packageSelfCommand(entry, [
      WORK_ROOT_FLAG,
      input.variable,
      JSON.stringify(input.origin),
      '--',
      input.executable,
      ...input.args,
    ]),
    env: carryEnv(entry, commandEnv(input.args, input.env)),
  };
}

export interface ParsedWorkRootArgs {
  readonly variable: string;
  readonly origin: string;
  readonly executable: string;
  readonly args: string[];
}

/** Parse the arguments following {@link WORK_ROOT_FLAG}. */
export function parseWorkRootArgs(argv: readonly string[]): ParsedWorkRootArgs {
  const [variable, origin, separator, executable, ...args] = argv;
  if (variable === undefined || origin === undefined)
    throw new Error('Work root received an invalid invocation');
  if (separator !== '--' || executable === undefined)
    throw new Error('Work root received an invalid invocation');
  return { variable, origin, executable, args };
}

function becomeWorkRoot(argv: readonly string[]): never {
  const { variable, origin, executable, args } = parseWorkRootArgs(argv);
  const instance = readProcessInstanceSync(process.pid);
  if (instance === null)
    throw new Error('Work root could not observe its own process instance');
  const env = requireCarriedEnv(process.env);
  env[variable] = JSON.stringify({
    ...OriginPrefixSchema.parse(JSON.parse(origin)),
    boundary: { kind: 'process-root', root: { pid: process.pid, instance } },
  });
  return becomeCommand([executable, ...args], env);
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
