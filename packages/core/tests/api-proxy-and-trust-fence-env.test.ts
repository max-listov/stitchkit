import { afterAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createApiProxy, forwardToApi } from '../src/internal/api-proxy';
import type { TrustRefusal } from '../src/server/middleware/trust-fence';
import {
  createTrustFenceFromEnv,
  trustedBrowserAuthorities,
} from '../src/server/middleware/trust-fence-env';
import { shaped } from './support/narrow';

const FILE_NAME = 'Report №7.xlsx';
const FILE = new TextEncoder().encode('binary file payload');
const DISPOSITION = `attachment; filename*=UTF-8''${encodeURIComponent(FILE_NAME)}`;

const seen = {
  cookie: '',
  origin: '',
  secFetchSite: '',
  authorizationLength: 0,
  internal: '',
  extra: '',
};

const upstream = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request): Response {
    const { pathname } = new URL(request.url);
    seen.cookie = request.headers.get('cookie') ?? '';
    seen.origin = request.headers.get('origin') ?? '';
    seen.secFetchSite = request.headers.get('sec-fetch-site') ?? '';
    seen.authorizationLength = (request.headers.get('authorization') ?? '').length;
    seen.internal = request.headers.get('x-internal') ?? '';
    seen.extra = request.headers.get('x-custom-trace') ?? '';

    if (pathname === '/api/login') {
      const headers = new Headers();
      headers.append('set-cookie', 'session=a; HttpOnly; Path=/');
      headers.append('set-cookie', 'csrf=b; Path=/');
      return new Response(null, { status: 204, headers });
    }
    if (pathname === '/api/file') {
      return new Response(FILE, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': DISPOSITION,
          'content-length': String(FILE.byteLength),
        },
      });
    }
    if (pathname === '/api/gzip') {
      return new Response(Bun.gzipSync(new TextEncoder().encode('{"ok":true}')), {
        headers: { 'content-encoding': 'gzip', 'content-type': 'application/json' },
      });
    }
    if (pathname === '/api/absolute') {
      return new Response(null, {
        status: 302,
        headers: { location: `http://127.0.0.1:${upstream.port}/next?step=2` },
      });
    }
    if (pathname === '/api/double-slash') {
      return new Response(null, {
        status: 302,
        headers: { location: `http://127.0.0.1:${upstream.port}//evil.test/phish` },
      });
    }
    if (pathname === '/api/outside') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://provider.example/login' },
      });
    }
    if (pathname === '/api/echo') {
      return new Response(request.body, {
        headers: {
          'retry-after': '7',
          'www-authenticate': 'Bearer',
          'accept-ranges': 'bytes',
          'content-range': `bytes 0-1/${request.headers.get('range') ?? ''}`,
          'x-custom-reply': 'ok',
        },
      });
    }
    return new Response(null, { status: 302, headers: { location: '/elsewhere' } });
  },
});

const apiUrl = `http://127.0.0.1:${upstream.port}`;
afterAll(() => upstream.stop(true));

