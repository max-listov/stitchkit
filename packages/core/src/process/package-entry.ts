import { fileURLToPath } from 'node:url';

const WINDOWS_BUN_VIRTUAL_ENTRY = /^[A-Za-z]:[/\\]~BUN[/\\]/i;

/** The entry Bun runs, or `undefined` under Node. */
export function runtimeBunMain(): string | undefined {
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
