/**
 * `serveNode({ onUpgrade })`: a connection that leaves HTTP keeps its bytes, its caller and an end.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type NetConnectOpts, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type NodeServerHandle,
  type NodeUpgrade,
  type NodeUpgradeHandler,
  serveNode,
} from '../src/entrypoints/node';
import type { NodeSocketLifecycle } from '../src/server/node';
import { until } from './support/until';

const SWITCHED =
  'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: raw\r\n\r\n';
const directories: string[] = [];
const servers: NodeServerHandle[] = [];
const callers: Socket[] = [];
afterEach(async () => {
  for (const caller of callers.splice(0)) caller.destroy();
  await Promise.all(
    servers.splice(0).map((server) => server.shutdown({ gracePeriodMs: 100 })),
  );
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

async function serve(
  onUpgrade?: NodeUpgradeHandler,
  allowedUids?: readonly number[],
): Promise<{ server: NodeServerHandle; door: NetConnectOpts }> {
  const directory = mkdtempSync(join(tmpdir(), 'sk-upgrade-'));
  directories.push(directory);
  const path = join(directory, 'agent.sock');
  const server = await serveNode({
    unix: { path, mode: 0o600, ...(allowedUids && { allowedUids }) },
    ...(onUpgrade && { onUpgrade }),
    rawRoutes: [{ method: 'GET', path: '/here', handler: () => new Response('a page') }],
  });
  servers.push(server);
  return { server, door: { path } };
}

/** Asks for an upgrade; `first` goes out in the same write as the request. */
function call(door: NetConnectOpts, { first = '', path = '/tunnel' } = {}) {
  const socket = connect({ ...door, allowHalfOpen: true });
  callers.push(socket);
  const seen = { text: '', ended: false, closed: false };
  socket.on('data', (chunk) => {
    seen.text += chunk.toString('latin1');
  });
  socket.on('end', () => {
    seen.ended = true;
  });
  socket.on('close', () => {
    seen.closed = true;
  });
  socket.on('error', () => undefined);
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: service\r\nConnection: Upgrade\r\nUpgrade: raw\r\n\r\n${first}`,
  );
  return { socket, seen };
}

describe('the bytes of an upgraded connection', () => {
  test('go both ways, the first ones and those sent before the handler listens included', async () => {
    const { door } = await serve(async ({ request, socket }) => {
      expect(request.url).toBe('/tunnel');
      await Bun.sleep(30);
      socket.write(SWITCHED);
      socket.on('data', (chunk) => socket.write(chunk.toString().toUpperCase()));
    });
    const { socket, seen } = call(door, { first: 'first;' });
    await Bun.sleep(10);
    socket.write('second;');
    await until(() => seen.text === `${SWITCHED}FIRST;SECOND;`, 'the early bytes');
    socket.write('third;');
    await until(() => seen.text.endsWith('THIRD;'), 'a later byte');
  });

  test('still reach the caller that ended first', async () => {
    const answer = 'x'.repeat(1_000_000);
    const { door } = await serve(({ socket }) => {
      socket.write(SWITCHED);
      socket.on('end', () => socket.end(answer));
      socket.resume();
    });
    const { socket, seen } = call(door);
    await until(() => seen.text === SWITCHED, 'the switch');
    socket.end();
    await until(() => seen.closed, 'the end of both sides');
    expect(seen.text.length).toBe(SWITCHED.length + answer.length);
  });

  test('still reach the service that ended first', async () => {
    let received = '';
    const { server, door } = await serve(({ socket }) => {
      socket.on('data', (chunk) => {
        received += chunk.toString();
      });
      socket.end(SWITCHED);
    });
    const { socket, seen } = call(door);
    await until(() => seen.ended, 'the end of the service');
    socket.write('after the end;');
    await until(() => received === 'after the end;', 'the bytes of the caller');
    expect(server.status.pendingWebSockets).toBe(1);
    socket.end();
    await until(() => server.status.pendingWebSockets === 0, 'the closed connection');
  });

  test('go over a port too, where nobody names the caller', async () => {
    const upgrades: NodeUpgrade[] = [];
    const server = await serveNode({
      port: 0,
      hostname: '127.0.0.1',
      onUpgrade: (upgrade) => {
        upgrades.push(upgrade);
        upgrade.socket.end(`${SWITCHED}hello`);
      },
    });
    servers.push(server);
    const { seen } = call({ port: server.port, host: '127.0.0.1' });
    await until(() => seen.ended, 'the answer');
    expect(seen.text).toBe(`${SWITCHED}hello`);
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]?.peer).toBeUndefined();
  });
});

describe('who may upgrade', () => {
  test('the handler gets the process the kernel names', async () => {
    const peers: NodeUpgrade['peer'][] = [];
    const { door } = await serve(({ socket, peer }) => {
      peers.push(peer);
      socket.end(SWITCHED);
    });
    const { seen } = call(door);
    await until(() => seen.ended, 'the answer');
    expect(peers).toHaveLength(1);
    expect(peers[0]?.pid).toBe(process.pid);
    expect(peers[0]?.uid).toBe(process.getuid?.());
  });

  test('a user who may not connect never reaches it', async () => {
    let calls = 0;
    const { door } = await serve(() => {
      calls += 1;
    }, [(process.getuid?.() ?? 0) + 1]);
    const { seen } = call(door);
    await until(() => seen.closed, 'the refusal');
    expect(seen.text).toBe('');
    expect(calls).toBe(0);
  });

  test('without a handler the routes answer, and nothing hangs', async () => {
    const { server, door } = await serve();
    const lost = call(door);
    const found = call(door, { path: '/here' });
    await until(
      () => lost.seen.text !== '' && found.seen.text.includes('a page'),
      'answers',
    );
    expect(lost.seen.text).toStartWith('HTTP/1.1 404');
    expect(found.seen.text).toStartWith('HTTP/1.1 200');
    expect(server.status.pendingWebSockets).toBe(0);
  });

  test('a handler and a realtime server cannot share one door', async () => {
    const socket: NodeSocketLifecycle = {
      attach: () => undefined,
      beginShutdown: () => undefined,
      close: () => Promise.resolve(),
      connections: () => 0,
    };
    await expect(
      serveNode({ port: 0, socket, onUpgrade: () => undefined }),
    ).rejects.toThrow('cannot stand beside `socket`');
  });
});

describe('the end of an upgraded connection', () => {
  test('a handler that fails answers 500, or cuts what it had begun', async () => {
    const reported = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { door } = await serve(async ({ request, socket }) => {
        if (request.url === '/late') socket.write(SWITCHED);
        await Promise.resolve();
        throw new Error('no tunnel today');
      });
      const early = call(door);
      const late = call(door, { path: '/late' });
      await until(() => early.seen.ended && late.seen.ended, 'both ends');
      expect(early.seen.text).toStartWith('HTTP/1.1 500 Internal Server Error\r\n');
      expect(late.seen.text).not.toContain('500');
      expect(reported).toHaveBeenCalledTimes(2);
      expect(early.seen.text).not.toContain('no tunnel today');
    } finally {
      reported.mockRestore();
    }
  });

  test('a caller that dies leaves the service running', async () => {
    const { server, door } = await serve(({ socket }) => {
      socket.write(SWITCHED);
      const beat = setInterval(() => socket.write('x'.repeat(10_000)), 1);
      socket.once('close', () => clearInterval(beat));
    });
    const { socket, seen } = call(door);
    await until(() => seen.text.length > 20_000, 'the first bytes');
    socket.destroy();
    await until(() => server.status.pendingWebSockets === 0, 'the closed connection');
    const next = call(door);
    await until(() => next.seen.text.length > 20_000, 'an answer to the next caller');
  });

  test('shutdown lets a connection finish within its time', async () => {
    const { server, door } = await serve(({ socket }) => {
      socket.write(SWITCHED);
      socket.on('end', () => socket.end());
      socket.resume();
    });
    const { socket, seen } = call(door);
    await until(() => seen.text === SWITCHED, 'the switch');
    const stopping = server.shutdown({
      gracePeriodMs: 5_000,
      realtimeCloseTimeoutMs: 4_000,
    });
    await Bun.sleep(20);
    expect(seen.closed).toBe(false);
    socket.end();
    const result = await stopping;
    expect(result).toMatchObject({
      outcome: 'clean',
      forcedWebSockets: 0,
      pendingWebSockets: 0,
    });
    expect(result.durationMs).toBeLessThan(3_000);
  });

  test('shutdown cuts a connection that stays, when its time is over', async () => {
    const { server, door } = await serve(({ socket }) => {
      socket.write(SWITCHED);
      socket.resume();
    });
    const { seen } = call(door);
    await until(() => seen.text === SWITCHED, 'the switch');
    const result = await server.shutdown({
      gracePeriodMs: 5_000,
      realtimeCloseTimeoutMs: 100,
    });
    expect(result).toMatchObject({
      outcome: 'clean',
      forcedWebSockets: 1,
      pendingWebSockets: 0,
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(90);
    expect(result.durationMs).toBeLessThan(2_000);
    await until(() => seen.ended, 'the cut');
  });

  test('an upgrade asked for during shutdown is refused with 503', async () => {
    let calls = 0;
    const { server, door } = await serve(({ socket }) => {
      calls += 1;
      socket.write(SWITCHED);
      socket.resume();
    });
    const first = call(door);
    await until(() => first.seen.text === SWITCHED, 'the switch');
    const second = connect({ ...door, allowHalfOpen: true });
    callers.push(second);
    let answer = '';
    second.on('data', (chunk) => {
      answer += chunk.toString();
    });
    await new Promise<void>((resolve) => second.once('connect', () => resolve()));
    await Bun.sleep(10);
    const stopping = server.shutdown({
      gracePeriodMs: 5_000,
      realtimeCloseTimeoutMs: 300,
    });
    second.write(
      'GET / HTTP/1.1\r\nHost: s\r\nConnection: Upgrade\r\nUpgrade: raw\r\n\r\n',
    );
    await until(() => answer !== '', 'the refusal');
    expect(answer).toStartWith('HTTP/1.1 503 Service Unavailable\r\n');
    expect(calls).toBe(1);
    await stopping;
  });
});
