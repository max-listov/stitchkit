/**
 * Public `createSafeFetch` (`stitchkit/server` and `stitchkit/node`):
 * SSRF IP/hostname filtering, DNS-rebinding TOCTOU pinning, redirect validation,
 * monotonic `allowPrivateHosts` host/host:port allowlist, RFC 6066 TLS SNI,
 * streaming decompression with zip-bomb and stacked-layer caps, HTTP semantics,
 * and deadlines.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type RequestListener,
} from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
import {
  createSafeFetch as createNodeSafeFetch,
  SafeFetchError as NodeSafeFetchError,
} from '../src/entrypoints/node';
import { createSafeFetch, SafeFetchError } from '../src/entrypoints/server';
import { boundByteStream } from '../src/internal/bounded-body';
import { shaped } from './support/narrow';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function listenHttp(
  handler: RequestListener,
  host = '127.0.0.1',
): Promise<{ readonly port: number; readonly server: HttpServer }> {
  const server = createHttpServer(handler);
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  return { port: address.port, server };
}

/** Parse RFC 6066 SNI extension (type 0x0000) directly from a raw TLS ClientHello record. */
function parseClientHelloSni(buf: Uint8Array): string | null {
  if (buf.length < 43 || buf[0] !== 0x16 || buf[5] !== 0x01) return null;
  let off = 5 + 4 + 2 + 32;
  off += 1 + (buf[off] ?? 0);
  const cipherSuitesLen = ((buf[off] ?? 0) << 8) | (buf[off + 1] ?? 0);
  off += 2 + cipherSuitesLen;
  off += 1 + (buf[off] ?? 0);
  if (off + 2 > buf.length) return null;
  const extTotal = ((buf[off] ?? 0) << 8) | (buf[off + 1] ?? 0);
  off += 2;
  const extEnd = Math.min(buf.length, off + extTotal);
  while (off + 4 <= extEnd) {
    const extType = ((buf[off] ?? 0) << 8) | (buf[off + 1] ?? 0);
    const extLen = ((buf[off + 2] ?? 0) << 8) | (buf[off + 3] ?? 0);
    off += 4;
    if (extType === 0 && off + 5 <= extEnd) {
      const nameType = buf[off + 2];
      const nameLen = ((buf[off + 3] ?? 0) << 8) | (buf[off + 4] ?? 0);
      if (nameType === 0 && off + 5 + nameLen <= extEnd) {
        return Buffer.from(buf.subarray(off + 5, off + 5 + nameLen)).toString('ascii');
      }
    }
    off += extLen;
  }
  return null;
}

async function expectSafeFetchReason(
  promise: Promise<unknown>,
  reason: SafeFetchError['reason'],
): Promise<SafeFetchError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(SafeFetchError);
  expect(SafeFetchError.is(error)).toBe(true);
  if (!SafeFetchError.is(error))
    throw new Error(`Expected SafeFetchError, got ${String(error)}`);
  expect(error.reason).toBe(reason);
  return error;
}

