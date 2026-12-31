/**
 * A file larger than one request, sent as `init` → `chunk` × N → `finalize`
 * through three calls the application already owns — usually three endpoints
 * of its contract. The driver owns only the protocol's rules:
 *
 * - the client mints the upload id, so a repeated `init` is the same upload;
 * - parts are asked of the file in order and go one after another, or several side by
 *   side with `concurrentParts`, each repeated on a failure that may pass (the network,
 *   a timeout, `429`, `5xx`, or what `isRetryable` names) with a doubling
 *   pause — a part is idempotent,
 *   its server keeps a receipt per index;
 * - `finalize` is never repeated: after it the server owns the file, and a
 *   second call would meet an upload that no longer exists;
 * - an empty file is `init` and `finalize`, without a part;
 * - `finalize` waits for every part. A cancellation, checked between parts, or a part that
 *   fails for good stops the other parts, and `finalize` is not reached;
 * - progress counts file bytes, inside a part too, through the part call's
 *   `onUploadProgress`.
 *
 * The server half is `createChunkSpool` in `stitchkit/files`.
 */

import type { ClientRequestOptions, UploadProgress } from '../contract/client-types';
import { linkAbortSignals } from '../internal/abort-race';
import { assertTimerMs } from '../internal/deadline';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { randomHex } from '../internal/random-hex';
import { MAX_TIMER_MS, sleep } from '../internal/timers';
import { ApiError } from './api-error';

/** How far a chunked upload is, in bytes of the file. */
export interface ChunkedUploadProgress {
  /**
   * File bytes out so far. A repeated part counts again from its start; with several
   * `concurrentParts` the number waits there instead and never goes back.
   */
  readonly sentBytes: number;
  /** `0` for an empty file. */
  readonly totalBytes: number;
  /** The first part that is not in yet, from `0`; `chunkCount` once every part is in. */
  readonly index: number;
  readonly chunkCount: number;
  /** Attempt of that part, from `1`. */
  readonly attempt: number;
}

/** What `init` declares; the server checks every part against it. */
export interface ChunkedUploadStart {
  readonly uploadId: string;
  readonly totalBytes: number;
  readonly chunkBytes: number;
  readonly chunkCount: number;
}

/**
 * What the driver reads a file through: its size and a slice per part. A `Blob`
 * is one; so is a platform file that is not a DOM `Blob` — an Expo `File`, a
 * handle over a file on disk — and the part is whatever its `slice` returns.
 */
export interface ChunkSource<TPart = Blob> {
  readonly size: number;
  slice(start: number, end: number): TPart;
}

export interface ChunkedUploadPart<TPart = Blob> {
  readonly uploadId: string;
  readonly index: number;
  /** The file's `slice(start, end)` for this part. */
  readonly bytes: TPart;
}

export interface ChunkedUploadConfig<TResult, TPart = Blob> {
  readonly file: ChunkSource<TPart>;
  /** Bytes per part; every part but the last is exactly this long. */
  readonly chunkBytes: number;
  /**
   * Default 32 random hex characters, fresh per call. Pass a stable one — the id
   * of the app's own job — to resume after a restart instead of sending again.
   */
  readonly uploadId?: string;
  readonly signal?: AbortSignal;
  /**
   * Parts sent side by side. Default 1: the next part waits for the answer to the last one. More
   * of them fill a line whose round trip is long, and hold that many parts in memory; the server
   * has to take parts in any order, as `createChunkSpool` does.
   */
  readonly concurrentParts?: number;
  /** Repeats of one part (and of `init`) on a failure that may pass. Default 3. */
  readonly retries?: number;
  /** Pause before the first repeat, doubled after each. Default 1000. */
  readonly retryDelayMs?: number;
  /**
   * Whether a failure of `init` or `chunk` may pass, for calls whose errors are not those of the
   * StitchKit client. It replaces the default: no answer from the network, a timeout, `429`,
   * `5xx`, or an `ApiError` whose server marked it `retryable`. It is not asked once `signal`
   * aborted, and never about `finalize`.
   */
  readonly isRetryable?: (error: unknown) => boolean;
  readonly onProgress?: (progress: ChunkedUploadProgress) => void;
  /**
   * Open the upload. Resolve with `{ finished }` when the server already holds
   * this upload's result — a repeat after a lost `finalize` answer — and the
   * driver returns it without sending a byte.
   */
  readonly init: (
    start: ChunkedUploadStart,
    options: { signal?: AbortSignal },
  ) => Promise<undefined | { readonly finished: TResult }>;
  /** Send one part; pass `options` on to the client call as they are. */
  readonly chunk: (
    part: ChunkedUploadPart<TPart>,
    options: ClientRequestOptions,
  ) => Promise<unknown>;
  readonly finalize: (
    upload: { readonly uploadId: string },
    options: { signal?: AbortSignal },
  ) => Promise<TResult>;
}

/**
 * Whether repeating the same idempotent call may succeed: no answer reached
 * the client (network, timeout), or the server said "later" (`429`, `5xx`,
 * `retryable`). A caller's abort, a refusal, a conflict and `retryable: false` are final.
 */
function isRetryableUploadFailure(error: unknown): boolean {
  if (ApiError.is(error)) {
    if (error.retryable === false) return false;
    if (error.retryable === true) return error.code !== 'REQUEST_ABORTED';
    if (error.status === 0)
      return error.code === 'UNKNOWN_ERROR' || error.code === 'REQUEST_TIMEOUT';
    return error.status === 429 || error.status >= 500;
  }
  // A plain fetch rejects a network failure with a TypeError.
  return error instanceof TypeError;
}

