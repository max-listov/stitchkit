/**
 * Streaming `IncomingMessage` → Web `Response` adapter with optional stacked
 * decompression (`gzip`/`x-gzip`/`deflate`/`br`) and synchronous wire,
 * intermediate-layer, and decoded byte limits for {@link requestPinned}.
 */
import type { IncomingMessage } from 'node:http';
import type { Transform } from 'node:stream';
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
} from 'node:zlib';
import { abortReason } from './abort-race';
import { SafeFetchError } from './safe-fetch-error';

const ZLIB_CHUNK_SIZE = 16 * 1024;
const MAX_CONTENT_ENCODING_LAYERS = 3;
const WIRE_CAP_SLACK_BYTES = 64 * 1024;
const SUPPORTED_ENCODINGS = new Set(['gzip', 'x-gzip', 'deflate', 'br']);

export interface PinnedResponseOptions {
  readonly method?: string;
  readonly decompress?: boolean;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
}

function parseContentEncodings(headers: Headers): string[] {
  const raw = headers.get('content-encoding');
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0 && item !== 'identity');
}

function createDecompressor(encoding: string, firstChunk?: Uint8Array): Transform {
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return createGunzip({ chunkSize: ZLIB_CHUNK_SIZE });
  }
  if (encoding === 'br') {
    return createBrotliDecompress({ chunkSize: ZLIB_CHUNK_SIZE });
  }
  // RFC 1950 zlib header starts with CM = 8 (low nibble 0x08); raw deflate omits it.
  if (firstChunk && firstChunk.byteLength > 0 && ((firstChunk[0] ?? 0) & 0x0f) !== 0x08) {
    return createInflateRaw({ chunkSize: ZLIB_CHUNK_SIZE });
  }
  return createInflate({ chunkSize: ZLIB_CHUNK_SIZE });
}

/** Bridge two adjacent decompression transforms while bounding intermediate output bytes. */
function bridgeTransformLayer(input: {
  readonly current: Transform;
  readonly next: Transform;
  readonly maxLayerBytes: number | undefined;
  readonly isDone: () => boolean;
  readonly onLimit: () => void;
}): void {
  const { current, next, maxLayerBytes, isDone, onLimit } = input;
  let layerBytes = 0;
  let waitingForDrain = false;
  current.on('data', (chunk: Uint8Array) => {
    if (isDone()) return;
    layerBytes += chunk.byteLength;
    if (maxLayerBytes !== undefined && layerBytes > maxLayerBytes) {
      onLimit();
      return;
    }
    if (!next.write(chunk) && !waitingForDrain) {
      waitingForDrain = true;
      current.pause();
      next.once('drain', () => {
        waitingForDrain = false;
        if (!isDone()) current.resume();
      });
    }
  });
  current.once('end', () => {
    if (!isDone()) next.end();
  });
}

