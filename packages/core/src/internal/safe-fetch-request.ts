/**
 * Request normalization (sync fast-path when no `Blob`/`FormData` is present)
 * and final response wrapping (`boundByteStream`, `url`, `redirected`) for
 * {@link createSafeFetch}.
 */
import { abortReason } from './abort-race';
import { boundByteStream } from './bounded-body';
import type { IdleTimer } from './deadline';
import { hasRawAuthorityAtSign } from './http-url';
import { SafeFetchError } from './safe-fetch-error';

export interface NormalizedSafeFetchRequest {
  readonly url: URL;
  readonly hasRawAuthorityAt: boolean;
  readonly method: string;
  readonly headers: Headers;
  readonly body: Uint8Array | ReadableStream<Uint8Array> | null;
  readonly redirect: RequestRedirect;
  readonly signal: AbortSignal | undefined;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === 'object' && value !== null && 'then' in value;
}

function normalizeBodySyncOrAsync(
  rawBody: BodyInit | null | undefined,
  headers: Headers,
): Uint8Array | ReadableStream<Uint8Array> | null | Promise<Uint8Array> {
  if (rawBody === undefined || rawBody === null) return null;
  if (rawBody instanceof ReadableStream) return rawBody;
  if (typeof rawBody === 'string') return new TextEncoder().encode(rawBody);
  if (rawBody instanceof Uint8Array) return rawBody;
  if (rawBody instanceof ArrayBuffer) return new Uint8Array(rawBody);
  if (ArrayBuffer.isView(rawBody)) {
    return new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  }
  if (rawBody instanceof URLSearchParams) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    return new TextEncoder().encode(rawBody.toString());
  }
  // Blob / FormData: materialize bytes and boundary headers via Web Response.
  const materialized = new Response(rawBody);
  const contentType = materialized.headers.get('content-type');
  if (contentType && !headers.has('content-type')) {
    headers.set('content-type', contentType);
  }
  return materialized.arrayBuffer().then((buffer) => new Uint8Array(buffer));
}

/**
 * Parse and validate `input` + `init`. Returns synchronously for `GET`/buffer/stream
 * requests so no extra microtask delays transport dispatch before caller abort.
 */
export function normalizeSafeFetchInput(
  input: string | URL | Request,
  init: RequestInit | undefined,
): NormalizedSafeFetchRequest | Promise<NormalizedSafeFetchRequest> {
  let url: URL;
  let hasRawAuthorityAt = false;
  let method: string;
  let headers: Headers;
  let redirect: RequestRedirect;
  let signal: AbortSignal | undefined;
  let rawBody: BodyInit | null | undefined;

  if (input instanceof Request) {
    try {
      url = new URL(input.url);
    } catch {
      // Do not echo input.url or attach Node's URL TypeError (it retains `input` verbatim).
      throw new SafeFetchError('invalid-url', 'invalid request URL');
    }
    hasRawAuthorityAt = hasRawAuthorityAtSign(input.url);
    method = (init?.method ?? input.method).toUpperCase();
    headers =
      init?.headers !== undefined
        ? new Headers(init.headers)
        : new Headers(input.headers);
    redirect = init?.redirect ?? input.redirect;
    signal = init?.signal !== undefined ? (init.signal ?? undefined) : input.signal;
    if (init?.body !== undefined) {
      rawBody = init.body;
    } else if (input.body !== null) {
      if (input.bodyUsed) throw new TypeError('Request body has already been used');
      rawBody = input.body;
    }
  } else {
    try {
      url = input instanceof URL ? new URL(input.href) : new URL(input);
    } catch {
      // Do not echo raw input or attach Node's URL TypeError (it retains `input` verbatim).
      throw new SafeFetchError('invalid-url', 'invalid URL');
    }
    hasRawAuthorityAt = typeof input === 'string' && hasRawAuthorityAtSign(input);
    method = (init?.method ?? 'GET').toUpperCase();
    headers = init?.headers !== undefined ? new Headers(init.headers) : new Headers();
    redirect = init?.redirect ?? 'follow';
    signal = init?.signal ?? undefined;
    rawBody = init?.body;
  }

  if (redirect !== 'follow' && redirect !== 'manual' && redirect !== 'error') {
    throw new TypeError(`unsupported redirect mode: ${String(redirect)}`);
  }
  if (
    (method === 'GET' || method === 'HEAD') &&
    rawBody !== undefined &&
    rawBody !== null
  ) {
    throw new TypeError(`Request with ${method} method cannot have a body`);
  }
  if (signal?.aborted) throw abortReason(signal);

  const body = normalizeBodySyncOrAsync(rawBody, headers);
  if (isPromiseLike(body)) {
    return body.then((bytes) => ({
      url,
      hasRawAuthorityAt,
      method,
      headers,
      body: bytes,
      redirect,
      signal,
    }));
  }
  return { url, hasRawAuthorityAt, method, headers, body, redirect, signal };
}

function decorateFinalResponse(
  response: Response,
  finalUrl: URL,
  redirected: boolean,
): Response {
  const serialized = new URL(finalUrl.href);
  serialized.hash = '';
  Object.defineProperty(response, 'url', {
    value: serialized.href,
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(response, 'redirected', {
    value: redirected,
    enumerable: true,
    configurable: true,
  });
  return response;
}

/** Wrap the final response with `boundByteStream`, idle-timer touch/cleanup, `url`, and `redirected`. */
export function finalizeSafeFetchResponse(input: {
  readonly response: Response;
  readonly finalUrl: URL;
  readonly redirected: boolean;
  readonly signal: AbortSignal;
  readonly idle: IdleTimer | undefined;
  readonly maxResponseBytes: number;
  readonly end: () => void;
}): Response {
  const { response, finalUrl, redirected, signal, idle, maxResponseBytes, end } = input;
  if (!response.body) {
    end();
    return decorateFinalResponse(response, finalUrl, redirected);
  }
  const bounded = boundByteStream(response.body, {
    maxBytes: maxResponseBytes,
    signal,
    limitError: () =>
      new SafeFetchError(
        'response-too-large',
        `response body exceeded the ${maxResponseBytes}-byte limit`,
      ),
    onChunk: () => idle?.touch(),
    onEnd: end,
  });
  const wrapped = new Response(bounded, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  return decorateFinalResponse(wrapped, finalUrl, redirected);
}
