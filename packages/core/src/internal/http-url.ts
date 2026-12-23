/**
 * Browser-safe HTTP URL helpers shared by `safe-fetch` and `tools/connections`:
 * standard HTTP redirect status codes, RFC 9110 §4.2.4 raw authority `@`
 * detection (catching empty userinfo delimiters that WHATWG `URL` strips), and
 * strictly idempotent URL sanitization for error diagnostics.
 */

/** Standard HTTP redirect status codes (RFC 9110 §15.4). */
export const HTTP_REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

const REDACTED_SCHEME_URL = /^(?!https?:)[a-z][a-z0-9+.-]*:\[redacted\]$/i;

function preprocessWhatwgUrl(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end -= 1;
  return raw.slice(start, end).replace(/[\t\n\r]/g, '');
}

/**
 * Detect a raw `@` authority userinfo delimiter (such as `https://:@host` or `//:@host`)
 * that WHATWG `new URL()` strips to empty `username`/`password` while RFC 9110 §4.2.4 forbids it.
 */
export function hasRawAuthorityAtSign(rawUrl: string, baseUrl?: string | URL): boolean {
  const trimmed = preprocessWhatwgUrl(rawUrl);
  let rest: string | undefined;
  const schemeMatch = /^(https?):/i.exec(trimmed);
  if (schemeMatch) {
    const afterScheme = trimmed.slice(schemeMatch[0].length);
    const schemeLower = `${(schemeMatch[1] ?? '').toLowerCase()}:`;
    const baseProtocol =
      baseUrl === undefined
        ? undefined
        : (typeof baseUrl === 'string' ? new URL(baseUrl) : baseUrl).protocol;
    if (/^[/\\]{2}/.test(afterScheme)) {
      rest = afterScheme.replace(/^[/\\]+/, '');
    } else if (baseProtocol === undefined || baseProtocol !== schemeLower) {
      rest = afterScheme.replace(/^[/\\]+/, '');
    }
  } else if (baseUrl !== undefined && /^[/\\]{2}/.test(trimmed)) {
    rest = trimmed.replace(/^[/\\]+/, '');
  }
  if (rest === undefined) {
    return typeof baseUrl === 'string' && hasRawAuthorityAtSign(baseUrl);
  }
  const authorityEnd = rest.search(/[/?#\\]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return authority.includes('@');
}

/**
 * Strip credentials, query parameters, and fragments from a URL before storing or
 * reporting it in errors. Strictly idempotent across repeated calls, including WHATWG
 * special schemes (`ftp:`, `ws:`, `wss:`) whose redacted form cannot be re-parsed.
 */
export function sanitizeHttpUrl(input: URL | string): string {
  if (typeof input === 'string') {
    if (input === '[invalid-url]') return input;
    if (REDACTED_SCHEME_URL.test(input)) return input.toLowerCase();
  }
  let url: URL;
  if (input instanceof URL) {
    url = input;
  } else {
    try {
      url = new URL(input);
    } catch {
      return '[invalid-url]';
    }
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return `${url.origin}${url.pathname}`;
  }
  return `${url.protocol}[redacted]`;
}
