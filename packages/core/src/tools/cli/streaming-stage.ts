/**
 * Streaming on-disk staging, verification, backup, synchronous rollback, and
 * descriptor-backed HTTP streaming for CLI distribution and self-updates.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { copyFile, type FileHandle, open, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { abortReason } from '../../internal/abort-race';
import { writeAllBytes } from '../../internal/atomic-file';
import { stagingOpenFlags } from '../../internal/atomic-file-owner';
import {
  publishAtomicFile,
  publishAtomicFileSync,
} from '../../internal/atomic-publication';
import { stagingPath } from '../../internal/atomic-staging';
import { openRegularFile } from '../../internal/bounded-file-read';
import { closeAfter } from '../../internal/close-after';
import { errnoOf } from '../../internal/errno';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import type { CliBuildAsset } from './manifest';

export const STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 30_000;

export interface StagedCliBinary {
  readonly stagedPath: string;
  readonly bytes: number;
  readonly sha256: string;
}

function writeAllSync(fd: number, chunk: Uint8Array): void {
  for (let offset = 0; offset < chunk.byteLength; ) {
    const written = writeSync(fd, chunk, offset, chunk.byteLength - offset);
    if (written === 0) throw new Error('zero-byte atomic-file write');
    offset += written;
  }
}

const asError = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value));

function ignoreSync(fn: () => void): void {
  try {
    fn();
  } catch {
    // Primary error takes precedence.
  }
}

async function openStagingPair(
  sourceHandle: FileHandle,
  targetPath: string,
): Promise<{ readonly stagedPath: string; readonly outHandle: FileHandle }> {
  const stagedPath = stagingPath(targetPath);
  try {
    return { stagedPath, outHandle: await open(stagedPath, stagingOpenFlags(), 0o600) };
  } catch (error) {
    await sourceHandle.close().catch(() => undefined);
    throw error;
  }
}

async function* readHandleChunks(
  handle: FileHandle,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  for (;;) {
    signal?.throwIfAborted();
    const buffer = new Uint8Array(STREAM_CHUNK_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength);
    if (bytesRead === 0) return;
    yield bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead);
  }
}

async function streamHandleWithHash(
  sourceHandle: FileHandle,
  hash: ReturnType<typeof createHash>,
  options: {
    readonly outHandle?: FileHandle;
    readonly maxBytes?: number;
    readonly onExceed?: (nextBytes: number) => Error;
    readonly signal?: AbortSignal;
  } = {},
): Promise<number> {
  const buffer = new Uint8Array(STREAM_CHUNK_BYTES);
  let total = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.byteLength);
    if (bytesRead === 0) break;
    if (options.maxBytes !== undefined && total + bytesRead > options.maxBytes) {
      throw (
        options.onExceed?.(total + bytesRead) ??
        new RangeError(`file exceeds ${options.maxBytes} bytes`)
      );
    }
    const slice =
      bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead);
    hash.update(slice);
    if (options.outHandle) await writeAllBytes(options.outHandle, slice);
    total += bytesRead;
  }
  return total;
}

async function gunzipBounded(
  sourceHandle: FileHandle,
  outHandle: FileHandle,
  expectedSize: number,
  hash: ReturnType<typeof createHash>,
  signal?: AbortSignal,
): Promise<number> {
  let written = 0;
  const sink = new Writable({
    highWaterMark: STREAM_CHUNK_BYTES,
    write(chunk: unknown, _encoding, callback) {
      if (signal?.aborted) {
        callback(asError(abortReason(signal)));
        return;
      }
      if (!(chunk instanceof Uint8Array)) {
        callback(new TypeError('CLI asset stream must contain Uint8Array chunks'));
        return;
      }
      if (written + chunk.byteLength > expectedSize) {
        callback(new RangeError(`CLI asset exceeds ${expectedSize} bytes`));
        return;
      }
      hash.update(chunk);
      written += chunk.byteLength;
      writeAllBytes(outHandle, chunk).then(
        () => callback(),
        (error) => callback(asError(error)),
      );
    },
  });
  await pipeline(
    Readable.from(readHandleChunks(sourceHandle, signal), { objectMode: false }),
    createGunzip({ chunkSize: STREAM_CHUNK_BYTES }),
    sink,
  );
  return written;
}

/**
 * Stream an on-disk asset (gzip or raw) directly into a staging file beside `targetPath`,
 * enforcing `maxBytes` and `asset.size` on every chunk and checking `sha256` in one pass.
 */
