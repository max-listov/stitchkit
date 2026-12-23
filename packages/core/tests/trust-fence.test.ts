/**
 * The trust fence — and the discipline its tests are written under.
 *
 * A 403 proves nothing on its own: CORS, admission during shutdown, a missing
 * route and the fence can all produce one, and they are indistinguishable by
 * status. So every refusal here is asserted by its **side effect** — the handler
 * was not called — which is false for every other source of a 403 and would stay
 * false if the fence were deleted entirely.
 */

import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { createHandler } from '../src/server/create';
import { implement } from '../src/server/implement';
import { composeLifecycleHooks } from '../src/server/lifecycle';
import {
  type CapabilityWriteRule,
  createTrustFence,
  isLoopbackAddress,
} from '../src/server/middleware/trust-fence';
import { shaped } from './support/narrow';

const contract = defineContract(
  { prefix: 'notes' },
  { list: { method: 'GET', path: '/', desc: 'List notes' } },
);

/** A handler that counts how many times the operation actually ran. */
function fencedHandler(trustedHosts: readonly string[]) {
  let handled = 0;
  const fence = createTrustFence({ trustedHosts });
  const handler = createHandler({
    services: [
      implement(contract, {
        list: () => {
          handled += 1;
        },
      }),
    ],
    hooks: fence.hooks,
  });
  return { fence, handler, handled: () => handled };
}

function request(headers: Record<string, string>): Request {
  // The URL deliberately says `localhost` while `Host` may say something else:
  // that is the shape the Node Socket.IO lane synthesises, and a fence reading
  // `new URL(request.url).host` would read this as trusted every time.
  return new Request('http://localhost/notes', { headers });
}

describe('a list entry has to be an authority', () => {
  test.each([
    ['a path', 'harness.internal/path'],
    ['a scheme', 'http://harness.internal'],
    ['credentials', 'user@harness.internal'],
    ['a wildcard', '*.harness.internal:5180'],
    ['an impossible port', 'harness.internal:70000'],
    ['nothing at all', ''],
  ])('%s in an entry stops startup, naming the entry', (_case, entry) => {
    expect(() => createTrustFence({ trustedHosts: [entry] })).toThrow(
      new RegExp(`"${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" is not an authority`),
    );
  });

  test('an empty list is refused rather than silently refusing every request', () => {
    expect(() => createTrustFence({ trustedHosts: [] })).toThrow(/cannot be empty/);
  });

  test('an entry naming a default port stays bound to that port', () => {
    // `new URL('http://example.com:80').host` drops the port, so an entry parsed
    // through the URL alone would widen from "port 80" to "any port" — a fence
    // entry meaning strictly more than it says.
    const fence = createTrustFence({ trustedHosts: ['harness.internal:80'] });
    expect(fence.check(request({ host: 'harness.internal:80' }), 'http')).toBeUndefined();
    expect(fence.check(request({ host: 'harness.internal:9999' }), 'http')?.reason).toBe(
      'untrusted-host',
    );
  });
});

describe('the http lane refuses before the operation runs', () => {
  test('a trusted authority reaches the handler', async () => {
    const { handler, handled } = fencedHandler(['harness.internal:5180']);
    const response = await handler(request({ host: 'harness.internal:5180' }));
    expect(response.status).toBe(204);
    expect(handled()).toBe(1);
  });

  test('an untrusted authority is refused and the handler never runs', async () => {
    const { handler, handled } = fencedHandler(['harness.internal:5180']);
    const response = await handler(request({ host: 'evil.example:5180' }));
    expect(response.status).toBe(403);
    // The assertion that means something: a 403 from anywhere else would still
    // have dispatched, or would not be a fence at all.
    expect(handled()).toBe(0);
  });

  test('an absent Host is refused, even though the URL says localhost', async () => {
    const { fence, handler, handled } = fencedHandler(['localhost']);
    // `new Request` adds no Host header of its own; this is the HTTP/1.0-shaped
    // request whose synthesised URL would otherwise read as the loopback name.
    const response = await handler(new Request('http://localhost/notes'));
    expect(fence.check(new Request('http://localhost/notes'), 'http')?.reason).toBe(
      'missing-host',
    );
    expect(response.status).toBe(403);
    expect(handled()).toBe(0);
  });

  test('an entry without a port trusts that host on any port', () => {
    const fence = createTrustFence({ trustedHosts: ['harness.internal'] });
    expect(
      fence.check(request({ host: 'harness.internal:5180' }), 'http'),
    ).toBeUndefined();
    expect(
      fence.check(request({ host: 'harness.internal:9999' }), 'http'),
    ).toBeUndefined();
    expect(fence.check(request({ host: 'other.internal' }), 'http')?.reason).toBe(
      'untrusted-host',
    );
  });

  test('the comparison is normalised, not textual', () => {
    const fence = createTrustFence({ trustedHosts: ['HARNESS.internal'] });
    expect(fence.check(request({ host: 'harness.internal' }), 'http')).toBeUndefined();
    // Not a prefix, not a suffix, not a pattern: an exact authority.
    expect(
      fence.check(request({ host: 'harness.internal.evil.example' }), 'http')?.reason,
    ).toBe('untrusted-host');
    expect(fence.check(request({ host: 'notharness.internal' }), 'http')?.reason).toBe(
      'untrusted-host',
    );
  });
});