describe('createSafeFetch — exports, eager option validation and IP/host filtering', () => {
  test('stitchkit/node mirrors createSafeFetch and SafeFetchError cross-chunk brand works positively and negatively', () => {
    expect(createNodeSafeFetch).toBe(createSafeFetch);
    expect(NodeSafeFetchError).toBe(SafeFetchError);
    expect(SafeFetchError.is(Object.create(SafeFetchError.prototype))).toBe(false);
    // Positive cross-chunk control: an error branded with the global symbol is recognized.
    const crossChunk = new Error('from another chunk');
    Object.defineProperty(crossChunk, Symbol.for('stitchkit.SafeFetchError'), {
      value: true,
    });
    expect(SafeFetchError.is(crossChunk)).toBe(true);
    expect(crossChunk instanceof SafeFetchError).toBe(true);
  });

  test('eagerly validates invalid options and snapshots allowPrivateHosts at construction', () => {
    expect(() => createSafeFetch({ timeoutMs: 0 })).toThrow();
    expect(() => createSafeFetch({ bodyTimeoutMs: -1 })).toThrow();
    expect(() => createSafeFetch({ idleTimeoutMs: 0 })).toThrow();
    expect(() => createSafeFetch({ maxRedirects: -1 })).toThrow();
    expect(() => createSafeFetch({ maxResponseBytes: 0 })).toThrow();
    expect(() => createSafeFetch({ allowPrivateHosts: [''] })).toThrow();
    expect(() => createSafeFetch({ allowPrivateHosts: ['http://127.0.0.1'] })).toThrow();
    expect(() => createSafeFetch({ allowPrivateHosts: ['*.local'] })).toThrow();
    expect(() =>
      createSafeFetch({ allowPrivateHosts: ['internal.lan:99999'] }),
    ).toThrow();
    expect(() => createSafeFetch({ allowPrivateHosts: ['localhost..'] })).toThrow();

    const list = ['allowed.lan'];
    const safeFetch = createSafeFetch({ allowPrivateHosts: list });
    list.push('127.0.0.1');
    return expectSafeFetchReason(safeFetch('http://127.0.0.1/'), 'private-address');
  });

  test('blocks loopback, metadata, 0.0.0.0/8, CGNAT, IPv4-mapped IPv6, NAT64, 6to4 and internal suffixes', async () => {
    const safeFetch = createSafeFetch({ timeoutMs: 500 });
    const blockedUrls = [
      'http://127.0.0.1/',
      'http://[::1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://0.0.0.0/',
      'http://0.1.2.3/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://100.64.0.1/',
      'http://100.127.255.255/',
      'http://192.31.196.1/',
      'http://192.52.193.1/',
      'http://192.175.48.1/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:100.64.0.1]/',
      'http://[::ffff:8.8.8.8]/',
      'http://[::ffff:7f00:1]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[64:ff9b::8.8.8.8]/',
      'http://[64:ff9b:1::1]/',
      'http://[2002:7f00:1::1]/',
      'http://[3fff::1]/',
      'http://[fd00::1]/',
      'http://[fe80::1]/',
      'http://localhost/',
      'http://localhost./',
      'http://api.localhost/',
      'http://printer.local./',
      'http://metadata.google.internal./',
    ];
    for (const url of blockedUrls) {
      await expectSafeFetchReason(safeFetch(url), 'private-address');
    }
    await expectSafeFetchReason(safeFetch('http://localhost../'), 'invalid-url');
    await expectSafeFetchReason(safeFetch('file:///etc/passwd'), 'disallowed-scheme');
    await expectSafeFetchReason(
      safeFetch('http://example-user:example-password@1.1.1.1/'),
      'credentials-not-allowed',
    );
    for (const emptyAuthorityAt of [
      'http://:@1.1.1.1/',
      'https://@1.1.1.1/',
      'https:///@1.1.1.1/',
      'http://\t:@1.1.1.1/',
    ]) {
      await expectSafeFetchReason(safeFetch(emptyAuthorityAt), 'credentials-not-allowed');
    }
    // Malformed URLs carrying credentials or query tokens must never leak secrets in message or cause.
    const secretMarker = 's3cr3t_invalid_url_token';
    const withCreds = (scheme: string, userinfo: string, rest: string) =>
      `${scheme}://${userinfo}@${rest}`;
    const invalidErr = await safeFetch(
      withCreds(
        'https',
        `alice:${secretMarker}`,
        `bad host:99999/?api_key=${secretMarker}`,
      ),
    ).catch((e: unknown) => e);
    expect(SafeFetchError.is(invalidErr)).toBe(true);
    if (SafeFetchError.is(invalidErr)) {
      expect(invalidErr.reason).toBe('invalid-url');
      expect(invalidErr.message).not.toContain(secretMarker);
      expect(invalidErr.cause).toBeUndefined();
    }
    // Redirect Location carrying empty authority `@` or unparseable secrets is refused without leaking.
    const redirectServer = await listenHttp((req, res) => {
      if (req.url === '/empty-at') {
        res.statusCode = 302;
        res.setHeader('location', '//:@1.1.1.1/next');
        res.end();
        return;
      }
      res.statusCode = 302;
      res.setHeader('location', withCreds('http', `bob:${secretMarker}`, '[bad/next'));
      res.end();
    });
    const redirFetch = createSafeFetch({
      allowPrivateHosts: ['127.0.0.1'],
      timeoutMs: 1_000,
    });
    await expectSafeFetchReason(
      redirFetch(`http://127.0.0.1:${redirectServer.port}/empty-at`),
      'credentials-not-allowed',
    );
    const badLocErr = await redirFetch(
      `http://127.0.0.1:${redirectServer.port}/bad-loc`,
    ).catch((e: unknown) => e);
    expect(SafeFetchError.is(badLocErr)).toBe(true);
    if (SafeFetchError.is(badLocErr)) {
      expect(badLocErr.reason).toBe('redirect-invalid');
      expect(badLocErr.message).not.toContain(secretMarker);
      expect(badLocErr.cause).toBeUndefined();
    }
  });

  test('rejects invalid or multi-record DNS responses when any address is non-public', async () => {
    const mixedFetch = createSafeFetch({
      lookup: async () => ['93.184.216.34', '169.254.169.254'],
    });
    await expectSafeFetchReason(mixedFetch('http://mixed.example/'), 'private-address');

    const nat64Fetch = createSafeFetch({
      lookup: async () => ['64:ff9b::127.0.0.1'],
    });
    await expectSafeFetchReason(nat64Fetch('http://nat64.example/'), 'private-address');

    const invalidFetch = createSafeFetch({
      lookup: async () => ['evil.internal'],
    });
    await expectSafeFetchReason(invalidFetch('http://bad-dns.example/'), 'dns-invalid');

    const zonedFetch = createSafeFetch({
      lookup: async () => ['2606:4700:4700::1111%eth0'],
    });
    await expectSafeFetchReason(zonedFetch('http://zoned.example/'), 'dns-invalid');

    const emptyFetch = createSafeFetch({ lookup: async () => [] });
    await expectSafeFetchReason(emptyFetch('http://empty.example/'), 'dns-empty');
  });
});