export async function uploadInChunks<TResult, TPart = Blob>(
  config: ChunkedUploadConfig<TResult, TPart>,
): Promise<TResult> {
  const { file, chunkBytes, signal } = config;
  assertTimerMs('uploadInChunks retryDelayMs', config.retryDelayMs, { min: 0 });
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
    throw new TypeError('uploadInChunks: chunkBytes must be a positive integer');
  }
  if (!Number.isSafeInteger(file.size) || file.size < 0) {
    throw new TypeError('uploadInChunks: the file size must be a whole number of bytes');
  }
  const concurrentParts = config.concurrentParts ?? 1;
  assertPositiveSafeInteger('uploadInChunks concurrentParts', concurrentParts);
  const totalBytes = file.size;
  const chunkCount = Math.ceil(totalBytes / chunkBytes);
  // Not `crypto.randomUUID`: React Native and pages on plain HTTP do not have it.
  const uploadId = config.uploadId ?? randomHex(16);
  const repeats = {
    retries: config.retries ?? 3,
    retryDelayMs: config.retryDelayMs ?? 1_000,
    isRetryable: config.isRetryable ?? isRetryableUploadFailure,
    signal,
  };
  const report = (sentBytes: number, index: number, attempt: number): void => {
    if (!config.onProgress) return;
    try {
      config.onProgress({ sentBytes, totalBytes, index, chunkCount, attempt });
    } catch {
      // A progress view that throws must not fail the upload it is drawing.
    }
  };

  throwIfAborted(signal);
  const opened = await repeating(
    () => config.init({ uploadId, totalBytes, chunkBytes, chunkCount }, { signal }),
    repeats,
  );
  if (opened) {
    report(totalBytes, chunkCount, 1);
    return opened.finished;
  }

  report(0, 0, 1);
  const progress = partProgress({ keepHighest: concurrentParts > 1, report });
  // The parts beside one that fails for good are stopped; a single one has nobody to stop.
  const failed = concurrentParts > 1 ? new AbortController() : undefined;
  const link = failed && linkAbortSignals(signal, failed.signal);
  const partSignal = link ? link.signal : signal;
  let failure: { readonly error: unknown } | undefined;
  let next = 0;

  const sendParts = async (): Promise<void> => {
    while (next < chunkCount && !failure) {
      throwIfAborted(signal);
      const index = next;
      next += 1;
      const start = index * chunkBytes;
      const partBytes = Math.min(totalBytes, start + chunkBytes) - start;
      const bytes = file.slice(start, start + partBytes);
      await repeating(
        (attempt) =>
          config.chunk(
            { uploadId, index, bytes },
            {
              ...(partSignal && { signal: partSignal }),
              onUploadProgress: (sent: UploadProgress) =>
                progress.sending(index, fileShare(sent, partBytes), attempt),
            },
          ),
        { ...repeats, signal: partSignal },
      );
      progress.done(index, partBytes);
    }
  };
  // Settles when no part is on its way any more, so a caller that hears of a failure may clean up.
  await Promise.all(
    Array.from({ length: Math.min(concurrentParts, chunkCount) }, () =>
      sendParts().catch((error: unknown) => {
        failure ??= { error };
        failed?.abort();
      }),
    ),
  );
  link?.release();
  if (failure) throw failure.error;

  throwIfAborted(signal);
  return config.finalize({ uploadId }, { signal });
}

/** Adds the parts on their way to those that are in; both may be several, in any order. */
function partProgress({
  keepHighest,
  report,
}: {
  readonly keepHighest: boolean;
  readonly report: (sentBytes: number, index: number, attempt: number) => void;
}) {
  const sending = new Map<number, { sentBytes: number; attempt: number }>();
  const done = new Set<number>();
  let doneBytes = 0;
  let first = 0;
  const tell = (): void => {
    let sentBytes = doneBytes;
    for (const part of sending.values()) sentBytes += part.sentBytes;
    report(sentBytes, first, sending.get(first)?.attempt ?? 1);
  };
  return {
    sending(index: number, bytes: number, attempt: number): void {
      // The word of an attempt that was given up may come after the part is in.
      if (index < first || done.has(index)) return;
      const before = keepHighest ? (sending.get(index)?.sentBytes ?? 0) : 0;
      sending.set(index, { sentBytes: Math.max(before, bytes), attempt });
      tell();
    },
    done(index: number, partBytes: number): void {
      sending.delete(index);
      done.add(index);
      doneBytes += partBytes;
      while (done.delete(first)) first += 1;
      tell();
    },
  };
}

/** The file bytes a part's body progress stands for; the body carries framing too. */
function fileShare(progress: UploadProgress, partBytes: number): number {
  if (progress.totalBytes === 0) return 0;
  return Math.floor((partBytes * progress.sentBytes) / progress.totalBytes);
}

async function repeating<T>(
  call: (attempt: number) => Promise<T>,
  {
    retries,
    retryDelayMs,
    isRetryable,
    signal,
  }: {
    retries: number;
    retryDelayMs: number;
    isRetryable: (error: unknown) => boolean;
    signal: AbortSignal | undefined;
  },
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call(attempt);
    } catch (error) {
      if (signal?.aborted || attempt > retries || !isRetryable(error)) throw error;
      try {
        // The pause doubles per repeat, up to the longest a timer holds; past it a timer fires at once.
        await sleep(Math.min(retryDelayMs * 2 ** (attempt - 1), MAX_TIMER_MS), signal);
      } catch (aborted) {
        throwIfAborted(signal);
        throw aborted;
      }
    }
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ApiError('REQUEST_ABORTED', { status: 0, message: 'Request was aborted' });
  }
}
