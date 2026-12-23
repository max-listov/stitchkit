import { isLoopbackHostname } from '../../internal/loopback-host';

/** Canonical default OpenRouter API v1 base URL. */
export const OPENROUTER_API_BASE_URL = 'https://openrouter.ai/api/v1' as const;

const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/iu;
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/iu;
/** A `baseUrl` naming the chat endpoint rather than the API root every path appends its endpoint to. */
const CHAT_ENDPOINT_SUFFIX = /\/chat\/completions\/*$/iu;

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Query parameter map accepted by OpenRouter URL helpers and generic requests. */
export type OpenRouterQueryParams =
  | Readonly<Record<string, string | number | boolean | undefined>>
  | URLSearchParams;

/**
 * Validate an OpenRouter API root URL — the one rule every OpenRouter path (chat, catalog,
 * non-chat) applies: `https:`, or `http:` to a loopback host only (the key would otherwise
 * travel in clear text); no embedded credentials, query string or fragment, which would
 * otherwise ride along on every request. It is the API root: every path, chat included, appends
 * its own endpoint to it, so a `baseUrl` ending in `/chat/completions` is refused.
 */
export function validateOpenRouterBaseUrl(raw?: string): URL {
  const candidate = raw ?? OPENROUTER_API_BASE_URL;
  if (
    typeof candidate !== 'string' ||
    candidate.trim().length === 0 ||
    !URL.canParse(candidate)
  ) {
    throw new TypeError('Invalid OpenRouter baseUrl');
  }
  const url = new URL(candidate);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError(
      `OpenRouter baseUrl must use https: (or http: to a loopback host), received "${url.protocol}"`,
    );
  }
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    throw new TypeError(
      'OpenRouter baseUrl must use https: unless it names a loopback host (localhost, 127.0.0.0/8, [::1])',
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new TypeError('OpenRouter baseUrl must not contain embedded credentials');
  }
  // `href` keeps an empty `?`/`#` that `search`/`hash` report as ''.
  if (url.href.includes('?')) {
    throw new TypeError('OpenRouter baseUrl must not contain a query string');
  }
  if (url.href.includes('#')) {
    throw new TypeError('OpenRouter baseUrl must not contain a URL fragment');
  }
  if (CHAT_ENDPOINT_SUFFIX.test(url.pathname)) {
    throw new TypeError(
      `OpenRouter baseUrl must be the API root (such as ${OPENROUTER_API_BASE_URL}), not the /chat/completions endpoint: every path appends its own endpoint`,
    );
  }
  return url;
}

/** Validate an HTTP(S) media or callback URL without embedded credentials. */
export function assertOpenRouterHttpUrl(name: string, value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || !URL.canParse(value)) {
    throw new TypeError(`${name} must be a valid http: or https: URL`);
  }
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`${name} must use http: or https: protocol`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new TypeError(`${name} must not contain embedded credentials`);
  }
  return value.trim();
}

/** Validate a single path segment identifier (such as a video job id) against traversal or injection. */
export function assertOpenRouterPathSegment(name: string, value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    hasControlOrWhitespace(trimmed) ||
    ENCODED_TRAVERSAL.test(trimmed)
  ) {
    throw new TypeError(`Invalid OpenRouter ${name}`);
  }
  return trimmed;
}

/** Resolve a validated relative OpenRouter path and optional query onto a validated `baseUrl`. */
export function resolveOpenRouterUrl(
  baseUrl: string | undefined,
  path: string,
  query?: OpenRouterQueryParams,
): URL {
  const base = validateOpenRouterBaseUrl(baseUrl);
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    SCHEME_PREFIX.test(path) ||
    path.startsWith('//') ||
    path.includes('\\') ||
    path.includes('?') ||
    path.includes('#') ||
    hasControlOrWhitespace(path) ||
    ENCODED_TRAVERSAL.test(path)
  ) {
    throw new TypeError(
      'OpenRouter path must be a relative endpoint path without scheme or query',
    );
  }
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const segments = normalized.slice(1).split('/');
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === '.' || segment === '..',
    )
  ) {
    throw new TypeError('OpenRouter path must not contain empty or traversal segments');
  }
  const basePath = base.pathname.replace(/\/+$/u, '');
  const resolved = new URL(base.toString());
  resolved.pathname = `${basePath}${normalized}`;
  if (
    resolved.origin !== base.origin ||
    (basePath.length > 0 && !resolved.pathname.startsWith(`${basePath}/`))
  ) {
    throw new TypeError('OpenRouter path escaped baseUrl scope');
  }
  if (query instanceof URLSearchParams) {
    for (const [key, value] of query.entries()) {
      resolved.searchParams.append(key, value);
    }
  } else if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new TypeError(
          `OpenRouter query parameter "${key}" must be a finite number`,
        );
      }
      resolved.searchParams.set(key, String(value));
    }
  }
  return resolved;
}