describe('forwardToApi and createApiProxy', () => {
  test('forwards allowlisted headers including sec-fetch-site and >16KB Authorization, strips unlisted headers, and preserves multiple Set-Cookie', async () => {
    // Prove zero artificial <16KB cap on Authorization (PQC JWT headroom per RFC 9964).
    const largeBearer = `Bearer ${'q'.repeat(20_000)}`;
    let capturedAuth = '';
    const largeRes = await forwardToApi(
      new Request('http://web.test/api/pqc', {
        headers: { authorization: largeBearer },
      }),
      apiUrl,
      {
        fetch: async (_input, init) => {
          capturedAuth = new Headers(init?.headers).get('authorization') ?? '';
          return new Response(null, { status: 204 });
        },
      },
    );
    expect(largeRes.status).toBe(204);
    expect(capturedAuth).toBe(largeBearer);

    const liveBearer = `Bearer ${'q'.repeat(4_096)}`;
    const proxy = createApiProxy({
      apiUrl,
      extraRequestHeaders: ['x-custom-trace'],
      extraResponseHeaders: ['x-custom-reply'],
    });
    const loginRes = await proxy(
      new Request('http://web.test/api/login', {
        method: 'POST',
        headers: {
          cookie: 'session=a',
          origin: 'http://web.test',
          'sec-fetch-site': 'same-origin',
          authorization: liveBearer,
          'x-internal': 'must-drop',
          'x-custom-trace': 'trace-1',
        },
      }),
    );
    expect(loginRes.status).toBe(204);
    expect(loginRes.headers.getSetCookie()).toEqual([
      'session=a; HttpOnly; Path=/',
      'csrf=b; Path=/',
    ]);
    expect(seen).toEqual({
      cookie: 'session=a',
      origin: 'http://web.test',
      secFetchSite: 'same-origin',
      authorizationLength: liveBearer.length,
      internal: '',
      extra: 'trace-1',
    });

    const echoRes = await proxy(
      new Request('http://web.test/api/echo', {
        method: 'POST',
        body: 'hello',
        headers: { range: 'bytes=0-1' },
      }),
    );
    expect(await echoRes.text()).toBe('hello');
    expect(echoRes.headers.get('x-custom-reply')).toBe('ok');
    expect(echoRes.headers.get('retry-after')).toBe('7');
  });

  test('rewrites internal Location safely, blocks // SSRF and // open redirects, handles gzip and files', async () => {
    const fileRes = await forwardToApi(new Request('http://web.test/api/file'), apiUrl);
    expect(fileRes.headers.get('content-disposition')).toBe(DISPOSITION);
    expect(fileRes.headers.get('content-length')).toBe(String(FILE.byteLength));
    expect(new Uint8Array(await fileRes.arrayBuffer())).toEqual(FILE);

    const gzipRes = await forwardToApi(new Request('http://web.test/api/gzip'), apiUrl);
    expect(gzipRes.headers.get('content-length')).toBeNull();
    expect(await gzipRes.json()).toEqual({ ok: true });

    const internalRedirect = await forwardToApi(
      new Request('http://web.test/api/absolute'),
      apiUrl,
    );
    expect(internalRedirect.headers.get('location')).toBe('/next?step=2');

    // Protocol-relative //evil.test in Location is collapsed to single leading slash.
    const doubleSlashRedirect = await forwardToApi(
      new Request('http://web.test/api/double-slash'),
      apiUrl,
    );
    expect(doubleSlashRedirect.headers.get('location')).toBe('/evil.test/phish');

    const outsideRedirect = await forwardToApi(
      new Request('http://web.test/api/outside'),
      apiUrl,
    );
    expect(outsideRedirect.headers.get('location')).toBe(
      'https://provider.example/login',
    );

    // SSRF guard: protocol-relative request path //evil.test/steal must return 400 and never call fetch.
    let fetchCalled = false;
    const ssrfRes = await forwardToApi(
      new Request('http://web.test//evil.test/steal'),
      apiUrl,
      {
        fetch: async () => {
          fetchCalled = true;
          return new Response('leaked');
        },
      },
    );
    expect(ssrfRes.status).toBe(400);
    expect(fetchCalled).toBe(false);

    // Forbidden hop-by-hop and spoofing headers fail closed at construction (request and response).
    expect(() => createApiProxy({ apiUrl, extraRequestHeaders: ['host'] })).toThrow();
    expect(() =>
      createApiProxy({ apiUrl, extraRequestHeaders: ['x-forwarded-for'] }),
    ).toThrow();
    expect(() =>
      createApiProxy({ apiUrl, extraRequestHeaders: ['x-real-ip'] }),
    ).toThrow();
    expect(() =>
      createApiProxy({ apiUrl, extraRequestHeaders: ['connection'] }),
    ).toThrow();
    for (const badResp of [
      'set-cookie',
      'location',
      'content-length',
      'content-encoding',
      'connection',
    ]) {
      expect(() => createApiProxy({ apiUrl, extraResponseHeaders: [badResp] })).toThrow();
    }
    expect(() => createApiProxy({ apiUrl: 'file:///etc/passwd' })).toThrow(TypeError);

    // 205/304 null-body statuses, GET omitting body/duplex, and RN/Hermes Headers without getSetCookie.
    let capturedInit: RequestInit | undefined;
    for (const status of [205, 304]) {
      const nullBodyRes = await forwardToApi(
        new Request('http://web.test/api/check'),
        apiUrl,
        {
          fetch: async (_input, init) => {
            capturedInit = init;
            return new Response(null, { status });
          },
        },
      );
      expect(nullBodyRes.status).toBe(status);
      expect(nullBodyRes.body).toBeNull();
      expect(capturedInit?.body).toBeUndefined();
      expect(
        shaped(capturedInit, z.record(z.string(), z.unknown()).optional())?.duplex,
      ).toBeUndefined();
    }

    const fallbackSetCookieRes = await forwardToApi(
      new Request('http://web.test/api/rn'),
      apiUrl,
      {
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        fetch: async () => {
          const headers = new Headers({ 'set-cookie': 'rn=1; Path=/' });
          Object.defineProperty(headers, 'getSetCookie', { value: undefined });
          return { status: 200, headers, body: null };
        },
      },
    );
    expect(fallbackSetCookieRes.headers.get('set-cookie')).toBe('rn=1; Path=/');
  });
});

