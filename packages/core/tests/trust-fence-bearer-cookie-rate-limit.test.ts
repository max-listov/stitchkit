import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/contract/define';
import { createHandler } from '../src/server/create';
import {
  createHttpRateLimitHook,
  type HttpRateLimitHit,
} from '../src/server/http-rate-limit';
import { implement } from '../src/server/implement';
import { composeLifecycleHooks } from '../src/server/lifecycle';
import { defineCookie } from '../src/server/middleware/cookies';
import {
  createTrustFence,
  type TrustRefusal,
} from '../src/server/middleware/trust-fence';
import { createRateLimiter } from '../src/server/rate-limit';

describe('createTrustFence strictWriteOrigin and allowNonBrowserBearer', () => {
  test('strictWriteOrigin rejects missing and null Origin on writes and sockets while preserving GET/HEAD and capabilityWrites', () => {
    const refusals: TrustRefusal[] = [];
    const fence = createTrustFence({
      trustedHosts: ['api.example.test'],
      trustedOrigins: ['app.example.test'],
      strictWriteOrigin: true,
      capabilityWrites: [
        {
          methods: ['PUT'],
          match: (req) => new URL(req.url).pathname === '/upload/signed',
        },
      ],
      onRefused: (r) => refusals.push(r),
    });

    // Safe GET without Origin still passes.
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'GET',
          headers: { host: 'api.example.test' },
        }),
        'http',
      ),
    ).toBeUndefined();

    // Mutating POST without Origin or with Origin: null is refused as missing-origin.
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: { host: 'api.example.test' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: { host: 'api.example.test', origin: 'null' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');

    // Non-standard write methods (e.g. MKCOL) are also fenced (not a denylist).
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'MKCOL',
          headers: { host: 'api.example.test' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');

    // WebSocket upgrade and Socket.IO lane require trusted Origin.
    expect(
      fence.check(
        new Request('https://api.example.test/ws', {
          method: 'GET',
          headers: { host: 'api.example.test', upgrade: 'websocket' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      fence.check(
        new Request('https://api.example.test/socket.io/', {
          method: 'GET',
          headers: { host: 'api.example.test' },
        }),
        'socket',
      )?.reason,
    ).toBe('missing-origin');

    // Trusted Origin passes both write and socket lanes.
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: { host: 'api.example.test', origin: 'https://app.example.test' },
        }),
        'http',
      ),
    ).toBeUndefined();

    // capabilityWrites with Origin: null on HTTP still passes!
    expect(
      fence.check(
        new Request('https://api.example.test/upload/signed', {
          method: 'PUT',
          headers: { host: 'api.example.test', origin: 'null' },
        }),
        'http',
      ),
    ).toBeUndefined();
    expect(refusals.length).toBeGreaterThan(0);
  });

  test('allowNonBrowserBearer requires strictWriteOrigin and admits Bearer only when Origin, Sec-Fetch-Site, and Cookie are all absent', () => {
    expect(() =>
      createTrustFence({
        trustedHosts: ['api.example.test'],
        allowNonBrowserBearer: true,
      }),
    ).toThrow();

    const fence = createTrustFence({
      trustedHosts: ['api.example.test'],
      strictWriteOrigin: true,
      allowNonBrowserBearer: true,
    });

    // Clean non-browser Bearer passes, including RFC 9110 §11.1 case-insensitive scheme and multiple spaces.
    for (const authHeader of [
      'Bearer svc_token_123',
      'bearer svc_token_123',
      'BEARER svc_token_123',
      'Bearer   svc_token_123',
    ]) {
      expect(
        fence.check(
          new Request('https://api.example.test/items', {
            method: 'POST',
            headers: { host: 'api.example.test', authorization: authHeader },
          }),
          'http',
        ),
      ).toBeUndefined();
    }

    // Malformed multi-token Authorization or non-Bearer scheme is still rejected.
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: { host: 'api.example.test', authorization: 'Bearer tok extra' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: { host: 'api.example.test', authorization: 'Basic dXNlcjpwYXNz' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');

    // Untrusted host is NEVER bypassed even with valid Bearer.
    expect(
      fence.check(
        new Request('https://evil.test/items', {
          method: 'POST',
          headers: { host: 'evil.test', authorization: 'Bearer svc_token_123' },
        }),
        'http',
      )?.reason,
    ).toBe('untrusted-host');

    // Presence of Cookie, Sec-Fetch-Site, or Origin: null disables Bearer bypass.
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: {
            host: 'api.example.test',
            authorization: 'Bearer svc_token_123',
            cookie: 'sid=abc',
          },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: {
            host: 'api.example.test',
            authorization: 'Bearer svc_token_123',
            'sec-fetch-site': 'same-origin',
          },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: {
            host: 'api.example.test',
            authorization: 'Bearer svc_token_123',
            origin: 'null',
          },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');

    // Empty Bearer token is rejected.
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: {
            host: 'api.example.test',
            authorization: 'Bearer   ',
          },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    // Bearer + foreign Origin must still refuse as origin-mismatch.
    expect(
      fence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: {
            host: 'api.example.test',
            authorization: 'Bearer tok_123',
            origin: 'https://evil.test',
          },
        }),
        'http',
      )?.reason,
    ).toBe('origin-mismatch');

    // HEAD without Origin remains allowed under strictWriteOrigin, while capabilityWrites
    // does not admit mismatched methods or WebSocket upgrades without Origin.
    const strictFence = createTrustFence({
      trustedHosts: ['api.example.test'],
      strictWriteOrigin: true,
      capabilityWrites: [
        { methods: ['PUT'], match: (req) => new URL(req.url).pathname === '/cap' },
      ],
    });
    expect(
      strictFence.check(
        new Request('https://api.example.test/cap', {
          method: 'HEAD',
          headers: { host: 'api.example.test' },
        }),
        'http',
      ),
    ).toBeUndefined();
    expect(
      strictFence.check(
        new Request('https://api.example.test/cap', {
          method: 'POST',
          headers: { host: 'api.example.test' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      strictFence.check(
        new Request('https://api.example.test/cap', {
          method: 'PUT',
          headers: { host: 'api.example.test', upgrade: 'websocket' },
        }),
        'socket',
      )?.reason,
    ).toBe('missing-origin');
  });

  test('allowNonBrowserBearer predicate and allowNonBrowserSockets scope non-browser admission and fail closed', () => {
    expect(() =>
      createTrustFence({
        trustedHosts: ['api.example.test'],
        allowNonBrowserSockets: () => true,
      }),
    ).toThrow();

    const loggedErrors: string[] = [];
    const noop = () => undefined;
    const logger = {
      debug: noop,
      info: noop,
      warn: noop,
      error: (msg: string) => loggedErrors.push(msg),
    };

    const scopedFence = createTrustFence({
      trustedHosts: ['api.example.test'],
      strictWriteOrigin: true,
      logger,
      allowNonBrowserBearer: (req, lane) =>
        lane === 'http' && !new URL(req.url).pathname.startsWith('/api/auth/'),
      allowNonBrowserSockets: (req) => new URL(req.url).pathname === '/ws-hub-relay',
    });

    // Scoped Bearer predicate admits /api/items, refuses /api/auth/login and socket lane.
    expect(
      scopedFence.check(
        new Request('https://api.example.test/api/items', {
          method: 'POST',
          headers: { host: 'api.example.test', authorization: 'bearer svc_tok' },
        }),
        'http',
      ),
    ).toBeUndefined();
    expect(
      scopedFence.check(
        new Request('https://api.example.test/api/auth/login', {
          method: 'POST',
          headers: { host: 'api.example.test', authorization: 'Bearer svc_tok' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      scopedFence.check(
        new Request('https://api.example.test/ws', {
          method: 'GET',
          headers: { host: 'api.example.test', authorization: 'Bearer svc_tok' },
        }),
        'socket',
      )?.reason,
    ).toBe('missing-origin');

    // allowNonBrowserSockets admits non-browser WS upgrade and socket lane on matching path
    // without Origin/Sec-Fetch-Site/Cookie, while rejecting non-matching paths, HTTP POST,
    // browser headers (Cookie/Origin: null), and untrusted Host.
    expect(
      scopedFence.check(
        new Request('https://api.example.test/ws-hub-relay', {
          method: 'GET',
          headers: { host: 'api.example.test', upgrade: 'websocket' },
        }),
        'http',
      ),
    ).toBeUndefined();
    expect(
      scopedFence.check(
        new Request('https://api.example.test/ws-hub-relay', {
          method: 'GET',
          headers: { host: 'api.example.test' },
        }),
        'socket',
      ),
    ).toBeUndefined();
    expect(
      scopedFence.check(
        new Request('https://api.example.test/ws', {
          method: 'GET',
          headers: { host: 'api.example.test', upgrade: 'websocket' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      scopedFence.check(
        new Request('https://api.example.test/ws-hub-relay', {
          method: 'POST',
          headers: { host: 'api.example.test' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      scopedFence.check(
        new Request('https://api.example.test/ws-hub-relay', {
          method: 'GET',
          headers: { host: 'api.example.test', upgrade: 'websocket', cookie: 'sid=1' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      scopedFence.check(
        new Request('https://api.example.test/ws-hub-relay', {
          method: 'GET',
          headers: { host: 'api.example.test', upgrade: 'websocket', origin: 'null' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      scopedFence.check(
        new Request('https://evil.test/ws-hub-relay', {
          method: 'GET',
          headers: { host: 'evil.test', upgrade: 'websocket' },
        }),
        'http',
      )?.reason,
    ).toBe('untrusted-host');

    // Throwing predicates fail closed and log an error.
    const throwingFence = createTrustFence({
      trustedHosts: ['api.example.test'],
      strictWriteOrigin: true,
      logger,
      allowNonBrowserBearer: () => {
        throw new Error('boom-bearer');
      },
      allowNonBrowserSockets: () => {
        throw new Error('boom-socket');
      },
    });
    expect(
      throwingFence.check(
        new Request('https://api.example.test/items', {
          method: 'POST',
          headers: { host: 'api.example.test', authorization: 'Bearer tok' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(
      throwingFence.check(
        new Request('https://api.example.test/ws-hub-relay', {
          method: 'GET',
          headers: { host: 'api.example.test', upgrade: 'websocket' },
        }),
        'http',
      )?.reason,
    ).toBe('missing-origin');
    expect(loggedErrors.length).toBeGreaterThanOrEqual(2);
  });
});

describe('defineCookie __Host- and hostOnly invariants', () => {
  test('validates secure, root path, and absent domain at creation time', () => {
    expect(() => defineCookie({ name: '__Host-sid', path: '/' })).toThrow();
    expect(() =>
      defineCookie({ name: '__host-sid', secure: true, path: '/admin' }),
    ).toThrow();
    expect(() =>
      defineCookie({
        name: '__Host-sid',
        secure: true,
        path: '/',
        domain: 'example.test',
      }),
    ).toThrow();
    expect(() =>
      defineCookie({ name: 'sid', hostOnly: true, secure: false, path: '/' }),
    ).toThrow();
    expect(() => defineCookie({ name: 'bad;name' })).toThrow(TypeError);
    expect(() => defineCookie({ name: 'bad name' })).toThrow(TypeError);
    expect(() => defineCookie({ name: 'sid', path: '/a;b' })).toThrow(TypeError);
    expect(() => defineCookie({ name: 'sid', path: '/a\nb' })).toThrow(TypeError);
    expect(() => defineCookie({ name: 'sid', domain: 'example.test;evil' })).toThrow(
      TypeError,
    );
    expect(() => defineCookie({ name: 'sid', domain: 'example.test\r\n' })).toThrow(
      TypeError,
    );

    const cookie = defineCookie({
      name: '__Host-sid',
      secure: true,
      path: '/',
      httpOnly: true,
    });
    expect(cookie.set('ok')).toBe('__Host-sid=ok; Path=/; Secure; HttpOnly');
  });
});

describe('createHttpRateLimitHook', () => {
  test('composes with TrustFence, receives ADR-0340 ipAddress, namespaces rules, and returns 429 with Retry-After and StitchKit envelope', async () => {
    const hits: HttpRateLimitHit[] = [];
    const contract = defineContract(
      { prefix: '/ping' },
      {
        post: {
          method: 'POST',
          path: '/',
          desc: 'Ping test endpoint',
          output: z.object({ ok: z.boolean() }),
        },
      },
    );
    const service = implement(contract, {
      post: () => ({ ok: true }),
    });

    const fence = createTrustFence({
      trustedHosts: ['api.example.test'],
      strictWriteOrigin: true,
    });
    const rateLimit = createHttpRateLimitHook({
      rules: [
        {
          id: 'ping-ip',
          match: (req, ctx) => req.method === 'POST' && ctx.url.pathname === '/ping',
          key: (_req, ctx) => ctx.ipAddress,
          max: 2,
          windowMs: 60_000,
          message: 'Ping rate limit exceeded',
        },
        {
          id: 'ping-secondary',
          match: (req, ctx) => req.method === 'POST' && ctx.url.pathname === '/ping',
          key: (_req, ctx) => ctx.ipAddress,
          max: 10,
          windowMs: 60_000,
        },
      ],
      onLimited: (hit) => hits.push(hit),
    });

    try {
      const handler = createHandler({
        services: [service],
        hooks: composeLifecycleHooks(fence.hooks, rateLimit.hooks),
        trustProxy: { trustedPeer: (ip) => ip === '10.0.0.1' },
      });

      const makeReq = (origin: string | null) =>
        new Request('https://api.example.test/ping', {
          method: 'POST',
          headers: {
            host: 'api.example.test',
            'x-forwarded-for': '203.0.113.9',
            ...(origin ? { origin } : {}),
          },
        });

      const proxyServer = { requestIP: () => ({ address: '10.0.0.1' }) };

      // Fence runs before rate limiter -> 403 does not consume rate limit budget.
      const fenced = await handler(makeReq(null), proxyServer);
      expect(fenced.status).toBe(403);

      // First two trusted requests pass; third returns 429 with Retry-After + error envelope.
      expect(
        (await handler(makeReq('https://api.example.test'), proxyServer)).status,
      ).toBe(200);
      expect(
        (await handler(makeReq('https://api.example.test'), proxyServer)).status,
      ).toBe(200);
      const limited = await handler(makeReq('https://api.example.test'), proxyServer);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await limited.json()).toEqual({
        error: {
          code: 'RATE_LIMITED',
          message: 'Ping rate limit exceeded',
          retryable: true,
        },
      });
      expect(hits).toHaveLength(1);
      expect(hits[0]?.ruleId).toBe('ping-ip');
      expect(hits[0]?.key).toBe('203.0.113.9');

      // Caller-owned limiter is used directly and NOT destroyed when hook.destroy() runs.
      const sharedLimiter = createRateLimiter();
      try {
        const externalHook = createHttpRateLimitHook({
          limiter: sharedLimiter,
          rules: [
            {
              id: 'shared',
              match: () => true,
              key: () => 'k1',
              max: 1,
              windowMs: 60_000,
            },
          ],
        });
        expect(
          await externalHook.hooks.onRequest?.(
            new Request('https://api.example.test/ping'),
          ),
        ).toBeUndefined();
        expect(
          (
            await externalHook.hooks.onRequest?.(
              new Request('https://api.example.test/ping'),
            )
          )?.status,
        ).toBe(429);
        externalHook.destroy();
        // Shared limiter still retains state after hook.destroy().
        expect(sharedLimiter.check('shared\0k1', { max: 1, window: 60_000 })).toBe(false);
      } finally {
        sharedLimiter.destroy();
      }
    } finally {
      rateLimit.destroy();
    }
  });
});