describe('createSafeFetch — DNS-rebinding TOCTOU, redirects and allowPrivateHosts', () => {
  test('pins each hop to one lookup so a rebinding resolver never opens a loopback socket', async () => {
    let connections = 0;
    const { port } = await listenHttp((_req, res) => {
      connections += 1;
      res.end('secret');
    });
    let calls = 0;
    const lookup = async (_hostname: string) => {
      calls += 1;
      return calls === 1 ? ['93.184.216.34'] : ['127.0.0.1'];
    };
    const safeFetch = createSafeFetch({ lookup, timeoutMs: 250 });
    await expect(safeFetch(`http://rebind.example:${port}/secret`)).rejects.toThrow();
    expect(calls).toBe(1);
    expect(connections).toBe(0);

    // Negative control: the second answer really reaches the local server.
    const second = await lookup('rebind.example');
    expect(second).toEqual(['127.0.0.1']);
    const direct = await fetch(`http://127.0.0.1:${port}/secret`);
    expect(await direct.text()).toBe('secret');
    expect(connections).toBe(1);
  });

  test('enforces timeoutMs with SafeFetchError("timeout") when a server stalls before headers', async () => {
    const { port } = await listenHttp(() => {
      // Intentionally never write headers.
    });
    const safeFetch = createSafeFetch({ allowPrivateHosts: true, timeoutMs: 40 });
    await expectSafeFetchReason(safeFetch(`http://127.0.0.1:${port}/stall`), 'timeout');
  });

  test('blocks 302 redirects to 127.0.0.1 and 169.254.169.254 and enforces maxRedirects', async () => {
    const { port } = await listenHttp((req, res) => {
      const target = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('to');
      if (target) {
        res.writeHead(302, { location: target });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const safeFetch = createSafeFetch({
      allowPrivateHosts: ['public-hop.example'],
      lookup: async () => ['127.0.0.1'],
      maxRedirects: 2,
    });
    await expectSafeFetchReason(
      safeFetch(
        `http://public-hop.example:${port}/?to=${encodeURIComponent(`http://127.0.0.1:${port}/`)}`,
      ),
      'private-address',
    );
    await expectSafeFetchReason(
      safeFetch(
        `http://public-hop.example:${port}/?to=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`,
      ),
      'private-address',
    );

    const zeroRedirect = createSafeFetch({ allowPrivateHosts: true, maxRedirects: 0 });
    await expectSafeFetchReason(
      zeroRedirect(`http://127.0.0.1:${port}/?to=/final`),
      'redirect-limit',
    );
    const manualRes = await zeroRedirect(`http://127.0.0.1:${port}/?to=/final`, {
      redirect: 'manual',
    });
    expect(manualRes.status).toBe(302);
    expect(manualRes.headers.get('location')).toBe('/final');
    await expectSafeFetchReason(
      safeFetch(`http://public-hop.example:${port}/?to=/final`, { redirect: 'error' }),
      'redirect-limit',
    );
  });

  test('enforces allowPrivateHosts host, host:port, default port, IPv6 and uppercase/trailing-dot matching', async () => {
    const allowedSrv = await listenHttp((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/to-self') {
        res.writeHead(302, { location: '/ok#frag' });
        res.end();
        return;
      }
      if (url.pathname === '/to-denied') {
        res.writeHead(302, { location: `http://127.0.0.1:${deniedSrv.port}/secret` });
        res.end();
        return;
      }
      res.end('allowed-ok');
    });
    const deniedSrv = await listenHttp((_req, res) => res.end('denied-secret'));
    const ipv6Srv = await listenHttp((_req, res) => res.end('ipv6-ok'), '::1');

    const scoped = createSafeFetch({
      allowPrivateHosts: [
        `ADAPTER.LAN.:${allowedSrv.port}`,
        `[::1]:${ipv6Srv.port}`,
        'default-port.lan:80',
      ],
      lookup: async () => ['127.0.0.1'],
    });
    // Same allowlisted host:port and self-redirect succeed; `#frag` is stripped from Response.url.
    const okRes = await scoped(`http://adapter.lan:${allowedSrv.port}/to-self`);
    expect(await okRes.text()).toBe('allowed-ok');
    expect(okRes.url).toBe(`http://adapter.lan:${allowedSrv.port}/ok`);
    expect(okRes.redirected).toBe(true);

    // Bracketed IPv6 host:port matches the exact port and refuses a different port.
    const v6Res = await scoped(`http://[::1]:${ipv6Srv.port}/`);
    expect(await v6Res.text()).toBe('ipv6-ok');
    await expectSafeFetchReason(
      scoped(`http://[::1]:${deniedSrv.port}/`),
      'private-address',
    );

    // Explicit `:80` matches implicit http port 80 and refuses another port (e.g. :81).
    await expectSafeFetchReason(scoped('http://default-port.lan:81/'), 'private-address');

    // Different port on the same hostname is refused.
    await expectSafeFetchReason(
      scoped(`http://adapter.lan:${deniedSrv.port}/secret`),
      'private-address',
    );
    // Allowlisted private → non-allowlisted private is refused.
    await expectSafeFetchReason(
      scoped(`http://adapter.lan:${allowedSrv.port}/to-denied`),
      'private-address',
    );
    // Unlisted external hostname resolving to allowlisted IP is refused (never matches by IP).
    const ipScoped = createSafeFetch({
      allowPrivateHosts: ['127.0.0.1'],
      lookup: async () => ['127.0.0.1'],
    });
    await expectSafeFetchReason(
      ipScoped(`http://evil.example:${allowedSrv.port}/ok`),
      'private-address',
    );
  });

  test('enforces requireHttps on initial hop', async () => {
    const httpsOnly = createSafeFetch({ requireHttps: true });
    await expectSafeFetchReason(httpsOnly('http://1.1.1.1/'), 'https-required');
  });
});

describe('createSafeFetch — TLS SNI, streaming decompression, HTTP semantics and deadlines', () => {
  test('sends RFC 6066 TLS SNI for pinned hostnames (stripping trailing dot) and omits SNI for IP literals', async () => {
    const observedSni: Array<string | null> = [];
    const tcpServer: NetServer = createNetServer((socket) => {
      socket.once('data', (chunk) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        observedSni.push(parseClientHelloSni(bytes));
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) =>
      tcpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    cleanups.push(() => new Promise<void>((resolve) => tcpServer.close(() => resolve())));
    const address = tcpServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');

    const safeFetch = createSafeFetch({
      allowPrivateHosts: ['pinned.example.test', '127.0.0.1'],
      lookup: async () => ['127.0.0.1'],
      timeoutMs: 1_000,
    });
    await expect(
      safeFetch(`https://pinned.example.test:${address.port}/`),
    ).rejects.toThrow();
    await expect(
      safeFetch(`https://pinned.example.test.:${address.port}/`),
    ).rejects.toThrow();
    await expect(safeFetch(`https://127.0.0.1:${address.port}/`)).rejects.toThrow();
    expect(observedSni).toEqual(['pinned.example.test', 'pinned.example.test', null]);

    // Also prove the pinned HTTP socket sends the exact URL `Host` header (never the pinned IP).
    let observedHost: string | undefined;
    const hostServer = await listenHttp((req, res) => {
      observedHost = req.headers.host;
      res.end('ok');
    });
    const hostRes = await safeFetch(
      `http://pinned.example.test:${hostServer.port}/check`,
      {
        headers: { host: 'spoofed.evil.test' },
      },
    );
    expect(await hostRes.text()).toBe('ok');
    expect(observedHost).toBe(`pinned.example.test:${hostServer.port}`);
  });

  test('decompresses gzip/deflate/br, handles 0-byte/204/304/HEAD, blocks zip bombs, stacked amplification and wire bombs, and respects Range', async () => {
    const payload = 'hello-safe-fetch-'.repeat(200);
    const bomb = gzipSync(Buffer.alloc(5 * 1024 * 1024, 0x41));
    expect(bomb.byteLength).toBeLessThan(16 * 1024);

    // Stacked gzip,gzip amplification: 100k empty 20-byte gzip members (~2 MiB intermediate, 0 B final),
    // compressed a second time into ~12 KiB on the wire — must trip intermediate layer cap.
    const emptyMember = gzipSync(Buffer.alloc(0));
    const manyEmpty = Buffer.concat(Array.from({ length: 100_000 }, () => emptyMember));
    const stackedAmplification = gzipSync(manyEmpty);
    expect(stackedAmplification.byteLength).toBeLessThan(32 * 1024);

    // Zero-output wire bomb: > 80 KiB of empty gzip members (> 1024 + 64 KiB wire cap) producing 0 decoded bytes.
    const wireBomb = Buffer.concat(Array.from({ length: 5_000 }, () => emptyMember));
    expect(wireBomb.byteLength).toBeGreaterThan(80 * 1024);

    const seenAcceptEncoding: Array<string | undefined> = [];
    const { port } = await listenHttp((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/range') {
        seenAcceptEncoding.push(req.headers['accept-encoding']);
        res.writeHead(200);
        res.end('ranged');
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': '999999999' });
        res.end();
        return;
      }
      if (path === '/204' || path === '/205' || path === '/304') {
        res.writeHead(Number(path.slice(1)), { 'content-encoding': 'gzip' });
        res.end();
        return;
      }
      if (path === '/premature') {
        res.writeHead(200, { 'transfer-encoding': 'chunked' });
        res.write('partial');
        setTimeout(() => req.socket.destroy(), 15);
        return;
      }
      if (path === '/gzip') {
        const body = gzipSync(Buffer.from(payload));
        res.writeHead(200, {
          'content-encoding': 'gzip',
          'content-length': String(body.length),
        });
        res.end(body);
      } else if (path === '/x-gzip') {
        res.writeHead(200, { 'content-encoding': 'x-gzip' });
        res.end(gzipSync(Buffer.from(payload)));
      } else if (path === '/deflate') {
        res.writeHead(200, { 'content-encoding': 'deflate' });
        res.end(deflateSync(Buffer.from(payload)));
      } else if (path === '/deflate-raw') {
        res.writeHead(200, { 'content-encoding': 'deflate' });
        res.end(deflateRawSync(Buffer.from(payload)));
      } else if (path === '/br') {
        res.writeHead(200, { 'content-encoding': 'br' });
        res.end(brotliCompressSync(Buffer.from(payload)));
      } else if (path === '/empty-gzip') {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end();
      } else if (path === '/stacked-too-deep') {
        res.writeHead(200, { 'content-encoding': 'gzip, gzip, gzip, gzip' });
        res.end(gzipSync(Buffer.from('x')));
      } else if (path === '/stacked-amp') {
        res.writeHead(200, { 'content-encoding': 'gzip, gzip' });
        res.end(stackedAmplification);
      } else if (path === '/wire-bomb') {
        res.writeHead(200, { 'content-encoding': 'gzip' });
        res.end(wireBomb);
      } else if (path === '/bomb') {
        res.writeHead(200, {
          'content-encoding': 'gzip',
          'content-length': String(bomb.length),
        });
        res.end(bomb);
      } else {
        res.end(payload);
      }
    });

    const safeFetch = createSafeFetch({
      allowPrivateHosts: true,
      maxResponseBytes: 32 * 1024,
      decompress: true,
    });
    for (const path of ['/gzip', '/x-gzip', '/deflate', '/deflate-raw', '/br']) {
      const res = await safeFetch(`http://127.0.0.1:${port}${path}`);
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('content-length')).toBeNull();
      expect(await res.text()).toBe(payload);
    }
    expect(await (await safeFetch(`http://127.0.0.1:${port}/empty-gzip`)).text()).toBe(
      '',
    );

    for (const statusPath of ['/204', '/205', '/304']) {
      const noBodyRes = await safeFetch(`http://127.0.0.1:${port}${statusPath}`);
      expect(noBodyRes.status).toBe(Number(statusPath.slice(1)));
      expect(noBodyRes.body).toBeNull();
    }

    const headRes = await safeFetch(`http://127.0.0.1:${port}/bomb`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();

    // Range request does not auto-inject Accept-Encoding even with decompress: true.
    const rangeRes = await safeFetch(`http://127.0.0.1:${port}/range`, {
      headers: { range: 'bytes=0-5' },
    });
    expect(await rangeRes.text()).toBe('ranged');
    expect(seenAcceptEncoding).toEqual([undefined]);

    // Premature TCP close rejects instead of silently truncating.
    const prematureRes = await safeFetch(`http://127.0.0.1:${port}/premature`);
    await expect(prematureRes.text()).rejects.toThrow();

    await expectSafeFetchReason(
      safeFetch(`http://127.0.0.1:${port}/stacked-too-deep`),
      'unsupported-encoding',
    );

    const bombRes = await safeFetch(`http://127.0.0.1:${port}/bomb`);
    await expectSafeFetchReason(bombRes.arrayBuffer(), 'response-too-large');

    // Stacked gzip,gzip amplification bomb trips intermediate layer limit before allocating MiB.
    const tightFetch = createSafeFetch({
      allowPrivateHosts: true,
      maxResponseBytes: 1024,
    });
    const ampRes = await tightFetch(`http://127.0.0.1:${port}/stacked-amp`);
    await expectSafeFetchReason(ampRes.arrayBuffer(), 'response-too-large');

    // Zero-output wire bomb trips maxWireBytes even though decoded output is 0 bytes.
    const wireRes = await tightFetch(`http://127.0.0.1:${port}/wire-bomb`);
    await expectSafeFetchReason(wireRes.arrayBuffer(), 'response-too-large');

    // `decompress: false` leaves compressed wire bytes and header intact.
    const rawFetch = createSafeFetch({
      allowPrivateHosts: true,
      maxResponseBytes: 32 * 1024,
      decompress: false,
    });
    const rawRes = await rawFetch(`http://127.0.0.1:${port}/gzip`);
    expect(rawRes.headers.get('content-encoding')).toBe('gzip');
    const rawBytes = new Uint8Array(await rawRes.arrayBuffer());
    expect(rawBytes.byteLength).toBeLessThan(payload.length);
  });

  test('supports POST/302 downgrade, HEAD/303 preservation, streaming redirect unlock, Content-Length strip, irreversible cross-origin header strip and deadlines', async () => {
    const seen: Array<{
      method: string;
      path: string;
      auth: string | null;
      key: string | null;
      contentLength: string | null;
      body: string;
    }> = [];
    const srvA = await listenHttp((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/early-302' || path === '/early-307') {
        const status = path === '/early-302' ? 302 : 307;
        res.writeHead(status, { location: '/echo' });
        res.end();
        return;
      }
      if (path === '/head-303') {
        res.writeHead(303, { location: '/head-target' });
        res.end();
        return;
      }
      if (path === '/head-target') {
        seen.push({
          method: req.method ?? '',
          path,
          auth: null,
          key: null,
          contentLength: req.headers['content-length'] ?? null,
          body: '',
        });
        res.writeHead(200);
        res.end(req.method === 'HEAD' ? undefined : 'body-on-get');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        seen.push({
          method: req.method ?? '',
          path,
          auth: req.headers.authorization ?? null,
          key: shaped(req.headers['x-api-key'], z.string().optional()) ?? null,
          contentLength: req.headers['content-length'] ?? null,
          body,
        });
        if (path === '/bounce') {
          res.writeHead(302, { location: `http://127.0.0.1:${srvB.port}/middle` });
          res.end();
          return;
        }
        if (path === '/redir-307') {
          res.writeHead(307, { location: '/echo' });
          res.end();
          return;
        }
        if (path === '/drip') {
          res.writeHead(200);
          res.write('part');
          return;
        }
        res.end(`${req.method}:${body}`);
      });
    });
    const srvB = await listenHttp((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${srvA.port}/landed` });
      res.end();
    });

    const safeFetch = createSafeFetch({
      allowPrivateHosts: true,
      timeoutMs: 1_000,
      bodyTimeoutMs: 120,
      idleTimeoutMs: 60,
    });
    // Forged Content-Length on GET is stripped so the server never waits for smuggled bytes.
    const clRes = await safeFetch(`http://127.0.0.1:${srvA.port}/echo`, {
      method: 'GET',
      headers: { 'content-length': '50' },
    });
    expect(await clRes.text()).toBe('GET:');
    expect(seen.at(-1)?.contentLength).toBeNull();

    // HEAD on 303 See Other preserves HEAD per RFC 9110 §15.4.4 / Fetch §4.4.
    const head303 = await safeFetch(`http://127.0.0.1:${srvA.port}/head-303`, {
      method: 'HEAD',
    });
    expect(head303.status).toBe(200);
    expect(head303.body).toBeNull();
    expect(seen.at(-1)).toMatchObject({ method: 'HEAD', path: '/head-target' });

    // Early 302 and 307 on an unfinished ReadableStream body cancel and unlock the stream cleanly.
    const makeSlowBody = () => {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk-1'));
        },
        cancel() {
          cancelled = true;
        },
      });
      return { stream, isCancelled: () => cancelled };
    };
    const slow302 = makeSlowBody();
    const res302 = await safeFetch(`http://127.0.0.1:${srvA.port}/early-302`, {
      method: 'POST',
      body: slow302.stream,
    });
    expect(await res302.text()).toBe('GET:');
    expect(slow302.isCancelled()).toBe(true);
    expect(slow302.stream.locked).toBe(false);

    const slow307 = makeSlowBody();
    await expectSafeFetchReason(
      safeFetch(`http://127.0.0.1:${srvA.port}/early-307`, {
        method: 'POST',
        body: slow307.stream,
      }),
      'redirect-invalid',
    );
    expect(slow307.isCancelled()).toBe(true);
    expect(slow307.stream.locked).toBe(false);

    // A → B → A bounce-back strips Authorization and X-Api-Key irreversibly, and 302 downgrades POST→GET.
    seen.length = 0;
    const bounced = await safeFetch(
      new Request(`http://127.0.0.1:${srvA.port}/bounce`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'x-api-key': 'k', accept: 'text/plain' },
        body: 'payload',
      }),
    );
    expect(await bounced.text()).toBe('GET:');
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/bounce',
      auth: 'Bearer tok',
      key: 'k',
      body: 'payload',
    });
    expect(seen[1]).toMatchObject({
      method: 'GET',
      path: '/landed',
      auth: null,
      key: null,
      body: '',
    });

    // 307 preserves POST + body on same origin.
    const replayed = await safeFetch(`http://127.0.0.1:${srvA.port}/redir-307`, {
      method: 'POST',
      body: 'kept',
    });
    expect(await replayed.text()).toBe('POST:kept');

    // GET with body throws TypeError before network I/O.
    await expect(
      safeFetch(`http://127.0.0.1:${srvA.port}/echo`, { method: 'GET', body: 'no' }),
    ).rejects.toThrow(TypeError);

    // Idle timeout aborts stalled body with SafeFetchError('idle-timeout').
    const dripRes = await safeFetch(`http://127.0.0.1:${srvA.port}/drip`);
    await expectSafeFetchReason(dripRes.text(), 'idle-timeout');

    // Body timeout aborts body with SafeFetchError('body-timeout') when idleTimeoutMs is unset.
    const bodyBound = createSafeFetch({
      allowPrivateHosts: true,
      timeoutMs: 1_000,
      bodyTimeoutMs: 60,
    });
    const dripRes2 = await bodyBound(`http://127.0.0.1:${srvA.port}/drip`);
    await expectSafeFetchReason(dripRes2.text(), 'body-timeout');

    // Caller AbortSignal rejects with the caller's exact reason (not wrapped as timeout).
    const ac = new AbortController();
    const callerErr = new Error('caller-stopped');
    const dripRes3 = await bodyBound(`http://127.0.0.1:${srvA.port}/drip`, {
      signal: ac.signal,
    });
    const pendingRead = dripRes3.text();
    ac.abort(callerErr);
    await expect(pendingRead).rejects.toBe(callerErr);
  });

  test('boundByteStream releases its AbortSignal listener after normal end, cancel and error', async () => {
    const ac = new AbortController();
    let attached = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = (type: string, ...rest: [never, never?]) => {
      if (type === 'abort') attached += 1;
      origAdd(type, ...rest);
    };
    ac.signal.removeEventListener = (type: string, ...rest: [never, never?]) => {
      if (type === 'abort') attached -= 1;
      origRemove(type, ...rest);
    };
    const makeStream = (bytes: Uint8Array) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      });
    // Normal end
    await new Response(
      boundByteStream(makeStream(new Uint8Array(4)), {
        maxBytes: 10,
        signal: ac.signal,
        limitError: () => new Error('over'),
      }),
    ).arrayBuffer();
    expect(attached).toBe(0);
    // Cancel
    await boundByteStream(makeStream(new Uint8Array(4)), {
      maxBytes: 10,
      signal: ac.signal,
      limitError: () => new Error('over'),
    }).cancel();
    expect(attached).toBe(0);
    // Over-limit error
    await expect(
      new Response(
        boundByteStream(makeStream(new Uint8Array(20)), {
          maxBytes: 10,
          signal: ac.signal,
          limitError: () => new Error('over'),
        }),
      ).arrayBuffer(),
    ).rejects.toThrow('over');
    expect(attached).toBe(0);
  });
});