describe('trustedBrowserAuthorities and createTrustFenceFromEnv', () => {
  test('derives authorities from env, enforces strict validation, and forwards TrustFenceConfig options without reading X-Real-IP', () => {
    expect(
      trustedBrowserAuthorities({
        CORS_ORIGIN: 'https://app.example.test, https://admin.example.test:8443',
        PUBLIC_WEB_ORIGIN: 'https://app.example.test',
        PUBLIC_WEB_HOSTS: 'portal.example.test, admin.example.test:8443',
      }),
    ).toEqual(['app.example.test', 'admin.example.test:8443', 'portal.example.test']);

    expect(() =>
      trustedBrowserAuthorities({ CORS_ORIGIN: 'https://app.example.test/path' }),
    ).toThrow();
    expect(() =>
      trustedBrowserAuthorities({ PUBLIC_WEB_ORIGIN: 'https://*.example.test' }),
    ).toThrow();
    expect(() => createTrustFenceFromEnv({ TRUSTED_HOSTS: 'api.test, ' })).toThrow();

    expect(createTrustFenceFromEnv({})).toBeUndefined();
    expect(() => createTrustFenceFromEnv({}, { required: true })).toThrow();

    const refusals: TrustRefusal[] = [];
    const fence = createTrustFenceFromEnv(
      {
        TRUSTED_HOSTS: 'api.example.test, 127.0.0.1:4000',
        PUBLIC_WEB_ORIGIN: 'https://app.example.test',
      },
      {
        trustedOrigins: ['extra.example.test'],
        publicReads: (req) => new URL(req.url).pathname === '/public',
        capabilityWrites: [
          { methods: ['PUT'], match: (req) => new URL(req.url).pathname === '/upload' },
        ],
        strictWriteOrigin: true,
        allowNonBrowserBearer: true,
        allowNonBrowserSockets: (req) => new URL(req.url).pathname === '/ws-relay',
        onRefused: (r) => refusals.push(r),
      },
    );
    expect(fence).toBeDefined();
    if (!fence) return;

    // Trusted env origin and explicit trustedOrigins both pass write.
    expect(
      fence.check(
        new Request('http://127.0.0.1:4000/items', {
          method: 'POST',
          headers: { host: '127.0.0.1:4000', origin: 'https://app.example.test' },
        }),
        'http',
      ),
    ).toBeUndefined();
    expect(
      fence.check(
        new Request('http://127.0.0.1:4000/items', {
          method: 'POST',
          headers: { host: '127.0.0.1:4000', origin: 'https://extra.example.test' },
        }),
        'http',
      ),
    ).toBeUndefined();

    // Forwarded publicReads, capabilityWrites, and allowNonBrowserSockets admit matching requests.
    expect(
      fence.check(
        new Request('http://127.0.0.1:4000/ws-relay', {
          method: 'GET',
          headers: { host: '127.0.0.1:4000', upgrade: 'websocket' },
        }),
        'http',
      ),
    ).toBeUndefined();
    expect(
      fence.check(
        new Request('http://127.0.0.1:4000/public', {
          method: 'GET',
          headers: {
            host: '127.0.0.1:4000',
            origin: 'https://thirdparty.test',
            'sec-fetch-site': 'cross-site',
          },
        }),
        'http',
      ),
    ).toBeUndefined();
    expect(
      fence.check(
        new Request('http://127.0.0.1:4000/upload', {
          method: 'PUT',
          headers: {
            host: '127.0.0.1:4000',
            origin: 'null',
            'sec-fetch-site': 'cross-site',
          },
        }),
        'http',
      ),
    ).toBeUndefined();

    expect(
      fence.check(
        new Request('http://127.0.0.1:4000/items', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:4000',
            origin: 'https://evil.test',
            'x-real-ip': '127.0.0.1',
          },
        }),
        'http',
      )?.reason,
    ).toBe('origin-mismatch');
    expect(refusals).toHaveLength(1);

    // Passing logger without onRefused logs exactly once per refusal (no double logging).
    const warns: Array<{ msg: string; meta: Record<string, unknown> | undefined }> = [];
    const loggedFence = createTrustFenceFromEnv(
      { TRUSTED_HOSTS: 'api.example.test' },
      {
        strictWriteOrigin: true,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: (msg, meta) => warns.push({ msg, meta }),
          error: () => undefined,
        },
      },
    );
    expect(
      loggedFence?.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: { host: 'api.example.test' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(warns).toHaveLength(1);
  });
});
