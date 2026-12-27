/**
 * Pure Web-Fetch allowlist reverse proxy for forwarding requests from a web
 * server role to an internal API server role.
 *
 * Uses only standard Web Fetch primitives (`Request`, `Response`, `Headers`,
 * `URL`, `fetch`) with zero Node built-ins, zero Zod, and zero framework imports
 * so it stays clean on `stitchkit/http` across Bun, Node, Edge, browsers, and
 * React Native / Hermes (ADR 0060, PRINCIPLES I6).
 */
import { assertPositiveSafeInteger } from './positive-integer';
import { forwardedClient } from './request';

/** Default request headers forwarded to the API role. */
export const DEFAULT_PROXY_REQUEST_HEADERS: readonly string[] = [
  'accept',
  'accept-language',
  'content-type',
  'authorization',
  'cookie',
  'origin',
  'sec-fetch-site',
  'range',
  'if-none-match',
  'if-modified-since',
];

/** Default response headers forwarded back to the browser. */
export const DEFAULT_PROXY_RESPONSE_HEADERS: readonly string[] = [
  'content-type',
  'cache-control',
  'etag',
  'last-modified',
  'content-disposition',
  'content-range',
  'accept-ranges',
  'retry-after',
  'www-authenticate',
  'x-request-id',
];

const FORBIDDEN_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'forwarded',
  'x-real-ip',
  'content-length',
]);

const FORBIDDEN_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'set-cookie',
  'location',
  'content-length',
  'content-encoding',
]);

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Fetch function signature accepted by {@link ForwardToApiOptions} and {@link ApiProxyConfig}. */
export type ProxyFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Per-call options for {@link forwardToApi}. */
export interface ForwardToApiOptions {
  /** Additional request header names allowed beyond {@link DEFAULT_PROXY_REQUEST_HEADERS}. */
  readonly extraRequestHeaders?: readonly string[];
  /** Additional response header names allowed beyond {@link DEFAULT_PROXY_RESPONSE_HEADERS}. */
  readonly extraResponseHeaders?: readonly string[];
  /**
   * How many proxies you run stand between the visitor and this server. Each one
   * appends the address it was called from to `x-forwarded-for`, so the entry this
   * many places from the right is the visitor, and it goes to the API role as the
   * whole header. The API reads it when its `trustProxy` accepts this server.
   *
   * Unset, the API role gets no address: a web server without a proxy in front hands
   * its route the header exactly as the visitor wrote it. Set it only when this server
   * cannot be reached around those proxies.
   */
  readonly trustedProxies?: number;
  /** Optional custom `fetch` implementation for tests or instrumented transports. */
  readonly fetch?: ProxyFetch;
}

/** Configuration for {@link createApiProxy}. */
export interface ApiProxyConfig extends ForwardToApiOptions {
  /** Internal API base URL (`http:` or `https:`, e.g. `'http://127.0.0.1:4000'`). */
  readonly apiUrl: string;
}

function parseApiBaseUrl(apiUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(apiUrl);
  } catch (cause) {
    throw new TypeError(
      `[stitchkit] api proxy: invalid apiUrl ${JSON.stringify(apiUrl)}`,
      {
        cause,
      },
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(
      `[stitchkit] api proxy: apiUrl must use http: or https: (got ${parsed.protocol})`,
    );
  }
  return parsed;
}

function validateHeaderList(
  extra: readonly string[] | undefined,
  defaults: readonly string[],
  forbidden: ReadonlySet<string>,
  forbidForwardedPrefix: boolean,
  label: string,
): readonly string[] {
  if (!extra || extra.length === 0) return defaults;
  const merged = new Set(defaults);
  for (const rawName of extra) {
    const name = rawName.trim().toLowerCase();
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new TypeError(
        `[stitchkit] api proxy: invalid header name ${JSON.stringify(rawName)} in ${label}`,
      );
    }
    if (
      forbidden.has(name) ||
      (forbidForwardedPrefix &&
        (name.startsWith('x-forwarded-') || name.startsWith('proxy-')))
    ) {
      throw new Error(
        `[stitchkit] api proxy: forbidden hop-by-hop or spoofing header "${name}" in ${label}`,
      );
    }
    merged.add(name);
  }
  return [...merged];
}

