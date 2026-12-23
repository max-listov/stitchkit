/**
 * Bounded `zstd --patch-from` binary delta encoding and decoding over `runNativeCommand`.
 *
 * Never passes `--force` / `-f` to `zstd`, streams stdout directly into an exclusively created
 * (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`) output file while computing SHA-256 in a single
 * pass, and aborts the child process immediately when output exceeds the size budget.
 */

import { createHash } from 'node:crypto';
import { type FileHandle, lstat, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { parseJsonBytes, readRegularFile } from '../../files/regular-file';
import { writeAllBytes } from '../../internal/atomic-file';
import { stagingOpenFlags } from '../../internal/atomic-file-owner';
import { isAtomicStagingName } from '../../internal/atomic-staging';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { runNativeCommand } from '../../process/command';
import { NativeCommandError } from '../../process/contract';

export const ZSTD_DELTA_FORMAT = 'zstd-patch-v1';
export const ZSTD_DELTA_CONTENT_TYPE = 'application/vnd.stitchkit.zstd-delta';
export const ZSTD_DELTA_HEADER_FORMAT = 'x-stitchkit-delta-format';
export const ZSTD_DELTA_HEADER_SHA256 = 'x-stitchkit-delta-sha256';
export const ZSTD_DELTA_HEADER_WINDOW_LOG = 'x-stitchkit-delta-window-log';
export const ZSTD_DELTA_HEADER_BASE_SHA256 = 'x-stitchkit-delta-base-sha256';
export const ZSTD_DELTA_HEADER_TARGET_SHA256 = 'x-stitchkit-delta-target-sha256';

export const ZSTD_MIN_WINDOW_LOG = 20;
export const ZSTD_MAX_WINDOW_LOG = 30;
export const ZSTD_MAX_PATCH_BYTES = 2 ** 30 - 1;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly refuses control chars in executable names
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const DELTA_META_FILE = /^([0-9a-f]{64}-[0-9a-f]{64}-w\d+)\.json$/;
const DELTA_DATA_FILE = /^([0-9a-f]{64}-[0-9a-f]{64}-w\d+)\.zst$/;
const DELTA_META_MAX_BYTES = 16 * 1024;
const OUTPUT_BUDGET_SLACK_BYTES = 64 * 1024;
const STDERR_CAPTURE_LIMIT = 4 * 1024;

export function validateZstdPath(value: unknown, fieldName: string): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new TypeError(
      `${fieldName} must be a non-empty executable name or path without control characters`,
    );
  }
  return value;
}

export const DeltaCacheMetaSchema = z.strictObject({
  format: z.literal(ZSTD_DELTA_FORMAT),
  baseSha256: z.string().regex(SHA256_HEX),
  targetSha256: z.string().regex(SHA256_HEX),
  windowLog: z.number().int().min(ZSTD_MIN_WINDOW_LOG).max(ZSTD_MAX_WINDOW_LOG),
  deltaSha256: z.string().regex(SHA256_HEX),
  deltaSize: z.number().int().positive(),
});
export type DeltaCacheMeta = z.infer<typeof DeltaCacheMetaSchema>;

export function deltaResponseHeaders(meta: DeltaCacheMeta): Record<string, string> {
  return {
    'Content-Type': ZSTD_DELTA_CONTENT_TYPE,
    'Cache-Control': 'public, max-age=31536000, immutable',
    [ZSTD_DELTA_HEADER_FORMAT]: meta.format,
    [ZSTD_DELTA_HEADER_SHA256]: meta.deltaSha256,
    [ZSTD_DELTA_HEADER_WINDOW_LOG]: String(meta.windowLog),
    [ZSTD_DELTA_HEADER_BASE_SHA256]: meta.baseSha256,
    [ZSTD_DELTA_HEADER_TARGET_SHA256]: meta.targetSha256,
  };
}

