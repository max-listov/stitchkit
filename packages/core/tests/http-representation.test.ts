import { expect, test } from 'bun:test';
import {
  cacheHeaders,
  conditionalResponse,
  parseCookieHeader,
  readCookie,
  weakETag,
} from '../src/entrypoints/http';
import { defineCookie, parseCookies } from '../src/entrypoints/server';

test('raw cookie selection compares the wire value and preserves existing decoded duplicate rules', () => {
  const header = ' sid = b%3Db ; sid=b=b; bad=%XX; __proto__=x';
  expect(parseCookieHeader(header)).toEqual([
    ['sid', 'b=b'],
    ['sid', 'b=b'],
    ['bad', '%XX'],
    ['__proto__', 'x'],
  ]);
  expect(Object.hasOwn(parseCookies(header), '__proto__')).toBe(false);
  expect(
    defineCookie({ name: 'sid', duplicates: 'reject' }).get(
      new Request('https://example.test', { headers: { cookie: header } }),
    ),
  ).toBe('b=b');
  expect(readCookie(header, 'sid')).toBe('b=b');
  const raw = (s: string | null) =>
    readCookie(s, 'sid', { raw: true, duplicates: 'reject' });
  for (const s of [null, header, 'sid=b=b;sid=b%3Db', 'sid=;sid=x', 'sid=x;sid='])
    expect(raw(s)).toBeUndefined();
  expect(raw('sid=')).toBe('');
  expect(raw('sid= b%253Db= ; other=c; sid=b%253Db=')).toBe('b%253Db=');
  expect(readCookie(header, 'sid', { raw: true, duplicates: 'first' })).toBe('b%3Db');
  expect(readCookie(header, 'sid', { raw: true, duplicates: 'last' })).toBe('b=b');
});

test('scope, maxAge, sMaxAge, mustRevalidate and both stale allowances use whole seconds', () => {
  expect(cacheHeaders({ scope: 'no-store' })).toEqual({ 'Cache-Control': 'no-store' });
  expect(cacheHeaders({ scope: 'private', maxAge: 0, staleIfError: 5 })).toEqual({
    'Cache-Control': 'private, max-age=0, stale-if-error=5',
  });
  expect(cacheHeaders({ scope: 'public', maxAge: 60, staleWhileRevalidate: 0 })).toEqual({
    'Cache-Control': 'public, max-age=60, stale-while-revalidate=0',
  });
  expect(
    cacheHeaders({ scope: 'public', maxAge: 0, sMaxAge: 300, mustRevalidate: true }),
  ).toEqual({ 'Cache-Control': 'public, max-age=0, s-maxage=300, must-revalidate' });
  for (const n of [-1, 0.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => cacheHeaders(n)).toThrow();
    for (const key of ['maxAge', 'sMaxAge', 'staleWhileRevalidate', 'staleIfError'])
      expect(() => cacheHeaders({ scope: 'public', maxAge: 1, [key]: n })).toThrow();
  }
  // @ts-expect-error a shared lifetime would enable a shared cache for private data
  expect(() => cacheHeaders({ scope: 'private', maxAge: 0, sMaxAge: 1 })).toThrow(
    'public',
  );
  // @ts-expect-error storage denial and freshness are mutually exclusive
  expect(() => cacheHeaders({ scope: 'no-store', maxAge: 0 })).toThrow('no-store');
  expect(() =>
    cacheHeaders({ scope: 'public', maxAge: 1, mustRevalidate: true, staleIfError: 2 }),
  ).toThrow('conflicts');
});

test('conditional GET and HEAD use weak comparison after access, status and variant selection', async () => {
  for (const method of ['GET', 'HEAD']) {
    for (const [condition, status] of [
      ['*', 304],
      ['"other", "en,1"', 304],
      ['W/"en,1"', 304],
      ['"fr,1"', 200],
      ['"en,1", bad', 200],
    ] as const) {
      const req = new Request('https://example.test', {
        method,
        headers: { 'if-none-match': condition },
      });
      const headers = {
        ETag: 'W/"en,1"',
        Vary: 'Accept-Language',
        ...cacheHeaders(0, 'private'),
      };
      const response = conditionalResponse(req, new Response('en', { headers }));
      expect(response.status).toBe(status);
      for (const [name, value] of Object.entries(headers))
        expect(response.headers.get(name)).toBe(value);
      if (method === 'HEAD' || status === 304) expect(response.body).toBeNull();
      else expect(await response.text()).toBe('en');
      for (const denied of [401, 403, 503]) {
        const failure = conditionalResponse(
          req,
          new Response('denied', {
            status: denied,
            headers: {
              ...headers,
              'Retry-After': '300',
              ...cacheHeaders({ scope: 'no-store' }),
            },
          }),
        );
        expect(failure.status).toBe(denied);
        expect(failure.headers.get('retry-after')).toBe('300');
        expect(failure.headers.get('cache-control')).toBe('no-store');
        if (method === 'HEAD') expect(failure.body).toBeNull();
      }
    }
  }
});

test('a discarded stream is cancelled without reading it and other methods bypass the condition', () => {
  let cancelled = 0;
  let pulled = 0;
  const stream = new ReadableStream(
    {
      pull() {
        pulled++;
      },
      cancel() {
        cancelled++;
      },
    },
    { highWaterMark: 0 },
  );
  const response = new Response(stream, { headers: { etag: '"v1"' } });
  const check = (method: string) =>
    conditionalResponse(
      new Request('http://local', { method, headers: { 'if-none-match': '*' } }),
      response,
    );
  expect(check('POST')).toBe(response);
  expect(check('GET').status).toBe(304);
  expect(cancelled).toBe(1);
  expect(pulled).toBe(0);
});

test('weakETag hashes UTF-8 content consistently across strings and byte slices and preserves size+mtime', () => {
  const xml =
    '<?xml version="1.0"?><urlset><loc>https://example.test/chișinău</loc></urlset>';
  const encoded = new TextEncoder().encode(xml);
  const padded = new Uint8Array(encoded.byteLength + 4);
  padded.set(encoded, 2);
  const slice = padded.subarray(2, 2 + encoded.byteLength);
  const tag = weakETag(xml);
  expect(tag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]{32}"$/);
  expect(weakETag(encoded)).toBe(tag);
  expect(weakETag(slice)).toBe(tag);
  expect(weakETag(`${xml} `)).not.toBe(tag);
  expect(weakETag('')).toMatch(/^W\/"0-[0-9a-f]{32}"$/);
  expect(weakETag(10, 16)).toBe('W/"a-10"');

  const hit = conditionalResponse(
    new Request('https://example.test', { headers: { 'if-none-match': tag } }),
    new Response(xml, { headers: { ETag: tag, ...cacheHeaders(60) } }),
  );
  expect(hit.status).toBe(304);
  const miss = conditionalResponse(
    new Request('https://example.test', { headers: { 'if-none-match': tag } }),
    new Response(`${xml}!`, {
      headers: { ETag: weakETag(`${xml}!`), ...cacheHeaders(60) },
    }),
  );
  expect(miss.status).toBe(200);

  expect(() => weakETag(NaN, 1)).toThrow(TypeError);
  expect(() => weakETag(10, Infinity)).toThrow(TypeError);
  // @ts-expect-error content overload takes a single argument
  expect(() => weakETag(xml, 1)).toThrow(TypeError);
});
