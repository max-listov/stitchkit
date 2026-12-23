import { assertNonNegativeSafeInteger } from './positive-integer';
import { digestBytes } from './stable-digest';

const utf8 = new TextEncoder();

/** All durations are in whole seconds. A shared cache always requires explicit public scope. */
export type CachePolicy =
  | {
      scope: 'no-store';
      maxAge?: never;
      sMaxAge?: never;
      staleWhileRevalidate?: never;
      staleIfError?: never;
      mustRevalidate?: never;
    }
  | ({
      /** Browser freshness in seconds. */
      maxAge: number;
      staleWhileRevalidate?: number;
      staleIfError?: number;
      mustRevalidate?: boolean;
    } & ({ scope: 'private'; sMaxAge?: never } | { scope: 'public'; sMaxAge?: number }));

function directives(policy: CachePolicy): string {
  const { scope, maxAge, sMaxAge, staleIfError, staleWhileRevalidate, mustRevalidate } =
    policy;
  if (scope === 'no-store') {
    if (Object.keys(policy).some((key) => key !== 'scope'))
      throw new TypeError('no-store cannot include cache directives');
    return scope;
  }
  if (scope !== 'private' && scope !== 'public')
    throw new TypeError('Invalid cache scope');
  if (scope !== 'public' && sMaxAge !== undefined)
    throw new TypeError('sMaxAge requires public scope');
  if (mustRevalidate !== undefined && typeof mustRevalidate !== 'boolean')
    throw new TypeError('mustRevalidate must be a boolean');
  if (
    mustRevalidate &&
    (staleWhileRevalidate !== undefined || staleIfError !== undefined)
  )
    throw new TypeError('mustRevalidate conflicts with stale directives');
  assertNonNegativeSafeInteger('maxAge', maxAge, RangeError, { absent: 'refused' });
  const parts = [scope, `max-age=${maxAge}`];
  for (const [name, value] of [
    ['s-maxage', sMaxAge],
    ['stale-while-revalidate', staleWhileRevalidate],
    ['stale-if-error', staleIfError],
  ] as const) {
    if (value === undefined) continue;
    assertNonNegativeSafeInteger(name, value, RangeError);
    parts.push(`${name}=${value}`);
  }
  if (mustRevalidate) parts.push('must-revalidate');
  return parts.join(', ');
}

/** Build Cache-Control for a dynamic resource. The numeric form defaults to public. */
export function cacheHeaders(policy: CachePolicy): Record<string, string>;
export function cacheHeaders(
  maxAge: number,
  scope?: 'public' | 'private',
): Record<string, string>;
export function cacheHeaders(
  input: number | CachePolicy,
  scope?: 'public' | 'private',
): Record<string, string> {
  if (typeof input !== 'number' && scope !== undefined)
    throw new TypeError('Specify cache scope only once');
  const policy =
    typeof input === 'number'
      ? { scope: scope === undefined ? 'public' : scope, maxAge: input }
      : input;
  return { 'Cache-Control': directives(policy) };
}

/** Build a weak ETag from representation content or from file size and mtime. */
export function weakETag(content: string | Uint8Array): string;
export function weakETag(size: number, mtimeMs: number): string;
export function weakETag(
  contentOrSize: string | Uint8Array | number,
  modifiedAt?: number,
): string {
  if (typeof contentOrSize === 'number') {
    if (
      typeof modifiedAt !== 'number' ||
      !Number.isFinite(contentOrSize) ||
      !Number.isFinite(modifiedAt)
    )
      throw new TypeError('weakETag(size, mtimeMs) requires finite numbers');
    return `W/"${contentOrSize.toString(16)}-${Math.floor(modifiedAt).toString(16)}"`;
  }
  if (modifiedAt !== undefined)
    throw new TypeError('weakETag(content) takes one argument');
  const bytes =
    typeof contentOrSize === 'string' ? utf8.encode(contentOrSize) : contentOrSize;
  if (!(bytes instanceof Uint8Array))
    throw new TypeError('weakETag expects a string, Uint8Array, or (size, mtimeMs)');
  return `W/"${bytes.byteLength.toString(16)}-${digestBytes(bytes)}"`;
}

// RFC 9110 §§8.8.3, 13.1.2. A comma inside an opaque tag belongs to that tag.
// Validate the whole list before accepting a match, including its trailing members.
export function matchesIfNoneMatch(value: string, etag: string | undefined): boolean {
  const list = value.trim();
  if (list === '*') return true;
  if (etag === undefined) return false;
  const target = etag.replace(/^W\//, '');
  const member = /(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")[ \t]*(?:,|$)/y;
  let found = false;
  for (let offset = 0; offset < list.length; ) {
    const c = list[offset];
    if (c === ',' || c === ' ' || c === '\t') {
      offset++;
      continue;
    }
    member.lastIndex = offset;
    const match = member.exec(list);
    if (!match) return false;
    if (match[1] === target) found = true;
    offset = member.lastIndex;
  }
  return found;
}

/** Apply If-None-Match to an already authorized representation. Never buffers the body. */
export function conditionalResponse(request: Request, response: Response): Response {
  const head = request.method === 'HEAD';
  if (!head && request.method !== 'GET') return response;
  const { headers, status, statusText } = response;
  const condition = request.headers.get('if-none-match');
  const tag = headers.get('etag');
  const unchanged =
    status === 200 &&
    condition !== null &&
    tag !== null &&
    /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag) &&
    !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(headers.get('cache-control') ?? '') &&
    matchesIfNoneMatch(condition, tag);
  if (!unchanged && !head) return response;
  if (response.body) void response.body.cancel().catch(() => undefined);
  if (!unchanged) return new Response(null, { status, statusText, headers });
  const validators = new Headers(headers);
  for (const name of ['content-length', 'content-range', 'transfer-encoding'])
    validators.delete(name);
  return new Response(null, { status: 304, headers: validators });
}
