/**
 * A server that stops with an answer still on its way, beside a connection that has asked nothing:
 * the answer arrives whole, and the silent connection does not hold the server.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveNode } from '../src/entrypoints/node';
import { createServer } from '../src/entrypoints/server';

const SIZE = 8 * 1024 * 1024;
const sockets: Socket[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});

type Listen = { unix: string } | { port: number; hostname: string };
type Address = { path: string } | { host: string; port: number };

async function open(address: Address): Promise<Socket> {
  const socket = connect(address);
  sockets.push(socket);
  socket.on('error', () => undefined);
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  return socket;
}

/** Asks and reads nothing until it is told to. */
async function askSlowly(address: Address) {
  const socket = await open(address);
  let received = 0;
  const first = new Promise<void>((resolve) => {
    socket.once('data', (chunk) => {
      received += chunk.length;
      socket.pause();
      resolve();
    });
  });
  socket.write('GET /big HTTP/1.1\r\nHost: local\r\n\r\n');
  await first;
  socket.on('data', (chunk) => {
    received += chunk.length;
  });
  socket.pause();
  const ended = new Promise<number>((resolve) =>
    socket.once('close', () => resolve(received)),
  );
  return { read: () => socket.resume(), ended };
}

const places = {
  'a unix socket': () => {
    const folder = mkdtempSync(join(tmpdir(), 'sk-silent-'));
    folders.push(folder);
    const path = join(folder, 'server.sock');
    return { listen: { unix: path }, address: () => ({ path }) };
  },
  'a TCP port': () => ({
    listen: { port: 0, hostname: '127.0.0.1' },
    address: (port: number) => ({ host: '127.0.0.1', port }),
  }),
};

const config = {
  services: [],
  wrapFetch: () => async () => new Response(new Uint8Array(SIZE)),
};
const servers = {
  createServer: (listen: Listen) => createServer({ ...config, ...listen }),
  serveNode: (listen: Listen) => serveNode({ ...config, ...listen }),
};

describe('a server that stops with an answer on its way', () => {
  for (const [server, start] of Object.entries(servers))
    for (const [name, place] of Object.entries(places))
      for (const silent of [false, true])
        test(`${server} on ${name}${silent ? ', beside a silent connection' : ''}`, async () => {
          const { listen, address } = place();
          const running = await start(listen);
          const at = address(running.port);
          if (silent) await open(at);
          const slow = await askSlowly(at);
          const stopping = running.shutdown({ gracePeriodMs: 3_000 });
          await Bun.sleep(150);
          expect(running.status.state).toBe('stopping-runtime');
          slow.read();
          const result = await stopping;
          expect(result).toMatchObject({ outcome: 'clean', abortedRequests: 0 });
          expect(result.durationMs).toBeLessThan(1_500);
          expect(await slow.ended).toBeGreaterThan(SIZE);
        });
});
