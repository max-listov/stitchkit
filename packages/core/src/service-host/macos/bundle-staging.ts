import { lstat, readdir, realpath, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { writeFileAtomic } from '../../internal/atomic-file';
import { errnoOf } from '../../internal/errno';
import { messageOf } from '../../internal/error-message';
import {
  canonicalizeMacosPath,
  DanglingMacosSymlinkError,
  isPathWithinDirectory,
  isProtectedMacosSystemPath,
  normalizeMacosSyntheticPath,
} from './runner';

/** File written into a staging work directory when post-swap verification and rollback both fail. */
export const MACOS_BUNDLE_RECOVERY_MARKER = 'RECOVERY';

/** Failure classifications thrown by {@link MacosBundleInstallError}. */
export type MacosBundleInstallErrorCode =
  | 'INVALID_PATH'
  | 'RECOVERY_REQUIRED'
  | 'STAGING_FAILED'
  | 'VERIFICATION_FAILED'
  | 'SWAP_FAILED'
  | 'ROLLBACK_FAILED';

/**
 * Structured error thrown by {@link replaceAppBundle} and {@link ensureSignedBundle}.
 * When post-swap verification fails and rollback itself fails, the staging candidate
 * directory is preserved with a `RECOVERY` marker, `preservedPreviousBundlePath` points
 * to the intact previous `.app`, and `recoveryMarkerPath` records the marker file path.
 */
export class MacosBundleInstallError extends Error {
  readonly code: MacosBundleInstallErrorCode;
  readonly rolledBack: boolean;
  readonly rollbackError: unknown;
  readonly preservedPreviousBundlePath: string | undefined;
  readonly recoveryMarkerPath: string | undefined;

  constructor(
    code: MacosBundleInstallErrorCode,
    message: string,
    options?: ErrorOptions & {
      rolledBack?: boolean;
      rollbackError?: unknown;
      preservedPreviousBundlePath?: string;
      recoveryMarkerPath?: string;
    },
  ) {
    super(message, options);
    this.name = 'MacosBundleInstallError';
    this.code = code;
    this.rolledBack = options?.rolledBack ?? false;
    this.rollbackError = options?.rollbackError;
    this.preservedPreviousBundlePath = options?.preservedPreviousBundlePath;
    this.recoveryMarkerPath = options?.recoveryMarkerPath;
  }
}

/** Options for {@link resolveMacosBundleStagingRoot}. */
export interface ResolveMacosBundleStagingRootOptions {
  /** Absolute destination path ending in `.app`. */
  bundlePath: string;
  /** Optional bundle identifier used to namespace `~/Library/Caches/<bundleIdentifier>/install.noindex`. */
  bundleIdentifier?: string;
  /** LaunchServices-watched application roots (defaults to `[join(homedir(), 'Applications'), '/Applications']`). */
  watchedDirs?: readonly string[];
  /** Base caches directory for off-Applications staging (defaults to `join(homedir(), 'Library', 'Caches')`). */
  cachesDir?: string;
  /** Injectable `st_dev` reader for testing cross-volume (`EXDEV`) fallback without touching host volumes. */
  deviceId?: (targetPath: string) => number | Promise<number>;
  /** Injectable `realpath` resolver for symlinked or synthetic path resolution. */
  realpathFn?: (targetPath: string) => Promise<string>;
}

/** Staging directory location selected by {@link resolveMacosBundleStagingRoot}. */
export interface MacosBundleStagingRoot {
  /** Selected staging root directory (never created during resolution). */
  root: string;
  /** Same-directory fallback staging root (`<bundlePath>.install.noindex`), also scanned for legacy recovery markers. */
  fallbackRoot: string;
  /** `'caches'` when placed under `~/Library/Caches/<bundleIdentifier>/install.noindex`, otherwise `'sibling'`. */
  kind: 'caches' | 'sibling';
}

const DANGLING_SYMLINK_SENTINEL = Symbol('dangling-symlink');

export function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function failInvalidBundlePath(message: string): never {
  throw new MacosBundleInstallError('INVALID_PATH', message);
}

function assertCleanAbsoluteDirPath(label: string, targetPath: string): string {
  if (
    !targetPath.startsWith('/') ||
    hasAsciiControlChar(targetPath) ||
    targetPath.split('/').includes('..')
  ) {
    failInvalidBundlePath(
      `${label} must be a clean absolute path: ${JSON.stringify(targetPath)}`,
    );
  }
  return posix.normalize(targetPath).replace(/\/+$/, '') || '/';
}

/** Validate and normalize a destination `.app` bundle path (lexical checks). */
export function normalizeBundleTargetPath(bundlePath: string): string {
  if (
    !bundlePath.startsWith('/') ||
    hasAsciiControlChar(bundlePath) ||
    bundlePath.split('/').includes('..')
  ) {
    failInvalidBundlePath(
      `bundlePath must be a clean absolute path ending with ".app": ${JSON.stringify(bundlePath)}`,
    );
  }
  const normalized = posix.normalize(bundlePath).replace(/\/+$/, '');
  const lowered = normalized.toLowerCase();
  if (
    !lowered.endsWith('.app') ||
    basename(lowered) === '.app' ||
    isProtectedMacosSystemPath(normalized, { applications: 'install-target' })
  ) {
    failInvalidBundlePath(
      `Refusing to install bundle at forbidden or invalid path: ${bundlePath}`,
    );
  }
  return normalized;
}

/** Canonicalize a path even when trailing segments do not exist yet, failing closed on dangling symlinks or lookup errors. */
export async function canonicalizeMacosPathWithAncestor(
  targetPath: string,
  realpathFn: (path: string) => Promise<string> = realpath,
): Promise<string> {
  try {
    return await canonicalizeMacosPath(targetPath, realpathFn, {
      rejectDanglingSymlink: true,
      failClosedOnError: true,
    });
  } catch (cause) {
    failInvalidBundlePath(
      `Unable to resolve canonical path for ${targetPath}: ${messageOf(cause)}`,
    );
  }
}

/** Reject a bundle target whose canonicalized parent resolves inside a protected macOS system root. */
export async function assertCanonicalBundleTargetSafe(
  normalizedBundlePath: string,
  realpathFn: (path: string) => Promise<string> = realpath,
): Promise<void> {
  const canonicalParent = await canonicalizeMacosPathWithAncestor(
    dirname(normalizedBundlePath),
    realpathFn,
  );
  const canonicalTarget = join(canonicalParent, basename(normalizedBundlePath));
  if (isProtectedMacosSystemPath(canonicalTarget, { applications: 'install-target' })) {
    failInvalidBundlePath(
      `Refusing to install bundle through protected parent path: ${normalizedBundlePath}`,
    );
  }
}

/**
 * Inspect `dirname(bundlePath)` via `readdir` (never `lstat(bundlePath)` first) so APFS
 * case-only differences (`example.app` vs `Example.app`) are detected reliably.
 */
export async function findInstalledBundleEntryName(
  bundlePath: string,
): Promise<string | null> {
  const parent = dirname(bundlePath);
  const expected = basename(bundlePath);
  let entries: string[];
  try {
    entries = await readdir(parent);
  } catch (cause) {
    if (errnoOf(cause) === 'ENOENT') return null;
    throw cause;
  }
  const expectedLower = expected.toLowerCase();
  const matches = entries.filter((entry) => entry.toLowerCase() === expectedLower);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    failInvalidBundlePath(
      `Multiple case-conflicting bundle entries exist for ${bundlePath}: ${matches.join(', ')}`,
    );
  }
  return entries.includes(expected) ? expected : (matches[0] ?? null);
}