describe('what the browser says about the request', () => {
  test('an Origin that disagrees with the Host is refused before the handler', async () => {
    const { handler, handled } = fencedHandler(['harness.internal:5180']);
    const response = await handler(
      request({ host: 'harness.internal:5180', origin: 'http://evil.example:5180' }),
    );
    expect(response.status).toBe(403);
    expect(handled()).toBe(0);
  });

  test('an Origin that agrees is not in the way', async () => {
    const { handler, handled } = fencedHandler(['harness.internal:5180']);
    const response = await handler(
      request({ host: 'harness.internal:5180', origin: 'http://harness.internal:5180' }),
    );
    expect(response.status).toBe(204);
    expect(handled()).toBe(1);
  });

  test('a default port on one side only still agrees', () => {
    const fence = createTrustFence({ trustedHosts: ['harness.internal'] });
    expect(
      fence.check(
        request({ host: 'harness.internal', origin: 'https://harness.internal:443' }),
        'http',
      ),
    ).toBeUndefined();
  });

  test('sec-fetch-site: cross-site is refused', () => {
    const fence = createTrustFence({ trustedHosts: ['harness.internal'] });
    expect(
      fence.check(
        request({ host: 'harness.internal', 'sec-fetch-site': 'cross-site' }),
        'http',
      )?.reason,
    ).toBe('cross-site');
    expect(
      fence.check(
        request({ host: 'harness.internal', 'sec-fetch-site': 'same-origin' }),
        'http',
      ),
    ).toBeUndefined();
  });

  test('an opaque Origin states no authority, so it is neither a match nor a mismatch', () => {
    const fence = createTrustFence({ trustedHosts: ['harness.internal'] });
    expect(
      fence.check(request({ host: 'harness.internal', origin: 'null' }), 'http'),
    ).toBeUndefined();
  });
});

describe('a second origin of the same application', () => {
  // Reported by a consuming project running a UI dev server on one port against
  // an API on the next: both lanes refused, and there was nowhere to say the
  // second origin was expected. Their reproduction, with the host renamed off
  // `localhost` — a test may not carry a literal `localhost:NNNN`, and the shape
  // under test is a port that differs, not which host it is.
  const declared = () =>
    createTrustFence({
      trustedHosts: ['app.internal:5181'],
      trustedOrigins: ['app.internal:5180'],
    });

  function apiRequest(origin?: string): Request {
    return new Request('http://app.internal:5181/x', {
      headers: { host: 'app.internal:5181', ...(origin !== undefined && { origin }) },
    });
  }

  test('a declared origin is accepted on both lanes', async () => {
    const fence = declared();
    expect(fence.check(apiRequest('http://app.internal:5180'), 'http')).toBeUndefined();
    expect(await fence.allowRequest(apiRequest('http://app.internal:5180'))).toBe(true);
  });

  test('an undeclared origin is still refused — the default did not widen', () => {
    // The negative control, and the more important half: adding a way to declare
    // one must not turn the check off for everyone who declares none.
    const fence = createTrustFence({ trustedHosts: ['app.internal:5181'] });
    expect(fence.check(apiRequest('http://app.internal:5180'), 'http')?.reason).toBe(
      'origin-mismatch',
    );
  });

  test('declaring one origin does not admit another host', () => {
    expect(declared().check(apiRequest('http://evil.example:5180'), 'http')?.reason).toBe(
      'origin-mismatch',
    );
  });

  test('an origin entry without a port trusts that host on any port', () => {
    const fence = createTrustFence({
      trustedHosts: ['app.internal:5181'],
      trustedOrigins: ['app.internal'],
    });
    expect(fence.check(apiRequest('http://app.internal:5180'), 'http')).toBeUndefined();
    expect(fence.check(apiRequest('http://app.internal:9999'), 'http')).toBeUndefined();
  });

  test('a trustedOrigins entry that is not an authority stops startup, naming it', () => {
    expect(() =>
      createTrustFence({
        trustedHosts: ['app.internal:5181'],
        trustedOrigins: ['http://app.internal:5180'],
      }),
    ).toThrow(/trustedOrigins entry "http:\/\/app.internal:5180" is not an authority/);
  });

  test('the Host list is still what refuses an untrusted authority', () => {
    // Stated as a test because the reasoning behind the fix is that the Origin
    // check never was the rebinding defence — trustedHosts is. If declaring an
    // origin loosened that, the fix would have traded the real guard for the
    // wrong one.
    const fence = declared();
    const rebind = new Request('http://app.internal:5181/x', {
      headers: { host: 'evil.example:5181', origin: 'http://evil.example:5181' },
    });
    expect(fence.check(rebind, 'http')?.reason).toBe('untrusted-host');
  });
});