/** Strip internal API origin from same-origin redirects and prevent protocol-relative `//` open redirects. */
function publicLocation(location: string, apiBase: URL): string {
  let redirect: URL;
  try {
    redirect = new URL(location, apiBase);
  } catch {
    return location;
  }
  if (redirect.origin !== apiBase.origin) {
    return location;
  }
  const safePath = redirect.pathname.startsWith('//')
    ? `/${redirect.pathname.replace(/^\/+/, '')}`
    : redirect.pathname;
  return `${safePath}${redirect.search}${redirect.hash}`;
}

function readSetCookies(headers: Headers): readonly string[] {
  const getter: unknown = Reflect.get(headers, 'getSetCookie');
  if (typeof getter === 'function') {
    const result: unknown = Reflect.apply(getter, headers, []);
    if (Array.isArray(result)) {
      return result.filter((item): item is string => typeof item === 'string');
    }
  }
  const fallback = headers.get('set-cookie');
  return fallback !== null ? [fallback] : [];
}

function compileProxy(config: ApiProxyConfig): (request: Request) => Promise<Response> {
  const base = parseApiBaseUrl(config.apiUrl);
  const requestHeadersList = validateHeaderList(
    config.extraRequestHeaders,
    DEFAULT_PROXY_REQUEST_HEADERS,
    FORBIDDEN_REQUEST_HEADERS,
    true,
    'extraRequestHeaders',
  );
  const responseHeadersList = validateHeaderList(
    config.extraResponseHeaders,
    DEFAULT_PROXY_RESPONSE_HEADERS,
    FORBIDDEN_RESPONSE_HEADERS,
    false,
    'extraResponseHeaders',
  );
  const { trustedProxies } = config;
  if (trustedProxies !== undefined) {
    assertPositiveSafeInteger('ForwardToApiOptions.trustedProxies', trustedProxies);
  }
  const fetcher: ProxyFetch =
    config.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async (request: Request): Promise<Response> => {
    const incoming = new URL(request.url);
    // Reject protocol-relative paths (`//evil.test/steal`) and backslashes that
    // could resolve to a foreign origin under `new URL(path, base)` (SSRF guard).
    if (incoming.pathname.startsWith('//') || incoming.pathname.includes('\\')) {
      return new Response(null, { status: 400 });
    }
    const target = new URL(`${incoming.pathname}${incoming.search}`, base);
    if (target.origin !== base.origin) {
      return new Response(null, { status: 400 });
    }

    const headers = new Headers();
    for (const name of requestHeadersList) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const visitor = trustedProxies && forwardedClient(request, trustedProxies);
    if (visitor) headers.set('x-forwarded-for', visitor);

    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers,
      signal: request.signal,
      redirect: 'manual',
    };
    const hasBody =
      request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
    if (hasBody) {
      init.body = request.body;
      init.duplex = 'half';
    }

    const response = await fetcher(target, init);

    const responseHeaders = new Headers();
    for (const name of responseHeadersList) {
      const value = response.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    const location = response.headers.get('location');
    if (location !== null) {
      responseHeaders.set('location', publicLocation(location, base));
    }
    for (const cookie of readSetCookies(response.headers)) {
      responseHeaders.append('set-cookie', cookie);
    }
    const length = response.headers.get('content-length');
    if (length !== null && !response.headers.has('content-encoding')) {
      responseHeaders.set('content-length', length);
    }

    const bodyLessStatus =
      response.status === 204 || response.status === 205 || response.status === 304;
    return new Response(bodyLessStatus ? null : response.body, {
      status: response.status,
      headers: responseHeaders,
    });
  };
}

/**
 * Create a reusable Web-Fetch allowlist reverse proxy targeting `config.apiUrl`,
 * validating URL and header allowlists once at construction time.
 */
export function createApiProxy(
  config: ApiProxyConfig,
): (request: Request) => Promise<Response> {
  return compileProxy(config);
}

/**
 * Forward one Web-Fetch `Request` to `apiUrl` through the explicit header
 * allowlist, preserving multiple `Set-Cookie` headers, rewriting same-origin
 * `Location` headers safely, streaming request bodies, and blocking SSRF `//`
 * path overrides.
 */
export function forwardToApi(
  request: Request,
  apiUrl: string,
  options?: ForwardToApiOptions,
): Promise<Response> {
  return compileProxy({ apiUrl, ...options })(request);
}
