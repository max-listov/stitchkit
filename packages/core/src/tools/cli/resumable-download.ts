/**
 * Download a CLI build directly to disk so a slow or broken link costs time, not progress or RAM.
 *
 * Without a `partialPath`, the transfer streams into an ephemeral staging file in `stagingDir`
 * (created only after a `2xx` response arrives) and is removed as soon as `decode` finishes.
 * With a `partialPath`, every received chunk is appended to that file (`O_NOFOLLOW`) and a
 * description of what it holds — the URL, the build's digest and the server's validator — is
 * written beside it, so the next attempt asks for the rest (`Range: bytes=N-`,
 * `If-Range: <validator>`) instead of starting over. The server decides: `206` from the right
 * offset continues the file, `200` replaces it, `416` with the full length means it is already
 * whole.
 *
 * Nothing about a continued file is trusted. The finished transfer is decoded from disk and
 * checked against the manifest exactly like a fresh one; a continued file that fails — a corrupt
 * part, a build replaced on the server under the same name — is thrown away and downloaded once
 * more from zero, and a fresh one that fails is a refusal.
 */
import { constants, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { type FileHandle, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { readRegularFileSync } from '../../files/regular-file';
import { writeAllBytes, writeFileAtomicSync } from '../../internal/atomic-file';
import { stagingOpenFlags } from '../../internal/atomic-file-owner';
import { stagingName } from '../../internal/atomic-staging';
import { SafeFetchError } from '../../internal/safe-fetch-error';
import { fetchGuarded } from '../../internal/secure-fetch';
import {
  ExclusiveLockError,
  withExclusiveLock,
} from '../../internal/with-exclusive-lock';

const RECORD_MAX_BYTES = 64 * 1024;

export interface CliAssetDownload {
  url: URL;
  /** The build's digest from the manifest — what makes a kept part this build's part. */
  sha256: string;
  allowPrivateHosts: boolean;
  /** Ceiling on transferred bytes, a continued part included. */
  maxBytes: number;
  timeoutMs: number;
  idleTimeoutMs?: number;
  /** Directory for ephemeral download staging when `partialPath` is not set. */
  stagingDir: string;
  /** Keep the transfer here between attempts; without it nothing survives a failure. */
  partialPath?: string;
}

const PartialRecordSchema = z.object({
  url: z.string(),
  sha256: z.string(),
  /** A strong `ETag` or a `Last-Modified` date — what `If-Range` repeats back. */
  validator: z.string().optional(),
});
type PartialRecord = z.infer<typeof PartialRecordSchema>;

/** One transfer: its file on disk, and whether it continued a kept part. */
interface Transfer {
  filePath: string;
  continued: boolean;
}

/**
 * Stream the asset to disk and hand its file path to `decode`, which throws when the bytes
 * are not the build. Returns what `decode` returns.
 */
export async function downloadCliAsset<T>(
  config: CliAssetDownload,
  decode: (filePath: string) => Promise<T>,
): Promise<T> {
  const { partialPath } = config;
  if (partialPath === undefined) return downloadToEphemeralFile(config, decode);
  mkdirSync(dirname(partialPath), { recursive: true, mode: 0o700 });
  try {
    return await withExclusiveLock(
      `${partialPath}.lock`,
      async () => {
        const first = await downloadToPart(config, partialPath, true);
        try {
          return await decodeAndForget(first, partialPath, decode);
        } catch (error) {
          if (!first.continued) throw error;
          // The part may have been corrupt or another build's: one clean attempt settles it.
          return decodeAndForget(
            await downloadToPart(config, partialPath, false),
            partialPath,
            decode,
          );
        }
      },
      { timeoutMs: 0, label: 'CLI update download' },
    );
  } catch (error) {
    if (error instanceof ExclusiveLockError && error.code === 'LOCK_TIMEOUT') {
      throw new Error(
        `[stitchkit] update: another update is already downloading into ${partialPath}`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function decodeAndForget<T>(
  transfer: Transfer,
  partialPath: string,
  decode: (filePath: string) => Promise<T>,
): Promise<T> {
  try {
    return await decode(transfer.filePath);
  } finally {
    // Decoded or refused, the part has served: kept, a corrupt one would be continued forever.
    forgetPart(partialPath);
  }
}

async function downloadToEphemeralFile<T>(
  config: CliAssetDownload,
  decode: (filePath: string) => Promise<T>,
): Promise<T> {
  const response = await fetchGuarded(
    config.url,
    config.allowPrivateHosts,
    fetchOptions(config),
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`[stitchkit] update download responded ${response.status}`);
  }
  await mkdir(config.stagingDir, { recursive: true });
  const tempPath = join(config.stagingDir, stagingName());
  let out: FileHandle | undefined;
  let createdTempPath: string | undefined;
  try {
    out = await open(tempPath, stagingOpenFlags(), 0o600);
    createdTempPath = tempPath;
    await out.chmod(0o600);
    let total = 0;
    let exceeded = false;
    if (response.body) {
      for await (const chunk of response.body) {
        if (total + chunk.byteLength > config.maxBytes) {
          exceeded = true;
          break;
        }
        await writeAllBytes(out, chunk);
        total += chunk.byteLength;
      }
    }
    if (exceeded) throw new SizeCeilingError();
    await out.close();
    out = undefined;
    return await decode(tempPath);
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    await out?.close().catch(() => undefined);
    if (
      error instanceof SizeCeilingError ||
      (SafeFetchError.is(error) && error.reason === 'response-too-large')
    ) {
      throw new Error('[stitchkit] update download exceeded the size ceiling');
    }
    throw error;
  } finally {
    if (createdTempPath !== undefined)
      await unlink(createdTempPath).catch(() => undefined);
  }
}

function fetchOptions(config: CliAssetDownload, headers?: Record<string, string>) {
  return {
    timeoutMs: config.timeoutMs,
    bodyTimeoutMs: config.timeoutMs,
    maxResponseBytes: config.maxBytes,
    decompress: false,
    ...(config.idleTimeoutMs !== undefined && { idleTimeoutMs: config.idleTimeoutMs }),
    ...(headers && { headers }),
  };
}

function recordPath(partialPath: string): string {
  return `${partialPath}.json`;
}

/** Everything a download into `partialPath` can leave: the part, its record and its lock. */
export function partialFiles(partialPath: string): string[] {
  return [partialPath, recordPath(partialPath), `${partialPath}.lock`];
}

function forgetPart(partialPath: string): void {
  rmSync(partialPath, { force: true });
  rmSync(recordPath(partialPath), { force: true });
}

/** The kept part's length, when it is a regular part of this very build; otherwise it is removed. */
function keptLength(
  config: CliAssetDownload,
  partialPath: string,
): {
  offset: number;
  record?: PartialRecord;
} {
  let partStat: ReturnType<typeof lstatSync>;
  try {
    partStat = lstatSync(partialPath);
  } catch {
    forgetPart(partialPath);
    return { offset: 0 };
  }
  if (partStat.isSymbolicLink() || !partStat.isFile()) {
    forgetPart(partialPath);
    return { offset: 0 };
  }
  let record: PartialRecord | undefined;
  try {
    const raw = readRegularFileSync(recordPath(partialPath), {
      limit: RECORD_MAX_BYTES,
      noFollow: true,
    });
    const parsed = PartialRecordSchema.safeParse(
      JSON.parse(Buffer.from(raw).toString('utf8')),
    );
    if (parsed.success) record = parsed.data;
  } catch {
    record = undefined;
  }
  if (!record || record.url !== config.url.href || record.sha256 !== config.sha256) {
    forgetPart(partialPath);
    return { offset: 0 };
  }
  const offset = partStat.size;
  if (offset > config.maxBytes) {
    forgetPart(partialPath);
    return { offset: 0 };
  }
  return { offset, record };
}

/** A `Content-Range` value (`bytes A-B/N`, or `*` for the range) → its start and total, or `null`. */
function readContentRange(
  value: string | null,
): { start?: number; total?: number } | null {
  if (value === null) return null;
  const match = /^bytes\s+(?:(\d+)-\d+|\*)\/(\d+|\*)$/i.exec(value.trim());
  if (!match) return null;
  return {
    ...(match[1] !== undefined && { start: Number(match[1]) }),
    ...(match[2] !== '*' && match[2] !== undefined && { total: Number(match[2]) }),
  };
}

/** What `If-Range` may repeat: a strong `ETag`, else `Last-Modified`; a weak tag is neither. */
function validatorOf(response: Response): string | undefined {
  const etag = response.headers.get('etag');
  if (etag && !etag.startsWith('W/')) return etag;
  return response.headers.get('last-modified') ?? undefined;
}

async function downloadToPart(
  config: CliAssetDownload,
  partialPath: string,
  resume: boolean,
): Promise<Transfer> {
  if (!resume) forgetPart(partialPath);
  const kept = resume ? keptLength(config, partialPath) : { offset: 0 };
  const headers: Record<string, string> = {};
  if (kept.offset > 0) {
    headers.range = `bytes=${kept.offset}-`;
    if (kept.record?.validator) headers['if-range'] = kept.record.validator;
  }
  const response = await fetchGuarded(
    config.url,
    config.allowPrivateHosts,
    fetchOptions(config, headers),
  );
  if (kept.offset > 0 && response.status === 416) {
    await response.body?.cancel().catch(() => undefined);
    // The part may already be the whole file; anything else about it is unknown.
    if (readContentRange(response.headers.get('content-range'))?.total === kept.offset) {
      return { filePath: partialPath, continued: true };
    }
    return downloadToPart(config, partialPath, false);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`[stitchkit] update download responded ${response.status}`);
  }
  let offset = 0;
  if (kept.offset > 0 && response.status === 206) {
    if (readContentRange(response.headers.get('content-range'))?.start !== kept.offset) {
      await response.body?.cancel().catch(() => undefined);
      return downloadToPart(config, partialPath, false);
    }
    offset = kept.offset;
  } else if (response.status === 206) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('[stitchkit] update download answered a range nobody asked for');
  }
  const validator = offset > 0 ? kept.record?.validator : validatorOf(response);
  // A fresh body starts from an empty part before the record names its validator: a record that
  // described bytes the part does not hold would continue another build's file.
  if (offset === 0) rmSync(partialPath, { force: true });
  writeFileAtomicSync(
    recordPath(partialPath),
    JSON.stringify({
      url: config.url.href,
      sha256: config.sha256,
      ...(validator !== undefined && { validator }),
    }),
    { mode: 0o600 },
  );
  await appendBody(response, partialPath, offset, config.maxBytes);
  return { filePath: partialPath, continued: offset > 0 };
}

/** Append the body to the part (`O_NOFOLLOW`); a failure keeps what arrived and says so. */
async function appendBody(
  response: Response,
  partialPath: string,
  offset: number,
  maxBytes: number,
): Promise<void> {
  const openFlags =
    offset > 0
      ? constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0)
      : stagingOpenFlags();
  let out: FileHandle | undefined;
  let total = offset;
  try {
    out = await open(partialPath, openFlags, 0o600);
    if (offset === 0) await out.chmod(0o600);
    else if (!(await out.stat()).isFile()) {
      throw new Error('partial download target is not a regular file');
    }
    let exceeded = false;
    if (response.body) {
      for await (const chunk of response.body) {
        if (total + chunk.byteLength > maxBytes) {
          exceeded = true;
          break;
        }
        await writeAllBytes(out, chunk);
        total += chunk.byteLength;
      }
    }
    if (exceeded) throw new SizeCeilingError();
    await out.close();
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    await out?.close().catch(() => undefined);
    if (
      error instanceof SizeCeilingError ||
      (SafeFetchError.is(error) && error.reason === 'response-too-large')
    ) {
      forgetPart(partialPath);
      throw new Error('[stitchkit] update download exceeded the size ceiling');
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `[stitchkit] update download stopped after ${total} bytes (${reason}); ` +
        `they are kept in ${partialPath} and the next update continues from there`,
      { cause: error },
    );
  }
}

class SizeCeilingError extends Error {}