describe('the socket lane', () => {
  test('allowRequest answers for the lane that never reaches onRequest', async () => {
    const fence = createTrustFence({ trustedHosts: ['harness.internal:5180'] });
    expect(await fence.allowRequest(request({ host: 'harness.internal:5180' }))).toBe(
      true,
    );
    expect(await fence.allowRequest(request({ host: 'evil.example:5180' }))).toBe(false);
    expect(await fence.allowRequest(new Request('http://localhost/socket.io/'))).toBe(
      false,
    );
  });

  test('a refusal names which lane it came from', () => {
    const seen: string[] = [];
    const fence = createTrustFence({
      trustedHosts: ['harness.internal'],
      onRefused: (refusal) => seen.push(`${refusal.lane}:${refusal.reason}`),
    });
    fence.check(request({ host: 'evil.example' }), 'http');
    fence.check(request({ host: 'evil.example' }), 'socket');
    expect(seen).toEqual(['http:untrusted-host', 'socket:untrusted-host']);
  });
});

describe('the two traps a reader walks into', () => {
  test('a fence composed after a hook that answers never runs', async () => {
    // Not a defect — `composeLifecycleHooks` stops at the first response by
    // design. It is pinned because the fence is the one hook where "did not run"
    // is silent and expensive, and the guide's ordering rule is only a sentence
    // until something fails when it is ignored.
    const fence = createTrustFence({ trustedHosts: ['harness.internal'] });
    const maintenance = {
      onRequest: () => new Response('maintenance', { status: 503 }),
    };

    const fenceFirst = composeLifecycleHooks(fence.hooks, maintenance);
    expect(
      (await fenceFirst.onRequest?.(request({ host: 'evil.example' })))?.status,
    ).toBe(403);

    const fenceLast = composeLifecycleHooks(maintenance, fence.hooks);
    expect((await fenceLast.onRequest?.(request({ host: 'evil.example' })))?.status).toBe(
      503,
    );
  });

  test('a route group cannot declare onRequest, because it would never be dispatched', () => {
    // The type refuses it; this is the answer a JavaScript consumer gets. Before
    // this, `RouteGroup.hooks.onRequest` typechecked, ran, and fenced nothing —
    // the exact failure a per-group fence would have walked into first.
    expect(() =>
      createHandler({
        groups: [
          {
            pathPrefix: '/admin',
            services: [implement(contract, { list: () => undefined })],
            // @ts-expect-error — the point of the test: the type refuses it too
            hooks: { onRequest: () => undefined },
          },
        ],
      }),
    ).toThrow(/route group cannot declare `onRequest`/);
  });
});

describe('the operator hears about a refusal', () => {
  test('a supplied logger is warned, with the reason and the lane', () => {
    const warnings: { message: string; fields: unknown }[] = [];
    const fence = createTrustFence({
      trustedHosts: ['harness.internal'],
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: (message: string, fields?: unknown) =>
          void warnings.push({ message, fields }),
        error: () => undefined,
      },
    });
    fence.check(request({ host: 'evil.example' }), 'socket');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toMatchObject({
      reason: 'untrusted-host',
      lane: 'socket',
    });
  });
});

describe('isLoopbackAddress — for the auth rule, not for the fence', () => {
  test.each([
    ['127.0.0.1', true],
    ['127.9.9.9', true],
    ['::1', true],
    ['[::1]', true],
    ['::ffff:127.0.0.1', true],
    ['192.168.1.4', false],
    ['10.0.0.1', false],
    ['', false],
  ])('%s → %s', (address, expected) => {
    expect(isLoopbackAddress(address)).toBe(expected);
  });

  test('an address the runtime could not resolve is not a local one', () => {
    // `extractIp` returns '' when nothing is known. "Not known" answered as
    // "local" would hand a privileged operation to whoever the runtime failed to
    // identify — the third outcome collapsed into the most permissive one.
    expect(isLoopbackAddress('')).toBe(false);
  });
});