export async function readCachedDeltaMeta(
  metaPath: string,
  expected: {
    readonly baseSha256: string;
    readonly targetSha256: string;
    readonly windowLog: number;
    readonly maxDeltaBytes: number;
  },
): Promise<DeltaCacheMeta | undefined> {
  try {
    const raw = await readRegularFile(metaPath, {
      limit: DELTA_META_MAX_BYTES,
      noFollow: true,
    });
    const parsed = DeltaCacheMetaSchema.safeParse(parseJsonBytes(raw));
    if (!parsed.success) return undefined;
    const meta = parsed.data;
    return meta.baseSha256 === expected.baseSha256 &&
      meta.targetSha256 === expected.targetSha256 &&
      meta.windowLog === expected.windowLog &&
      meta.deltaSize < expected.maxDeltaBytes
      ? meta
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remove orphaned `.zst` files lacking metadata and evict oldest completed deltas by `mtimeMs`
 * down to `maxCachedDeltas`, never touching stems in `protectedStems`. Returns whether entries
 * remain above `maxCachedDeltas` solely because of `protectedStems`.
 */
export async function evictOldCachedDeltas(
  cacheDir: string,
  maxCachedDeltas: number,
  protectedStems: ReadonlySet<string>,
): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(cacheDir);
  } catch {
    return false;
  }
  const stems: Array<{ readonly stem: string; readonly mtimeMs: number }> = [];
  const metaStems = new Set<string>();
  const dataStems: string[] = [];
  for (const name of entries) {
    if (name.startsWith('.work-') || isAtomicStagingName(name)) continue;
    const metaMatch = DELTA_META_FILE.exec(name);
    if (metaMatch?.[1]) {
      metaStems.add(metaMatch[1]);
      try {
        const info = await lstat(join(cacheDir, name));
        if (info.isFile()) stems.push({ stem: metaMatch[1], mtimeMs: info.mtimeMs });
      } catch {
        // Entry vanished concurrently.
      }
      continue;
    }
    const dataMatch = DELTA_DATA_FILE.exec(name);
    if (dataMatch?.[1]) dataStems.push(dataMatch[1]);
  }
  for (const stem of dataStems) {
    if (metaStems.has(stem) || protectedStems.has(stem)) continue;
    await unlink(join(cacheDir, `${stem}.zst`)).catch(() => undefined);
  }
  if (stems.length <= maxCachedDeltas) return false;
  stems.sort((left, right) => left.mtimeMs - right.mtimeMs);
  let remaining = stems.length;
  for (const entry of stems) {
    if (remaining <= maxCachedDeltas) break;
    if (protectedStems.has(entry.stem)) continue;
    await unlink(join(cacheDir, `${entry.stem}.json`)).catch(() => undefined);
    await unlink(join(cacheDir, `${entry.stem}.zst`)).catch(() => undefined);
    remaining -= 1;
  }
  return remaining > maxCachedDeltas;
}

export type ZstdDeltaErrorCode =
  | 'ZSTD_UNAVAILABLE'
  | 'ZSTD_RATIO_EXCEEDED'
  | 'ZSTD_LIMIT'
  | 'ZSTD_TIMEOUT'
  | 'ZSTD_INVALID_BASE'
  | 'ZSTD_FAILED';

export class ZstdDeltaError extends Error {
  constructor(
    readonly code: ZstdDeltaErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ZstdDeltaError';
  }
}

/**
 * Compute the `zstd --long=<w>` window log required to cover both `oldSize` and `newSize`.
 * Refuses non-positive sizes or sizes `>= 2 ** 30` (1 GiB ceiling).
 */
export function zstdWindowLog(oldSize: number, newSize: number): number {
  assertPositiveSafeInteger('oldSize', oldSize, RangeError, { absent: 'refused' });
  assertPositiveSafeInteger('newSize', newSize, RangeError, { absent: 'refused' });
  const largest = Math.max(oldSize, newSize);
  if (largest >= 2 ** 30) {
    throw new RangeError(
      `zstd patch input size ${largest} must be below ${2 ** 30} bytes`,
    );
  }
  return Math.min(
    ZSTD_MAX_WINDOW_LOG,
    Math.max(ZSTD_MIN_WINDOW_LOG, Math.ceil(Math.log2(largest + 1))),
  );
}

function assertWindowLog(windowLog: number): void {
  if (
    !Number.isInteger(windowLog) ||
    windowLog < ZSTD_MIN_WINDOW_LOG ||
    windowLog > ZSTD_MAX_WINDOW_LOG
  ) {
    throw new RangeError(
      `zstd windowLog must be an integer in [${ZSTD_MIN_WINDOW_LOG}, ${ZSTD_MAX_WINDOW_LOG}], received ${windowLog}`,
    );
  }
}

async function assertRegularNonSymlink(filePath: string, label: string): Promise<void> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(filePath);
  } catch (error) {
    throw new ZstdDeltaError('ZSTD_INVALID_BASE', `${label} could not be inspected`, {
      cause: error,
    });
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ZstdDeltaError(
      'ZSTD_INVALID_BASE',
      `${label} must be a regular non-symlink file`,
    );
  }
}

