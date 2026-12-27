import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ENVIRONMENT_VARIABLE_NAME } from '../../internal/environment-variable-name';
import { computeSha256Hex } from '../artifact-manifest';
import {
  checkCommandLine,
  commandsSource,
  keepVariablesSource,
  launcherManifestText,
  MacosLauncherCommandsSchema,
  MacosLauncherDirectorySchema,
  MacosLauncherVariablesSchema,
} from './launcher-job';
import {
  CHECK_BEFORE_RUN,
  DROP_SOURCE,
  isDroppedByLauncher,
  SUPERVISE_SOURCE,
  TRUST_SOURCE,
} from './launcher-source';
import {
  CLANG_PATH,
  createDefaultMacosCommandRunner,
  type MacosCommandRunner,
} from './runner';

/** Exit code returned by the compiled C launcher when `getppid() != 1` (EX_CONFIG). */
export const LAUNCHER_EXIT_NOT_LAUNCHD = 78;

const MAX_FIXED_ARGS = 64;
const MAX_ENV_OVERRIDES = 64;
const MAX_STRING_BYTES = 4_096;
const MAX_OTHER_TEAMS = 8;
const MAX_PROGRAM_IDENTIFIERS = 8;
const TEAM_IDENTIFIER = /^[A-Z0-9]{10}$/;
const SIGNING_IDENTIFIER = /^[A-Za-z0-9._-]{1,255}$/;

/** Failure classifications thrown by {@link MacosLauncherError}. */
export type MacosLauncherErrorCode = 'INVALID_CONFIG' | 'COMPILE_FAILED';

/** Structured error thrown when validating or compiling a macOS C launcher binary. */
export class MacosLauncherError extends Error {
  readonly code: MacosLauncherErrorCode;

  constructor(code: MacosLauncherErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MacosLauncherError';
    this.code = code;
  }
}

