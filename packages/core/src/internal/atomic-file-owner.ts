/**
 * POSIX ownership policy, validation and descriptor application for atomic file writes.
 *
 * Ownership is either left to the kernel (`'none'`), preserved from an existing regular file at
 * `target` via `lstat` (`'preserve'`), or set explicitly (`{ uid, gid }`). Before calling `fchown`,
 * the descriptor's actual `(uid, gid)` is read with `fstat(fd)` — never guessed from
 * `process.getuid()`/`process.getgid()`, which disagree with the inode in setgid or BSD directories.
 */

import { constants } from 'node:fs';
import { errnoOf } from './errno';
import { assertNonNegativeSafeInteger } from './positive-integer';
import { isRecord } from './typed';

/** Explicit POSIX numeric user and group IDs (`0`..`4294967294`) applied to an atomically written file. */
export interface WriteFileAtomicOwner {
  /** Numeric POSIX user ID (`0`..`4294967294`; `0xffff_ffff` is refused as POSIX `(uid_t)-1` no-op). */
  readonly uid: number;
  /** Numeric POSIX group ID (`0`..`4294967294`; `0xffff_ffff` is refused as POSIX `(gid_t)-1` no-op). */
  readonly gid: number;
}

/** Normalized ownership policy resolved once up front from `WriteFileAtomicOptions`. */
export type AtomicOwnerPolicy =
  | { readonly kind: 'none' }
  | { readonly kind: 'preserve' }
  | { readonly kind: 'explicit'; readonly owner: WriteFileAtomicOwner };

/** Minimal `lstat` view needed to inspect an existing target's file kind and ownership. */
export interface TargetLstatView {
  isFile(): boolean;
  uid: number;
  gid: number;
}

/** Minimal `fstat(fd)` view needed to compare a staged descriptor's real `(uid, gid)`. */
export interface DescriptorOwnerView {
  uid: number;
  gid: number;
}

/** Maximum valid POSIX `uid`/`gid` for `fchown`; `0xffff_ffff` is the `(uid_t)-1` no-op sentinel. */
export const MAX_POSIX_OWNER_ID = 0xffff_fffe;
const MAX_POSIX_MODE = 0xffff_ffff;

/** Exclusive create flags for staging files: refuses existing files and symbolic links. */
export function stagingOpenFlags(): number {
  return (
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0)
  );
}

function assertOwnerId(field: 'uid' | 'gid', value: unknown): number {
  const name = `writeFileAtomic option "owner.${field}"`;
  if (typeof value !== 'number') {
    throw new TypeError(
      `${name} must be a non-negative safe integer, received ${String(value)}`,
    );
  }
  assertNonNegativeSafeInteger(name, value, TypeError, { absent: 'refused' });
  if (value > MAX_POSIX_OWNER_ID) {
    throw new TypeError(
      `${name} must be at most ${MAX_POSIX_OWNER_ID} (0xffff_fffe), received ${value}`,
    );
  }
  return value === 0 ? 0 : value;
}

/** Validate `options.mode` eagerly before opening any staging file or narrowing bits. */
export function assertWriteMode(mode: unknown, defaultMode: number): number {
  if (mode === undefined) return defaultMode;
  const name = 'writeFileAtomic option "mode"';
  if (typeof mode !== 'number') {
    throw new TypeError(
      `${name} must be a non-negative safe integer, received ${String(mode)}`,
    );
  }
  assertNonNegativeSafeInteger(name, mode, TypeError, { absent: 'refused' });
  if (mode > MAX_POSIX_MODE) {
    throw new TypeError(
      `${name} must be a 32-bit unsigned integer (0..${MAX_POSIX_MODE}), received ${mode}`,
    );
  }
  return mode === 0 ? 0 : mode;
}

/**
 * Validate and snapshot the ownership policy once up front. Option types and combinations throw
 * `TypeError` before the Windows platform refusal so malformed inputs fail uniformly everywhere.
 */
export function resolveAtomicOwnerPolicy(
  options: { readonly replace?: boolean; readonly owner?: unknown },
  platform: string = process.platform,
): AtomicOwnerPolicy {
  const rawOwner = options.owner;
  let policy: AtomicOwnerPolicy;
  if (rawOwner === undefined) {
    policy = { kind: 'none' };
  } else if (rawOwner === 'preserve') {
    if (options.replace === false) {
      throw new TypeError(
        'writeFileAtomic option "owner: \'preserve\'" cannot be combined with "replace: false"',
      );
    }
    policy = { kind: 'preserve' };
  } else {
    if (!isRecord(rawOwner)) {
      throw new TypeError(
        'writeFileAtomic option "owner" must be "preserve" or { uid, gid }',
      );
    }
    const rawUid = Object.hasOwn(rawOwner, 'uid') ? rawOwner.uid : undefined;
    const rawGid = Object.hasOwn(rawOwner, 'gid') ? rawOwner.gid : undefined;
    const uid = assertOwnerId('uid', rawUid);
    const gid = assertOwnerId('gid', rawGid);
    policy = { kind: 'explicit', owner: { uid, gid } };
  }
  if (policy.kind !== 'none' && platform === 'win32') {
    throw new Error('File ownership options are unsupported on Windows');
  }
  return policy;
}

