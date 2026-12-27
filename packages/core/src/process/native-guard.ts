/**
 * Discovery and verification of the standalone native POSIX C11 owner-loss guard binary.
 *
 * Keeps the small static/system C11 guard (~40–80 KiB, <= 1.5 MiB private memory) distinct from
 * host runtime binaries: a foreign compiled application binary copied beside a service never
 * passes the marker/size check, while a sibling `<program>-guard`, a standalone
 * `${STITCHKIT_SERVICE_PROGRAMS}-guard`, or the package's shipped native guard is launched
 * directly with `compiled: true`.
 */
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isBunVirtualEntry } from './package-entry';
import {
  isThisProgram,
  SERVICE_PROGRAMS_VARIABLE,
  serviceProgram,
} from './service-helper';

/** Optional override pointing directly to an executable native owner-loss guard binary. */
export const OWNER_LOSS_GUARD_ENV = 'STITCHKIT_OWNER_LOSS_GUARD';

const NATIVE_GUARD_MARKER = Buffer.from('stitchkit-owner-loss-guard-v1-native', 'utf8');
const MAX_NATIVE_GUARD_BYTES = 2 * 1024 * 1024;
const VERIFIED_CACHE = new Map<
  string,
  { readonly stamp: string; readonly ok: boolean }
>();

function executableRegularStat(path: string) {
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size <= 0) return undefined;
  try {
    accessSync(path, constants.X_OK);
    return info;
  } catch {
    return undefined;
  }
}

/**
 * Whether `path` is a verified standalone native C11 owner-loss guard binary.
 *
 * Rejects multi-megabyte compiled JS runtimes on `stat.size` before reading any bytes, then
 * checks the unstripped marker embedded in `.rodata` by `native-guard/owner_loss_guard.c`.
 */
export function isNativeOwnerLossGuardBinary(path: string): boolean {
  const info = executableRegularStat(path);
  if (!info || info.size > MAX_NATIVE_GUARD_BYTES) return false;
  const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
  const cached = VERIFIED_CACHE.get(path);
  if (cached?.stamp === stamp) return cached.ok;
  let ok = false;
  try {
    ok = readFileSync(path).includes(NATIVE_GUARD_MARKER);
  } catch {
    ok = false;
  }
  if (VERIFIED_CACHE.size > 64) VERIFIED_CACHE.clear();
  VERIFIED_CACHE.set(path, { stamp, ok });
  return ok;
}

function packageGuardCandidates(relativePath: string): string[] {
  const moduleUrl: string = import.meta.url;
  if (!moduleUrl.startsWith('file:')) {
    return [];
  }
  const candidates: string[] = [];
  for (const prefix of ['../../', '../']) {
    try {
      candidates.push(fileURLToPath(new URL(`${prefix}${relativePath}`, moduleUrl)));
    } catch {
      // Ignore unresolvable relative URLs in unusual bundler environments.
    }
  }
  return candidates;
}

/**
 * Locate the prebuilt native owner-loss guard binary shipped in this package for `(platform, arch)`,
 * or `undefined` when none is built for that target.
 */
export function nativeOwnerLossGuardBinaryPath(
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  const relativePath = `native-guard/bin/owner-loss-guard-${platform}-${arch}`;
  for (const candidate of packageGuardCandidates(relativePath)) {
    if (isNativeOwnerLossGuardBinary(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Locate the POSIX C11 source of the native owner-loss guard shipped in this package,
 * or `undefined` when running inside a single-file compiled executable without package files on disk.
 */
export function nativeOwnerLossGuardSourcePath(): string | undefined {
  for (const candidate of packageGuardCandidates('native-guard/owner_loss_guard.c')) {
    const info = statSync(candidate, { throwIfNoEntry: false });
    if (info?.isFile()) return candidate;
  }
  return undefined;
}

function resolveRealPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

export interface ResolveNativeOwnerLossGuardOptions {
  readonly execPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
  readonly arch?: string;
  readonly entry?: string;
}

/**
 * Resolve a standalone native owner-loss guard executable for the current process, if available.
 *
 * Checks in order:
 * 1. Explicit `STITCHKIT_OWNER_LOSS_GUARD` environment variable (any executable regular file
 *    distinct from `execPath`, or a verified native guard).
 * 2. Sibling `<execPath>-guard` (and `<realpath(execPath)>-guard`) beside a compiled executable.
 * 3. `${STITCHKIT_SERVICE_PROGRAMS}-guard` when it is a verified native guard binary (distinct
 *    from a hardlinked or copied host runtime binary).
 * 4. The package's prebuilt native guard binary for `(platform, arch)` when running outside a
 *    compiled binary and not overridden by a hardlinked service-role guard.
 */
export function resolveNativeOwnerLossGuard(
  options: ResolveNativeOwnerLossGuardOptions = {},
): string | undefined {
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  const explicit = env[OWNER_LOSS_GUARD_ENV]?.trim();
  if (explicit) {
    if (executableRegularStat(explicit) && !isThisProgram(explicit, execPath)) {
      return explicit;
    }
    return undefined;
  }

  const siblingCandidates = new Set<string>([`${execPath}-guard`]);
  const realExec = resolveRealPath(execPath);
  if (realExec && realExec !== execPath) siblingCandidates.add(`${realExec}-guard`);
  for (const candidate of siblingCandidates) {
    if (!isThisProgram(candidate, execPath) && isNativeOwnerLossGuardBinary(candidate)) {
      return candidate;
    }
  }

  const programs = env[SERVICE_PROGRAMS_VARIABLE];
  if (programs) {
    const namedGuard = `${programs}-guard`;
    if (
      !isThisProgram(namedGuard, execPath) &&
      isNativeOwnerLossGuardBinary(namedGuard)
    ) {
      return namedGuard;
    }
  }

  if (
    !isBunVirtualEntry(options.entry) &&
    serviceProgram('guard', execPath) === execPath
  ) {
    return nativeOwnerLossGuardBinaryPath(platform, arch);
  }
  return undefined;
}
