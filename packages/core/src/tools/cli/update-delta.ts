/**
 * Client-side opt-in `zstd --patch-from` delta fetch and patch application for `applyCliUpdate`.
 *
 * Resolves the existing binary through `realpath`, streams its SHA-256, fetches the delta with
 * SSRF protection (`SafeFetchError` security refusals are never swallowed), enforces window-log, shared
 * timeout, and digest bounds before invoking `zstd`, verifies the patched output against the
 * signed manifest, and falls back transparently to a full download on any delta error.
 */

import { createHash } from 'node:crypto';
import { type FileHandle, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeAllBytes } from '../../internal/atomic-file';
import { stagingOpenFlags } from '../../internal/atomic-file-owner';
import { stagingName, stagingPath } from '../../internal/atomic-staging';
import { closeAfter } from '../../internal/close-after';
import { assertTimerMs } from '../../internal/deadline';
import { isSafeFetchSecurityRefusal } from '../../internal/safe-fetch-error';
import { fetchGuarded } from '../../internal/secure-fetch';
import { isRecord } from '../../internal/typed';
import type { CliBuildAsset } from './manifest';
import { hashFileStreaming, type StagedCliBinary } from './streaming-stage';
import {
  applyZstdDelta,
  SHA256_HEX,
  validateZstdPath,
  ZSTD_DELTA_FORMAT,
  ZSTD_DELTA_HEADER_BASE_SHA256,
  ZSTD_DELTA_HEADER_FORMAT,
  ZSTD_DELTA_HEADER_SHA256,
  ZSTD_DELTA_HEADER_TARGET_SHA256,
  ZSTD_DELTA_HEADER_WINDOW_LOG,
  ZSTD_MAX_PATCH_BYTES,
  ZSTD_MIN_WINDOW_LOG,
  zstdWindowLog,
} from './zstd-delta';

const DEFAULT_DELTA_TIMEOUT_MS = 60_000;

/** Configuration for opt-in `zstd --patch-from` binary delta updates in {@link applyCliUpdate}. */
export interface CliUpdateDeltaConfig {
  /** Executable name or path for `zstd` (default `'zstd'`). */
  zstdPath?: string;
  /** Explicit delta endpoint URL overriding the default `<asset.url>/delta/<baseSha256>` path. */
  deltaUrl?: string;
  /** Timeout in milliseconds for fetching and applying the delta (default `60_000`). */
  timeoutMs?: number;
}

export interface ResolvedCliUpdateDeltaConfig {
  readonly zstdPath: string;
  readonly deltaUrl: string | undefined;
  readonly timeoutMs: number;
}

