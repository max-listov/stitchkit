/**
 * Every `name=value` pair of a `Cookie` header, in header order, duplicates
 * kept. The order is the browser's (RFC 6265 §5.4: longer path first, then
 * earlier creation time) and a server "SHOULD NOT rely upon" it (§4.2.2) — so
 * this list is what a reader consults when it needs to see *all* candidates
 * rather than the one the order happened to put last.
 */
export function parseCookieHeader(
  header: string | null,
  options: { raw?: boolean } = {},
): Array<[string, string]> {
  if (!header) return [];
  const pairs: Array<[string, string]> = [];
  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=');
    // A segment with no `=` is not a cookie — skip it rather than store `''`.
    if (eq === -1) continue;
    const key = pair.slice(0, eq).trim();
    if (!key) continue;
    const raw = pair.slice(eq + 1).trim();
    if (options.raw) {
      pairs.push([key, raw]);
      continue;
    }
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      // Not percent-encoded — the raw text is the value.
    }
    pairs.push([key, value]);
  }
  return pairs;
}

/**
 * What `get` answers when the request carries more than one cookie of this
 * name. The browser decides their order, so `'last'` and `'first'` are each a
 * coin the browser flips; they exist so an application can *name* the
 * behaviour it relies on. `'reject'` refuses to flip it: two **different**
 * values yield `undefined`, so a session reader sees "no session" instead of
 * a session that works in one browser and not another. Two identical values
 * are one value — a host cookie and a parent-domain cookie set by the same
 * application — and are returned.
 */
export type CookieDuplicatesPolicy = 'last' | 'first' | 'reject';

/** Select one cookie from the original Cookie header. Conflicting duplicates are rejected by default. */
export function readCookie(
  header: string | null,
  name: string,
  options: { duplicates?: CookieDuplicatesPolicy; raw?: boolean } = {},
): string | undefined {
  const { duplicates = 'reject' } = options;
  let found: string | undefined;
  for (const [key, value] of parseCookieHeader(header, options)) {
    if (key !== name) continue;
    if (duplicates === 'first') return value;
    if (duplicates !== 'last' && found !== undefined && found !== value) return undefined;
    found = value;
  }
  return found;
}