function zstdEnv(): Record<string, string> {
  return process.env.PATH ? { PATH: process.env.PATH } : {};
}

interface StreamZstdRunOptions {
  readonly executable: string;
  readonly args: readonly string[];
  readonly outputPath: string;
  readonly finalMode: number;
  readonly stdoutCapBytes: number;
  readonly capExclusive: boolean;
  readonly capErrorCode: 'ZSTD_RATIO_EXCEEDED' | 'ZSTD_LIMIT';
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

async function runZstdStreamingToFile(
  options: StreamZstdRunOptions,
): Promise<{ readonly bytes: number; readonly sha256: string }> {
  const outHandle: FileHandle = await open(options.outputPath, stagingOpenFlags(), 0o600);
  const hash = createHash('sha256');
  const stderrChunks: Uint8Array[] = [];
  let stderrBytes = 0;
  let stdoutWritten = 0;
  let closed = false;
  let writeChain = Promise.resolve();
  let published = false;

  try {
    const result = await runNativeCommand({
      executable: options.executable,
      args: [...options.args],
      envPolicy: 'declared-only',
      env: zstdEnv(),
      timeoutMs: options.timeoutMs,
      ...(options.signal !== undefined && { signal: options.signal }),
      capture: false,
      maxOutputBytes: Math.min(
        Number.MAX_SAFE_INTEGER,
        options.stdoutCapBytes + OUTPUT_BUDGET_SLACK_BYTES,
      ),
      onOutput: async (chunk, channel) => {
        if (channel === 'stderr') {
          if (stderrBytes < STDERR_CAPTURE_LIMIT) {
            const take = Math.min(chunk.byteLength, STDERR_CAPTURE_LIMIT - stderrBytes);
            stderrChunks.push(new Uint8Array(chunk.subarray(0, take)));
            stderrBytes += take;
          }
          return;
        }
        const nextTotal = stdoutWritten + chunk.byteLength;
        const exceeded = options.capExclusive
          ? nextTotal >= options.stdoutCapBytes
          : nextTotal > options.stdoutCapBytes;
        if (exceeded) {
          throw new ZstdDeltaError(
            options.capErrorCode,
            `zstd output reached ${nextTotal} bytes (limit ${options.stdoutCapBytes})`,
          );
        }
        stdoutWritten = nextTotal;
        hash.update(chunk);
        const copy = new Uint8Array(chunk);
        const step = writeChain.then(async () => {
          if (closed) return;
          await writeAllBytes(outHandle, copy);
        });
        writeChain = step.catch(() => undefined);
        await step;
      },
    });
    await writeChain;
    if (result.exitCode !== 0 || result.signal !== null) {
      const detail = Buffer.concat(stderrChunks).toString('utf8').trim();
      const suffix = detail.length > 0 ? `: ${detail}` : '';
      throw new ZstdDeltaError(
        'ZSTD_FAILED',
        `zstd exited with code ${String(result.exitCode)} signal ${String(result.signal)}${suffix}`,
      );
    }
    if (stdoutWritten === 0) {
      throw new ZstdDeltaError('ZSTD_FAILED', 'zstd produced empty output');
    }
    await outHandle.chmod(options.finalMode);
    await outHandle.sync();
    closed = true;
    await outHandle.close();
    published = true;
    return { bytes: stdoutWritten, sha256: hash.digest('hex') };
  } catch (error) {
    closed = true;
    await writeChain;
    await outHandle.close().catch(() => undefined);
    if (!published) await unlink(options.outputPath).catch(() => undefined);
    if (error instanceof ZstdDeltaError) throw error;
    if (error instanceof NativeCommandError) {
      if (error.code === 'COMMAND_UNAVAILABLE') {
        throw new ZstdDeltaError('ZSTD_UNAVAILABLE', 'zstd executable is unavailable', {
          cause: error,
        });
      }
      if (error.code === 'COMMAND_LIMIT' && error.reason === 'deadline') {
        throw new ZstdDeltaError('ZSTD_TIMEOUT', 'zstd command exceeded timeout', {
          cause: error,
        });
      }
      if (error.code === 'COMMAND_LIMIT' && error.reason === 'output-budget') {
        throw new ZstdDeltaError(options.capErrorCode, 'zstd output budget exceeded', {
          cause: error,
        });
      }
    }
    throw new ZstdDeltaError('ZSTD_FAILED', 'zstd execution failed', { cause: error });
  }
}

export interface EncodeZstdDeltaOptions {
  readonly baseRawPath: string;
  readonly targetRawPath: string;
  readonly outputPath: string;
  readonly windowLog: number;
  readonly maxDeltaBytes: number;
  readonly timeoutMs: number;
  readonly zstdPath?: string;
  readonly signal?: AbortSignal;
}

export interface EncodedZstdDelta {
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Encode a binary delta from `baseRawPath` to `targetRawPath` into `outputPath` (`0o600`).
 * Aborts immediately when the delta reaches or exceeds `maxDeltaBytes`.
 */
export async function encodeZstdDelta(
  options: EncodeZstdDeltaOptions,
): Promise<EncodedZstdDelta> {
  assertWindowLog(options.windowLog);
  try {
    assertPositiveSafeInteger('delta size ceiling', options.maxDeltaBytes);
  } catch {
    throw new ZstdDeltaError('ZSTD_RATIO_EXCEEDED', 'delta size ceiling is not positive');
  }
  await assertRegularNonSymlink(options.baseRawPath, 'Delta base raw file');
  await assertRegularNonSymlink(options.targetRawPath, 'Delta target raw file');
  return runZstdStreamingToFile({
    executable: options.zstdPath ?? 'zstd',
    args: [
      '-6',
      '-T1',
      '--stdout',
      '--no-progress',
      '--check',
      `--long=${options.windowLog}`,
      `--patch-from=${options.baseRawPath}`,
      '--',
      options.targetRawPath,
    ],
    outputPath: options.outputPath,
    finalMode: 0o600,
    stdoutCapBytes: options.maxDeltaBytes,
    capExclusive: true,
    capErrorCode: 'ZSTD_RATIO_EXCEEDED',
    timeoutMs: options.timeoutMs,
    ...(options.signal !== undefined && { signal: options.signal }),
  });
}

export interface ApplyZstdDeltaOptions {
  readonly basePath: string;
  readonly deltaFilePath: string;
  readonly stagedTargetPath: string;
  readonly windowLog: number;
  readonly expectedSize: number;
  readonly expectedSha256: string;
  readonly timeoutMs: number;
  readonly zstdPath?: string;
  readonly signal?: AbortSignal;
}

export interface AppliedZstdDelta {
  readonly stagedPath: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Apply a verified `zstd --patch-from` delta against regular non-symlink `basePath`, writing
 * directly to `stagedTargetPath` (`0o755`) and enforcing exact `expectedSize` and `expectedSha256`.
 */
export async function applyZstdDelta(
  options: ApplyZstdDeltaOptions,
): Promise<AppliedZstdDelta> {
  assertWindowLog(options.windowLog);
  assertPositiveSafeInteger('expectedSize', options.expectedSize, RangeError, {
    absent: 'refused',
  });
  if (options.expectedSize > ZSTD_MAX_PATCH_BYTES) {
    throw new RangeError(`expectedSize ${options.expectedSize} exceeds zstd patch limit`);
  }
  await assertRegularNonSymlink(options.basePath, 'Delta base path');
  await assertRegularNonSymlink(options.deltaFilePath, 'Delta patch file');

  const decoded = await runZstdStreamingToFile({
    executable: options.zstdPath ?? 'zstd',
    args: [
      '-d',
      '--stdout',
      '--no-progress',
      '--check',
      `--long=${options.windowLog}`,
      `--patch-from=${options.basePath}`,
      '--',
      options.deltaFilePath,
    ],
    outputPath: options.stagedTargetPath,
    finalMode: 0o755,
    stdoutCapBytes: options.expectedSize,
    capExclusive: false,
    capErrorCode: 'ZSTD_LIMIT',
    timeoutMs: options.timeoutMs,
    ...(options.signal !== undefined && { signal: options.signal }),
  });
  if (
    decoded.bytes !== options.expectedSize ||
    decoded.sha256 !== options.expectedSha256
  ) {
    await unlink(options.stagedTargetPath).catch(() => undefined);
    throw new ZstdDeltaError(
      'ZSTD_FAILED',
      `Patched binary mismatch: got ${decoded.bytes} bytes (${decoded.sha256}), expected ${options.expectedSize} bytes (${options.expectedSha256})`,
    );
  }
  return {
    stagedPath: options.stagedTargetPath,
    bytes: decoded.bytes,
    sha256: decoded.sha256,
  };
}
