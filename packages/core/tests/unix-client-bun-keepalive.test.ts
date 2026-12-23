import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, createServer as createNodeServer, type Server } from 'node:http';
import {
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  BoundedAdmissionPerKeyLimitsSchema,
  createBoundedAdmission,
} from '../src/application/admission';
import { defineContract } from '../src/entrypoints/contract';
import { defineRealtimeContract } from '../src/entrypoints/realtime';
import {
  bindRealtimeServer,
  createUnixClientTransport,
  UnixClientTransportError,
} from '../src/entrypoints/server';
import {
  createBoundedLineDecoder,
  readBoundedUtf8Lines,
  StreamLineLimitError,
  StreamTruncatedLineError,
} from '../src/internal/bounded-lines';
import { createValidatedRealtimeEmitter } from '../src/realtime/socket';
import { contractStreamResponse } from '../src/server/contract-stream';
import * as unixClientBun from '../src/server/unix-client-bun';
import {
  type BunUnixSocket,
  createBunUnixPool,
} from '../src/server/unix-client-bun-pool';
import {
  BodyDecoder,
  readResponseHead,
  requestBytes,
  WireBuffer,
} from '../src/server/unix-client-http1';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

interface MockBunConnectOptions {
  readonly unix: string;
  readonly socket: {
    open?(socket: BunUnixSocket): void;
    drain?(socket: BunUnixSocket): void;
    data?(socket: BunUnixSocket, data: Uint8Array): void;
    end?(socket: BunUnixSocket): void;
    close?(socket: BunUnixSocket, error?: Error): void;
    error?(socket: BunUnixSocket, error: Error): void;
    connectError?(socket: BunUnixSocket, error: Error): void;
  };
}

function spyBunUnixConnect(
  handler: (
    options: MockBunConnectOptions,
    realConnect: typeof Bun.connect,
  ) => Promise<BunUnixSocket>,
) {
  const realConnect = Bun.connect.bind(Bun);
  // @ts-expect-error not what the type asks for: the test hands over exactly this
  return spyOn(Bun, 'connect').mockImplementation((options: MockBunConnectOptions) =>
    handler(options, realConnect),
  );
}
const root = mkdtempSync(join(tmpdir(), 'skka-'));

let sockSeq = 0;
function nextSocketPath(dir = root): string {
  sockSeq += 1;
  return join(dir, `s${sockSeq}.sock`);
}

