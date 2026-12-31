/**
 * What is checked of a unix socket before it is dialed: its path, its owner and its directory. A
 * leaf without the locks and process checks of the side that binds a socket, because a program
 * that only calls a service would carry them for nothing.
 */
import { lstatSync, type Stats } from 'node:fs';
import { dirname } from 'node:path';
import { errnoOf } from './errno';
import type { FileStatsView } from './file-observation';
import { assertNonNegativeSafeInteger } from './positive-integer';
import { UnixClientTransportError } from './unix-client-error';

/**
 * Portable maximum UTF-8 byte length for a Unix domain socket path.
 * macOS `sockaddr_un.sun_path` is 104 bytes including the trailing NUL (103 usable bytes);
 * Linux is 108 bytes. Enforcing 103 bytes on every platform keeps paths dialable by every
 * local client (`curl`, Python, Node, Bun) without relying on Linux `/proc/self/fd` workarounds.
 */
export const MAX_UNIX_SOCKET_PATH_BYTES = 103;

export const PERMISSION_BITS = 0o777;
const GROUP_OR_OTHER_WRITE_BITS = 0o022;
const OTHER_PERMISSION_BITS = 0o007;

export function octal(mode: number): string {
  return `0o${mode.toString(8).padStart(3, '0')}`;
}

/** Refuse a unix socket path longer than the portable 103-byte `sun_path` ceiling. */
export function assertUnixSocketPathLength(socketPath: string, caller: string): void {
  const bytes = Buffer.byteLength(socketPath);
  if (bytes > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error(
      `[stitchkit] ${caller}: unix socket path "${socketPath}" is ${bytes} bytes, exceeding the ${MAX_UNIX_SOCKET_PATH_BYTES}-byte portable sun_path limit (ENAMETOOLONG) — choose a shorter path`,
    );
  }
}

const MAX_POSIX_UID = 0xffff_ffff;

/** Validate an explicit expected Unix owner UID (`0`..`4294967295`). */
export function assertExpectedOwnerUid(uid: number | undefined, caller: string): void {
  if (uid === undefined) return;
  assertNonNegativeSafeInteger(`[stitchkit] ${caller}: expectedOwnerUid`, uid);
  if (uid > MAX_POSIX_UID) {
    throw new TypeError(
      `[stitchkit] ${caller}: expectedOwnerUid must be a 32-bit unsigned integer (0..${MAX_POSIX_UID}), got ${String(uid)}`,
    );
  }
}

/**
 * Inspect `dir`'s `lstat` result against private Unix socket directory rules (real non-symlink
 * directory owned by `expectedUid ?? process.getuid()` and not writable by group or others).
 * Returns a human-readable violation string, or `undefined` when compliant.
 */
export function unixSocketDirectoryViolation(
  dir: string,
  stats: Pick<FileStatsView, 'mode' | 'uid' | 'isDirectory' | 'isSymbolicLink'>,
  caller: string,
  expectedUid?: number,
): string | undefined {
  if (stats.isSymbolicLink()) {
    return `[stitchkit] ${caller}: unix socket directory "${dir}" must not be a symlink`;
  }
  if (!stats.isDirectory()) {
    return `[stitchkit] ${caller}: unix socket parent "${dir}" is not a directory`;
  }
  const requiredUid =
    expectedUid !== undefined
      ? expectedUid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : undefined;
  if (requiredUid !== undefined && stats.uid !== requiredUid) {
    return `[stitchkit] ${caller}: unix socket directory "${dir}" is owned by uid ${stats.uid}, expected ${requiredUid}`;
  }
  const mode = stats.mode & PERMISSION_BITS;
  if ((mode & GROUP_OR_OTHER_WRITE_BITS) !== 0) {
    return `[stitchkit] ${caller}: unix socket directory "${dir}" must not be writable by group or others (mode ${octal(mode)}) — use a private 0o700 directory`;
  }
  return undefined;
}

function statForClientTarget(
  targetPath: string,
  label: string,
  caller: string,
  socketPath: string,
): Stats | undefined {
  try {
    return lstatSync(targetPath, { throwIfNoEntry: false });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    const code = errnoOf(error) ?? 'UNKNOWN';
    throw new UnixClientTransportError(
      'UNIX_TARGET_REFUSED',
      `[stitchkit] ${caller}: failed to inspect unix socket ${label} "${targetPath}" (${code})`,
      'not-dispatched',
      { cause: error, socketPath },
    );
  }
}

/**
 * Verify the socket directory and socket inode before dialing a unix socket.
 *
 * Missing directories or sockets (`ENOENT`) return without throwing so the caller's connect
 * path still classifies them as `UNIX_CONNECT_FAILED` (`not-dispatched`). Policy violations
 * and other `lstat` failures (`ENOTDIR`, `EACCES`, `ELOOP`) fail immediately with a
 * non-retryable `UNIX_TARGET_REFUSED` (`not-dispatched`) error.
 */
export function assertUnixSocketClientTarget(
  socketPath: string,
  caller = 'createUnixClientTransport',
  expectedOwnerUid?: number,
  options?: { readonly rejectWorldAccessible?: boolean },
): void {
  assertExpectedOwnerUid(expectedOwnerUid, caller);
  const requiredUid =
    expectedOwnerUid !== undefined
      ? expectedOwnerUid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : undefined;
  const dir = dirname(socketPath);
  const refuse = (message: string): never => {
    throw new UnixClientTransportError('UNIX_TARGET_REFUSED', message, 'not-dispatched', {
      socketPath,
    });
  };
  const dirStats = statForClientTarget(dir, 'directory', caller, socketPath);
  if (dirStats === undefined) return;
  const dirViolation = unixSocketDirectoryViolation(dir, dirStats, caller, requiredUid);
  if (dirViolation !== undefined) refuse(dirViolation);
  const socketStats = statForClientTarget(socketPath, 'path', caller, socketPath);
  if (socketStats === undefined) return;
  if (socketStats.isSymbolicLink()) {
    refuse(`[stitchkit] ${caller}: unix socket "${socketPath}" must not be a symlink`);
  }
  if (!socketStats.isSocket()) {
    refuse(`[stitchkit] ${caller}: "${socketPath}" is not a unix socket`);
  }
  if (requiredUid !== undefined && socketStats.uid !== requiredUid) {
    refuse(
      `[stitchkit] ${caller}: unix socket "${socketPath}" is owned by uid ${socketStats.uid}, expected ${requiredUid}`,
    );
  }
  if (options?.rejectWorldAccessible === true) {
    const mode = socketStats.mode & PERMISSION_BITS;
    if ((mode & OTHER_PERMISSION_BITS) !== 0) {
      refuse(
        `[stitchkit] ${caller}: unix socket "${socketPath}" must not be accessible to others (mode ${octal(mode)})`,
      );
    }
  }
}
