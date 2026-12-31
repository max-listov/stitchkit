// biome-ignore-all lint/plugin/no-unapproved-dynamic-import: an installed entrypoint is loaded inside the check that judges how it loads.
/**
 * Node-runtime smoke of `serveNode({ onUpgrade })` — run under `node`, against the built `dist/`:
 * bytes go both ways over a Unix socket, each side may end first, a caller that dies leaves the
 * service running, and shutdown cuts what stays.
 */
import assert from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { serveNode } = await import('stitchkit/node');

const SWITCHED =
  'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: raw\r\n\r\n';
const directory = await mkdtemp(join(tmpdir(), 'sk-smoke-'));
const path = join(directory, 'agent.sock');
let received = '';
const door = (onUpgrade) => serveNode({ unix: { path, mode: 0o600 }, onUpgrade });

function call(target, first = '') {
  const socket = connect({ path, allowHalfOpen: true });
  const seen = { text: '', ended: false };
  socket.on('data', (chunk) => {
    seen.text += chunk.toString('latin1');
  });
  socket.on('end', () => {
    seen.ended = true;
  });
  socket.on('error', () => undefined);
  socket.write(
    `GET ${target} HTTP/1.1\r\nHost: service\r\nConnection: Upgrade\r\nUpgrade: raw\r\n\r\n${first}`,
  );
  return { socket, seen };
}

async function until(condition, what) {
  const started = performance.now();
  while (!condition()) {
    assert(performance.now() - started < 5_000, `timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const plain = await door();
const lost = call('/tunnel');
await until(() => lost.seen.text !== '', 'the answer of the routes');
assert.match(
  lost.seen.text,
  /^HTTP\/1\.1 404/,
  'nobody takes the upgrade: the routes answer',
);
lost.socket.destroy();
await plain.shutdown();

const server = await door(async ({ request, socket, peer }) => {
  assert.equal(peer, undefined, 'Node does not name a peer');
  await new Promise((resolve) => setTimeout(resolve, 20));
  if (request.url === '/service-first') {
    socket.on('data', (chunk) => {
      received += chunk.toString();
    });
    socket.end(SWITCHED);
    return;
  }
  socket.write(SWITCHED);
  socket.on('data', (chunk) => socket.write(chunk.toString().toUpperCase()));
  if (request.url === '/caller-first')
    socket.on('end', () => socket.end('x'.repeat(1_000_000)));
});

const both = call('/both', 'first;');
both.socket.write('second;');
await until(() => both.seen.text === `${SWITCHED}FIRST;SECOND;`, 'bytes both ways');

const callerFirst = call('/caller-first');
await until(() => callerFirst.seen.text === SWITCHED, 'the switch');
callerFirst.socket.end();
await until(() => callerFirst.seen.ended, 'the end of the service');
assert.equal(callerFirst.seen.text.length, SWITCHED.length + 1_000_000);

const serviceFirst = call('/service-first');
await until(() => serviceFirst.seen.ended, 'the end of the service');
serviceFirst.socket.end('after the end;');
await until(() => received === 'after the end;', 'the bytes of the caller');

const dying = call('/both');
await until(() => dying.seen.text === SWITCHED, 'the switch');
dying.socket.write('x'.repeat(1_000_000));
dying.socket.destroy();
await until(
  () => server.status.pendingWebSockets === 1,
  'only the first connection left',
);

const result = await server.shutdown({ realtimeCloseTimeoutMs: 100 });
assert.equal(result.outcome, 'clean');
assert.equal(result.forcedWebSockets, 1);
assert(result.durationMs < 2_000, `shutdown took ${result.durationMs} ms`);
await until(() => both.seen.ended, 'the cut');
await rm(directory, { recursive: true });
console.log('serveNode upgrade under Node: OK');