describe('cross-site public read routes (publicReads)', () => {
  const publicContract = defineContract(
    { prefix: 'api' },
    {
      download: { method: 'GET', path: '/storage/:id', desc: 'Read signed file' },
      mutatePublic: {
        method: 'POST',
        path: '/storage/:id',
        desc: 'Write under storage prefix',
      },
      privateRead: { method: 'GET', path: '/private/:id', desc: 'Private read' },
    },
  );

  function fencedPublicHandler(
    publicReads: (req: Request) => boolean,
    extra: {
      readonly onRefused?: (refusal: { reason: string; lane: string }) => void;
      readonly logger?: {
        debug: () => void;
        info: () => void;
        warn: (message: string, fields?: unknown) => void;
        error: (message: string, fields?: unknown) => void;
      };
    } = {},
  ) {
    let handled = 0;
    const fence = createTrustFence({
      trustedHosts: ['app.example'],
      publicReads,
      ...extra,
    });
    const handler = createHandler({
      services: [
        implement(publicContract, {
          download: () => {
            handled += 1;
          },
          mutatePublic: () => {
            handled += 1;
          },
          privateRead: () => {
            handled += 1;
          },
        }),
      ],
      hooks: fence.hooks,
    });
    return { fence, handler, handled: () => handled };
  }

  function storagePath(req: Request): boolean {
    return new URL(req.url).pathname.startsWith('/api/storage/');
  }

  test('publicReads admits cross-site GET and HEAD matching the predicate through hooks.onRequest without invoking onRefused', async () => {
    const refused: string[] = [];
    const { fence, handler, handled } = fencedPublicHandler(storagePath, {
      onRefused: (r) => refused.push(`${r.lane}:${r.reason}`),
    });

    const getCrossSite = new Request('http://app.example/api/storage/abc', {
      method: 'GET',
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(getCrossSite, 'http')).toBeUndefined();
    const res = await handler(getCrossSite);
    expect(res.status).toBe(204);
    expect(handled()).toBe(1);

    const headCrossSite = new Request('http://app.example/api/storage/abc', {
      method: 'HEAD',
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(headCrossSite, 'http')).toBeUndefined();

    // Sandboxed iframe / cross-origin redirect: cross-site + Origin: null
    const opaqueOrigin = new Request('http://app.example/api/storage/abc', {
      method: 'GET',
      headers: {
        host: 'app.example',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(opaqueOrigin, 'http')).toBeUndefined();

    // Foreign Origin without Sec-Fetch-Site: cross-site (origin-mismatch path)
    const foreignOriginOnly = new Request('http://app.example/api/storage/abc', {
      method: 'GET',
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
      },
    });
    expect(fence.check(foreignOriginOnly, 'http')).toBeUndefined();

    // Unrelated Upgrade-Insecure-Requests header must not block publicReads
    const upgradeInsecure = new Request('http://app.example/api/storage/abc', {
      method: 'GET',
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
        'upgrade-insecure-requests': '1',
      },
    });
    expect(fence.check(upgradeInsecure, 'http')).toBeUndefined();
    expect(refused).toEqual([]);
  });

  test('publicReads refuses unsafe methods, OPTIONS, and HTTP Upgrade requests even on matching paths', async () => {
    let calls = 0;
    const { fence, handler, handled } = fencedPublicHandler((req) => {
      calls += 1;
      return storagePath(req);
    });

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const req = new Request('http://app.example/api/storage/abc', {
        method,
        headers: {
          host: 'app.example',
          origin: 'https://other.example',
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(fence.check(req, 'http')?.reason).toBe('cross-site');
    }

    const postRes = await handler(
      new Request('http://app.example/api/storage/abc', {
        method: 'POST',
        headers: {
          host: 'app.example',
          origin: 'https://other.example',
          'sec-fetch-site': 'cross-site',
        },
      }),
    );
    expect(postRes.status).toBe(403);
    expect(handled()).toBe(0);

    // Raw WebSocket upgrade over GET must never bypass the fence (CSWSH)
    const wsCrossSite = new Request('http://app.example/api/storage/abc', {
      method: 'GET',
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
        upgrade: 'websocket',
      },
    });
    expect(fence.check(wsCrossSite, 'http')?.reason).toBe('cross-site');
    expect((await handler(wsCrossSite)).status).toBe(403);

    const wsOriginMismatch = new Request('http://app.example/api/storage/abc', {
      method: 'GET',
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
        upgrade: 'websocket',
      },
    });
    expect(fence.check(wsOriginMismatch, 'http')?.reason).toBe('origin-mismatch');
    expect(handled()).toBe(0);
    // Predicate was never invoked for unsafe methods, OPTIONS, or Upgrade requests
    expect(calls).toBe(0);
  });

  test('publicReads never bypasses missing-host, untrusted-host, non-matching paths, or the socket lane', async () => {
    let calls = 0;
    const refused: string[] = [];
    const { fence, handler, handled } = fencedPublicHandler(
      (req) => {
        calls += 1;
        return storagePath(req);
      },
      { onRefused: (r) => refused.push(`${r.lane}:${r.reason}`) },
    );

    // 1. Untrusted Host: refused before predicate runs
    const badHost = new Request('http://app.example/api/storage/abc', {
      headers: {
        host: 'evil.example',
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(badHost, 'http')?.reason).toBe('untrusted-host');
    expect((await handler(badHost)).status).toBe(403);

    // 2. Missing Host: refused before predicate runs
    const missingHost = new Request('http://app.example/api/storage/abc', {
      headers: {
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(missingHost, 'http')?.reason).toBe('missing-host');

    // 3. Socket lane ignores publicReads completely
    const socketReq = new Request('http://app.example/api/storage/abc', {
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(socketReq, 'socket')?.reason).toBe('cross-site');
    expect(await fence.allowRequest(socketReq)).toBe(false);

    // 4. Same-origin GET does not invoke publicReads (zero fast-path overhead)
    const sameOrigin = new Request('http://app.example/api/storage/abc', {
      headers: {
        host: 'app.example',
        origin: 'http://app.example',
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(fence.check(sameOrigin, 'http')).toBeUndefined();
    expect(calls).toBe(0);

    // 5. Non-matching path IS checked and refused as cross-site / origin-mismatch
    const privateCrossSite = new Request('http://app.example/api/private/secret', {
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(privateCrossSite, 'http')?.reason).toBe('cross-site');
    expect((await handler(privateCrossSite)).status).toBe(403);

    const privateOpaque = new Request('http://app.example/api/private/secret', {
      headers: {
        host: 'app.example',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(privateOpaque, 'http')?.reason).toBe('cross-site');

    const privateOriginMismatch = new Request('http://app.example/api/private/secret', {
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
      },
    });
    expect(fence.check(privateOriginMismatch, 'http')?.reason).toBe('origin-mismatch');

    expect(handled()).toBe(0);
    expect(calls).toBe(4);
    expect(refused).toContain('http:untrusted-host');
    expect(refused).toContain('http:missing-host');
    expect(refused).toContain('socket:cross-site');
    expect(refused).toContain('http:cross-site');
    expect(refused).toContain('http:origin-mismatch');
  });

  test('publicReads validates its type at startup and fails closed on throws, non-booleans, and thenables', async () => {
    expect(() =>
      createTrustFence({
        trustedHosts: ['app.example'],
        // @ts-expect-error — runtime guard for untyped callers
        publicReads: '/api/storage/',
      }),
    ).toThrow(TypeError);

    const errors: string[] = [];
    const refused: string[] = [];
    const { fence, handler, handled } = fencedPublicHandler(
      () => {
        throw new Error('malformed path');
      },
      {
        onRefused: (r) => refused.push(r.reason),
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: (message) => void errors.push(message),
        },
      },
    );

    const crossSiteReq = new Request('http://app.example/api/storage/abc', {
      headers: {
        host: 'app.example',
        origin: 'https://other.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(crossSiteReq, 'http')?.reason).toBe('cross-site');
    const res = await handler(crossSiteReq);
    // Must stay bare 403 (never 500) to preserve the probe-oracle invariant
    expect(res.status).toBe(403);
    expect(handled()).toBe(0);
    expect(refused).toEqual(['cross-site', 'cross-site']);
    expect(errors.length).toBeGreaterThanOrEqual(2);

    // Even if logger.error itself throws, the fence still fails closed to 403
    const throwingLoggerFence = createTrustFence({
      trustedHosts: ['app.example'],
      publicReads: () => {
        throw new Error('predicate boom');
      },
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => {
          throw new Error('logger boom');
        },
      },
    });
    expect(throwingLoggerFence.check(crossSiteReq, 'http')?.reason).toBe('cross-site');

    // Non-boolean returns (including null/undefined) and thenables (including callable thenables)
    // must fail closed AND report an error through logger.error.
    const callableThenable = Object.assign(() => true, {
      then: () => undefined,
    });
    for (const badReturn of [
      null,
      undefined,
      'yes',
      1,
      {},
      callableThenable,
      Promise.resolve(true),
      Promise.reject(new Error('async boom')),
    ]) {
      const badErrors: string[] = [];
      const badFence = createTrustFence({
        trustedHosts: ['app.example'],
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        publicReads: () => badReturn,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: (msg) => void badErrors.push(msg),
        },
      });
      expect(badFence.check(crossSiteReq, 'http')?.reason).toBe('cross-site');
      expect(badErrors.length).toBe(1);
    }
    // Flush microtasks so any unattached rejection from Promise.reject would surface
    await Promise.resolve();
  });
});

describe('cross-site capability write routes (capabilityWrites)', () => {
  const storageContract = defineContract(
    { prefix: 'api' },
    {
      upload: { method: 'PUT', path: '/storage/:token', desc: 'Upload signed object' },
      download: {
        method: 'GET',
        path: '/storage/:token',
        desc: 'Download signed object',
      },
      remove: { method: 'DELETE', path: '/storage/:token', desc: 'Delete signed object' },
      webhook: { method: 'POST', path: '/hooks/:token', desc: 'Receive signed webhook' },
    },
  );

  function singleStorageSegment(request: Request): boolean {
    return /^\/api\/storage\/[^/]+$/.test(new URL(request.url).pathname);
  }

  function fencedWriteHandler(
    capabilityWrites: readonly [CapabilityWriteRule, ...CapabilityWriteRule[]],
    extra: {
      readonly publicReads?: (request: Request) => boolean;
      readonly onRefused?: (refusal: { reason: string; lane: string }) => void;
      readonly logger?: {
        debug: () => void;
        info: () => void;
        warn: (message: string, fields?: unknown) => void;
        error: (message: string, fields?: unknown) => void;
      };
    } = {},
  ) {
    let uploads = 0;
    let downloads = 0;
    let deletes = 0;
    let webhooks = 0;
    let preflights = 0;
    const fence = createTrustFence({
      trustedHosts: ['api.example'],
      capabilityWrites,
      ...extra,
    });
    const handler = createHandler({
      services: [
        implement(storageContract, {
          upload: () => {
            uploads += 1;
          },
          download: () => {
            downloads += 1;
          },
          remove: () => {
            deletes += 1;
          },
          webhook: () => {
            webhooks += 1;
          },
        }),
      ],
      hooks: composeLifecycleHooks(fence.hooks, {
        onRequest: (request) => {
          if (request.method === 'OPTIONS' && singleStorageSegment(request)) {
            preflights += 1;
            return new Response(null, {
              status: 204,
              headers: { 'access-control-allow-methods': 'PUT, OPTIONS' },
            });
          }
          return undefined;
        },
      }),
    });
    return {
      fence,
      handler,
      counts: () => ({ uploads, downloads, deletes, webhooks, preflights }),
    };
  }

  test('capabilityWrites admits cross-site PUT and OPTIONS on matching paths through fence.check and createHandler without invoking onRefused', async () => {
    // Negative control: without capabilityWrites, the exact same PUT is refused as cross-site.
    const plainFence = createTrustFence({
      trustedHosts: ['api.example'],
      publicReads: singleStorageSegment,
    });
    const uploadOpaque = new Request('https://api.example/api/storage/tok-1', {
      method: 'PUT',
      headers: {
        host: 'api.example',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
      body: 'payload',
    });
    expect(plainFence.check(uploadOpaque, 'http')?.reason).toBe('cross-site');

    const refused: string[] = [];
    const { fence, handler, counts } = fencedWriteHandler(
      [
        {
          methods: ['PUT', 'OPTIONS'],
          match: singleStorageSegment,
        },
        {
          methods: ['PUT'],
          match: (request) =>
            /^\/api\/uploads\/[^/]+$/.test(new URL(request.url).pathname),
        },
        {
          methods: ['POST'],
          match: (request) => /^\/api\/hooks\/[^/]+$/.test(new URL(request.url).pathname),
        },
      ],
      {
        publicReads: singleStorageSegment,
        onRefused: (refusal) => refused.push(`${refusal.lane}:${refusal.reason}`),
      },
    );

    // Cross-site PUT with opaque Origin: null (native WebView)
    expect(fence.check(uploadOpaque, 'http')).toBeUndefined();
    expect((await handler(uploadOpaque)).status).toBe(204);

    // Cross-site OPTIONS preflight with foreign origin (dev server WebView)
    const preflightForeign = new Request('https://api.example/api/storage/tok-1', {
      method: 'OPTIONS',
      headers: {
        host: 'api.example',
        origin: 'http://lan.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(preflightForeign, 'http')).toBeUndefined();
    expect((await handler(preflightForeign)).status).toBe(204);

    // Foreign Origin without Sec-Fetch-Site (origin-mismatch path) + Upgrade-Insecure-Requests
    const uploadOriginMismatch = new Request('https://api.example/api/storage/tok-2', {
      method: 'PUT',
      headers: {
        host: 'api.example',
        origin: 'https://other.example',
        'upgrade-insecure-requests': '1',
      },
    });
    expect(fence.check(uploadOriginMismatch, 'http')).toBeUndefined();
    expect((await handler(uploadOriginMismatch)).status).toBe(204);

    // Overlapping-method fallthrough: rule 0 returns false ('deny') for /api/uploads/:token,
    // so evaluation continues to rule 1 (also PUT) and admits the request.
    const secondPutRule = new Request('https://api.example/api/uploads/up-1', {
      method: 'PUT',
      headers: {
        host: 'api.example',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(secondPutRule, 'http')).toBeUndefined();

    // Second rule (POST on /api/hooks/:token) and publicReads (GET on /api/storage/:token) compose cleanly
    const webhookPost = new Request('https://api.example/api/hooks/hook-1', {
      method: 'POST',
      headers: {
        host: 'api.example',
        origin: 'https://sender.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(webhookPost, 'http')).toBeUndefined();
    expect((await handler(webhookPost)).status).toBe(204);

    const storageGet = new Request('https://api.example/api/storage/tok-1', {
      method: 'GET',
      headers: {
        host: 'api.example',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect((await handler(storageGet)).status).toBe(204);

    expect(counts()).toEqual({
      uploads: 2,
      downloads: 1,
      deletes: 0,
      webhooks: 1,
      preflights: 1,
    });
    expect(refused).toEqual([]);
  });

  test('capabilityWrites enforces declared methods and refuses undeclared methods, Upgrade headers, and the socket lane', async () => {
    let calls = 0;
    const refused: string[] = [];
    const mutableMethods: ['PUT', 'OPTIONS'] = ['PUT', 'OPTIONS'];
    const mutableRule: {
      methods: ['PUT', 'OPTIONS'];
      match: (request: Request) => boolean;
    } = {
      methods: mutableMethods,
      match: (request) => {
        calls += 1;
        return singleStorageSegment(request);
      },
    };
    const mutableRules: [CapabilityWriteRule] = [mutableRule];
    const { fence, handler, counts } = fencedWriteHandler(mutableRules, {
      onRefused: (refusal) => refused.push(`${refusal.lane}:${refusal.reason}`),
    });

    // Mutating caller's arrays and rule properties after construction must not widen the fence
    shaped(mutableMethods, z.array(z.string())).push('DELETE');
    mutableRules.push({
      methods: ['POST'],
      match: () => true,
    });
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    mutableRule.methods = ['DELETE', 'OPTIONS'];
    mutableRule.match = () => true;

    // 1. Undeclared methods (GET, HEAD without publicReads, plus POST, DELETE, PATCH) are refused without calling match
    for (const method of ['GET', 'HEAD', 'POST', 'DELETE', 'PATCH']) {
      for (const readMethod of ['GET', 'HEAD']) {
        expect(() =>
          createTrustFence({
            trustedHosts: ['api.example'],
            capabilityWrites: [
              {
                // @ts-expect-error not what the type asks for: the test hands over exactly this
                methods: [readMethod],
                match: () => true,
              },
            ],
          }),
        ).toThrow(/use `publicReads`/);
      }

      const req = new Request('https://api.example/api/storage/tok-1', {
        method,
        headers: {
          host: 'api.example',
          origin: 'https://other.example',
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(fence.check(req, 'http')?.reason).toBe('cross-site');
    }
    expect(
      (
        await handler(
          new Request('https://api.example/api/storage/tok-1', {
            method: 'DELETE',
            headers: {
              host: 'api.example',
              origin: 'https://other.example',
              'sec-fetch-site': 'cross-site',
            },
          }),
        )
      ).status,
    ).toBe(403);

    // 2. Untrusted host and missing host are refused before match runs
    const badHost = new Request('https://api.example/api/storage/tok-1', {
      method: 'PUT',
      headers: {
        host: 'evil.example',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(badHost, 'http')?.reason).toBe('untrusted-host');
    expect((await handler(badHost)).status).toBe(403);

    const missingHost = new Request('https://api.example/api/storage/tok-1', {
      method: 'PUT',
      headers: {
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(missingHost, 'http')?.reason).toBe('missing-host');

    // 3. Upgrade requests are never admitted
    for (const upgradeValue of ['websocket', 'h2c']) {
      const upgradeReq = new Request('https://api.example/api/storage/tok-1', {
        method: 'PUT',
        headers: {
          host: 'api.example',
          origin: 'https://other.example',
          'sec-fetch-site': 'cross-site',
          upgrade: upgradeValue,
        },
      });
      expect(fence.check(upgradeReq, 'http')?.reason).toBe('cross-site');
    }

    // 4. Socket lane (including POST polling style) ignores capabilityWrites completely
    const socketFence = createTrustFence({
      trustedHosts: ['api.example'],
      capabilityWrites: [{ methods: ['POST', 'PUT'], match: () => true }],
    });
    const socketPost = new Request(
      'https://api.example/socket.io/?EIO=4&transport=polling',
      {
        method: 'POST',
        headers: {
          host: 'api.example',
          origin: 'https://other.example',
          'sec-fetch-site': 'cross-site',
        },
      },
    );
    expect(socketFence.check(socketPost, 'socket')?.reason).toBe('cross-site');
    expect(await socketFence.allowRequest(socketPost)).toBe(false);

    // 5. Same-origin PUT does not invoke match (zero fast-path overhead)
    const sameOriginPut = new Request('https://api.example/api/storage/tok-1', {
      method: 'PUT',
      headers: {
        host: 'api.example',
        origin: 'https://api.example',
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(fence.check(sameOriginPut, 'http')).toBeUndefined();
    expect(calls).toBe(0);

    // 6. Non-matching path and nested path under /api/storage/ invoke match and are refused
    const otherPath = new Request('https://api.example/api/private/secret', {
      method: 'PUT',
      headers: {
        host: 'api.example',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(fence.check(otherPath, 'http')?.reason).toBe('cross-site');

    const nestedPath = new Request('https://api.example/api/storage/tok-1/extra', {
      method: 'PUT',
      headers: {
        host: 'api.example',
        origin: 'https://other.example',
      },
    });
    expect(fence.check(nestedPath, 'http')?.reason).toBe('origin-mismatch');

    expect(calls).toBe(2);
    expect(counts()).toEqual({
      uploads: 0,
      downloads: 0,
      deletes: 0,
      webhooks: 0,
      preflights: 0,
    });
    expect(refused).toContain('http:untrusted-host');
    expect(refused).toContain('http:missing-host');
    expect(refused).toContain('http:cross-site');
    expect(refused).toContain('http:origin-mismatch');
  });

  test('capabilityWrites validates configuration at startup and fails closed on throws, non-booleans, and thenables', async () => {
    const badConfigs: Array<{ value: unknown; errorClass: typeof Error }> = [
      { value: 'invalid', errorClass: TypeError },
      { value: { methods: ['PUT'], match: () => true }, errorClass: TypeError },
      { value: [], errorClass: Error },
      { value: [null], errorClass: TypeError },
      { value: [['PUT']], errorClass: TypeError },
      { value: [{ methods: [], match: () => true }], errorClass: TypeError },
      { value: [{ methods: 'PUT', match: () => true }], errorClass: TypeError },
      { value: [{ methods: ['GET'], match: () => true }], errorClass: Error },
      { value: [{ methods: ['HEAD'], match: () => true }], errorClass: Error },
      { value: [{ methods: ['put'], match: () => true }], errorClass: TypeError },
      { value: [{ methods: ['*'], match: () => true }], errorClass: TypeError },
      { value: [{ methods: ['PUT'], match: '/api/storage/' }], errorClass: TypeError },
    ];
    for (const item of badConfigs) {
      expect(() =>
        createTrustFence({
          trustedHosts: ['api.example'],
          // @ts-expect-error not what the type asks for: the test hands over exactly this
          capabilityWrites: item.value,
        }),
      ).toThrow(item.errorClass);
    }

    for (const readMethod of ['GET', 'HEAD']) {
      expect(() =>
        createTrustFence({
          trustedHosts: ['api.example'],
          capabilityWrites: [
            {
              // @ts-expect-error not what the type asks for: the test hands over exactly this
              methods: [readMethod],
              match: () => true,
            },
          ],
        }),
      ).toThrow(/use `publicReads`/);
    }

    const req = new Request('https://api.example/api/storage/tok-1', {
      method: 'PUT',
      headers: {
        host: 'api.example',
        origin: 'null',
        'sec-fetch-site': 'cross-site',
      },
    });

    // Throwing rule 0 fails closed immediately without falling through to rule 1
    let rule1Called = false;
    const errors: string[] = [];
    const { fence, handler, counts } = fencedWriteHandler(
      [
        {
          methods: ['PUT'],
          match: () => {
            throw new Error('bad url');
          },
        },
        {
          methods: ['PUT'],
          match: () => {
            rule1Called = true;
            return true;
          },
        },
      ],
      {
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: (message) => void errors.push(message),
        },
      },
    );
    expect(fence.check(req, 'http')?.reason).toBe('cross-site');
    expect((await handler(req)).status).toBe(403);
    expect(rule1Called).toBe(false);
    expect(counts().uploads).toBe(0);
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors[0]).toContain('capabilityWrites[0].match');

    // Dynamic rule index reporting: when rule 0 denies and rule 1 throws, error names capabilityWrites[1].match
    const indexErrors: string[] = [];
    const indexFence = createTrustFence({
      trustedHosts: ['api.example'],
      capabilityWrites: [
        { methods: ['PUT'], match: () => false },
        {
          methods: ['PUT'],
          match: () => {
            throw new Error('rule 1 boom');
          },
        },
      ],
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: (message) => void indexErrors.push(message),
      },
    });
    expect(indexFence.check(req, 'http')?.reason).toBe('cross-site');
    expect(indexErrors).toHaveLength(1);
    expect(indexErrors[0]).toContain('capabilityWrites[1].match');

    // Non-boolean returns and thenables fail closed immediately without falling through to rule 1
    const callableThenable = Object.assign(() => true, {
      then: () => undefined,
    });
    for (const badReturn of [
      null,
      undefined,
      'yes',
      1,
      {},
      callableThenable,
      Promise.resolve(true),
      Promise.reject(new Error('async write predicate boom')),
    ]) {
      const badErrors: string[] = [];
      let fallbackRuleCalled = false;
      const badFence = createTrustFence({
        trustedHosts: ['api.example'],
        capabilityWrites: [
          {
            methods: ['PUT'],
            // @ts-expect-error not what the type asks for: the test hands over exactly this
            match: () => badReturn,
          },
          {
            methods: ['PUT'],
            match: () => {
              fallbackRuleCalled = true;
              return true;
            },
          },
        ],
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: (message) => void badErrors.push(message),
        },
      });
      expect(badFence.check(req, 'http')?.reason).toBe('cross-site');
      expect(fallbackRuleCalled).toBe(false);
      expect(badErrors.length).toBe(1);
      expect(badErrors[0]).toContain('capabilityWrites[0].match');
    }
    await Promise.resolve();
  });
});
