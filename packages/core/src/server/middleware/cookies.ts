import {
  type CookieDuplicatesPolicy,
  parseCookieHeader,
  readCookie,
} from '../../internal/cookie-header';
import { isUnsafeKey } from '../../internal/safe-json';

/**
 * The `Cookie` header as a record. Two cookies with one name collapse to the
 * **last** occurrence — a fact of the record shape, not a rule about cookies;
 * `parseCookieHeader` keeps both, and `defineCookie` lets a handle declare
 * which it wants.
 */
export function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const [key, value] of parseCookieHeader(header)) {
    // A cookie named `__proto__` would pollute the prototype chain.
    if (isUnsafeKey(key)) continue;
    cookies[key] = value;
  }
  return cookies;
}

export interface CookieOptions {
  maxAge?: number;
  path?: string;
  domain?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  /** How `get` resolves two cookies of this name; default `'last'`. */
  duplicates?: CookieDuplicatesPolicy;
}

export function serializeCookie(
  name: string,
  value: string,
  opts: CookieOptions = {},
): string {
  let cookie = `${name}=${encodeURIComponent(value)}`;
  if (opts.maxAge !== undefined) cookie += `; Max-Age=${opts.maxAge}`;
  if (opts.path) cookie += `; Path=${opts.path}`;
  if (opts.domain) cookie += `; Domain=${opts.domain}`;
  if (opts.secure) cookie += '; Secure';
  if (opts.httpOnly) cookie += '; HttpOnly';
  if (opts.sameSite) cookie += `; SameSite=${opts.sameSite}`;
  return cookie;
}

/** A cookie's name + options bundled into a typed read/set/clear handle. */
export interface CookieDef {
  /**
   * Read this cookie's value from a request (`undefined` if absent). With two
   * cookies of this name the answer follows the handle's `duplicates` policy.
   */
  get(req: Request): string | undefined;
  /** Every value of this name the request carries, in header order. */
  getAll(req: Request): string[];
  /** Build a `Set-Cookie` header value for `value` with the baked-in options. */
  set(value: string): string;
  /** Build a `Set-Cookie` header value that clears the cookie. */
  clear(): string;
}

/**
 * Bundle a cookie's name + options into a typed handle — define it once,
 * then `get` / `set` / `clear` without repeating the config at every call site.
 *
 * ```ts
 * const session = defineCookie({ name: 'sid', httpOnly: true, path: '/' });
 * session.get(req);        // string | undefined
 * session.set('abc123');   // → Set-Cookie value
 * session.clear();         // → Set-Cookie value (Max-Age=0)
 * ```
 */
export function defineCookie(config: CookieOptions & { name: string }): CookieDef {
  const { name, duplicates = 'last', ...options } = config;
  const getAll = (req: Request): string[] =>
    parseCookieHeader(req.headers.get('cookie')).flatMap(([key, value]) =>
      key === name ? [value] : [],
    );
  return {
    get(req) {
      return readCookie(req.headers.get('cookie'), name, { duplicates });
    },
    getAll,
    set(value) {
      return serializeCookie(name, value, options);
    },
    clear() {
      return serializeCookie(name, '', { ...options, maxAge: 0 });
    },
  };
}