function listenHttp(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function closeHttp(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

function listenNet(server: NetServer, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function closeNet(server: NetServer, sockets: Set<Socket>): Promise<void> {
  for (const s of sockets) s.destroy();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

const httpServers: Server[] = [];
const netCleanups: Array<() => Promise<void>> = [];

afterAll(async () => {
  for (const cleanup of netCleanups.reverse()) await cleanup();
  for (const server of httpServers.reverse()) await closeHttp(server);
  rmSync(root, { recursive: true, force: true });
});

describe('unix-client-http1 WireBuffer and framing rules', () => {
  test('WireBuffer handles 1-byte chunk-straddling delimiters, buffer isolation, and compaction', () => {
    const wire = new WireBuffer();
    const raw = new TextEncoder().encode(
      'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nbody',
    );
    for (let i = 0; i < raw.byteLength; i += 1) {
      const single = new Uint8Array([raw[i] ?? 0]);
      wire.append(single);
      // Mutate caller buffer after append to prove WireBuffer copied incoming bytes.
      single[0] = 0xff;
    }
    expect(wire.indexOf([13, 10, 13, 10])).toBe(34);
    expect(wire.startsWith([72, 84, 84, 80])).toBe(true);
    const head = wire.take(34);
    expect(new TextDecoder().decode(head)).toBe('HTTP/1.1 200 OK\r\nContent-Length: 4');
    wire.skip(4);
    const body = wire.take(4);
    expect(new TextDecoder().decode(body)).toBe('body');
    expect(wire.byteLength).toBe(0);

    // Partial slice out of a larger chunk never exposes adjacent header bytes via `.buffer`.
    const combined = new TextEncoder().encode('SECRET-HDR\r\n\r\nDATA');
    wire.append(combined);
    wire.skip(14);
    const payload = wire.take(4);
    expect(new TextDecoder().decode(payload)).toBe('DATA');
    expect(payload.byteOffset).toBe(0);
    expect(payload.buffer.byteLength).toBe(4);

    // Compaction across > 40 chunks preserves exact order and whole-chunk transfer.
    for (let i = 0; i < 45; i += 1) {
      wire.append(new Uint8Array([i, i + 1]));
    }
    for (let i = 0; i < 45; i += 1) {
      const piece = wire.take(2);
      expect(piece.byteOffset).toBe(0);
      expect(piece.buffer.byteLength).toBe(2);
      expect([...piece]).toEqual([i, i + 1]);
    }
    expect(wire.byteLength).toBe(0);
  });

  test('readResponseHead and BodyDecoder enforce keep-alive tokens, smuggling refusal, and single-packet limits', () => {
    const enc = new TextEncoder();
    const parse = (raw: string, maxHeaderBytes = 4096) => {
      const wire = new WireBuffer();
      wire.append(enc.encode(raw));
      return readResponseHead(wire, maxHeaderBytes);
    };

    const h11 = parse('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    expect(h11).toMatchObject({
      kind: 'head',
      status: 200,
      keepAlive: true,
      contentLength: 2,
    });

    const hClose = parse('HTTP/1.1 200 OK\r\nConnection: keep-alive, close\r\n\r\n');
    expect(hClose).toMatchObject({ kind: 'head', keepAlive: false });

    const h10Default = parse('HTTP/1.0 200 OK\r\nContent-Length: 0\r\n\r\n');
    expect(h10Default).toMatchObject({ kind: 'head', keepAlive: false });

    const h10Ka = parse(
      'HTTP/1.0 200 OK\r\nConnection: Keep-Alive\r\nContent-Length: 0\r\n\r\n',
    );
    expect(h10Ka).toMatchObject({ kind: 'head', keepAlive: true });

    const hMax1 = parse(
      'HTTP/1.1 200 OK\r\nKeep-Alive: timeout=2, max=1\r\nContent-Length: 0\r\n\r\n',
    );
    expect(hMax1).toMatchObject({
      kind: 'head',
      keepAlive: false,
      keepAliveTimeoutMs: 2_000,
      keepAliveMax: 1,
    });

    const hMax5 = parse(
      'HTTP/1.1 200 OK\r\nKeep-Alive: timeout=3, max=5\r\nContent-Length: 0\r\n\r\n',
    );
    expect(hMax5).toMatchObject({
      kind: 'head',
      keepAlive: true,
      keepAliveTimeoutMs: 3_000,
      keepAliveMax: 5,
    });

    // Smuggling and protocol refusals.
    expect(
      parse(
        'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n5\r\nhello\r\n0\r\n\r\n',
      ).kind,
    ).toBe('malformed');
    expect(
      parse('HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n').kind,
    ).toBe('malformed');
    // RFC 9112 §5.1: whitespace before colon or obs-fold in header name is malformed.
    expect(parse('HTTP/1.1 200 OK\r\nTransfer-Encoding : chunked\r\n\r\n').kind).toBe(
      'malformed',
    );
    expect(parse('HTTP/1.1 200 OK\r\n X-Fold: value\r\n\r\n').kind).toBe('malformed');
    expect(parse('HTTP/1.1 101 Switching Protocols\r\n\r\n').kind).toBe('malformed');
    expect(parse('HTTP/1.1 999 Invalid\r\n\r\n').kind).toBe('malformed');

    // Single-packet chunk header exceeding 1024 bytes is rejected even when CRLF is present.
    const bigChunkWire = new WireBuffer();
    bigChunkWire.append(enc.encode(`1;${'x'.repeat(1_030)}\r\na\r\n0\r\n\r\n`));
    expect(new BodyDecoder(true, undefined, 4096).next(bigChunkWire, false).kind).toBe(
      'malformed',
    );

    // Non-ASCII, bare LF, NUL, and leading whitespace in chunk headers are all refused.
    for (const bad of [
      new Uint8Array([0x31, 0x3b, 0xff, 0x0d, 0x0a]),
      enc.encode('1;a\nb\r\na\r\n0\r\n\r\n'),
      new Uint8Array([0x31, 0x3b, 0x00, 0x0d, 0x0a]),
      enc.encode(' 1\r\na\r\n0\r\n\r\n'),
    ]) {
      const badWire = new WireBuffer();
      badWire.append(bad);
      expect(new BodyDecoder(true, undefined, 4096).next(badWire, false).kind).toBe(
        'malformed',
      );
    }
    // Trailing OWS before `;` in a valid chunk header is still accepted.
    const bwsWire = new WireBuffer();
    bwsWire.append(enc.encode('1 \t;ext=1\r\na\r\n0\r\n\r\n'));
    const bwsDecoder = new BodyDecoder(true, undefined, 4096);
    const bwsStep = bwsDecoder.next(bwsWire, false);
    expect(bwsStep.kind).toBe('data');
    if (bwsStep.kind === 'data')
      expect(new TextDecoder().decode(bwsStep.value)).toBe('a');
    expect(bwsDecoder.next(bwsWire, false)).toEqual({ kind: 'complete' });

    // Single-packet trailers exceeding maxHeaderBytes are rejected even when CRLFCRLF is present.
    const bigTrailerWire = new WireBuffer();
    bigTrailerWire.append(enc.encode(`0\r\nX-Trailer: ${'a'.repeat(100)}\r\n\r\n`));
    expect(new BodyDecoder(true, undefined, 32).next(bigTrailerWire, false)).toEqual({
      kind: 'trailers-too-large',
    });

    // Request serializer: keep-alive default, caller close respected, Content-Length: 0 on bodyless POST.
    const dec = new TextDecoder();
    const postText = dec.decode(
      requestBytes(new Request('http://local/empty', { method: 'POST' }), undefined),
    );
    expect(postText).toContain('connection: keep-alive\r\n');
    expect(postText).toContain('content-length: 0\r\n');
    const closeText = dec.decode(
      requestBytes(
        new Request('http://local/close', {
          headers: { connection: 'keep-alive, close' },
        }),
        undefined,
      ),
    );
    expect(closeText).toContain('connection: close\r\n');
  });
});

describe('Bun Unix client keep-alive pool and wire safety', () => {
  test('reuses one keep-alive Unix connection across 25 sequential requests and closes cleanly', async () => {
    let connections = 0;
    let closedSockets = 0;
    const server = createNodeServer((req, res) => {
      if (req.url === '/empty') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/chunked') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('part-1-');
        res.end('part-2');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const payload = JSON.stringify({ method: req.method, url: req.url, body });
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      });
    });
    server.on('connection', (socket) => {
      connections += 1;
      socket.once('close', () => {
        closedSockets += 1;
      });
    });
    httpServers.push(server);
    const socketPath = nextSocketPath();
    await listenHttp(server, socketPath);

    const transport = createUnixClientTransport({ socketPath, maxConnections: 4 });
    try {
      for (let i = 0; i < 15; i += 1) {
        const res = await transport.fetch(`http://local/get/${i}`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ method: 'GET', url: `/get/${i}`, body: '' });
      }
      for (let i = 0; i < 4; i += 1) {
        const res = await transport.fetch(`http://local/post/${i}`, {
          method: 'POST',
          body: `hello-${i}`,
        });
        expect(await res.json()).toEqual({
          method: 'POST',
          url: `/post/${i}`,
          body: `hello-${i}`,
        });
      }
      const bodylessPost = await transport.fetch('http://local/post-empty', {
        method: 'POST',
      });
      expect(await bodylessPost.json()).toEqual({
        method: 'POST',
        url: '/post-empty',
        body: '',
      });
      for (let i = 0; i < 3; i += 1) {
        const res = await transport.fetch('http://local/empty');
        expect(res.status).toBe(204);
      }
      for (let i = 0; i < 2; i += 1) {
        const res = await transport.fetch('http://local/chunked');
        expect(await res.text()).toBe('part-1-part-2');
      }
      expect(connections).toBe(1);
    } finally {
      await transport.close();
    }
    await Bun.sleep(30);
    expect(closedSockets).toBe(1);
  });

  test('never reuses sockets after Connection: close, HTTP/1.0, Keep-Alive max=1, or read-to-close responses', async () => {
    const socketPath = nextSocketPath();
    const responses = [
      'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nc1',
      'HTTP/1.1 200 OK\r\nConnection: keep-alive, close\r\nContent-Length: 2\r\n\r\nc2',
      'HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nc3',
      'HTTP/1.1 200 OK\r\nKeep-Alive: timeout=5, max=1\r\nContent-Length: 2\r\n\r\nc4',
      'HTTP/1.1 200 OK\r\n\r\nc5',
    ];
    let connections = 0;
    let index = 0;
    const sockets = new Set<Socket>();
    const server = createNetServer((socket) => {
      connections += 1;
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.once('data', () => {
        const payload =
          responses[index] ?? 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n';
        const current = index;
        index += 1;
        // Read-to-close (index 4) ends the connection to delimit body; others stay open briefly
        // so only client-side non-reuse forces a fresh connection on the next request.
        if (current === 4) socket.end(payload);
        else socket.write(payload);
      });
    });
    await listenNet(server, socketPath);
    netCleanups.push(() => closeNet(server, sockets));

    const transport = createUnixClientTransport({ socketPath, maxConnections: 2 });
    try {
      for (let i = 0; i < responses.length; i += 1) {
        const text = await transport.fetch(`http://local/r${i}`).then((r) => r.text());
        expect(text).toBe(`c${i + 1}`);
        expect(connections).toBe(i + 1);
      }
    } finally {
      await transport.close();
    }
  });

  test('skips 100 Continue, refuses 101 and TE+CL smuggling, and drops sockets carrying trailing bytes', async () => {
    const socketPath = nextSocketPath();
    let connections = 0;
    let reqCount = 0;
    const sockets = new Set<Socket>();
    const server = createNetServer((socket) => {
      connections += 1;
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('data', () => {
        reqCount += 1;
        if (reqCount === 1) {
          // 100 Continue + 200 OK in one packet (reusable).
          socket.write(
            'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\none!',
          );
        } else if (reqCount === 2) {
          // Split 100 Continue across two writes on the SAME reused socket.
          socket.write('HTTP/1.1 100 Continue\r\n\r\n');
          setTimeout(() => {
            socket.write('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ntwo!');
          }, 15);
        } else if (reqCount === 3) {
          // 204 with trailing poison bytes -> must NOT reuse socket.
          socket.write('HTTP/1.1 204 No Content\r\n\r\nPOISON_BYTES');
        } else if (reqCount === 4) {
          // 200 with Content-Length and trailing bytes -> must NOT reuse socket.
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nokEXTRA');
        } else if (reqCount === 5) {
          // Clean follow-up proves trailing bytes never poisoned the next request.
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nclean');
        } else if (reqCount === 6) {
          // 101 upgrade refused.
          socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
        } else if (reqCount === 7) {
          // Dual Transfer-Encoding + Content-Length smuggling refused.
          socket.write(
            'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 2\r\n\r\n2\r\nhi\r\n0\r\n\r\n',
          );
        }
      });
    });
    await listenNet(server, socketPath);
    netCleanups.push(() => closeNet(server, sockets));

    const transport = createUnixClientTransport({ socketPath, maxConnections: 2 });
    try {
      expect(await transport.fetch('http://local/1').then((r) => r.text())).toBe('one!');
      expect(connections).toBe(1);

      expect(await transport.fetch('http://local/2').then((r) => r.text())).toBe('two!');
      expect(connections).toBe(1);

      const res204 = await transport.fetch('http://local/3');
      expect(res204.status).toBe(204);
      expect(connections).toBe(1);

      // Must open a fresh connection because req 3 carried trailing bytes after 204.
      expect(await transport.fetch('http://local/4').then((r) => r.text())).toBe('ok');
      expect(connections).toBe(2);

      // Must open a fresh connection because req 4 carried trailing bytes after Content-Length.
      expect(await transport.fetch('http://local/5').then((r) => r.text())).toBe('clean');
      expect(connections).toBe(3);

      await expect(transport.fetch('http://local/6')).rejects.toMatchObject({
        code: 'UNIX_RESPONSE_ABORTED',
        delivery: 'response-received',
      });
      await expect(transport.fetch('http://local/7')).rejects.toMatchObject({
        code: 'UNIX_RESPONSE_ABORTED',
        delivery: 'response-received',
      });
    } finally {
      await transport.close();
    }
  });

  test('evicts idle sockets on server FIN (even after pause/resume), expires Keep-Alive TTL, and closes idle sockets on close()', async () => {
    const socketPath = nextSocketPath();
    let connections = 0;
    let serverSocketsClosed = 0;
    const activeServerSockets: Socket[] = [];
    const server = createNodeServer((req, res) => {
      if (req.url === '/short-ttl') {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'keep-alive': 'timeout=0.6',
          'content-length': '3',
        });
        res.end('ttl');
        return;
      }
      if (req.url === '/chunked-pause') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('a'.repeat(80 * 1024));
        res.end('b'.repeat(80 * 1024));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' });
      res.end('ok');
    });
    server.on('connection', (socket) => {
      connections += 1;
      activeServerSockets.push(socket);
      socket.once('close', () => {
        serverSocketsClosed += 1;
      });
    });
    httpServers.push(server);
    await listenHttp(server, socketPath);

    const transport = createUnixClientTransport({ socketPath, maxConnections: 2 });
    try {
      // 1. Keep-Alive: timeout=0.6 -> effective idle TTL 100 ms (600 - 500 safety margin).
      expect(await transport.fetch('http://local/short-ttl').then((r) => r.text())).toBe(
        'ttl',
      );
      expect(connections).toBe(1);
      await Bun.sleep(170);
      expect(serverSocketsClosed).toBe(1);

      // 2. Paused+resumed chunked response returns socket to idle; server FIN must evict it cleanly.
      const chunked = await transport.fetch('http://local/chunked-pause');
      const reader = chunked.body?.getReader();
      expect(reader).toBeDefined();
      if (!reader) return;
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      await Bun.sleep(20);
      while (!(await reader.read()).done) {
        // drain rest
      }
      expect(connections).toBe(2);
      const secondSocket = activeServerSockets[1];
      secondSocket?.end();
      await Bun.sleep(40);

      // Next request dials cleanly because idle socket was evicted on server FIN.
      expect(await transport.fetch('http://local/after-fin').then((r) => r.text())).toBe(
        'ok',
      );
      expect(connections).toBe(3);

      // 3. Two concurrent requests populate 2 idle sockets; transport.close() terminates both.
      const beforeClose = serverSocketsClosed;
      const [a, b] = await Promise.all([
        transport.fetch('http://local/c1').then((r) => r.text()),
        transport.fetch('http://local/c2').then((r) => r.text()),
      ]);
      expect([a, b]).toEqual(['ok', 'ok']);
      await transport.close();
      await Bun.sleep(40);
      expect(serverSocketsClosed).toBeGreaterThanOrEqual(beforeClose + 2);
    } finally {
      await transport.close();
    }
  });

  test('redials once on synchronous stale write before bytes leave, and reports UNIX_DELIVERY_UNCERTAIN after write', async () => {
    const socketPath = nextSocketPath();
    let connections = 0;
    let reqIndex = 0;
    const sockets = new Set<Socket>();
    const server = createNetServer((socket) => {
      connections += 1;
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('data', () => {
        reqIndex += 1;
        if (reqIndex === 1) {
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nr1');
        } else if (reqIndex === 2) {
          // Reset mid-exchange AFTER Request 2 bytes arrived (writeOffset > 0): must NOT retry.
          socket.destroy();
        } else {
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nr3');
        }
      });
    });
    await listenNet(server, socketPath);
    netCleanups.push(() => closeNet(server, sockets));

    // Part A: post-write disconnect fails loudly as UNIX_DELIVERY_UNCERTAIN (possibly-dispatched).
    const transport = createUnixClientTransport({ socketPath, maxConnections: 1 });
    try {
      expect(await transport.fetch('http://local/1').then((r) => r.text())).toBe('r1');
      expect(connections).toBe(1);
      await expect(transport.fetch('http://local/2')).rejects.toMatchObject({
        code: 'UNIX_DELIVERY_UNCERTAIN',
        delivery: 'possibly-dispatched',
      });
      expect(connections).toBe(1);
      expect(await transport.fetch('http://local/3').then((r) => r.text())).toBe('r3');
      expect(connections).toBe(2);
    } finally {
      await transport.close();
    }

    // Part B: synchronous stale write failure (write() returns -1 with writeOffset === 0)
    // transparently discards the stale idle socket, runs verifyTarget(), and redials once.
    let verifyCalls = 0;
    let dialAttempts = 0;
    const connectSpy = spyBunUnixConnect((options, realConnect) => {
      dialAttempts += 1;
      if (dialAttempts === 1) {
        let writes = 0;
        const handlers = options.socket;
        const fakeSocket: BunUnixSocket = {
          readyState: 1,
          write(_data) {
            writes += 1;
            if (writes === 1) {
              queueMicrotask(() => {
                handlers.data?.(
                  fakeSocket,
                  new TextEncoder().encode(
                    'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok',
                  ),
                );
              });
              return _data.byteLength;
            }
            // Second request on reused socket fails synchronously before any byte leaves.
            return -1;
          },
          pause: () => undefined,
          resume: () => undefined,
          terminate: () => undefined,
          ref: () => undefined,
          unref: () => undefined,
        };
        queueMicrotask(() => handlers.open?.(fakeSocket));
        return Promise.resolve(fakeSocket);
      }
      return realConnect(options);
    });

    const pool = createBunUnixPool({
      socketPath,
      maxConnections: 1,
      verifyTarget: () => {
        verifyCalls += 1;
      },
    });
    try {
      const r1 = await unixClientBun.bunUnixRequest({
        socketPath,
        request: new Request('http://local/first'),
        maxResponseBytes: 1024,
        maxHeaderBytes: 4096,
        headersTimeoutMs: 5_000,
        pool,
      });
      expect(await r1.text()).toBe('ok');
      expect(verifyCalls).toBe(1);
      expect(pool.idleCount).toBe(1);

      // Reused socket returns -1 synchronously -> redials real socket once and succeeds.
      const r2 = await unixClientBun.bunUnixRequest({
        socketPath,
        request: new Request('http://local/redial'),
        maxResponseBytes: 1024,
        maxHeaderBytes: 4096,
        headersTimeoutMs: 5_000,
        pool,
      });
      expect(await r2.text()).toBe('r3');
      expect(verifyCalls).toBe(2);
      expect(dialAttempts).toBe(2);
    } finally {
      pool.close();
      connectSpy.mockRestore();
    }
  });

  test('partial writes never redial, synchronous write errors do not leak a dial, and repeated 100 Continue heads honor maxHeaderBytes', async () => {
    const socketPath = nextSocketPath();
    // Part A: partial write (4 bytes written then -1 on reused socket, and 4 bytes then throw on fresh socket)
    // must commit writeOffset before checking closed -> NO redial, UNIX_DELIVERY_UNCERTAIN (possibly-dispatched).
    for (const mode of ['reused-neg1', 'fresh-throw', 'reused-sync-error'] as const) {
      let dials = 0;
      let socketHandlers: MockBunConnectOptions['socket'] | undefined;
      const connectSpy = spyBunUnixConnect((options) => {
        dials += 1;
        socketHandlers = options.socket;
        let writes = 0;
        const fakeSocket: BunUnixSocket = {
          readyState: 1,
          write(data) {
            writes += 1;
            if (mode !== 'fresh-throw' && writes === 1) {
              queueMicrotask(() => {
                socketHandlers?.data?.(
                  fakeSocket,
                  new TextEncoder().encode(
                    'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok',
                  ),
                );
              });
              return data.byteLength;
            }
            if (mode === 'reused-sync-error') {
              // Synchronous error callback settles & releases slot BEFORE write returns -1.
              socketHandlers?.error?.(fakeSocket, new Error('sync EPIPE'));
              return -1;
            }
            if (writes === (mode === 'fresh-throw' ? 1 : 2)) return 4;
            if (mode === 'fresh-throw') throw new Error('EPIPE after partial write');
            return -1;
          },
          pause: () => undefined,
          resume: () => undefined,
          terminate: () => undefined,
          ref: () => undefined,
          unref: () => undefined,
        };
        queueMicrotask(() => socketHandlers?.open?.(fakeSocket));
        return Promise.resolve(fakeSocket);
      });

      const pool = createBunUnixPool({
        socketPath,
        maxConnections: 1,
        verifyTarget: () => undefined,
      });
      try {
        if (mode !== 'fresh-throw') {
          const first = await unixClientBun.bunUnixRequest({
            socketPath,
            request: new Request('http://local/warm'),
            maxResponseBytes: 1024,
            maxHeaderBytes: 4096,
            headersTimeoutMs: 5_000,
            pool,
          });
          expect(await first.text()).toBe('ok');
          expect(pool.idleCount).toBe(1);
        }
        const pending = unixClientBun.bunUnixRequest({
          socketPath,
          request: new Request('http://local/fail'),
          maxResponseBytes: 1024,
          maxHeaderBytes: 4096,
          headersTimeoutMs: 5_000,
          pool,
        });
        if (mode === 'reused-sync-error') {
          await expect(pending).rejects.toMatchObject({
            code: 'UNIX_CONNECT_FAILED',
            delivery: 'not-dispatched',
          });
        } else {
          await expect(pending).rejects.toMatchObject({
            code: 'UNIX_DELIVERY_UNCERTAIN',
            delivery: 'possibly-dispatched',
          });
        }
        // Strictly 1 dial: partial writes NEVER redial, and synchronous error inside write() NEVER leaks a fresh dial.
        expect(dials).toBe(1);
        expect(pool.inFlightCount).toBe(0);
        expect(pool.idleCount).toBe(0);
      } finally {
        pool.close();
        connectSpy.mockRestore();
      }
    }

    // Part B: repeated interim 100 Continue heads accumulate against maxHeaderBytes.
    const sockets = new Set<Socket>();
    const server = createNetServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.once('data', () => {
        // 5 * 25 = 125 bytes > maxHeaderBytes (80).
        socket.write('HTTP/1.1 100 Continue\r\n\r\n'.repeat(5));
      });
    });
    await listenNet(server, socketPath);
    netCleanups.push(() => closeNet(server, sockets));
    const transport = createUnixClientTransport({ socketPath, maxHeaderBytes: 80 });
    try {
      await expect(transport.fetch('http://local/100-flood')).rejects.toMatchObject({
        code: 'UNIX_HEADERS_TOO_LARGE',
        delivery: 'response-received',
      });
    } finally {
      await transport.close();
    }
  });

  test('evicts idle sockets on unsolicited data, terminates pending connect on close(), reuses LIFO with zero unary pause, isolates late cancel/abort, and avoids Node Agent under Bun', async () => {
    // 1. Unsolicited bytes on an idle socket immediately evict & close it so Request 2 never sees stale bytes.
    const unsolicitedPath = nextSocketPath();
    let unsolicitedConns = 0;
    let firstSocketClosed = false;
    const uSockets = new Set<Socket>();
    const uServer = createNetServer((socket) => {
      unsolicitedConns += 1;
      const num = unsolicitedConns;
      uSockets.add(socket);
      socket.once('close', () => {
        uSockets.delete(socket);
        if (num === 1) firstSocketClosed = true;
      });
      socket.once('data', () => {
        if (num === 1) {
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nr1');
          setTimeout(() => {
            if (!socket.destroyed) socket.write('UNSOLICITED_GARBAGE');
          }, 15);
        } else {
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nr2');
        }
      });
    });
    await listenNet(uServer, unsolicitedPath);
    netCleanups.push(() => closeNet(uServer, uSockets));

    const destroySpy = spyOn(Agent.prototype, 'destroy');
    const transport = createUnixClientTransport({
      socketPath: unsolicitedPath,
      maxConnections: 2,
    });
    try {
      expect(await transport.fetch('http://local/1').then((r) => r.text())).toBe('r1');
      await Bun.sleep(45);
      expect(firstSocketClosed).toBe(true);
      expect(await transport.fetch('http://local/2').then((r) => r.text())).toBe('r2');
      expect(unsolicitedConns).toBe(2);
    } finally {
      await transport.close();
    }
    // Bun lane never allocated a Node http.Agent (so Agent.prototype.destroy was never called).
    expect(destroySpy).toHaveBeenCalledTimes(0);

    // Negative control: Node lane lazily allocates Agent and calls Agent.prototype.destroy on close().
    const forceNodeSpy = spyOn(unixClientBun, 'hasBunUnixRuntime').mockReturnValue(false);
    const nodeTransport = createUnixClientTransport({ socketPath: unsolicitedPath });
    try {
      expect(
        await nodeTransport.fetch('http://local/node-check').then((r) => r.text()),
      ).toBe('r2');
    } finally {
      await nodeTransport.close();
      forceNodeSpy.mockRestore();
    }
    expect(destroySpy).toHaveBeenCalledTimes(1);
    destroySpy.mockRestore();

    // 2. close() racing an in-flight Bun.connect() terminates the socket when open() arrives.
    let pendingOpen: (() => void) | undefined;
    let terminatedLateSocket = false;
    const raceConnectSpy = spyBunUnixConnect((options) => {
      const fakeSocket: BunUnixSocket = {
        readyState: 1,
        write: () => 0,
        pause: () => undefined,
        resume: () => undefined,
        terminate: () => {
          terminatedLateSocket = true;
        },
        ref: () => undefined,
        unref: () => undefined,
      };
      pendingOpen = () => options.socket.open?.(fakeSocket);
      return new Promise(() => undefined);
    });
    const racePool = createBunUnixPool({
      socketPath: unsolicitedPath,
      maxConnections: 1,
      verifyTarget: () => undefined,
    });
    try {
      const req = unixClientBun.bunUnixRequest({
        socketPath: unsolicitedPath,
        request: new Request('http://local/race'),
        maxResponseBytes: 1024,
        maxHeaderBytes: 4096,
        headersTimeoutMs: 5_000,
        pool: racePool,
      });
      racePool.close();
      await expect(req).rejects.toMatchObject({
        code: 'UNIX_CLIENT_CLOSED',
        delivery: 'not-dispatched',
      });
      pendingOpen?.();
      expect(terminatedLateSocket).toBe(true);
    } finally {
      racePool.close();
      raceConnectSpy.mockRestore();
    }

    // 3. LIFO reuse order, zero pause() calls on single-packet unary responses, late Request-1
    // abort/cancel isolation from Request 2 on the same socket, and synchronous end inside resume().
    const writesBySocket: string[] = [];
    let pauseCalls = 0;
    let syncEndSocketResumeTriggered = false;
    let sockIdx = 0;
    const deferredResponders: Array<(body: string) => void> = [];
    const lifoSpy = spyBunUnixConnect((options) => {
      sockIdx += 1;
      const id = sockIdx === 1 ? 'A' : sockIdx === 2 ? 'B' : 'C';
      const handlers = options.socket;
      const fakeSocket: BunUnixSocket = {
        readyState: 1,
        write(data) {
          writesBySocket.push(id);
          if (id === 'C') {
            // Deliver two chunks so pump() hits backpressure and pauses socket before resuming on release.
            queueMicrotask(() => {
              handlers.data?.(
                fakeSocket,
                new TextEncoder().encode(
                  `HTTP/1.1 200 OK\r\nContent-Length: ${64 * 1024 + 4}\r\n\r\n${'x'.repeat(64 * 1024)}tail`,
                ),
              );
            });
            return data.byteLength;
          }
          deferredResponders.push((body) => {
            handlers.data?.(
              fakeSocket,
              new TextEncoder().encode(
                `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
              ),
            );
          });
          return data.byteLength;
        },
        pause() {
          if (id !== 'C') pauseCalls += 1;
        },
        resume() {
          if (id === 'C' && !syncEndSocketResumeTriggered) {
            syncEndSocketResumeTriggered = true;
            // Synchronous end fired inside resume() during releaseEntry must not throw or re-idle.
            handlers.end?.(fakeSocket);
          }
        },
        terminate: () => undefined,
        ref: () => undefined,
        unref: () => undefined,
      };
      queueMicrotask(() => handlers.open?.(fakeSocket));
      return Promise.resolve(fakeSocket);
    });

    const lifoPool = createBunUnixPool({
      socketPath: unsolicitedPath,
      maxConnections: 2,
      verifyTarget: () => undefined,
    });
    try {
      const abort1 = new AbortController();
      const p1 = unixClientBun.bunUnixRequest({
        socketPath: unsolicitedPath,
        request: new Request('http://local/a', { signal: abort1.signal }),
        maxResponseBytes: 1024,
        maxHeaderBytes: 4096,
        headersTimeoutMs: 5_000,
        pool: lifoPool,
      });
      const p2 = unixClientBun.bunUnixRequest({
        socketPath: unsolicitedPath,
        request: new Request('http://local/b'),
        maxResponseBytes: 1024,
        maxHeaderBytes: 4096,
        headersTimeoutMs: 5_000,
        pool: lifoPool,
      });
      await Bun.sleep(5);
      // Complete A first, then B -> idle stack is [A, B], so LIFO must hand out B next.
      deferredResponders[0]?.('from-A');
      const resA = await p1;
      expect(await resA.text()).toBe('from-A');
      deferredResponders[1]?.('from-B');
      const resB = await p2;
      expect(await resB.text()).toBe('from-B');
      expect(lifoPool.idleCount).toBe(2);
      expect(pauseCalls).toBe(0);

      // Request 3 pops B (LIFO). Late abort/cancel of Request 1 must not disturb Request 3 or A.
      const p3 = unixClientBun.bunUnixRequest({
        socketPath: unsolicitedPath,
        request: new Request('http://local/c'),
        maxResponseBytes: 1024,
        maxHeaderBytes: 4096,
        headersTimeoutMs: 5_000,
        pool: lifoPool,
      });
      abort1.abort(new Error('late abort'));
      await resA.body?.cancel().catch(() => undefined);
      await resB.body?.cancel().catch(() => undefined);
      deferredResponders[2]?.('from-B-reused');
      expect(await (await p3).text()).toBe('from-B-reused');
      expect(writesBySocket).toEqual(['A', 'B', 'B']);
      expect(pauseCalls).toBe(0);

      // Verify synchronous end inside resume() during releaseEntry on socket C.
      const syncPool = createBunUnixPool({
        socketPath: unsolicitedPath,
        maxConnections: 1,
        verifyTarget: () => undefined,
      });
      try {
        const resC = await unixClientBun.bunUnixRequest({
          socketPath: unsolicitedPath,
          request: new Request('http://local/sync-end'),
          maxResponseBytes: 128 * 1024,
          maxHeaderBytes: 4096,
          headersTimeoutMs: 5_000,
          pool: syncPool,
        });
        expect((await resC.text()).length).toBe(64 * 1024 + 4);
        expect(syncPool.idleCount).toBe(0);
      } finally {
        syncPool.close();
      }
    } finally {
      lifoPool.close();
      lifoSpy.mockRestore();
    }
  });
});

describe('dial-time target verification and rejectWorldAccessible', () => {
  test('createUnixClientTransport verifies socket target at dial time only, avoiding repeated checks on pooled reuse', async () => {
    const dir = join(root, 'dial-only');
    mkdirSync(dir, { mode: 0o700 });
    const socketPath = nextSocketPath(dir);
    let connections = 0;
    const serverSockets: Socket[] = [];
    const server = createNodeServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' });
      res.end('ok');
    });
    server.on('connection', (socket) => {
      connections += 1;
      serverSockets.push(socket);
    });
    httpServers.push(server);
    await listenHttp(server, socketPath);
    chmodSync(socketPath, 0o600);

    // Pooled reuse skips target lstat while the connection stays open; re-dial re-verifies it.
    for (const forceNode of [false, true]) {
      const spy = forceNode
        ? spyOn(unixClientBun, 'hasBunUnixRuntime').mockReturnValue(false)
        : undefined;
      chmodSync(socketPath, 0o600);
      const startConns = connections;
      const transport = createUnixClientTransport({
        socketPath,
        rejectWorldAccessible: true,
        maxConnections: 1,
      });
      try {
        expect(await transport.fetch('http://local/1').then((r) => r.text())).toBe('ok');
        expect(connections).toBe(startConns + 1);
        // Widen permissions after the pooled connection is established: reused requests
        // stay on the live connection without per-request lstat.
        chmodSync(socketPath, 0o666);
        expect(await transport.fetch('http://local/2').then((r) => r.text())).toBe('ok');
        expect(connections).toBe(startConns + 1);

        // Close the live socket so the next request must dial fresh -> verifyTarget refuses 0o666.
        serverSockets[serverSockets.length - 1]?.destroy();
        await Bun.sleep(30);
        await expect(transport.fetch('http://local/3')).rejects.toMatchObject({
          code: 'UNIX_TARGET_REFUSED',
          delivery: 'not-dispatched',
        });
      } finally {
        chmodSync(socketPath, 0o600);
        await transport.close();
        spy?.mockRestore();
      }
    }
  });

  test('rejectWorldAccessible refuses world-accessible Unix sockets on both Bun and Node lanes while allowing 0o660 and 0o600', async () => {
    expect(() =>
      createUnixClientTransport({
        socketPath: nextSocketPath(),
        // @ts-expect-error rejectWorldAccessible must be boolean
        rejectWorldAccessible: 'yes',
      }),
    ).toThrow(TypeError);

    // 0o755 parent directory is allowed (not group/other writable); only socket inode 0o007 is refused.
    const dir = join(root, 'world-check');
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const socketPath = nextSocketPath(dir);
    const server = createNodeServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' });
      res.end('ok');
    });
    httpServers.push(server);
    await listenHttp(server, socketPath);

    for (const forceNode of [false, true]) {
      const spy = forceNode
        ? spyOn(unixClientBun, 'hasBunUnixRuntime').mockReturnValue(false)
        : undefined;
      try {
        // 0o666 and 0o664 refused when rejectWorldAccessible: true, allowed when false.
        for (const mode of [0o666, 0o664]) {
          chmodSync(socketPath, mode);
          const strict = createUnixClientTransport({
            socketPath,
            rejectWorldAccessible: true,
          });
          try {
            await expect(strict.fetch('http://local/strict')).rejects.toMatchObject({
              code: 'UNIX_TARGET_REFUSED',
              delivery: 'not-dispatched',
            });
          } finally {
            await strict.close();
          }

          const relaxed = createUnixClientTransport({
            socketPath,
            rejectWorldAccessible: false,
          });
          try {
            expect(
              await relaxed.fetch('http://local/relaxed').then((r) => r.text()),
            ).toBe('ok');
          } finally {
            await relaxed.close();
          }
        }

        // 0o660 and 0o600 allowed when rejectWorldAccessible: true (even inside 0o755 dir).
        for (const mode of [0o660, 0o600]) {
          chmodSync(socketPath, mode);
          const strict = createUnixClientTransport({
            socketPath,
            rejectWorldAccessible: true,
          });
          try {
            expect(await strict.fetch('http://local/private').then((r) => r.text())).toBe(
              'ok',
            );
          } finally {
            await strict.close();
          }
        }
      } finally {
        spy?.mockRestore();
      }
    }

    // Real Node subprocess check: prove Node v26 Agent.createConnection callback delivers
    // UnixClientTransportError cleanly without crashing the process.
    chmodSync(socketPath, 0o666);
    const built = await Bun.build({
      entrypoints: [new URL('../src/server/unix-client.ts', import.meta.url).pathname],
      outdir: dir,
      target: 'node',
      naming: 'unix-client-node-probe.mjs',
    });
    expect(built.success).toBe(true);
    const probePath = join(dir, 'probe-node.mjs');
    writeFileSync(
      probePath,
      [
        `import { createUnixClientTransport, UnixClientTransportError } from ${JSON.stringify(join(dir, 'unix-client-node-probe.mjs'))};`,
        `const t = createUnixClientTransport({ socketPath: ${JSON.stringify(socketPath)}, rejectWorldAccessible: true });`,
        'try {',
        '  await t.fetch("http://local/probe");',
        '  console.log(JSON.stringify({ ok: true }));',
        '} catch (error) {',
        '  console.log(JSON.stringify({ ok: false, isTransport: error instanceof UnixClientTransportError, code: error?.code, delivery: error?.delivery }));',
        '} finally {',
        '  await t.close();',
        '}',
      ].join('\n'),
    );
    const nodeOut = await new Promise<string>((resolve, reject) => {
      const child = spawn('node', [probePath], { stdio: ['ignore', 'pipe', 'pipe'] });
      trackProcess(child.pid);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code !== 0) reject(new Error(`node probe exited ${String(code)}: ${stderr}`));
        else resolve(stdout.trim());
      });
    });
    expect(JSON.parse(nodeOut)).toEqual({
      ok: false,
      isTransport: true,
      code: 'UNIX_TARGET_REFUSED',
      delivery: 'not-dispatched',
    });
  });
});

describe('UnixClientTransport.withOptions', () => {
  test('withOptions overrides maxRequestBytes, maxResponseBytes, headersTimeoutMs, and responseBodyMode while sharing one pool across Bun and Node lanes', async () => {
    const socketPath = nextSocketPath();
    let connections = 0;
    const bigPayload = 'x'.repeat(32 * 1024);
    const server = createNodeServer((req, res) => {
      if (req.url === '/slow-headers') return;
      if (req.url === '/delayed-headers') {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '7' });
            res.end('slow-ok');
          }
        }, 80);
        return;
      }
      if (req.url === '/over-default-16m') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(16 * 1024 * 1024 + 1),
        });
        res.flushHeaders();
        return;
      }
      if (req.url === '/redirect-big') {
        res.writeHead(302, { location: '/big' });
        res.end();
        return;
      }
      if (req.url === '/redirect-ten') {
        res.writeHead(302, { location: '/ten' });
        res.end();
        return;
      }
      if (req.url === '/redirect-six') {
        res.writeHead(302, { location: '/six' });
        res.end();
        return;
      }
      if (req.url === '/big') {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-length': String(bigPayload.length),
        });
        res.end(bigPayload);
        return;
      }
      if (req.url === '/ten') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '10' });
        res.end('0123456789');
        return;
      }
      if (req.url === '/six') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '6' });
        res.end('012345');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-length': String(Buffer.byteLength(body)),
        });
        res.end(body);
      });
    });
    server.on('connection', () => {
      connections += 1;
    });
    httpServers.push(server);
    await listenHttp(server, socketPath);

    for (const forceNode of [false, true]) {
      const spy = forceNode
        ? spyOn(unixClientBun, 'hasBunUnixRuntime').mockReturnValue(false)
        : undefined;
      const bounded = createUnixClientTransport({
        socketPath,
        maxRequestBytes: 4,
        maxResponseBytes: 8,
        headersTimeoutMs: 5_000,
        maxConnections: 2,
      });
      const streaming = createUnixClientTransport({
        socketPath,
        responseBodyMode: 'streaming',
        maxConnections: 2,
      });
      const shortTimeout = createUnixClientTransport({
        socketPath,
        headersTimeoutMs: 30,
        maxConnections: 2,
      });

      try {
        // Eager synchronous validation on withOptions().
        expect(() =>
          // @ts-expect-error streaming cannot combine with maxResponseBytes
          bounded.withOptions({
            responseBodyMode: 'streaming',
            maxResponseBytes: 16,
          }),
        ).toThrow(TypeError);
        expect(() => bounded.withOptions({ maxRequestBytes: 0 })).toThrow(TypeError);
        expect(() => bounded.withOptions({ maxResponseBytes: -1 })).toThrow(TypeError);
        expect(() => bounded.withOptions({ headersTimeoutMs: 2 ** 31 })).toThrow(
          RangeError,
        );

        // 1. maxRequestBytes override (parent = 4): widen and tighten.
        const widerReq = bounded.withOptions({
          maxRequestBytes: 64,
          maxResponseBytes: 64,
        });
        expect(
          await widerReq('http://local/echo', {
            method: 'POST',
            body: '0123456789',
          }).then((r) => r.text()),
        ).toBe('0123456789');
        const tightReq = bounded.withOptions({ maxRequestBytes: 2 });
        await expect(
          tightReq('http://local/echo', { method: 'POST', body: '123' }),
        ).rejects.toMatchObject({
          code: 'UNIX_REQUEST_TOO_LARGE',
          delivery: 'not-dispatched',
        });

        // 2. maxResponseBytes override (parent = 8): tighten against 6-byte body (between 4 and 8)
        // and propagate both widening and tightening across redirects.
        expect(await bounded.fetch('http://local/six').then((r) => r.text())).toBe(
          '012345',
        );
        const tinyResp = bounded.withOptions({ maxResponseBytes: 4 });
        await expect(tinyResp('http://local/six')).rejects.toMatchObject({
          code: 'UNIX_RESPONSE_TOO_LARGE',
          delivery: 'response-received',
        });
        expect(
          await bounded.fetch('http://local/redirect-six').then((r) => r.text()),
        ).toBe('012345');
        await expect(tinyResp('http://local/redirect-six')).rejects.toMatchObject({
          code: 'UNIX_RESPONSE_TOO_LARGE',
          delivery: 'response-received',
        });
        await expect(bounded.fetch('http://local/redirect-ten')).rejects.toMatchObject({
          code: 'UNIX_RESPONSE_TOO_LARGE',
          delivery: 'response-received',
        });
        const exactResp = bounded.withOptions({ maxResponseBytes: 10 });
        expect(await exactResp('http://local/redirect-ten').then((r) => r.text())).toBe(
          '0123456789',
        );

        // 3. Base bounded + responseBodyMode overrides (streaming widens across redirects too; bounded keeps 8 B).
        const streamOverride = bounded.withOptions({ responseBodyMode: 'streaming' });
        expect(
          await streamOverride('http://local/redirect-big').then((r) => r.text()),
        ).toBe(bigPayload);
        const keepBounded = bounded.withOptions({ responseBodyMode: 'bounded' });
        await expect(keepBounded('http://local/ten')).rejects.toMatchObject({
          code: 'UNIX_RESPONSE_TOO_LARGE',
          delivery: 'response-received',
        });

        // Shared keep-alive pool across parent fetch + withOptions on BOTH Bun and Node lanes.
        const beforePoolCheck = connections;
        const r1 = await widerReq('http://local/ten').then((r) => r.text());
        const r2 = await streamOverride('http://local/big').then((r) => r.text());
        const r3 = await bounded
          .fetch('http://local/echo', { method: 'POST', body: 'hi' })
          .then((r) => r.text());
        expect([r1, r2.length, r3]).toEqual(['0123456789', bigPayload.length, 'hi']);
        expect(connections - beforePoolCheck).toBeLessThanOrEqual(1);

        // 4. Base streaming + responseBodyMode overrides against 16 MiB + 1 declared Content-Length (zero RAM).
        const streamDefault = streaming.withOptions({});
        const resDefault = await streamDefault('http://local/over-default-16m');
        expect(resDefault.status).toBe(200);
        await resDefault.body?.cancel();
        const streamKeep = streaming.withOptions({ responseBodyMode: 'streaming' });
        const resKeep = await streamKeep('http://local/over-default-16m');
        expect(resKeep.status).toBe(200);
        await resKeep.body?.cancel();
        const streamToDefaultBounded = streaming.withOptions({
          responseBodyMode: 'bounded',
        });
        await expect(
          streamToDefaultBounded('http://local/over-default-16m'),
        ).rejects.toMatchObject({
          code: 'UNIX_RESPONSE_TOO_LARGE',
          delivery: 'response-received',
        });
        const streamToSmallBounded = streaming.withOptions({ maxResponseBytes: 4 });
        await expect(
          streamToSmallBounded('http://local/redirect-big'),
        ).rejects.toMatchObject({
          code: 'UNIX_RESPONSE_TOO_LARGE',
          delivery: 'response-received',
        });

        // 5. headersTimeoutMs override: tighten (5_000 -> 30) with elapsed bound AND widen (30 -> 5_000).
        const fastTimeout = bounded.withOptions({ headersTimeoutMs: 30 });
        const timeoutStart = performance.now();
        await expect(fastTimeout('http://local/slow-headers')).rejects.toMatchObject({
          code: 'UNIX_HEADERS_TIMEOUT',
          delivery: 'possibly-dispatched',
        });
        expect(performance.now() - timeoutStart).toBeLessThan(1_000);
        await expect(
          shortTimeout.fetch('http://local/delayed-headers'),
        ).rejects.toMatchObject({
          code: 'UNIX_HEADERS_TIMEOUT',
          delivery: 'possibly-dispatched',
        });
        const wideTimeout = shortTimeout.withOptions({ headersTimeoutMs: 5_000 });
        expect(
          await wideTimeout('http://local/delayed-headers').then((r) => r.text()),
        ).toBe('slow-ok');

        // 6. Parent close() closes derived withOptions fetch with exact error code & delivery.
        await bounded.close();
        await expect(widerReq('http://local/ten')).rejects.toBeInstanceOf(
          UnixClientTransportError,
        );
        await expect(widerReq('http://local/ten')).rejects.toMatchObject({
          code: 'UNIX_CLIENT_CLOSED',
          delivery: 'not-dispatched',
        });
      } finally {
        await bounded.close();
        await streaming.close();
        await shortTimeout.close();
        spy?.mockRestore();
      }
    }
  });
});

describe('hot-path regressions (streaming, bounded-lines, admission, realtime)', () => {
  test('contractStreamResponse serializes each frame once and enforces maxFrameBytes', async () => {
    const streamContract = defineContract(
      { prefix: 's' },
      {
        events: {
          method: 'GET',
          path: '/events',
          desc: 'Stream test items',
          stream: {
            format: 'ndjson',
            item: z.object({ id: z.number(), label: z.string() }),
            maxFrameBytes: 64,
          },
        },
      },
    );
    const descriptor = streamContract.endpoints.events.stream;
    if (!descriptor) throw new Error('Missing stream descriptor');

    let dataStringifyCalls = 0;
    const realStringify = JSON.stringify;
    const stringifySpy = spyOn(JSON, 'stringify').mockImplementation(
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      (
        value: unknown,
        replacer?: Parameters<typeof JSON.stringify>[1],
        space?: Parameters<typeof JSON.stringify>[2],
      ) => {
        if (
          typeof value === 'object' &&
          value !== null &&
          Reflect.get(value, 'type') === 'data'
        ) {
          dataStringifyCalls += 1;
        }
        return realStringify(value, replacer, space);
      },
    );

    async function* source() {
      for (let id = 1; id <= 5; id += 1) {
        yield { id, label: `item-${id}` };
      }
    }

    try {
      const res = await contractStreamResponse(
        new Request('http://local/events'),
        { server: undefined, params: {} },
        source(),
        descriptor,
        new AbortController(),
      );
      const text = await res.text();
      const lines = text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(dataStringifyCalls).toBe(5);
      expect(lines).toEqual([
        { type: 'data', data: { id: 1, label: 'item-1' } },
        { type: 'data', data: { id: 2, label: 'item-2' } },
        { type: 'data', data: { id: 3, label: 'item-3' } },
        { type: 'data', data: { id: 4, label: 'item-4' } },
        { type: 'data', data: { id: 5, label: 'item-5' } },
        { type: 'end' },
      ]);
    } finally {
      stringifySpy.mockRestore();
    }

    // Oversized frame triggers STREAM_FRAME_TOO_LARGE error envelope.
    async function* oversized() {
      yield { id: 2, label: 'x'.repeat(100) };
    }
    const errRes = await contractStreamResponse(
      new Request('http://local/events'),
      { server: undefined, params: {} },
      oversized(),
      descriptor,
      new AbortController(),
    );
    const errLines = (await errRes.text())
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(errLines).toEqual([
      expect.objectContaining({
        type: 'error',
        error: expect.objectContaining({ code: 'STREAM_FRAME_TOO_LARGE' }),
      }),
    ]);

    // SSE format: single JSON.stringify per frame AND non-aliased keepAlive / done chunk buffers.
    const sseContract = defineContract(
      { prefix: 'sse' },
      {
        events: {
          method: 'GET',
          path: '/events',
          desc: 'Stream SSE test items',
          stream: {
            format: 'sse',
            item: z.object({ id: z.number() }),
            maxFrameBytes: 64,
          },
        },
      },
    );
    const sseDescriptor = sseContract.endpoints.events.stream;
    if (!sseDescriptor) throw new Error('Missing SSE stream descriptor');

    let sseStringifyCalls = 0;
    const sseSpy = spyOn(JSON, 'stringify').mockImplementation(
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      (
        value: unknown,
        replacer?: Parameters<typeof JSON.stringify>[1],
        space?: Parameters<typeof JSON.stringify>[2],
      ) => {
        if (
          typeof value === 'object' &&
          value !== null &&
          Reflect.get(value, 'type') === 'data'
        ) {
          sseStringifyCalls += 1;
        }
        return realStringify(value, replacer, space);
      },
    );
    try {
      async function* sseSource() {
        yield { id: 1 };
        yield { id: 2 };
        yield { id: 3 };
      }
      const sseRes1 = await contractStreamResponse(
        new Request('http://local/sse'),
        { server: undefined, params: {} },
        sseSource(),
        sseDescriptor,
        new AbortController(),
      );
      const reader1 = sseRes1.body?.getReader();
      expect(reader1).toBeDefined();
      const chunks1: string[] = [];
      const dec = new TextDecoder();
      while (reader1) {
        const next = await reader1.read();
        if (next.done) break;
        chunks1.push(dec.decode(next.value));
        // Mutate every received chunk in-place; future streams must NOT see corrupted keepAlive/done.
        next.value.fill(0x58);
      }
      expect(sseStringifyCalls).toBe(3);
      expect(chunks1[0]).toBe(': keep-alive\n\n');
      expect(chunks1.at(-1)).toBe('data: [DONE]\n\n');

      // Second SSE stream receives pristine keepAlive and done sentinels.
      const sseRes2 = await contractStreamResponse(
        new Request('http://local/sse'),
        { server: undefined, params: {} },
        (async function* () {
          yield { id: 9 };
        })(),
        sseDescriptor,
        new AbortController(),
      );
      const sseText2 = await sseRes2.text();
      expect(sseText2.startsWith(': keep-alive\n\n')).toBe(true);
      expect(sseText2.endsWith('data: [DONE]\n\n')).toBe(true);
    } finally {
      sseSpy.mockRestore();
    }
  });

  test('readBoundedUtf8Lines and createBoundedLineDecoder handle single-chunk, multi-chunk, UTF-8, and overflow', async () => {
    const enc = new TextEncoder();
    const decoder = createBoundedLineDecoder(12);
    const mutable = enc.encode('one\n\ntwo\npa');
    expect(decoder.push(mutable)).toEqual(['one', '', 'two']);
    mutable.fill(0x58); // Mutate input buffer after push; retained 'pa' must remain intact.
    expect(decoder.push(enc.encode('rt\n'))).toEqual(['part']);
    // Split multi-byte UTF-8 '€' (0xe2 0x82 0xac) across chunks, with newline alone in next chunk.
    expect(decoder.push(new Uint8Array([0xe2, 0x82]))).toEqual([]);
    expect(decoder.push(new Uint8Array([0xac]))).toEqual([]);
    expect(decoder.push(new Uint8Array([0x0a]))).toEqual(['€']);
    expect(decoder.end()).toEqual([]);

    // Single-chunk overflow throws StreamLineLimitError.
    expect(() => createBoundedLineDecoder(4).push(enc.encode('12345\n'))).toThrow(
      StreamLineLimitError,
    );
    // Multi-chunk overflow throws StreamLineLimitError.
    const multi = createBoundedLineDecoder(4);
    expect(multi.push(enc.encode('123'))).toEqual([]);
    expect(() => multi.push(enc.encode('45\n'))).toThrow(StreamLineLimitError);

    // Async generator path + requireFinalNewline refusal.
    async function* chunks() {
      yield enc.encode('alpha\nbeta');
      yield enc.encode('\ngamma\n');
    }
    const out: string[] = [];
    for await (const line of readBoundedUtf8Lines(chunks(), 16, true)) out.push(line);
    expect(out).toEqual(['alpha', 'beta', 'gamma']);

    async function* truncated() {
      yield enc.encode('no-newline');
    }
    const readTruncated = async () => {
      for await (const _line of readBoundedUtf8Lines(truncated(), 16, true)) {
        // consume
      }
    };
    await expect(readTruncated()).rejects.toThrow(StreamTruncatedLineError);
  });

  test('createBoundedAdmission pre-parses static perKey limits and prunes dynamic resolver rate keys accurately', () => {
    let time = 1_000;
    let parseCalls = 0;
    const origParse = BoundedAdmissionPerKeyLimitsSchema.parse.bind(
      BoundedAdmissionPerKeyLimitsSchema,
    );
    Object.defineProperty(BoundedAdmissionPerKeyLimitsSchema, 'parse', {
      configurable: true,
      value: (input: unknown) => {
        parseCalls += 1;
        return origParse(input);
      },
    });
    try {
      const staticAdmission = createBoundedAdmission({
        clock: { now: () => time },
        policy: {
          global: { maxConcurrent: 10 },
          perKey: { maxConcurrent: 1, maxKeys: 10 },
        },
      });
      // Static perKey limits parsed once at construction, never again on repeated acquire/release.
      expect(parseCalls).toBe(1);
      for (let i = 0; i < 20; i += 1) {
        const res = staticAdmission.acquire(`k${i}`);
        expect(res.outcome).toBe('leased');
        if (res.outcome === 'leased') {
          expect(staticAdmission.acquire(`k${i}`)).toMatchObject({
            outcome: 'refused',
            reason: 'key-concurrency',
          });
          res.lease.release();
        }
      }
      expect(parseCalls).toBe(1);
      expect(staticAdmission.getSnapshot()).toMatchObject({
        active: 0,
        keys: 0,
        keyRateSamples: 0,
      });

      // Resolver mixing a rate-limited key and a non-rate-limited key (negative control: resolver still parses).
      let upstreamAllow = true;
      const dynamic = createBoundedAdmission({
        clock: { now: () => time },
        policy: {
          global: { maxConcurrent: 10 },
          perKey: {
            maxKeys: 4,
            limits: (key) =>
              key === 'rated'
                ? { maxConcurrent: 2, rate: { limit: 1, intervalMs: 500 } }
                : { maxConcurrent: 2 },
          },
        },
        upstream: {
          acquire: () =>
            upstreamAllow ? { released: false, release: () => undefined } : null,
          run: async () => {
            throw new Error('unused');
          },
        },
      });
      const fast = dynamic.acquire('fast');
      expect(fast.outcome).toBe('leased');
      if (fast.outcome === 'leased') fast.lease.release();
      expect(parseCalls).toBe(2);
      expect(dynamic.getSnapshot()).toMatchObject({ keys: 0, keyRateSamples: 0 });

      // Upstream refusal rolls back keysWithRate cleanly.
      upstreamAllow = false;
      expect(dynamic.acquire('rated')).toEqual({
        outcome: 'refused',
        reason: 'upstream',
      });
      expect(dynamic.getSnapshot()).toMatchObject({ keys: 0, keyRateSamples: 0 });
      upstreamAllow = true;

      const rated = dynamic.acquire('rated');
      expect(rated.outcome).toBe('leased');
      if (rated.outcome === 'leased') rated.lease.release();
      expect(dynamic.getSnapshot()).toMatchObject({ keys: 1, keyRateSamples: 1 });
      expect(dynamic.acquire('rated')).toMatchObject({
        outcome: 'refused',
        reason: 'key-rate',
      });
      time += 500;
      expect(dynamic.getSnapshot()).toMatchObject({ keys: 0, keyRateSamples: 0 });
      expect(dynamic.acquire('rated').outcome).toBe('leased');
    } finally {
      Reflect.deleteProperty(BoundedAdmissionPerKeyLimitsSchema, 'parse');
    }
  });

  test('bindRealtimeServer room emitters validate payloads, preserve acks/onRejected, and work detached', () => {
    const rtContract = defineRealtimeContract({
      serverToClient: {
        'note:created': {
          args: z.tuple([z.object({ id: z.string() })]),
          ack: z.object({ ok: z.boolean() }),
        },
      },
      clientToServer: {},
    });

    const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
    const rejected: string[] = [];
    const roomTarget = (room: string) => ({
      emit(
        this: { tag: string },
        event: string,
        payload: unknown,
        ack?: (v: unknown) => void,
      ) {
        expect(this.tag).toBe(room);
        emitted.push({ room, event, payload });
        ack?.({ ok: 'not-a-boolean' });
        return true;
      },
      tag: room,
    });
    const fakeIo = {
      on: () => undefined,
      off: () => undefined,
      emit() {
        return true;
      },
      to: (room: string) => roomTarget(room),
    };

    const server = bindRealtimeServer(
      rtContract,
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      { io: fakeIo },
      {
        onRejected: (report) => {
          rejected.push(report.reason);
        },
      },
    );
    // Detached destructuring preserves `this` binding to roomTarget and validates payload + ack.
    const { emit } = server.to('room-a');
    let ackCalled = false;
    expect(
      emit('note:created', { id: 'n1' }, () => {
        ackCalled = true;
      }),
    ).toBe(true);
    expect(emitted).toEqual([
      { room: 'room-a', event: 'note:created', payload: { id: 'n1' } },
    ]);
    expect(ackCalled).toBe(false);
    expect(rejected).toEqual(['invalid-acknowledgement-value']);

    // Invalid payload throws synchronously without touching roomTarget.emit.
    expect(() =>
      // @ts-expect-error invalid payload id type
      emit('note:created', { id: 123 }, () => undefined),
    ).toThrow();
    expect(emitted).toHaveLength(1);

    // Eager check refuses targets lacking emit().
    const binder = createValidatedRealtimeEmitter({
      outbound: rtContract.serverToClient,
      inboundDirection: 'server-inbound',
      outboundDirection: 'server-outbound',
    });
    expect(() => binder({})).toThrow('Realtime target does not implement emit()');
  });
});