/** An `IncomingMessage` as a streaming Fetch response with optional decompression and byte bounds. */
export function pinnedResponse(
  incoming: IncomingMessage,
  options: PinnedResponseOptions = {},
): Response {
  const status = incoming.statusCode ?? 0;
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  // Statuses without a body (or HEAD) must not attach a stream or enter zlib.
  if (options.method === 'HEAD' || status === 204 || status === 205 || status === 304) {
    incoming.resume();
    return new Response(null, { status, statusText: incoming.statusMessage, headers });
  }

  const encodings = options.decompress !== false ? parseContentEncodings(headers) : [];
  if (encodings.length > MAX_CONTENT_ENCODING_LAYERS) {
    incoming.destroy();
    throw new SafeFetchError(
      'unsupported-encoding',
      `response declared ${encodings.length} stacked content-encoding layers (limit ${MAX_CONTENT_ENCODING_LAYERS})`,
    );
  }
  const shouldDecompress =
    encodings.length > 0 &&
    encodings.every((encoding) => SUPPORTED_ENCODINGS.has(encoding));
  if (shouldDecompress) {
    headers.delete('content-encoding');
    headers.delete('content-length');
  }

  const maxBytes = options.maxResponseBytes;
  const maxWireBytes =
    shouldDecompress && maxBytes !== undefined
      ? Math.min(Number.MAX_SAFE_INTEGER, maxBytes + WIRE_CAP_SLACK_BYTES)
      : undefined;

  let done = false;
  let wireBytes = 0;
  let decodedBytes = 0;
  let transforms: Transform[] = [];
  let outputSource: IncomingMessage | Transform = incoming;
  let controllerRef!: ReadableStreamDefaultController<Uint8Array>;

  const destroyAll = (): void => {
    for (const transform of transforms) {
      if (!transform.destroyed) transform.destroy();
    }
    if (!incoming.destroyed) incoming.destroy();
  };

  const fail = (error: unknown): void => {
    if (done) return;
    done = true;
    destroyAll();
    controllerRef.error(options.signal?.aborted ? abortReason(options.signal) : error);
  };

  const closeClean = (): void => {
    if (done) return;
    done = true;
    controllerRef.close();
  };

  const emitChunk = (chunk: Uint8Array): void => {
    if (done) return;
    decodedBytes += chunk.byteLength;
    if (maxBytes !== undefined && decodedBytes > maxBytes) {
      fail(
        new SafeFetchError(
          'response-too-large',
          `response body exceeded the ${maxBytes}-byte limit`,
        ),
      );
      return;
    }
    controllerRef.enqueue(chunk);
    if ((controllerRef.desiredSize ?? 1) <= 0) outputSource.pause();
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (incoming.destroyed && !incoming.complete) {
        fail(new Error('response stream closed prematurely'));
        return;
      }
      if (!shouldDecompress) {
        incoming.on('data', (chunk: Uint8Array) => emitChunk(chunk));
        incoming.once('end', closeClean);
        incoming.on('error', fail);
        incoming.once('close', () => {
          if (!done && !incoming.complete) {
            fail(new Error('response stream closed prematurely'));
          }
        });
        return;
      }

      // Lazy pipeline on first non-empty wire chunk: a 0-byte body with
      // `Content-Encoding: gzip` closes cleanly instead of triggering Z_BUF_ERROR.
      let headTransform: Transform | undefined;
      let waitingForHeadDrain = false;
      const attachPipeline = (firstChunk: Uint8Array): Transform => {
        const ordered = [...encodings].reverse();
        const chain = ordered.map((encoding, index) =>
          createDecompressor(encoding, index === 0 ? firstChunk : undefined),
        );
        transforms = chain;
        for (let i = 0; i < chain.length; i += 1) {
          const current = chain[i];
          const next = chain[i + 1];
          if (!current) continue;
          current.on('error', fail);
          if (next) {
            bridgeTransformLayer({
              current,
              next,
              maxLayerBytes: maxWireBytes,
              isDone: () => done,
              onLimit: () =>
                fail(
                  new SafeFetchError(
                    'response-too-large',
                    'stacked content-encoding exceeded the intermediate decompression byte limit',
                  ),
                ),
            });
          }
        }
        const tail = chain.at(-1);
        const head = chain[0];
        if (!tail || !head) throw new Error('empty decompression chain');
        outputSource = tail;
        tail.on('data', (chunk: Uint8Array) => emitChunk(chunk));
        tail.once('end', closeClean);
        return head;
      };

      incoming.on('data', (chunk: Uint8Array) => {
        if (done || chunk.byteLength === 0) return;
        wireBytes += chunk.byteLength;
        if (maxWireBytes !== undefined && wireBytes > maxWireBytes) {
          fail(
            new SafeFetchError(
              'response-too-large',
              'compressed response exceeded the wire byte limit',
            ),
          );
          return;
        }
        if (!headTransform) headTransform = attachPipeline(chunk);
        if (!headTransform.write(chunk) && !waitingForHeadDrain) {
          waitingForHeadDrain = true;
          incoming.pause();
          headTransform.once('drain', () => {
            waitingForHeadDrain = false;
            if (!done) incoming.resume();
          });
        }
      });
      incoming.once('end', () => {
        if (done) return;
        if (!headTransform) {
          closeClean();
          return;
        }
        headTransform.end();
      });
      incoming.on('error', fail);
      incoming.once('close', () => {
        if (!done && !incoming.complete) {
          fail(new Error('response stream closed prematurely'));
        }
      });
    },
    pull() {
      if (!done) outputSource.resume();
    },
    cancel() {
      done = true;
      destroyAll();
    },
  });

  return new Response(body, { status, statusText: incoming.statusMessage, headers });
}