function byteLengthOf(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * Zod schema for generating a strict C11 macOS `.app` launcher binary.
 *
 * With `targetExecutable` the launcher runs that one program. Without it the program is the first
 * argument, so one signed launcher serves every Mac and several launchd jobs. It then runs only a
 * program that is signed as one of `programIdentifiers`, by the developer who signed the launcher or by
 * one of `otherTeams`; any other program, also of the same developer, would get what macOS allows the
 * launcher.
 *
 * launchd starts it by a job that any program of the person can write, so the launcher takes little
 * from one:
 *
 * - `commands` are the arguments it starts the program with; any others end with code 77. A launcher
 *   without `targetExecutable` needs them; with it and without them the arguments are ignored.
 * - It asks the system for `HOME`, `TMPDIR`, `USER`, `LOGNAME` and `SHELL`, and `PATH` is that of the
 *   system. Of the other variables only the language and the like go on, and those in `variables`; the
 *   program must not start what one of them names. `envOverrides`, part of the signed launcher, are set
 *   after that.
 * - It starts the program in `workingDirectory`, by default in `/`. Bun reads a `bunfig.toml` and
 *   packages from there, so `{ any: 'path' }`, the directory of the job, is for a program that does not.
 *
 * `commands: 'any'` gives all of that up except that variables that make Bun, Node or the loader run
 * other code (`BUN_*`, `DYLD_*`, `NODE_OPTIONS`, `NODE_PATH`) never reach the program.
 *
 * `appIdentifier` is the bundle identifier of the app around the launcher. macOS tells programs apart
 * by their `LC_UUID` when it grants the local network, and the linker makes it from the contents: two
 * products with the same launcher would share one.
 *
 * `requireLaunchdParent` defaults to `true` (`getppid() != 1` exits with code 78).
 */
export const MacosLauncherConfigSchema = z
  .strictObject({
    targetExecutable: z.string().min(1).optional(),
    fixedArgs: z.array(z.string()).max(MAX_FIXED_ARGS).default([]),
    commands: MacosLauncherCommandsSchema.optional(),
    variables: MacosLauncherVariablesSchema.optional(),
    requireLaunchdParent: z.boolean().default(true),
    envOverrides: z.record(z.string(), z.string()).optional(),
    workingDirectory: MacosLauncherDirectorySchema.optional(),
    programIdentifiers: z
      .array(z.string().regex(SIGNING_IDENTIFIER))
      .min(1)
      .max(MAX_PROGRAM_IDENTIFIERS)
      .optional(),
    otherTeams: z
      .array(z.string().regex(TEAM_IDENTIFIER))
      .max(MAX_OTHER_TEAMS)
      .default([]),
    appIdentifier: z.string().regex(SIGNING_IDENTIFIER).optional(),
  })
  .check((ctx) => {
    const value = ctx.value;
    const refuse = (path: string, message: string) =>
      ctx.issues.push({ code: 'custom', input: value, path: [path], message });
    if (value.targetExecutable === undefined) {
      if (value.fixedArgs.length > 0)
        refuse('targetExecutable', 'without it every argument comes at the start');
      if (value.commands === undefined)
        refuse('commands', 'names what the launcher starts its program with');
      if (value.programIdentifiers === undefined)
        refuse('programIdentifiers', 'names what the program is signed as');
    } else
      for (const name of ['otherTeams', 'programIdentifiers'] as const)
        if ((value[name] ?? []).length > 0)
          refuse(name, 'is for a launcher without targetExecutable');
    if (value.programIdentifiers?.some((each) => each === value.appIdentifier))
      refuse(
        'programIdentifiers',
        'is what the program is signed as, never the app: macOS would take the program for it',
      );
    if (value.commands === 'any' && value.variables !== undefined)
      refuse('variables', "commands: 'any' passes on every variable");
    const code = (value.variables ?? []).filter(isDroppedByLauncher);
    if (code.length > 0) refuse('variables', `${code.join(', ')} can run other code`);
    if (
      value.targetExecutable !== undefined &&
      (!value.targetExecutable.startsWith('/') ||
        value.targetExecutable.includes('\0') ||
        byteLengthOf(value.targetExecutable) > MAX_STRING_BYTES)
    ) {
      ctx.issues.push({
        code: 'custom',
        input: value.targetExecutable,
        path: ['targetExecutable'],
        message:
          'targetExecutable must be an absolute path without NUL bytes (<= 4096 bytes)',
      });
    }
    for (let index = 0; index < value.fixedArgs.length; index += 1) {
      const arg = value.fixedArgs[index] ?? '';
      if (arg.includes('\0') || byteLengthOf(arg) > MAX_STRING_BYTES) {
        ctx.issues.push({
          code: 'custom',
          input: arg,
          path: ['fixedArgs', index],
          message:
            'fixedArgs entries must not contain NUL bytes and must be <= 4096 bytes',
        });
      }
    }
    if (typeof value.workingDirectory === 'string') {
      if (
        !value.workingDirectory.startsWith('/') ||
        value.workingDirectory.includes('\0') ||
        byteLengthOf(value.workingDirectory) > MAX_STRING_BYTES
      ) {
        ctx.issues.push({
          code: 'custom',
          input: value.workingDirectory,
          path: ['workingDirectory'],
          message:
            'workingDirectory must be an absolute path without NUL bytes (<= 4096 bytes)',
        });
      }
    }
    if (value.envOverrides !== undefined) {
      const entries = Object.entries(value.envOverrides);
      if (entries.length > MAX_ENV_OVERRIDES) {
        ctx.issues.push({
          code: 'custom',
          input: value.envOverrides,
          path: ['envOverrides'],
          message: `envOverrides cannot exceed ${MAX_ENV_OVERRIDES} entries`,
        });
      }
      for (const [key, val] of entries) {
        if (
          !ENVIRONMENT_VARIABLE_NAME.test(key) ||
          byteLengthOf(key) > MAX_STRING_BYTES
        ) {
          ctx.issues.push({
            code: 'custom',
            input: key,
            path: ['envOverrides', key],
            message: `Invalid environment variable key: ${JSON.stringify(key)}`,
          });
        }
        if (val.includes('\0') || byteLengthOf(val) > MAX_STRING_BYTES) {
          ctx.issues.push({
            code: 'custom',
            input: val,
            path: ['envOverrides', key],
            message:
              'envOverrides values must not contain NUL bytes and must be <= 4096 bytes',
          });
        }
      }
    }
  });

/** Input configuration accepted by {@link renderMacosLauncherSource}. */
export type MacosLauncherConfig = z.input<typeof MacosLauncherConfigSchema>;

/** Options for {@link compileMacosLauncher}. */
export interface CompileMacosLauncherOptions {
  config: MacosLauncherConfig;
  outputPath: string;
  /** Optional explicit `.c` file path; when omitted, a temporary staging directory is used. */
  sourcePath?: string;
  /** Target CPU architecture passed via `-arch` (defaults to host architecture). */
  arch?: 'arm64' | 'x86_64';
  /** Both give one universal launcher; instead of `arch`. */
  architectures?: readonly ('arm64' | 'x86_64')[];
  /** The oldest macOS it runs on. Default: the one of this Mac. */
  minimumSystemVersion?: string;
  timeoutMs?: number;
  runner?: MacosCommandRunner;
}

/** Result returned by {@link compileMacosLauncher}. */
export interface CompileMacosLauncherResult {
  outputPath: string;
  sourceDigest: string;
}

function encodeCByteArray(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const parts: string[] = [];
  for (const byte of bytes) {
    parts.push(`0x${byte.toString(16).padStart(2, '0')}`);
  }
  parts.push('0x00');
  return `{ ${parts.join(', ')} }`;
}

/**
 * Render a hardened C11 launcher program that spawns the program via `posix_spawn` (never
 * `posix_spawnp`, never `POSIX_SPAWN_SETEXEC`, never responsibility disclaim), encodes all strings
 * as raw byte arrays so C source injection is structurally impossible, checks `getppid() == 1` by
 * default, forwards every signal that can be, and ends with the exit code or the signal of the
 * program. Without `targetExecutable` it checks who signed the program before any of it runs.
 */
export function renderMacosLauncherSource(config: MacosLauncherConfig): string {
  const parsedResult = MacosLauncherConfigSchema.safeParse(config);
  if (!parsedResult.success) {
    throw new MacosLauncherError(
      'INVALID_CONFIG',
      `Invalid macOS launcher configuration: ${parsedResult.error.message}`,
      { cause: parsedResult.error },
    );
  }
  const parsed = parsedResult.data;
  const target = parsed.targetExecutable;

  const dataDecls: string[] = [];
  if (parsed.appIdentifier !== undefined)
    dataDecls.push(
      `__attribute__((used)) static const char k_app[] = ${encodeCByteArray(parsed.appIdentifier)};`,
    );
  if (target !== undefined)
    dataDecls.push(`static char k_target[] = ${encodeCByteArray(target)};`);
  else
    dataDecls.push(
      `static const char *const k_other_teams[] = { ${[...parsed.otherTeams.map((team) => JSON.stringify(team)), 'NULL'].join(', ')} };`,
      `static const char *const k_programs[] = { ${[...(parsed.programIdentifiers ?? []).map((name) => JSON.stringify(name)), 'NULL'].join(', ')} };`,
    );
  for (const [index, arg] of parsed.fixedArgs.entries())
    dataDecls.push(`static char k_arg_${index}[] = ${encodeCByteArray(arg)};`);
  const { commands, variables = [] } = parsed;
  // Whoever writes the job is trusted with everything, or with nothing.
  const takesJob = commands === 'any';
  const directory = parsed.workingDirectory ?? (takesJob ? { any: 'path' } : '/');
  if (typeof directory === 'string')
    dataDecls.push(`static char k_working_dir[] = ${encodeCByteArray(directory)};`);
  dataDecls.push(
    `__attribute__((used)) static const char k_manifest[] = ${encodeCByteArray(
      launcherManifestText({
        ...(commands && { commands }),
        ...(parsed.programIdentifiers && { programs: parsed.programIdentifiers }),
        variables,
        directory: typeof directory === 'string' ? 'own' : 'job',
      }),
    )};`,
  );
  const envEntries = Object.entries(parsed.envOverrides ?? {}).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const [index, [key, value]] of envEntries.entries()) {
    dataDecls.push(`static char k_env_key_${index}[] = ${encodeCByteArray(key)};`);
    dataDecls.push(`static char k_env_val_${index}[] = ${encodeCByteArray(value)};`);
  }

  const lines: string[] = [];
  if (parsed.requireLaunchdParent)
    lines.push(`  if (getppid() != 1) return ${LAUNCHER_EXIT_NOT_LAUNCHD};`);
  if (target === undefined)
    lines.push(
      "  if (argc < 2 || argv[1][0] != '/') {",
      '    (void)fprintf(stderr, "launcher: the first argument is the absolute path of the program\\n");',
      '    return 2;',
      '  }',
    );
  lines.push(
    takesJob ? '  drop_code_variables();' : '  if (!choose_variables()) return 126;',
  );
  if (commands && !takesJob)
    lines.push(checkCommandLine(target === undefined ? '&argv[2]' : '&argv[1]'));
  if (typeof directory === 'string')
    lines.push('  if (chdir(k_working_dir) != 0) return 126;');
  for (const index of envEntries.keys())
    lines.push(
      `  if (setenv(k_env_key_${index}, k_env_val_${index}, 1) != 0) return 126;`,
    );

  if (target === undefined) lines.push('  return supervise(argv[1], &argv[1]);');
  else if (commands) {
    const fixedCount = 1 + parsed.fixedArgs.length;
    lines.push(
      '  size_t extra_argc = (argc > 1) ? (size_t)(argc - 1) : 0;',
      '  if (extra_argc > 4096) return 126;',
      `  char **child_argv = (char **)calloc(${fixedCount}u + extra_argc + 1u, sizeof(char *));`,
      '  if (child_argv == NULL) return 126;',
      '  child_argv[0] = k_target;',
      ...parsed.fixedArgs.map(
        (_, index) => `  child_argv[${index + 1}] = k_arg_${index};`,
      ),
      '  for (size_t i = 0; i < extra_argc; i++) {',
      `    child_argv[${fixedCount}u + i] = argv[1 + (int)i];`,
      '  }',
      '  return supervise(k_target, child_argv);',
    );
  } else {
    const items = ['k_target', ...parsed.fixedArgs.map((_, index) => `k_arg_${index}`)];
    lines.push(
      '  (void)argc;',
      '  (void)argv;',
      `  char *child_argv[] = { ${[...items, 'NULL'].join(', ')} };`,
      '  return supervise(k_target, child_argv);',
    );
  }

  const checked = target === undefined;
  return [
    '#define _DARWIN_C_SOURCE',
    '#define _POSIX_C_SOURCE 200809L',
    '',
    '#include <errno.h>',
    '#include <pwd.h>',
    '#include <signal.h>',
    '#include <spawn.h>',
    '#include <stddef.h>',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    '#include <sys/wait.h>',
    '#include <unistd.h>',
    ...(checked ? ['#include <Security/Security.h>'] : []),
    '',
    'extern char **environ;',
    '',
    ...dataDecls,
    '',
    takesJob ? DROP_SOURCE : keepVariablesSource(variables),
    ...(commands && !takesJob ? [commandsSource(commands, encodeCByteArray)] : []),
    ...(checked ? [TRUST_SOURCE] : []),
    SUPERVISE_SOURCE.replace(
      'SPAWN_FLAGS',
      checked
        ? 'POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_START_SUSPENDED'
        : 'POSIX_SPAWN_SETSIGMASK',
    ).replace('  BEFORE_RUN\n', checked ? `  ${CHECK_BEFORE_RUN}\n` : ''),
    'int main(int argc, char **argv) {',
    ...lines,
    '}',
    '',
  ].join('\n');
}