export async function decodeCliAssetFile(
  sourcePath: string,
  targetPath: string,
  asset: Pick<CliBuildAsset, 'compression' | 'size' | 'sha256'>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<StagedCliBinary> {
  assertPositiveSafeInteger('CLI asset byte cap', maxBytes, RangeError, {
    absent: 'refused',
  });
  assertPositiveSafeInteger('CLI asset size', asset.size, RangeError, {
    absent: 'refused',
  });
  if (asset.size > maxBytes) {
    throw new RangeError(`CLI asset declared size exceeds ${maxBytes} bytes`);
  }
  signal?.throwIfAborted();
  const { handle: sourceHandle, before } = await openRegularFile(sourcePath, {
    rejectSymlinks: true,
  });
  if (asset.compression === 'none' && before.size !== asset.size) {
    await sourceHandle.close().catch(() => undefined);
    throw new Error(`CLI asset is ${before.size} bytes, manifest says ${asset.size}`);
  }
  const { stagedPath, outHandle } = await openStagingPair(sourceHandle, targetPath);
  try {
    return await closeAfter(sourceHandle, () =>
      closeAfter(outHandle, async () => {
        const hash = createHash('sha256');
        const written =
          asset.compression === 'gzip'
            ? await gunzipBounded(sourceHandle, outHandle, asset.size, hash, signal)
            : await streamHandleWithHash(sourceHandle, hash, {
                outHandle,
                maxBytes: asset.size,
                onExceed: (next) =>
                  new Error(`CLI asset is ${next} bytes, manifest says ${asset.size}`),
                ...(signal !== undefined && { signal }),
              });
        if (written !== asset.size) {
          throw new Error(`CLI asset is ${written} bytes, manifest says ${asset.size}`);
        }
        const sha256 = hash.digest('hex');
        if (sha256 !== asset.sha256) {
          throw new Error(
            'CLI asset digest does not match the manifest (checksum mismatch) — refusing to install it',
          );
        }
        await outHandle.chmod(0o755);
        await outHandle.sync();
        return { stagedPath, bytes: written, sha256 };
      }),
    );
  } catch (error) {
    await unlink(stagedPath).catch(() => undefined);
    throw error;
  }
}

/** Stream-hash a regular file in 64 KiB chunks without buffering it in memory. */
export async function hashFileStreaming(
  filePath: string,
  options: {
    readonly rejectSymlinks?: boolean;
    readonly maxBytes?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const { handle, before } = await openRegularFile(filePath, {
    rejectSymlinks: options.rejectSymlinks ?? true,
  });
  return closeAfter(handle, async () => {
    if (options.maxBytes !== undefined && before.size > options.maxBytes) {
      throw new RangeError(`file exceeds ${options.maxBytes} bytes`);
    }
    const hash = createHash('sha256');
    const bytes = await streamHandleWithHash(handle, hash, {
      ...(options.maxBytes !== undefined && { maxBytes: options.maxBytes }),
      ...(options.signal !== undefined && { signal: options.signal }),
    });
    return { sha256: hash.digest('hex'), bytes };
  });
}

/**
 * Copy the verified staged file to an isolated executable candidate beside `target`, run
 * `verify` within its deadline, and remove the candidate on every outcome.
 */
export async function verifyStagedCandidate(
  target: string,
  stagedPath: string,
  verify: (candidatePath: string, signal: AbortSignal) => void | Promise<void>,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
): Promise<void> {
  const candidate = join(
    dirname(target),
    `.${basename(target)}.candidate-${randomBytes(8).toString('hex')}${extname(target)}`,
  );
  await copyFile(stagedPath, candidate, constants.COPYFILE_EXCL);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // O_RDONLY | O_NOFOLLOW + fchmod(0o755) + close: defeats umask and avoids Linux ETXTBSY.
    const handle = await open(
      candidate,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    await closeAfter(handle, () => handle.chmod(0o755));

    const controller = new AbortController();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`verification did not finish within ${timeoutMs} ms`);
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });
    await Promise.race([
      Promise.resolve().then(() => verify(candidate, controller.signal)),
      deadline,
    ]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`[stitchkit] update: the new build failed verification — ${reason}`, {
      cause: error,
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await unlink(candidate).catch(() => undefined);
  }
}

/** Stream-copy the current binary into `backupPath` atomically, preserving its mode and digest. */
export async function keepReplacedBinary(
  target: string,
  backupPath: string,
): Promise<{ readonly path: string; readonly sha256: string } | undefined> {
  let srcHandle: FileHandle;
  try {
    ({ handle: srcHandle } = await openRegularFile(target, { rejectSymlinks: false }));
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
  const { stagedPath: stagedBackup, outHandle } = await openStagingPair(
    srcHandle,
    backupPath,
  );
  try {
    const sha256 = await closeAfter(srcHandle, () =>
      closeAfter(outHandle, async () => {
        const mode = (await srcHandle.stat()).mode & 0o777;
        const hash = createHash('sha256');
        await streamHandleWithHash(srcHandle, hash, { outHandle });
        await outHandle.chmod(mode);
        await outHandle.sync();
        return hash.digest('hex');
      }),
    );
    await publishAtomicFile(stagedBackup, backupPath, {
      replace: true,
      durability: 'file',
    });
    return { path: backupPath, sha256 };
  } catch (error) {
    await unlink(stagedBackup).catch(() => undefined);
    throw error;
  }
}

/** Atomically rename a prepared staged executable onto `targetPath`. */
export async function publishStagedBinary(
  stagedPath: string,
  targetPath: string,
): Promise<void> {
  await publishAtomicFile(stagedPath, targetPath, { replace: true, durability: 'file' });
}

/** Synchronously stream `backupPath` in 64 KiB chunks into staging, verify digest, and rename. */
export function restoreBackupStreamingSync(
  backupPath: string,
  targetPath: string,
  expectedSha256: string,
): { readonly path: string; readonly bytes: number; readonly sha256: string } {
  let srcFd: number;
  try {
    srcFd = openSync(backupPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') {
      throw new Error(`[stitchkit] rollback: no backup at ${backupPath}`, {
        cause: error,
      });
    }
    throw error;
  }
  let dstFd = -1;
  let staged: string | undefined;
  let published = false;
  try {
    const srcStat = fstatSync(srcFd);
    if (!srcStat.isFile()) {
      throw new Error(
        `[stitchkit] rollback: backup at ${backupPath} is not a regular file`,
      );
    }
    const candidateStaged = stagingPath(targetPath);
    dstFd = openSync(candidateStaged, stagingOpenFlags(), 0o600);
    staged = candidateStaged;
    const hash = createHash('sha256');
    const buffer = new Uint8Array(STREAM_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const bytesRead = readSync(srcFd, buffer, 0, buffer.byteLength, null);
      if (bytesRead === 0) break;
      const slice =
        bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead);
      hash.update(slice);
      writeAllSync(dstFd, slice);
      total += bytesRead;
    }
    const sha256 = hash.digest('hex');
    if (sha256 !== expectedSha256) {
      throw new Error(
        `[stitchkit] rollback: backup digest ${sha256} does not match the expected ${expectedSha256} — refusing to restore it`,
      );
    }
    fchmodSync(dstFd, srcStat.mode & 0o777);
    fsyncSync(dstFd);
    closeSync(dstFd);
    dstFd = -1;
    closeSync(srcFd);
    srcFd = -1;
    publishAtomicFileSync(staged, targetPath, { replace: true, durability: 'file' });
    published = true;
    return { path: targetPath, bytes: total, sha256 };
  } finally {
    if (dstFd >= 0) ignoreSync(() => closeSync(dstFd));
    if (srcFd >= 0) ignoreSync(() => closeSync(srcFd));
    if (!published && staged !== undefined) {
      const stale = staged;
      ignoreSync(() => unlinkSync(stale));
    }
  }
}

/** Stream a regular file directly from an open descriptor (`O_NOFOLLOW`) as a Web `Response`. */
export async function streamDescriptorFile(
  filePath: string,
  headers: Readonly<Record<string, string>>,
  options: { readonly expectedSize?: number } = {},
): Promise<Response> {
  const { handle, before } = await openRegularFile(filePath, { rejectSymlinks: true });
  if (options.expectedSize !== undefined && before.size !== options.expectedSize) {
    await handle.close().catch(() => undefined);
    throw new Error(
      `CLI file size ${before.size} does not match expected ${options.expectedSize}`,
    );
  }
  const responseHeaders = { ...headers, 'Content-Length': String(before.size) };
  if (before.size === 0) {
    await handle.close();
    return new Response(null, { status: 200, headers: responseHeaders });
  }
  let closed = false;
  let cancelled = false;
  let bytesSent = 0;
  let closePromise: Promise<void> | undefined;
  const closeOnce = () => {
    closed = true;
    closePromise ??= handle.close().catch(() => undefined);
    return closePromise;
  };
  const end = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    err?: unknown,
  ) => {
    await closeOnce();
    if (cancelled) return;
    if (err !== undefined) controller.error(err);
    else controller.close();
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled || closed) return;
      const remaining = before.size - bytesSent;
      if (remaining <= 0) return end(controller);
      const chunk = new Uint8Array(Math.min(STREAM_CHUNK_BYTES, remaining));
      let bytesRead: number;
      try {
        ({ bytesRead } = await handle.read(chunk, 0, chunk.byteLength));
      } catch (error) {
        return end(controller, error);
      }
      if (cancelled || closed) return;
      if (bytesRead === 0)
        return end(controller, new Error('CLI asset truncated while streaming'));
      bytesSent += bytesRead;
      controller.enqueue(
        bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead),
      );
      if (bytesSent >= before.size) await end(controller);
    },
    async cancel() {
      cancelled = true;
      await closeOnce();
    },
  });
  return new Response(body, { status: 200, headers: responseHeaders });
}