/**
 * When ownership will be adjusted before publication, strip group/other bits at `open` time so
 * the staging file is never readable by the process's prior group before `fchown` and `fchmod`.
 */
export function initialCreateMode(mode: number, policy: AtomicOwnerPolicy): number {
  return policy.kind === 'none' ? mode : mode & 0o700;
}

/** Resolve the target `(uid, gid)` asynchronously; missing or non-regular targets yield `undefined`. */
export async function resolveDesiredOwner(
  target: string,
  policy: AtomicOwnerPolicy,
  lstatTarget: (path: string) => Promise<TargetLstatView>,
): Promise<WriteFileAtomicOwner | undefined> {
  if (policy.kind === 'none') return undefined;
  if (policy.kind === 'explicit') return policy.owner;
  let info: TargetLstatView;
  try {
    info = await lstatTarget(target);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile()) return undefined;
  return { uid: info.uid, gid: info.gid };
}

/** Synchronous counterpart of {@link resolveDesiredOwner}. */
export function resolveDesiredOwnerSync(
  target: string,
  policy: AtomicOwnerPolicy,
  lstatTarget: (path: string) => TargetLstatView,
): WriteFileAtomicOwner | undefined {
  if (policy.kind === 'none') return undefined;
  if (policy.kind === 'explicit') return policy.owner;
  let info: TargetLstatView;
  try {
    info = lstatTarget(target);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile()) return undefined;
  return { uid: info.uid, gid: info.gid };
}

function assertChangeableOwnerId(
  field: 'uid' | 'gid',
  desired: number,
  current: number,
): void {
  if (desired === current) return;
  if (!Number.isInteger(desired) || desired < 0 || desired > MAX_POSIX_OWNER_ID) {
    throw new RangeError(
      `Cannot apply file owner ${field} ${String(desired)}: POSIX fchown requires 0..${MAX_POSIX_OWNER_ID}`,
    );
  }
}

function needsOwnerChange(
  current: DescriptorOwnerView,
  desired: WriteFileAtomicOwner,
): boolean {
  if (current.uid === desired.uid && current.gid === desired.gid) return false;
  assertChangeableOwnerId('uid', desired.uid, current.uid);
  assertChangeableOwnerId('gid', desired.gid, current.gid);
  return true;
}

/**
 * Apply `desired` to an open staged descriptor after inspecting its real `fstat(fd)`. Skips
 * `fchown` when the inode already matches, and refuses unchangeable sentinel IDs instead of
 * letting POSIX `fchown` silently ignore `(uid_t)-1`.
 */
export async function applyAtomicFileOwner(
  file: {
    stat(): Promise<DescriptorOwnerView>;
    chown(uid: number, gid: number): Promise<void>;
  },
  desired: WriteFileAtomicOwner | undefined,
): Promise<void> {
  if (desired === undefined) return;
  if (!needsOwnerChange(await file.stat(), desired)) return;
  await file.chown(desired.uid, desired.gid);
}

/** Synchronous counterpart of {@link applyAtomicFileOwner}. */
export function applyAtomicFileOwnerSync(
  file: { stat(): DescriptorOwnerView; chown(uid: number, gid: number): void },
  desired: WriteFileAtomicOwner | undefined,
): void {
  if (desired === undefined) return;
  if (!needsOwnerChange(file.stat(), desired)) return;
  file.chown(desired.uid, desired.gid);
}

/** Normalized write options resolved once up front for both async and sync atomic writes. */
export interface ResolvedAtomicWriteOptions {
  readonly mode: number;
  readonly replace: boolean;
  readonly idempotent: boolean;
  readonly durability: 'none' | 'file' | 'directory';
  readonly ownerPolicy: AtomicOwnerPolicy;
}

/** Validate and snapshot every atomic-write option once up front before touching the filesystem. */
export function resolveAtomicWriteOptions(
  options: {
    readonly mode?: unknown;
    readonly replace?: boolean;
    readonly idempotent?: boolean;
    readonly durability?: 'none' | 'file' | 'directory';
    readonly owner?: unknown;
  },
  defaultMode: number,
  platform: string = process.platform,
): ResolvedAtomicWriteOptions {
  const replace = options.replace ?? true;
  const idempotent = options.idempotent ?? false;
  const durability = options.durability ?? 'file';
  if (idempotent && replace) {
    throw new TypeError(
      'writeFileAtomic option "idempotent: true" requires "replace: false"',
    );
  }
  const mode = assertWriteMode(options.mode, defaultMode);
  const ownerPolicy = resolveAtomicOwnerPolicy(
    { replace, owner: options.owner },
    platform,
  );
  return { mode, replace, idempotent, durability, ownerPolicy };
}

/** Check whether an existing target's `(uid, gid)` satisfies an explicit `owner` for `idempotent: true`. */
export function ownerMatches(
  actualUid: number | undefined,
  actualGid: number | undefined,
  policy: AtomicOwnerPolicy,
): boolean {
  if (policy.kind !== 'explicit') return true;
  return actualUid === policy.owner.uid && actualGid === policy.owner.gid;
}