/** Validate and normalize `CliUpdateApplyConfig.delta` eagerly before any filesystem or HTTP I/O. */
export function resolveCliUpdateDeltaConfig(
  delta: boolean | CliUpdateDeltaConfig | undefined,
): ResolvedCliUpdateDeltaConfig | undefined {
  if (delta === undefined || delta === false) return undefined;
  if (delta === true) {
    return {
      zstdPath: 'zstd',
      deltaUrl: undefined,
      timeoutMs: DEFAULT_DELTA_TIMEOUT_MS,
    };
  }
  if (!isRecord(delta)) {
    throw new TypeError(
      '[stitchkit] update: delta must be a boolean or an options object',
    );
  }
  const rawTimeout = Object.hasOwn(delta, 'timeoutMs') ? delta.timeoutMs : undefined;
  if (rawTimeout !== undefined && typeof rawTimeout !== 'number') {
    throw new TypeError(
      '[stitchkit] update: delta.timeoutMs must be a number of milliseconds',
    );
  }
  assertTimerMs('[stitchkit] update: delta.timeoutMs', rawTimeout);

  const rawZstdPath = Object.hasOwn(delta, 'zstdPath') ? delta.zstdPath : undefined;
  const zstdPath =
    rawZstdPath !== undefined
      ? validateZstdPath(rawZstdPath, '[stitchkit] update: delta.zstdPath')
      : 'zstd';

  const rawDeltaUrl = Object.hasOwn(delta, 'deltaUrl') ? delta.deltaUrl : undefined;
  if (rawDeltaUrl !== undefined) {
    if (typeof rawDeltaUrl !== 'string') {
      throw new TypeError(
        '[stitchkit] update: delta.deltaUrl must be an http(s) URL string',
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(rawDeltaUrl);
    } catch (error) {
      throw new TypeError('[stitchkit] update: delta.deltaUrl must be a valid URL', {
        cause: error,
      });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new TypeError('[stitchkit] update: delta.deltaUrl must use http or https');
    }
  }

  return {
    zstdPath,
    deltaUrl: rawDeltaUrl,
    timeoutMs: rawTimeout ?? DEFAULT_DELTA_TIMEOUT_MS,
  };
}

interface ParsedDeltaHeaders {
  readonly windowLog: number;
  readonly deltaSha256: string;
}

function parseDeltaHeaders(
  headers: Headers,
  baseSha256: string,
  targetSha256: string,
  maxWindowLog: number,
): ParsedDeltaHeaders | undefined {
  if (headers.get(ZSTD_DELTA_HEADER_FORMAT)?.trim() !== ZSTD_DELTA_FORMAT)
    return undefined;
  const windowLogRaw = headers.get(ZSTD_DELTA_HEADER_WINDOW_LOG)?.trim() ?? '';
  if (!/^\d+$/.test(windowLogRaw)) return undefined;
  const windowLog = Number(windowLogRaw);
  if (
    !Number.isSafeInteger(windowLog) ||
    windowLog < ZSTD_MIN_WINDOW_LOG ||
    windowLog > maxWindowLog
  ) {
    return undefined;
  }
  const deltaSha256 = headers.get(ZSTD_DELTA_HEADER_SHA256)?.trim() ?? '';
  if (!SHA256_HEX.test(deltaSha256)) return undefined;
  const headerBase = headers.get(ZSTD_DELTA_HEADER_BASE_SHA256)?.trim();
  if (headerBase !== undefined && headerBase.length > 0 && headerBase !== baseSha256) {
    return undefined;
  }
  const headerTarget = headers.get(ZSTD_DELTA_HEADER_TARGET_SHA256)?.trim();
  if (
    headerTarget !== undefined &&
    headerTarget.length > 0 &&
    headerTarget !== targetSha256
  ) {
    return undefined;
  }
  return { windowLog, deltaSha256 };
}

function buildDeltaUrl(assetUrl: string, baseSha256: string, overrideUrl?: string): URL {
  if (overrideUrl !== undefined) return new URL(overrideUrl);
  const url = new URL(assetUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/delta/${baseSha256}`;
  url.hash = '';
  return url;
}

async function streamDeltaBodyToFile(
  response: Response,
  stagingDir: string,
  maxBytes: number,
  expectedSha256: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const destPath = join(stagingDir, stagingName());
  let outHandle: FileHandle;
  try {
    outHandle = await open(destPath, stagingOpenFlags(), 0o600);
  } catch {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  let keep = false;
  try {
    const ok = await closeAfter(outHandle, async () => {
      await outHandle.chmod(0o600);
      const hash = createHash('sha256');
      let total = 0;
      let exceeded = false;
      if (response.body) {
        for await (const chunk of response.body) {
          if (signal.aborted || total + chunk.byteLength > maxBytes) {
            exceeded = true;
            break;
          }
          hash.update(chunk);
          await writeAllBytes(outHandle, chunk);
          total += chunk.byteLength;
        }
      }
      return (
        !exceeded && !signal.aborted && total > 0 && hash.digest('hex') === expectedSha256
      );
    });
    if (!ok) return undefined;
    keep = true;
    return destPath;
  } catch {
    return undefined;
  } finally {
    if (!keep) await unlink(destPath).catch(() => undefined);
  }
}

export interface TryApplyCliUpdateDeltaOptions {
  readonly target: string;
  readonly asset: CliBuildAsset;
  readonly maxBytes: number;
  readonly allowPrivateHosts: boolean;
  readonly idleTimeoutMs: number | undefined;
  readonly deltaConfig: ResolvedCliUpdateDeltaConfig;
}

/**
 * Attempt to fetch and apply a verified binary delta into a staged executable beside `target`.
 * Returns `undefined` on any non-SSRF delta failure so the caller falls back to full download.
 */
export async function tryApplyCliUpdateDelta(
  options: TryApplyCliUpdateDeltaOptions,
): Promise<StagedCliBinary | undefined> {
  const { target, asset, maxBytes, allowPrivateHosts, idleTimeoutMs, deltaConfig } =
    options;
  if (asset.size <= 0 || asset.size > maxBytes || asset.size > ZSTD_MAX_PATCH_BYTES) {
    return undefined;
  }

  let resolvedBase: string;
  try {
    resolvedBase = await realpath(target);
  } catch {
    return undefined;
  }

  let base: { readonly sha256: string; readonly bytes: number };
  try {
    base = await hashFileStreaming(resolvedBase, {
      rejectSymlinks: true,
      maxBytes: ZSTD_MAX_PATCH_BYTES,
    });
  } catch {
    return undefined;
  }
  if (
    base.bytes <= 0 ||
    base.bytes > ZSTD_MAX_PATCH_BYTES ||
    base.sha256 === asset.sha256
  ) {
    return undefined;
  }

  const maxWindowLog = zstdWindowLog(base.bytes, asset.size);
  const url = buildDeltaUrl(asset.url, base.sha256, deltaConfig.deltaUrl);

  // One shared deadline bounds delta fetch, body streaming, and `zstd` patch application.
  const deadlineAt = Date.now() + deltaConfig.timeoutMs;
  const deadlineController = new AbortController();
  const timer = setTimeout(() => {
    deadlineController.abort(
      new Error(`delta update did not finish within ${deltaConfig.timeoutMs} ms`),
    );
  }, deltaConfig.timeoutMs);
  timer.unref?.();

  let deltaTempPath: string | undefined;
  try {
    let response: Response;
    try {
      response = await fetchGuarded(url, allowPrivateHosts, {
        timeoutMs: deltaConfig.timeoutMs,
        bodyTimeoutMs: deltaConfig.timeoutMs,
        maxResponseBytes: Math.min(maxBytes, ZSTD_MAX_PATCH_BYTES),
        decompress: false,
        signal: deadlineController.signal,
        ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
      });
    } catch (error) {
      if (isSafeFetchSecurityRefusal(error)) throw error;
      return undefined;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }

    const parsed = parseDeltaHeaders(
      response.headers,
      base.sha256,
      asset.sha256,
      maxWindowLog,
    );
    if (!parsed) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }

    const stagingDir = dirname(target);
    await mkdir(stagingDir, { recursive: true });
    const deltaTransferCap = Math.min(maxBytes, ZSTD_MAX_PATCH_BYTES);
    deltaTempPath = await streamDeltaBodyToFile(
      response,
      stagingDir,
      deltaTransferCap,
      parsed.deltaSha256,
      deadlineController.signal,
    );
    if (deltaTempPath === undefined) return undefined;

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs < 1 || deadlineController.signal.aborted) return undefined;

    const stagedTargetPath = stagingPath(target);
    return await applyZstdDelta({
      basePath: resolvedBase,
      deltaFilePath: deltaTempPath,
      stagedTargetPath,
      windowLog: parsed.windowLog,
      expectedSize: asset.size,
      expectedSha256: asset.sha256,
      timeoutMs: remainingMs,
      signal: deadlineController.signal,
      zstdPath: deltaConfig.zstdPath,
    });
  } catch (error) {
    if (isSafeFetchSecurityRefusal(error)) throw error;
    return undefined;
  } finally {
    clearTimeout(timer);
    if (deltaTempPath !== undefined) {
      await unlink(deltaTempPath).catch(() => undefined);
    }
  }
}