/** Confirm an existing target entry is a real directory (never a symlink or regular file). */
export async function assertExistingBundleDirectory(existingPath: string): Promise<void> {
  const stats = await lstat(existingPath);
  if (stats.isSymbolicLink()) {
    failInvalidBundlePath(`Refusing to replace symlink: ${existingPath}`);
  }
  if (!stats.isDirectory()) {
    failInvalidBundlePath(`Existing bundlePath is not a dir: ${existingPath}`);
  }
}

function validateStagingBundleIdentifier(bundleIdentifier: string): void {
  if (
    bundleIdentifier.length === 0 ||
    bundleIdentifier === '.' ||
    bundleIdentifier === '..' ||
    bundleIdentifier.includes('/') ||
    bundleIdentifier.includes('\\') ||
    hasAsciiControlChar(bundleIdentifier) ||
    /\s/.test(bundleIdentifier)
  ) {
    failInvalidBundlePath(
      `bundleIdentifier must be a single safe segment without slashes or control characters: ${JSON.stringify(bundleIdentifier)}`,
    );
  }
}

async function defaultDeviceId(targetPath: string): Promise<number> {
  try {
    const stats = await stat(targetPath);
    if (!stats.isDirectory()) {
      failInvalidBundlePath(`Staging path is not a directory: ${targetPath}`);
    }
    return stats.dev;
  } catch (cause) {
    if (errnoOf(cause) === 'ENOENT') {
      try {
        await lstat(targetPath);
        throw DANGLING_SYMLINK_SENTINEL;
      } catch (lstatErr) {
        if (lstatErr === DANGLING_SYMLINK_SENTINEL) throw lstatErr;
      }
    }
    throw cause;
  }
}

