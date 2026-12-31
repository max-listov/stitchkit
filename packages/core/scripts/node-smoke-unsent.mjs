/**
 * The limit of unsent bytes of `createSocketIOServer` on Node — run under `node`, against `dist/`.
 *
 * The engine and the socket below it are others than on Bun, so what the tests prove there says
 * nothing of here: a queue in the engine, `bufferedAmount` of `ws`, and its way to close.
 */
import assert from 'node:assert';
import { createSocketIOServer, serveNode } from 'stitchkit/node';

const MB = 1024 * 1024;
const ANSWERS = 32;
const body = 'x'.repeat(MB);

/** Sends 32 messages of 1 MB at once and reads until the connection is closed or all are here. */
async function burst(unsent, namespace) {
  const left = [];
  const socket = await createSocketIOServer({ unsent });
  socket.io.of(namespace).on('connection', (peer) => {
    peer.data = { user: 'one' };
    peer.on('disconnect', (reason) => left.push(reason));
    for (let at = 0; at < ANSWERS; at += 1) peer.emit('answer', at, body);
  });
  const server = await serveNode({ socket, port: 0 });
  const url = `${server.url.replace(/^http/, 'ws').replace(/\/$/, '')}/socket.io/?EIO=4&transport=websocket`;
  const wire = new WebSocket(url);
  const got = [];
  const closed = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the burst did not end')), 8_000);
    const end = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    wire.onmessage = ({ data }) => {
      const packet = String(data);
      if (packet.startsWith('0')) wire.send(namespace === '/' ? '40' : `40${namespace},`);
      const at = /^42(?:\/\w+,)?\["answer",(\d+),/.exec(packet)?.[1];
      if (at !== undefined) got.push(Number(at));
      if (got.length === ANSWERS) end(undefined);
    };
    wire.onclose = ({ code, reason }) => end({ code, reason });
  });
  wire.close();
  await server.shutdown({ gracePeriodMs: 0 });
  assert.deepEqual(got, [...got.keys()], 'no message is missing before the last one');
  return { got, closed, left };
}

const told = [];
const limited = await burst(
  { limitBytes: 4 * MB, onExceeded: (event) => told.push(event) },
  '/chat',
);
assert.equal(limited.closed?.code, 1006, 'cut off, not closed behind what is unsent');
assert.ok(limited.got.length < ANSWERS);
assert.deepEqual(limited.left, ['forced close']);
assert.equal(told.length, 1);
assert.equal(told[0].transport, 'websocket');
assert.deepEqual(told[0].identity, { user: 'one' });
assert.equal(typeof told[0].socketId, 'string');
assert.ok(told[0].unsentBytes >= 4 * MB && told[0].unsentBytes < 5.1 * MB);

const whole = await burst({ limitBytes: 64 * MB }, '/');
assert.equal(whole.closed, undefined);
assert.equal(whole.got.length, ANSWERS);

console.log('node: a slow Socket.IO client is cut off at its unsent limit: OK');
process.exit(0);
