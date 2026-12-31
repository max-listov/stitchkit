import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { connect, createServer as createRelay } from 'node:net';
import {
  createServer,
  createSocketIOServer,
  socketIoLane,
} from '../src/entrypoints/server';
import type {
  SocketIOServerConfig,
  SocketIOUnsentExceededEvent,
} from '../src/server/socket-io-config';
import { composeWebSocketHandlers, webSocketLane } from '../src/server/websocket';

const MB = 1024 * 1024;
const ANSWERS = 32;
const all = Array.from({ length: ANSWERS }, (_, at) => at);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** A server that answers a new client with 32 messages of 1 MB at once, faster than anybody reads. */
async function burst(
  config: SocketIOServerConfig = {},
  compose?: (
    socket: Awaited<ReturnType<typeof createSocketIOServer>>,
  ) => ReturnType<typeof composeWebSocketHandlers>,
) {
  const socket = await createSocketIOServer(config);
  const body = 'x'.repeat(MB);
  const ids: string[] = [];
  const left: string[] = [];
  socket.io.on('connection', (peer) => {
    ids.push(peer.id);
    peer.data = { user: 'one' };
    peer.on('disconnect', (reason) => left.push(reason));
    for (const at of all) peer.emit('answer', at, body);
  });
  const server = createServer({
    port: 0,
    socket,
    ...(compose && { websocket: compose(socket) }),
  });
  cleanups.push(() => server.shutdown({ gracePeriodMs: 0 }));
  const { port = 0 } = server;
  return { base: `localhost:${port}/socket.io/?EIO=4`, port, ids, left };
}