async function resolveAncestorDeviceId(
  startPath: string,
  deviceId: (targetPath: string) => number | Promise<number>,
): Promise<number | null> {
  let current = posix.normalize(startPath).replace(/\/+$/, '') || '/';
  for (;;) {
    try {
      return await deviceId(current);
    } catch (cause) {
      if (cause instanceof MacosBundleInstallError) throw cause;
      if (cause === DANGLING_SYMLINK_SENTINEL) return null;
      const code = errnoOf(cause);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

/**
 * Choose a same-volume staging root outside LaunchServices-watched `~/Applications` and
 * `/Applications` (and their subdirectories) without creating any directory before verifying
 * matching `st_dev`. Falls back to `<bundlePath>.install.noindex` for unwatched directories,
 * omitted `bundleIdentifier`, dangling cache symlinks, or cross-volume destinations.
 */
export async function resolveMacosBundleStagingRoot(
  options: ResolveMacosBundleStagingRootOptions,
): Promise<MacosBundleStagingRoot> {
  const normalizedBundlePath = normalizeBundleTargetPath(options.bundlePath);
  const realpathFn = options.realpathFn ?? realpath;
  await assertCanonicalBundleTargetSafe(normalizedBundlePath, realpathFn);

  const fallbackRoot = `${normalizedBundlePath}.install.noindex`;
  const sibling: MacosBundleStagingRoot = {
    root: fallbackRoot,
    fallbackRoot,
    kind: 'sibling',
  };
  if (options.bundleIdentifier === undefined) return sibling;
  validateStagingBundleIdentifier(options.bundleIdentifier);

  const rawWatched = options.watchedDirs ?? [
    join(homedir(), 'Applications'),
    '/Applications',
  ];
  const canonicalWatched: string[] = [];
  for (const dir of rawWatched) {
    const cleanDir = assertCleanAbsoluteDirPath('watchedDirs[]', dir);
    canonicalWatched.push(await canonicalizeMacosPathWithAncestor(cleanDir, realpathFn));
  }

  const appsDir = dirname(normalizedBundlePath);
  const canonicalAppsDir = await canonicalizeMacosPathWithAncestor(appsDir, realpathFn);
  const isWatched = canonicalWatched.some((dir) =>
    isPathWithinDirectory(canonicalAppsDir, dir),
  );
  if (!isWatched) return sibling;

  // program-folder: macOS LaunchServices staging cache outside watched Applications directories
  const defaultCachesBase = join(homedir(), 'Library', 'Caches');
  const cachesBase =
    options.cachesDir !== undefined
      ? assertCleanAbsoluteDirPath('cachesDir', options.cachesDir)
      : defaultCachesBase;
  const preferred = join(cachesBase, options.bundleIdentifier, 'install.noindex');
  let canonicalPreferred: string;
  try {
    canonicalPreferred = await canonicalizeMacosPath(preferred, realpathFn, {
      rejectDanglingSymlink: true,
      failClosedOnError: true,
    });
  } catch (cause) {
    if (cause instanceof DanglingMacosSymlinkError) return sibling;
    failInvalidBundlePath(
      `Unable to resolve canonical path for ${preferred}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (
    isProtectedMacosSystemPath(preferred) ||
    isProtectedMacosSystemPath(canonicalPreferred) ||
    canonicalWatched.some((dir) => isPathWithinDirectory(canonicalPreferred, dir))
  ) {
    failInvalidBundlePath(
      `Refusing to use protected or watched directory as staging caches root: ${preferred}`,
    );
  }

  const readDeviceId = options.deviceId ?? defaultDeviceId;
  const [preferredDev, appsDev] = await Promise.all([
    resolveAncestorDeviceId(preferred, readDeviceId),
    resolveAncestorDeviceId(appsDir, readDeviceId),
  ]);
  if (preferredDev !== null && appsDev !== null && preferredDev === appsDev) {
    return { root: preferred, fallbackRoot, kind: 'caches' };
  }
  return sibling;
}

/** Verify a directory path (if it exists) is a real directory and not a symlink. */
export async function assertDirectoryNotSymlink(dirPath: string): Promise<void> {
  try {
    const stats = await lstat(dirPath);
    if (stats.isSymbolicLink()) {
      failInvalidBundlePath(`Refusing to use symlinked staging directory: ${dirPath}`);
    }
    if (!stats.isDirectory()) {
      failInvalidBundlePath(`Staging path is not a directory: ${dirPath}`);
    }
  } catch (cause) {
    if (errnoOf(cause) === 'ENOENT') return;
    throw cause;
  }
}

async function checkRecoveryFileAt(markerPath: string): Promise<void> {
  try {
    await lstat(markerPath);
    throw new MacosBundleInstallError(
      'RECOVERY_REQUIRED',
      `Refusing to install over unrecovered bundle state (${markerPath}); inspect or restore the preserved bundle first`,
      { recoveryMarkerPath: markerPath },
    );
  } catch (cause) {
    if (cause instanceof MacosBundleInstallError) throw cause;
    const code = errnoOf(cause);
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw new MacosBundleInstallError(
      'RECOVERY_REQUIRED',
      `Unable to inspect recovery marker ${markerPath}: ${messageOf(cause)}`,
      { cause },
    );
  }
}

/** Collect staging and fallback directories that must be checked for unrecovered `RECOVERY` markers. */
export function collectRecoveryRoots(
  stagingRoot: MacosBundleStagingRoot,
  existingPath: string | null,
  isCaseRename: boolean,
): string[] {
  const roots: string[] = [];
  if (stagingRoot.kind === 'caches') roots.push(stagingRoot.root);
  if (isCaseRename && existingPath !== null) {
    roots.push(`${existingPath}.install.noindex`);
  }
  roots.push(stagingRoot.fallbackRoot);
  return roots;
}

/** Fail closed if any candidate root holds a `RECOVERY` marker directly or inside a child work directory. */
export async function assertNoRecoveryMarkers(roots: readonly string[]): Promise<void> {
  const seen = new Set<string>();
  for (const root of roots) {
    const key = normalizeMacosSyntheticPath(root);
    if (seen.has(key)) continue;
    seen.add(key);

    await assertDirectoryNotSymlink(root);
    await checkRecoveryFileAt(join(root, MACOS_BUNDLE_RECOVERY_MARKER));
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch (cause) {
      if (errnoOf(cause) === 'ENOENT') continue;
      throw new MacosBundleInstallError(
        'RECOVERY_REQUIRED',
        `Unable to scan staging root ${root} for recovery markers: ${messageOf(cause)}`,
        { cause },
      );
    }
    for (const entry of entries) {
      await checkRecoveryFileAt(join(root, entry, MACOS_BUNDLE_RECOVERY_MARKER));
    }
  }
}

/** Atomically write a `0o600` `RECOVERY` marker without following symlinks; returns `undefined` if writing fails. */
export async function writeRecoveryMarker(
  workDir: string,
  lines: readonly string[],
): Promise<string | undefined> {
  const markerPath = join(workDir, MACOS_BUNDLE_RECOVERY_MARKER);
  try {
    await writeFileAtomic(markerPath, `${lines.join('\n')}\n`, {
      mode: 0o600,
      replace: false,
      durability: 'file',
    });
    return markerPath;
  } catch {
    return undefined;
  }
}

/** Remove an empty non-symlink directory, ignoring `ENOENT` and `ENOTEMPTY`. */
export async function removeDirIfEmpty(dirPath: string): Promise<void> {
  try {
    const stats = await lstat(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return;
    await rmdir(dirPath);
  } catch (cause) {
    const code = errnoOf(cause);
    if (
      code === 'ENOENT' ||
      code === 'ENOTEMPTY' ||
      code === 'EEXIST' ||
      code === 'ENOTDIR'
    )
      return;
    throw cause;
  }
}
