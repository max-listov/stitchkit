/**
 * SSRF-guarded, DNS-pinned outbound fetch (`createSafeFetch`) and the internal
 * wrappers (`fetchGuarded`, `fetchPinnedDocument`, `readCapped`) sharing the
 * same security boundary across OAuth CIMD, media tools and CLI updaters.
 *
 * Node/Bun server-only (`node:dns`, `node:net`, `node:http`, `node:https`,
 * `node:zlib`) — never import from a browser-safe entrypoint.
 */
import { abortReason, linkAbortSignals } from './abort-race';
import { readBoundedBody, readBoundedChunks } from './bounded-body';
import { assertTimerMs, startIdleTimer } from './deadline';
import { HTTP_REDIRECT_STATUSES, hasRawAuthorityAtSign } from './http-url';
import type { PinnedTransport } from './pinned-http';
import * as pinnedHttp from './pinned-http';
import {
  assertNonNegativeSafeInteger,
  assertPositiveSafeInteger,
} from './positive-integer';
import type { SafeFetch, SafeFetchOptions } from './safe-fetch';
import { SafeFetchError } from './safe-fetch-error';
import {
  type ParsedPrivateHostAllowlist,
  parseAllowPrivateHosts,
  resolveHopAddress,
  type SafeFetchLookup,
  stripCrossOriginHeaders,
} from './safe-fetch-policy';
import { finalizeSafeFetchResponse, normalizeSafeFetchInput } from './safe-fetch-request';

/** Default maximum redirect hops followed and independently re-validated. */
const DEFAULT_MAX_REDIRECTS = 5;
/** Default header deadline across DNS, connects, and all redirect hops combined. */
const DEFAULT_TIMEOUT_MS = 15_000;
/** Default body-consumption deadline after final headers arrive. */
const DEFAULT_BODY_TIMEOUT_MS = 120_000;
/** Default decoded response body cap (16 MiB) per I10. */
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Internal streaming default ceiling for CLI/media callers enforcing their own cap up to 256 MiB. */
const GUARDED_DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024 * 1024;

const ENTITY_HEADERS_DROPPED_ON_GET = [
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
  'transfer-encoding',
];

interface InternalSafeFetchOptions extends SafeFetchOptions {
  /** Internal test seam replacing the pinned socket hop; never exported publicly. */
  transport?: PinnedTransport;
}

interface ResolvedSafeFetchConfig {
  readonly timeoutMs: number;
  readonly bodyTimeoutMs: number;
  readonly idleTimeoutMs: number | undefined;
  readonly maxRedirects: number;
  readonly maxResponseBytes: number;
  readonly requireHttps: boolean;
  readonly allowlist: ParsedPrivateHostAllowlist;
  readonly decompress: boolean;
  readonly lookup: SafeFetchLookup | undefined;
  readonly transport: PinnedTransport | undefined;
}

function validateSafeFetchOptions(
  options: InternalSafeFetchOptions,
): ResolvedSafeFetchConfig {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
  assertTimerMs('timeoutMs', timeoutMs);
  assertTimerMs('bodyTimeoutMs', bodyTimeoutMs);
  assertTimerMs('idleTimeoutMs', options.idleTimeoutMs);
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  assertNonNegativeSafeInteger('maxRedirects', maxRedirects);
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  assertPositiveSafeInteger('maxResponseBytes', maxResponseBytes);
  if (options.requireHttps !== undefined && typeof options.requireHttps !== 'boolean') {
    throw new TypeError('requireHttps must be a boolean');
  }
  if (options.decompress !== undefined && typeof options.decompress !== 'boolean') {
    throw new TypeError('decompress must be a boolean');
  }
  if (options.lookup !== undefined && typeof options.lookup !== 'function') {
    throw new TypeError('lookup must be a function');
  }
  const allowlist = parseAllowPrivateHosts(options.allowPrivateHosts);
  return {
    timeoutMs,
    bodyTimeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
    maxRedirects,
    maxResponseBytes,
    requireHttps: options.requireHttps ?? false,
    allowlist,
    decompress: options.decompress ?? true,
    lookup: options.lookup,
    transport: options.transport,
  };
}