const answerOf = (packet: string): number | undefined => {
  const at = /^42\["answer",(\d+),/.exec(packet)?.[1];
  return at === undefined ? undefined : Number(at);
};

/** Reads over a WebSocket until it is closed or everything is here. */
async function read(base: string) {
  const socket = new WebSocket(`ws://${base}&transport=websocket`);
  const got: number[] = [];
  const ended = Promise.withResolvers<{ code: number; reason: string } | undefined>();
  socket.onmessage = ({ data }) => {
    const packet = String(data);
    if (packet.startsWith('0')) socket.send('40');
    const at = answerOf(packet);
    if (at !== undefined) got.push(at);
    if (got.length === ANSWERS) ended.resolve(undefined);
  };
  socket.onclose = ({ code, reason }) => ended.resolve({ code, reason });
  const closed = await ended.promise;
  socket.close();
  return { got, closed };
}

describe('createSocketIOServer unsent', () => {
  test('a client that has reached the limit is cut off and misses nothing before the end', async () => {
    const told: SocketIOUnsentExceededEvent[] = [];
    const { base, ids, left } = await burst({
      unsent: { limitBytes: 4 * MB, onExceeded: (event) => told.push(event) },
    });
    const { got, closed } = await read(base);
    expect(closed).toEqual({ code: 1006, reason: expect.any(String) });
    expect(got.length).toBeLessThan(ANSWERS);
    // No gap: the first one that does not arrive is also the end.
    expect(got).toEqual(all.slice(0, got.length));
    expect(told).toEqual([
      {
        socketId: ids[0],
        identity: { user: 'one' },
        transport: 'websocket',
        unsentBytes: expect.any(Number),
        limitBytes: 4 * MB,
      },
    ]);
    expect(told[0]?.unsentBytes).toBeGreaterThanOrEqual(4 * MB);
    expect(told[0]?.unsentBytes).toBeLessThan(5.1 * MB);
    expect(left).toEqual(['transport close']);
  });

  test('what a wedged client has not read is not sent before the end', async () => {
    const limitBytes = 24 * MB;
    const exceeded = Promise.withResolvers<number>();
    const { port, left } = await burst({
      unsent: { limitBytes, onExceeded: (event) => exceeded.resolve(event.unsentBytes) },
    });
    let received = 0;
    const ended = Promise.withResolvers<void>();
    const relay = createRelay((client) => {
      const server = connect(port, '127.0.0.1');
      client.pipe(server);
      server.on('data', (data) => {
        received += data.length;
        client.write(data);
        // The client stops reading in the middle, until the server has given it up.
        if (received > 100_000) server.pause();
      });
      server.on('close', () => ended.resolve());
      for (const end of [client, server]) end.on('error', () => undefined);
      void exceeded.promise.then(() => {
        server.removeAllListeners('data');
        server.on('data', (data) => {
          received += data.length;
        });
        server.resume();
      });
      cleanups.push(() => {
        client.destroy();
        server.destroy();
      });
    });
    cleanups.push(() => relay.close());
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const address = relay.address();
    if (typeof address !== 'object' || address === null) throw new Error('no relay');
    const client = new WebSocket(
      `ws://127.0.0.1:${address.port}/socket.io/?EIO=4&transport=websocket`,
    );
    cleanups.push(() => client.close());
    client.onmessage = ({ data }) => {
      if (String(data).startsWith('0')) client.send('40');
    };
    expect(await exceeded.promise).toBeGreaterThanOrEqual(limitBytes);
    await ended.promise;
    // Only what the system had already taken from the server.
    expect(received).toBeLessThan(limitBytes / 2);
    expect(left).toEqual(['transport close']);
  });

  test('a higher limit brings everything', async () => {
    const { base, left } = await burst({ unsent: { limitBytes: 64 * MB } });
    const { got, closed } = await read(base);
    expect(closed).toBeUndefined();
    expect(got).toEqual(all);
    expect(left).toEqual([]);
  });

  test('without a setting the limit is 16 MiB, and a warning tells of it', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warn.mockRestore());
    const { base } = await burst();
    const { got, closed } = await read(base);
    expect(closed?.code).toBe(1006);
    expect(got).toEqual(all.slice(0, got.length));
    expect(warn).toHaveBeenCalledTimes(1);
    const told: unknown = warn.mock.calls[0]?.[1];
    expect(told).toMatchObject({ transport: 'websocket', limitBytes: 16 * MB });
    // The identity may be a person, and a log is read by others.
    expect(JSON.stringify(told)).not.toContain('user');
  });

  test('an observer that throws does not keep the connection open', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    cleanups.push(() => error.mockRestore());
    const { base } = await burst({
      unsent: {
        limitBytes: 4 * MB,
        onExceeded: () => {
          throw new Error('observer');
        },
      },
    });
    expect((await read(base)).closed?.code).toBe(1006);
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('a client of polling gets what was queued and is closed then', async () => {
    const told: SocketIOUnsentExceededEvent[] = [];
    const { base, left } = await burst({
      transports: ['polling'],
      unsent: { limitBytes: 4 * MB, onExceeded: (event) => told.push(event) },
    });
    const url = `http://${base}&transport=polling`;
    const opened: unknown = JSON.parse((await (await fetch(url)).text()).slice(1));
    if (typeof opened !== 'object' || opened === null || !('sid' in opened))
      throw new Error('no session');
    const session = `${url}&sid=${opened.sid}`;
    expect(await (await fetch(session, { method: 'POST', body: '40' })).text()).toBe(
      'ok',
    );
    const got: number[] = [];
    let status = 200;
    for (let polls = 0; polls < 5 && status === 200; polls += 1) {
      const answer = await fetch(session);
      status = answer.status;
      for (const packet of (await answer.text()).split('\x1e')) {
        const at = answerOf(packet);
        if (at !== undefined) got.push(at);
      }
    }
    expect(status).toBe(400);
    expect(got.length).toBeWithin(4, 6);
    expect(got).toEqual(all.slice(0, got.length));
    expect(told.map(({ transport }) => transport)).toEqual(['polling']);
    expect(left).toEqual(['forced close']);
  });

  test('a limit that cannot be kept is refused by name', async () => {
    for (const limitBytes of [0, -1, 1.5, Number.NaN, 2 ** 32]) {
      await expect(createSocketIOServer({ unsent: { limitBytes } })).rejects.toThrow(
        'unsent.limitBytes',
      );
    }
  });
});

describe('the limit beside other lanes', () => {
  const raw = (backpressureLimit?: number) =>
    webSocketLane({
      match: (ws): ws is typeof ws => false,
      handlers: {
        message: () => undefined,
        ...(backpressureLimit !== undefined && { backpressureLimit }),
      },
    });

  test('a composed handler keeps the limit of the Socket.IO lane', async () => {
    const { base } = await burst({ unsent: { limitBytes: 64 * MB } }, (socket) =>
      composeWebSocketHandlers([raw(), socketIoLane(socket.websocket)]),
    );
    expect((await read(base)).got).toEqual(all);
  });

  test('the largest limit holds, and a smaller one in the tuning is refused', () => {
    const limitOf = (lanes: (number | undefined)[], backpressureLimit?: number) =>
      composeWebSocketHandlers(
        lanes.map(raw),
        backpressureLimit === undefined ? undefined : { backpressureLimit },
      ).backpressureLimit;
    expect(limitOf([undefined])).toBeUndefined();
    expect(limitOf([2 * MB, undefined, 8 * MB])).toBe(8 * MB);
    expect(limitOf([2 * MB, 0, 8 * MB])).toBe(0);
    expect(limitOf([8 * MB], 0)).toBe(0);
    expect(limitOf([8 * MB], 9 * MB)).toBe(9 * MB);
    expect(limitOf([undefined], MB)).toBe(MB);
    expect(() => limitOf([8 * MB], MB)).toThrow('backpressureLimit');
    expect(() => limitOf([0], MB)).toThrow('unlimited');
  });
});
