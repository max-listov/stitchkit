/**
 * The fetch side of the Ky client: which fetch each attempt goes through, the
 * query string, and how a response becomes the value a caller asked for.
 */
import type { Options, ResponsePromise } from 'ky';
import { abortReason, untilAborted } from '../internal/abort-race';
import { transportResult } from '../internal/typed';
import { responseTraceId } from './request-id';
import {
  responseContractMismatch,
  VOID_RESPONSE_DATA_MESSAGE,
} from './response-mismatch';
import type { ClientFetch } from './transport';

export type ParamValue = string | number | boolean | undefined;
export type ParamArrayValue = Array<string | number>;

function buildMaterializedInit(
  input: Request,
  init: RequestInit | undefined,
  headers: Headers,
  signal: AbortSignal | null | undefined,
  body: ArrayBuffer | undefined,
  unix: string | undefined,
): RequestInit & { unix?: string } {
  const materialized: RequestInit & { unix?: string } = {
    ...init,
    ...(unix !== undefined && { unix }),
    method: init?.method ?? input.method,
    headers,
    ...(body !== undefined && { body }),
    cache: init?.cache ?? input.cache,
    credentials: init?.credentials ?? input.credentials,
    integrity: init?.integrity ?? input.integrity,
    keepalive: init?.keepalive ?? input.keepalive,
    mode: init?.mode ?? input.mode,
    redirect: init?.redirect ?? input.redirect,
    referrer: init?.referrer ?? input.referrer,
    referrerPolicy: init?.referrerPolicy ?? input.referrerPolicy,
    ...(signal !== undefined && { signal }),
  };
  if (init?.body === undefined && 'duplex' in materialized) {
    Reflect.deleteProperty(materialized, 'duplex');
  }
  return materialized;
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): ArrayBuffer {
  if (totalBytes === 0) return new ArrayBuffer(0);
  if (chunks.length === 1) {
    const [only] = chunks;
    if (only) {
      if (
        only.byteOffset === 0 &&
        only.byteLength === only.buffer.byteLength &&
        only.buffer instanceof ArrayBuffer
      ) {
        return only.buffer;
      }
      return only.slice().buffer;
    }
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

async function readRequestBodyBytes(
  input: Request,
  signal: AbortSignal | null | undefined,
): Promise<ArrayBuffer> {
  if (!signal || !input.body) return input.arrayBuffer();
  const reader = input.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let cancelled = false;
  try {
    for (;;) {
      const outcome = await untilAborted(reader.read(), signal);
      if (outcome.aborted) {
        cancelled = true;
        void reader
          .cancel(abortReason(signal))
          .catch(() => undefined)
          .finally(() => {
            try {
              reader.releaseLock();
            } catch {
              // Lock may already be released after cancellation.
            }
          });
        throw abortReason(signal);
      }
      if (outcome.value.done) return concatChunks(chunks, totalBytes);
      chunks.push(outcome.value.value);
      totalBytes += outcome.value.value.byteLength;
    }
  } finally {
    if (!cancelled) {
      try {
        reader.releaseLock();
      } catch {
        // Ignore if stream errored and released its reader.
      }
    }
  }
}

async function dispatchMaterializedBody(
  runtimeFetch: ClientFetch,
  input: Request,
  init: RequestInit | undefined,
  signal: AbortSignal | null | undefined,
  unix: string | undefined,
): Promise<Response> {
  // Copy headers before reading the body: Bun drops a FormData's generated
  // multipart boundary header once the Request body is consumed.
  const headers =
    init?.headers !== undefined ? new Headers(init.headers) : new Headers(input.headers);
  const body = await readRequestBodyBytes(input, signal);
  return runtimeFetch(
    input.url,
    buildMaterializedInit(input, init, headers, signal, body, unix),
  );
}

/**
 * Keep Next.js request memoization for the first attempt, then make each Ky
 * retry observable as a new transport attempt. Next only treats a signal that
 * survives in the second fetch argument at its dedupe boundary as an opt-out.
 * Its patched fetch merges `init` into Request inputs first, so retries use a
 * URL plus a materialized init while the untouched first attempt keeps the
 * exact Ky Request.
 *
 * When the Request carries a body, buffer it into concrete `ArrayBuffer` bytes
 * instead of forwarding `input.body` (`ReadableStream`) with `duplex: 'half'`:
 * Chromium refuses streaming request bodies over HTTP/1.1
 * (`net::ERR_ALPN_NEGOTIATION_FAILED`), WebKit does not support them, and
 * buffering also works in Node/Undici without `duplex`.
 */
export function createRetryAwareFetch(
  transportFetch: ClientFetch,
  unix?: string,
): NonNullable<Options['fetch']> {
  const runtimeFetch = transportFetch;
  let attempt = 0;

  return (input, init) => {
    attempt += 1;
    // The socket option must ride in materialized `fetch(url, init)` form —
    // `fetch(Request, { unix })` is undocumented in Bun — so a unix client
    // skips the pass-through even on the first attempt. (That pass-through
    // guards Next.js request memoization, which never applies to a local
    // daemon dial.) Without `unix` the behavior is bit-for-bit unchanged.
    if (unix === undefined && attempt === 1) {
      return runtimeFetch(input, init);
    }
    if (!(input instanceof Request)) {
      if (unix === undefined) return runtimeFetch(input, init);
      const unixInit: RequestInit & { unix: string } = { ...init, unix };
      return runtimeFetch(input, unixInit);
    }
    if (unix === undefined && input.body === undefined) {
      // Non-Streams Fetch polyfills (such as React Native's `whatwg-fetch`)
      // store the body outside `Request.body` (`undefined`, never `null`).
      // Materializing URL + init would drop that body; Next.js SSR never runs
      // on such a polyfill, so forwarding the Request preserves body and signal.
      return runtimeFetch(input, init);
    }
    const signal = init?.signal !== undefined ? init.signal : input.signal;
    if (
      init?.body === undefined &&
      input.body !== null &&
      input.body !== undefined &&
      !signal?.aborted
    ) {
      return dispatchMaterializedBody(runtimeFetch, input, init, signal, unix);
    }
    const headers =
      init?.headers !== undefined
        ? new Headers(init.headers)
        : new Headers(input.headers);
    return runtimeFetch(
      input.url,
      buildMaterializedInit(input, init, headers, signal, undefined, unix),
    );
  };
}

/**
 * Query parameters as a serialized search string; `undefined` drops a key, an
 * array repeats it. Serializes here (rather than returning `URLSearchParams`)
 * so neither StitchKit nor Ky reads `URLSearchParams.prototype.size`, which
 * polyfills such as `react-native-url-polyfill` omit (`undefined`).
 */
export function searchParamsOf(
  params: Record<string, ParamValue | ParamArrayValue>,
): string | undefined {
  const searchParams = new URLSearchParams();
  let hasParams = false;
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        searchParams.append(key, String(item));
        hasParams = true;
      }
    } else {
      searchParams.set(key, String(value));
      hasParams = true;
    }
  }
  return hasParams ? searchParams.toString() : undefined;
}

/** Read a response as the caller's `responseType` asked: parsed JSON by default. */
export async function readResponse<T>(
  pending: ResponsePromise,
  responseType: 'json' | 'blob' | 'response' | 'void' | undefined,
): Promise<T> {
  if (responseType === 'blob') return transportResult<T>(await pending.blob());
  // No parsing, no 204 special-case — the caller owns the body.
  if (responseType === 'response') return transportResult<T>(await pending);
  const response = await pending;
  if (responseType === 'void') {
    const text = await response.text();
    if (text.length > 0) {
      throw responseContractMismatch(
        undefined,
        [{ path: '', code: 'invalid_type', message: VOID_RESPONSE_DATA_MESSAGE }],
        {
          message: VOID_RESPONSE_DATA_MESSAGE,
          traceId: responseTraceId(response),
        },
      );
    }
  }
  if (
    responseType === 'void' ||
    response.status === 204 ||
    response.headers.get('content-length') === '0'
  ) {
    return transportResult<T>(undefined);
  }
  return await response.json<T>();
}