/** Internal factory accepting the test `transport` seam while sharing the public engine. */
export function createSafeFetchWithTransport(
  options: InternalSafeFetchOptions = {},
): SafeFetch {
  const cfg = validateSafeFetchOptions(options);

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const normalized = normalizeSafeFetchInput(input, init);
    const req = normalized instanceof Promise ? await normalized : normalized;
    if (req.signal?.aborted) throw abortReason(req.signal);

    const controller = new AbortController();
    const { signal, release } = req.signal
      ? linkAbortSignals(req.signal, controller.signal)
      : { signal: controller.signal, release: () => undefined };
    const headerTimer = setTimeout(() => {
      controller.abort(
        new SafeFetchError(
          'timeout',
          `fetch did not produce response headers within ${cfg.timeoutMs}ms`,
        ),
      );
    }, cfg.timeoutMs);
    headerTimer.unref?.();
    const idle =
      cfg.idleTimeoutMs === undefined
        ? undefined
        : startIdleTimer(
            cfg.idleTimeoutMs,
            () =>
              controller.abort(
                new SafeFetchError(
                  'idle-timeout',
                  `fetch received nothing for ${cfg.idleTimeoutMs}ms`,
                ),
              ),
            { unref: true },
          );
    const transport = cfg.transport ?? pinnedHttp.requestPinned;
    let settled = false;
    try {
      let currentUrl = req.url;
      let currentHasRawAuthorityAt = req.hasRawAuthorityAt;
      let currentMethod = req.method;
      let currentBody = req.body;
      const currentHeaders = new Headers(req.headers);
      let allowlistEligible = cfg.allowlist.mode === 'list';

      for (let hop = 0; hop <= cfg.maxRedirects; hop += 1) {
        const { resolved, nextAllowlistEligible } = await resolveHopAddress({
          url: currentUrl,
          hasRawAuthorityAt: currentHasRawAuthorityAt,
          allowlist: cfg.allowlist,
          allowlistEligible,
          requireHttps: cfg.requireHttps,
          signal,
          lookup: cfg.lookup,
        });
        allowlistEligible = nextAllowlistEligible;

        const res = await transport(currentUrl, resolved, signal, {
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          decompress: cfg.decompress,
          maxResponseBytes: cfg.maxResponseBytes,
        });
        idle?.touch();

        const location = HTTP_REDIRECT_STATUSES.has(res.status)
          ? res.headers.get('location')
          : null;
        if (location === null || location.length === 0 || req.redirect === 'manual') {
          settled = true;
          clearTimeout(headerTimer);
          const bodyTimer = setTimeout(() => {
            controller.abort(
              new SafeFetchError(
                'body-timeout',
                `fetch body was not consumed within ${cfg.bodyTimeoutMs}ms`,
              ),
            );
          }, cfg.bodyTimeoutMs);
          bodyTimer.unref?.();
          return finalizeSafeFetchResponse({
            response: res,
            finalUrl: currentUrl,
            redirected: hop > 0,
            signal,
            idle,
            maxResponseBytes: cfg.maxResponseBytes,
            end: () => {
              idle?.stop();
              clearTimeout(bodyTimer);
              release();
            },
          });
        }

        await res.body?.cancel().catch(() => undefined);
        if (req.redirect === 'error') {
          throw new SafeFetchError(
            'redirect-limit',
            'redirects are disallowed for this request',
          );
        }
        if (hop === cfg.maxRedirects) {
          throw new SafeFetchError('redirect-limit', 'too many redirects');
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          // Do not attach Node's URL TypeError as cause — it retains the raw Location verbatim.
          throw new SafeFetchError(
            'redirect-invalid',
            'redirect returned an unparseable Location header',
          );
        }
        const nextHasRawAuthorityAt = hasRawAuthorityAtSign(location, currentUrl);
        const switchesToGet =
          (res.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
          ((res.status === 301 || res.status === 302) && currentMethod === 'POST');
        if (switchesToGet) {
          if (currentBody instanceof ReadableStream) {
            await currentBody.cancel().catch(() => undefined);
          }
          currentMethod = 'GET';
          currentBody = null;
          for (const header of ENTITY_HEADERS_DROPPED_ON_GET)
            currentHeaders.delete(header);
        } else if (currentBody instanceof ReadableStream) {
          throw new SafeFetchError(
            'redirect-invalid',
            `cannot replay a streaming request body across HTTP ${res.status} redirect`,
          );
        }
        if (nextUrl.origin !== currentUrl.origin) {
          stripCrossOriginHeaders(currentHeaders);
        }
        currentUrl = nextUrl;
        currentHasRawAuthorityAt = nextHasRawAuthorityAt;
      }
      throw new SafeFetchError('redirect-limit', 'too many redirects');
    } finally {
      if (!settled) {
        clearTimeout(headerTimer);
        idle?.stop();
        release();
      }
    }
  };
}

