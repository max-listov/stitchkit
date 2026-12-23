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
  /**
   * Enforce RFC 6265bis `__Host-` invariants (`secure: true`, `path: '/'`, no `domain`)
   * at `defineCookie` construction time. Applied automatically whenever `name` starts
   * with `__Host-` (case-insensitive).
   */
  hostOnly?: boolean;
}

const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function hasCookieAttributeControlOrSemicolon(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x3b) return true;
  }
  return false;
}

function assertCookieConfig(name: string, options: CookieOptions): void {
  if (typeof name !== 'string' || !COOKIE_NAME_PATTERN.test(name)) {
    throw new TypeError(
      `[stitchkit] defineCookie: invalid cookie name ${JSON.stringify(name)}`,
    );
  }
  if (options.path !== undefined && hasCookieAttributeControlOrSemicolon(options.path)) {
    throw new TypeError(
      '[stitchkit] defineCookie: `path` must not contain semicolons or control characters',
    );
  }
  if (
    options.domain !== undefined &&
    hasCookieAttributeControlOrSemicolon(options.domain)
  ) {
    throw new TypeError(
      '[stitchkit] defineCookie: `domain` must not contain semicolons or control characters',
    );
  }
  const requiresHostInvariants =
    options.hostOnly === true || name.toLowerCase().startsWith('__host-');
  if (requiresHostInvariants) {
    if (options.secure !== true) {
      throw new Error(
        `[stitchkit] defineCookie("${name}"): __Host- / hostOnly cookies require \`secure: true\`.`,
      );
    }
    if (options.path !== '/') {
      throw new Error(
        `[stitchkit] defineCookie("${name}"): __Host- / hostOnly cookies require \`path: '/'\`.`,
      );
    }
    if (options.domain !== undefined) {
      throw new Error(
        `[stitchkit] defineCookie("${name}"): __Host- / hostOnly cookies must not set \`domain\`.`,
      );
    }
  }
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
  const { name, duplicates = 'last', hostOnly, ...options } = config;
  assertCookieConfig(name, {
    ...options,
    ...(hostOnly !== undefined ? { hostOnly } : {}),
  });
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
