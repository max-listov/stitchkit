import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Static flag telling a self-invoked package entry to restore `BUN_BE_BUN` for its target. */
export const RESTORE_BUN_BE_BUN_FLAG = '--stitchkit-restore-bun-be-bun';

/** Internal carrier variable holding a stashed `BUN_BE_BUN` value across virtual self-invocation. */
export const BUN_BE_BUN_CARRIER_ENV = '__STITCHKIT_SELF_BUN_BE_BUN';

const WINDOWS_BUN_VIRTUAL_ENTRY = /^[A-Za-z]:[/\\]~BUN[/\\]/i;

const BunBeBunCarrierSchema = z.strictObject({
  value: z.string(),
  previous: z.string().optional(),
});

function runtimeBunMain(): string | undefined {
  const bun: unknown = Reflect.get(globalThis, 'Bun');
  if (typeof bun !== 'object' || bun === null) return undefined;
  const main: unknown = Reflect.get(bun, 'main');
  return typeof main === 'string' ? main : undefined;
}

/**
 * Whether `entry` is a Bun single-file executable virtual filesystem path (`/$bunfs/...` on POSIX
 * or `<drive>:\~BUN\...` / `<drive>:/~BUN/...` on Windows).
 */
export function isBunVirtualEntry(entry: string | undefined): entry is string {
  return (
    entry !== undefined &&
    (entry.startsWith('/$bunfs/') || WINDOWS_BUN_VIRTUAL_ENTRY.test(entry))
  );
}

/**
 * Resolve the entry path that identifies this module for package-owned self-invocation.
 *
 * Inside a `bun build --compile` executable (including `--bytecode`, where `import.meta.url`
 * retains the build-time path), `Bun.main` holds the runtime virtual entry path that Bun puts in
 * `process.argv[1]`. Outside compiled binaries, the module's own filesystem path is used.
 */
export function packageSelfEntry(
  moduleUrl: string,
  options?: { readonly bunMain?: string },
): string {
  const bunMain = options !== undefined ? options.bunMain : runtimeBunMain();
  if (isBunVirtualEntry(bunMain)) return bunMain;
  return fileURLToPath(moduleUrl);
}

/**
 * Build the argv for re-invoking this package entry.
 *
 * A compiled Bun executable populates `process.argv[1]` with its virtual entry itself, so passing
 * `entry` again would shift the private flag out of `process.argv[2]`. Omitting virtual entries
 * keeps the private flag at `process.argv[2]` across source runs, JS bundles, and compiled binaries.
 */
export function packageSelfCommand(
  entry: string,
  args: readonly string[],
  execPath = process.execPath,
): [string, ...string[]] {
  return isBunVirtualEntry(entry) ? [execPath, ...args] : [execPath, entry, ...args];
}

/**
 * Whether the current process was started as a private package self-invocation matching `flag`.
 *
 * Checks `process.argv[2] === flag` first before touching `argv[1]`, `Bun.main`, or `fileURLToPath`,
 * keeping ordinary imports inert even when a bundler supplies empty Node built-in shims.
 */
export function isPackageSelfInvocation(
  moduleUrl: string,
  flag: string,
  argv?: readonly string[],
  options?: { readonly bunMain?: string },
): boolean {
  const resolvedArgv =
    argv !== undefined
      ? argv
      : typeof process !== 'undefined' && Array.isArray(process.argv)
        ? process.argv
        : undefined;
  if (resolvedArgv === undefined || resolvedArgv[2] !== flag) return false;
  const entry = resolvedArgv[1];
  if (entry === undefined) return false;
  return entry === packageSelfEntry(moduleUrl, options);
}

/**
 * Move any target `BUN_BE_BUN` out of a virtual self-invocation's environment so the compiled
 * executable runs its own bootstrap rather than switching into Bun's CLI mode before launching
 * the target command. Non-virtual entries and environments without `BUN_BE_BUN` pass through
 * unchanged.
 */
export function preparePackageSelfEnv(
  entry: string,
  env: Readonly<Record<string, string>>,
): { readonly env: Readonly<Record<string, string>>; readonly restoreBunBeBun: boolean };
export function preparePackageSelfEnv(
  entry: string,
  env: NodeJS.ProcessEnv | undefined,
): { readonly env: NodeJS.ProcessEnv | undefined; readonly restoreBunBeBun: boolean };
export function preparePackageSelfEnv(
  entry: string,
  env: NodeJS.ProcessEnv | undefined,
): { readonly env: NodeJS.ProcessEnv | undefined; readonly restoreBunBeBun: boolean } {
  if (!isBunVirtualEntry(entry)) return { env, restoreBunBeBun: false };
  const source =
    env !== undefined
      ? env
      : typeof process !== 'undefined' && process.env !== undefined
        ? process.env
        : undefined;
  if (source === undefined || !Object.hasOwn(source, 'BUN_BE_BUN'))
    return { env, restoreBunBeBun: false };
  const value = source.BUN_BE_BUN;
  if (value === undefined) return { env, restoreBunBeBun: false };
  const nextEnv: NodeJS.ProcessEnv = {};
  for (const [key, entryValue] of Object.entries(source))
    if (key !== 'BUN_BE_BUN' && entryValue !== undefined) nextEnv[key] = entryValue;
  const hasPrevious =
    Object.hasOwn(source, BUN_BE_BUN_CARRIER_ENV) &&
    source[BUN_BE_BUN_CARRIER_ENV] !== undefined;
  nextEnv[BUN_BE_BUN_CARRIER_ENV] = JSON.stringify(
    hasPrevious ? { value, previous: source[BUN_BE_BUN_CARRIER_ENV] } : { value },
  );
  return { env: nextEnv, restoreBunBeBun: true };
}

/**
 * Restore a target `BUN_BE_BUN` previously stashed by {@link preparePackageSelfEnv} and clean up
 * (or restore the caller's prior value of) the internal carrier variable.
 */
export function restorePackageSelfEnv(
  env: Record<string, string>,
  restoreBunBeBun: boolean,
): Record<string, string>;
export function restorePackageSelfEnv(
  env: NodeJS.ProcessEnv,
  restoreBunBeBun: boolean,
): NodeJS.ProcessEnv;
export function restorePackageSelfEnv(
  env: NodeJS.ProcessEnv,
  restoreBunBeBun: boolean,
): NodeJS.ProcessEnv {
  if (!restoreBunBeBun) return env;
  const raw = Object.hasOwn(env, BUN_BE_BUN_CARRIER_ENV)
    ? env[BUN_BE_BUN_CARRIER_ENV]
    : undefined;
  if (typeof raw !== 'string')
    throw new Error('Package self-invocation is missing its BUN_BE_BUN carrier');
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (cause) {
    throw new Error('Package self-invocation received an unreadable BUN_BE_BUN carrier', {
      cause,
    });
  }
  const parsed = BunBeBunCarrierSchema.safeParse(decoded);
  if (!parsed.success)
    throw new Error('Package self-invocation received an invalid BUN_BE_BUN carrier', {
      cause: parsed.error,
    });
  const nextEnv: NodeJS.ProcessEnv = { ...env, BUN_BE_BUN: parsed.data.value };
  if (parsed.data.previous !== undefined)
    nextEnv[BUN_BE_BUN_CARRIER_ENV] = parsed.data.previous;
  else delete nextEnv[BUN_BE_BUN_CARRIER_ENV];
  return nextEnv;
}