/** Validate that `url` is `http(s)`, has no credentials, and resolves only to public addresses. */
export async function assertPublicUrl(url: URL, signal?: AbortSignal): Promise<void> {
  await resolveHopAddress({
    url,
    allowlist: { mode: 'none' },
    allowlistEligible: false,
    requireHttps: false,
    signal,
    lookup: undefined,
  });
}

export interface GuardedFetchOptions {
  timeoutMs?: number;
  bodyTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxRedirects?: number;
  maxResponseBytes?: number;
  requireHttps?: boolean;
  decompress?: boolean;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  lookup?: SafeFetchLookup;
  transport?: PinnedTransport;
}

/** Internal streaming wrapper delegating directly to {@link createSafeFetch}. */
export async function fetchGuarded(
  start: URL | string,
  allowPrivate: boolean | readonly string[],
  options: GuardedFetchOptions = {},
): Promise<Response> {
  const safeFetch = createSafeFetchWithTransport({
    timeoutMs: options.timeoutMs,
    bodyTimeoutMs: options.bodyTimeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
    maxRedirects: options.maxRedirects,
    maxResponseBytes: options.maxResponseBytes ?? GUARDED_DEFAULT_MAX_RESPONSE_BYTES,
    requireHttps: options.requireHttps,
    allowPrivateHosts: allowPrivate,
    decompress: options.decompress,
    lookup: options.lookup,
    transport: options.transport,
  });
  return safeFetch(start, {
    ...(options.headers && { headers: options.headers }),
    ...(options.signal && { signal: options.signal }),
  });
}

export interface PinnedDocumentFetchOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  /** Require TLS on the initial URL and every redirect hop. */
  requireHttps?: boolean;
}

export interface PinnedDocumentResponse {
  status: number;
  headers: Headers;
  body: Uint8Array;
  url: URL;
}

/**
 * Fetch a small public document through the single safe-fetch boundary under one
 * shared total deadline (headers + body) and a bounded byte read (`readBoundedBody`).
 */
export async function fetchPinnedDocument(
  start: URL,
  options: PinnedDocumentFetchOptions,
): Promise<PinnedDocumentResponse> {
  assertPositiveSafeInteger('maxBytes', options.maxBytes);
  assertTimerMs('timeoutMs', options.timeoutMs, { absent: 'refused' });
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  assertNonNegativeSafeInteger('maxRedirects', maxRedirects);

  const safeFetch = createSafeFetchWithTransport({
    timeoutMs: options.timeoutMs,
    bodyTimeoutMs: options.timeoutMs,
    maxRedirects,
    maxResponseBytes: options.maxBytes,
    requireHttps: options.requireHttps ?? false,
  });
  const totalSignal = AbortSignal.timeout(options.timeoutMs);
  const response = await safeFetch(start, {
    headers: { accept: 'application/json', ...options.headers },
    signal: totalSignal,
  });
  const body = await readBoundedBody(response.body, {
    maxBytes: options.maxBytes,
    signal: totalSignal,
    limitError: () =>
      new SafeFetchError(
        'response-too-large',
        'response body exceeds configured byte limit',
      ),
  });
  return {
    status: response.status,
    headers: response.headers,
    body,
    url: response.url ? new URL(response.url) : start,
  };
}

/**
 * Read a response body into a buffer, returning `null` if it exceeds `max` bytes
 * (including when the safe-fetch streaming bound already tripped `response-too-large`).
 */
export async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  try {
    const result = await readBoundedChunks(res.body, { maxBytes: max });
    return result.kind === 'over-limit' ? null : Buffer.concat(result.chunks);
  } catch (error) {
    if (SafeFetchError.is(error) && error.reason === 'response-too-large') return null;
    throw error;
  }
}
