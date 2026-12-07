/**
 * One HTTP/HTTPS hop over a socket pinned to a pre-validated IP address.
 *
 * The address is supplied by `safe-fetch-policy`, never re-resolved here: a
 * pinned `lookup` callback is also passed to `node:http`/`node:https` so the
 * transport cannot issue an ambient OS DNS lookup. `Host` keeps the URL host,
 * TLS `servername` is set per RFC 6066 for non-IP hostnames only (without a
 * trailing dot), and streaming decompression (`gzip`/`x-gzip`/`deflate`/`br`)
 * enforces synchronous wire, intermediate-layer, and decoded byte caps.
 */
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { abortReason, linkAbortSignals } from './abort-race';
import { pinnedResponse } from './pinned-http-response';
import {
  buildPinnedHeaders,
  type ResolvedPinnedAddress,
  stripIpv6Brackets,
} from './safe-fetch-policy';

export interface PinnedRequestOptions {
  readonly method?: string;
  readonly headers?: Headers;
  readonly body?: Uint8Array | ReadableStream<Uint8Array> | null;
  readonly decompress?: boolean;
  readonly maxResponseBytes?: number;
}

/** One hop, already resolved: open the connection to exactly `resolved.address`. */
export type PinnedTransport = (
  url: URL,
  resolved: ResolvedPinnedAddress,
  signal: AbortSignal | undefined,
  options?: PinnedRequestOptions,
) => Promise<Response>;

function normalizeOptions(input: PinnedRequestOptions | undefined): {
  readonly method: string;
  readonly headers: Headers;
  readonly body: Uint8Array | ReadableStream<Uint8Array> | null;
  readonly decompress: boolean;
  readonly maxResponseBytes: number | undefined;
} {
  return {
    method: (input?.method ?? 'GET').toUpperCase(),
    headers: input?.headers ? new Headers(input.headers) : new Headers(),
    body: input?.body ?? null,
    decompress: input?.decompress ?? true,
    maxResponseBytes: input?.maxResponseBytes,
  };
}

/** RFC 6066 §3: SNI must be a DNS hostname without trailing dot, never an IP literal. */
function tlsServerName(url: URL): string | undefined {
  if (url.protocol !== 'https:') return undefined;
  const bare = stripIpv6Brackets(url.hostname);
  if (!bare || isIP(bare) !== 0) return undefined;
  const trimmed = bare.endsWith('.') ? bare.slice(0, -1) : bare;
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Defense-in-depth pinned lookup callback so `net.connect` never performs ambient OS DNS. */
function pinnedSocketLookup(
  resolved: ResolvedPinnedAddress,
): NonNullable<RequestOptions['lookup']> {
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address: resolved.address, family: resolved.family }]);
    } else {
      callback(null, resolved.address, resolved.family);
    }
  };
}

/** Pump a streaming request body with backpressure; always cancels and unlocks on early exit. */
async function pumpRequestBody(
  request: ClientRequest,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  let streamDone = false;
  const onAbort = (): void => {
    void reader.cancel(abortReason(signal)).catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (!request.destroyed && !signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      if (request.destroyed || signal.aborted) break;
      if (!request.write(value)) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            request.off('drain', finish);
            request.off('close', finish);
            request.off('error', finish);
            signal.removeEventListener('abort', finish);
            resolve();
          };
          request.once('drain', finish);
          request.once('close', finish);
          request.once('error', finish);
          signal.addEventListener('abort', finish, { once: true });
        });
      }
    }
    if (streamDone && !request.destroyed && !request.writableEnded && !signal.aborted) {
      request.end();
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!streamDone) {
      await reader
        .cancel(signal.aborted ? abortReason(signal) : undefined)
        .catch(() => undefined);
    }
    reader.releaseLock();
  }
}

/**
 * One hop over a socket opened to `resolved.address`: `Host` keeps the URL host,
 * TLS verifies against the hostname (`servername`, omitted for IP literals), and
 * the returned `Response` streams with backpressure, optional decompression, and
 * synchronous byte limits.
 */
export async function requestPinned(
  url: URL,
  resolved: ResolvedPinnedAddress,
  signal: AbortSignal | undefined,
  options?: PinnedRequestOptions,
): Promise<Response> {
  const opts = normalizeOptions(options);
  const bodyBytes = opts.body instanceof Uint8Array ? opts.body : undefined;
  const wireHeaders = buildPinnedHeaders(opts.headers, url, {
    ...(bodyBytes !== undefined && { bodyLength: bodyBytes.byteLength }),
    decompress: opts.decompress,
  });
  const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const servername = tlsServerName(url);

  let stopPump: () => Promise<void> = () => Promise.resolve();
  let startPump:
    | ((request: ClientRequest, settleReject: (error: unknown) => void) => void)
    | undefined;
  if (opts.body instanceof ReadableStream) {
    const streamBody = opts.body;
    const pumpStop = new AbortController();
    const linkedPump = signal
      ? linkAbortSignals(signal, pumpStop.signal)
      : { signal: pumpStop.signal, release: () => undefined };
    let pumpPromise: Promise<void> | undefined;
    stopPump = async (): Promise<void> => {
      if (!pumpStop.signal.aborted) pumpStop.abort();
      await pumpPromise?.catch(() => undefined);
      linkedPump.release();
    };
    startPump = (request, settleReject) => {
      pumpPromise = pumpRequestBody(request, streamBody, linkedPump.signal);
      void pumpPromise.catch((error) => {
        if (!request.destroyed) request.destroy();
        settleReject(error);
      });
    };
  }

  const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
    let settled = false;
    const settleReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      void stopPump().finally(() => {
        reject(signal?.aborted ? abortReason(signal) : error);
      });
    };
    const request = transport(
      {
        protocol: url.protocol,
        hostname: resolved.address,
        family: resolved.family,
        lookup: pinnedSocketLookup(resolved),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: opts.method,
        signal,
        ...(servername !== undefined ? { servername } : {}),
        headers: wireHeaders,
      },
      (response) => {
        if (settled) return;
        settled = true;
        const status = response.statusCode ?? 0;
        if (startPump !== undefined && status >= 300) {
          // Stop and unlock any streaming upload before handing back redirects/errors, while
          // shielding the response stream against abrupt TCP RST during pump cancellation.
          let earlyError: Error | undefined;
          const onEarlyError = (error: Error): void => {
            earlyError ??= error;
          };
          response.on('error', onEarlyError);
          void stopPump().finally(() => {
            response.off('error', onEarlyError);
            if (earlyError !== undefined) {
              reject(signal?.aborted ? abortReason(signal) : earlyError);
              return;
            }
            resolve(response);
          });
          return;
        }
        if (startPump !== undefined) {
          response.once('end', () => void stopPump());
          response.once('close', () => void stopPump());
        }
        resolve(response);
      },
    );
    request.on('error', (error: Error) => settleReject(error));

    if (bodyBytes !== undefined) {
      request.end(bodyBytes);
    } else if (startPump !== undefined) {
      startPump(request, settleReject);
    } else {
      request.end();
    }
  });

  return pinnedResponse(incoming, {
    method: opts.method,
    decompress: opts.decompress,
    maxResponseBytes: opts.maxResponseBytes,
    signal,
  });
}