/**
 * Compile a generated C11 macOS `.app` launcher binary using `/usr/bin/clang`
 * with `-std=c11 -O2 -Wall -Wextra -Werror -fstack-protector-strong`.
 */
export async function compileMacosLauncher(
  options: CompileMacosLauncherOptions,
): Promise<CompileMacosLauncherResult> {
  if (!options.outputPath.startsWith('/') || /[\0\r\n]/.test(options.outputPath)) {
    throw new MacosLauncherError(
      'INVALID_CONFIG',
      `Invalid launcher outputPath: ${JSON.stringify(options.outputPath)}`,
    );
  }
  if (
    options.sourcePath !== undefined &&
    (!options.sourcePath.startsWith('/') || /[\0\r\n]/.test(options.sourcePath))
  ) {
    throw new MacosLauncherError(
      'INVALID_CONFIG',
      `Invalid launcher sourcePath: ${JSON.stringify(options.sourcePath)}`,
    );
  }
  const architectures =
    options.architectures ?? (options.arch !== undefined ? [options.arch] : []);
  const source = renderMacosLauncherSource(options.config);
  const sourceDigest = computeSha256Hex(source);
  const runner = options.runner ?? createDefaultMacosCommandRunner();

  let tempDir: string | undefined;
  let cSourcePath: string;
  if (options.sourcePath !== undefined) {
    cSourcePath = options.sourcePath;
  } else {
    tempDir = await mkdtemp(join(tmpdir(), 'stitchkit-launcher-'));
    cSourcePath = join(tempDir, 'launcher.c');
  }

  try {
    await writeFile(cSourcePath, source, { encoding: 'utf8', mode: 0o600 });
    const args = [
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-fstack-protector-strong',
      ...architectures.flatMap((arch) => ['-arch', arch]),
      ...(options.minimumSystemVersion !== undefined
        ? [`-mmacosx-version-min=${options.minimumSystemVersion}`]
        : []),
      ...(options.config.targetExecutable === undefined
        ? ['-framework', 'Security', '-framework', 'CoreFoundation']
        : []),
      '-o',
      options.outputPath,
      cSourcePath,
    ];
    const result = await runner.runCommand(CLANG_PATH, args, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (result.exitCode !== 0) {
      throw new MacosLauncherError(
        'COMPILE_FAILED',
        `clang failed to compile macOS launcher (exit ${result.exitCode}): ${result.stderr.trim()}`,
      );
    }
    await chmod(options.outputPath, 0o755).catch(() => undefined);
    return { outputPath: options.outputPath, sourceDigest };
  } finally {
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
