import { expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineSnapshot,
  serveSnapshot,
  subscribeSnapshot,
} from '../src/entrypoints/realtime';

const state = defineSnapshot('/updates/state', z.object({ n: z.number().int() }), 64);

test('only schema output is sent and the frame budget includes defaults', async () => {
  const session = new AbortController();
  const sent: string[] = [];
  let emit: (value: { n: number }) => void = () => {
    throw new Error('missing listener');
  };
  const serving = serveSnapshot(state, {
    signal: session.signal,
    read: () => ({ n: 1, internal: true }),
    listen(notify) {
      emit = notify;
      return () => undefined;
    },
    send(frame) {
      sent.push(frame);
    },
  });
  try {
    await Bun.sleep(0);
    const update = { n: 2, internal: true };
    emit(update);
    await Bun.sleep(0);
    expect(sent).toEqual(['{"n":1}', '{"n":2}']);
  } finally {
    session.abort();
    await serving;
  }
  const withDefault = defineSnapshot(
    '/text',
    z.object({ s: z.string().default('éé') }),
    10,
  );
  await expect(
    serveSnapshot(withDefault, {
      signal: AbortSignal.timeout(1000),
      read: () => ({}),
      listen: () => () => undefined,
      send() {
        throw new Error('unexpected send');
      },
    }),
  ).rejects.toThrow('oversized');
});

test('subscribe before reading, coalesce during drain and detach on cancellation', async () => {
  const life = new AbortController();
  const first = Promise.withResolvers<{ n: number }>();
  const drain = Promise.withResolvers<void>();
  const sent: string[] = [];
  let publish: (value: { n: number }) => void = () => {
    throw new Error('missing listener');
  };
  let removes = 0;
  const serving = serveSnapshot(state, {
    signal: life.signal,
    read: () => first.promise,
    listen(fn) {
      publish = fn;
      return () => {
        removes++;
      };
    },
    send(frame) {
      sent.push(frame);
      return drain.promise;
    },
  });
  publish({ n: 1 });
  await Bun.sleep(0);
  expect(sent).toEqual(['{"n":1}']);
  first.resolve({ n: 0 });
  await Bun.sleep(0);
  expect(sent).toEqual(['{"n":1}']);
  for (let n = 2; n <= 100; n++) publish({ n });
  expect(sent.length).toBe(1);
  drain.resolve();
  await Bun.sleep(0);
  life.abort();
  await serving;
  publish({ n: 101 });
  expect(sent).toEqual(['{"n":1}', '{"n":100}']);
  expect(removes).toBe(1);
});

test('a late read failure cannot end a newer subscription value', async () => {
  const life = new AbortController();
  const read = Promise.withResolvers<{ n: number }>();
  const sent: string[] = [];
  const serving = serveSnapshot(state, {
    signal: life.signal,
    listen(notify) {
      queueMicrotask(() => notify({ n: 1 }));
      return () => undefined;
    },
    read: () => read.promise,
    send(frame) {
      sent.push(frame);
    },
  });
  read.reject(new Error('stale'));
  try {
    await Promise.race([serving, Bun.sleep(1)]);
    expect(sent).toEqual(['{"n":1}']);
  } finally {
    life.abort();
    await serving;
  }
});

test('reject invalid or oversized outbound data and abort an unresolved read', async () => {
  const life = new AbortController();
  let active = 0;
  const source = {
    signal: life.signal,
    listen() {
      active++;
      return () => {
        active--;
      };
    },
    send() {
      throw new Error('unexpected send');
    },
  };
  expect(state.schema.safeParse({ n: 0.1 }).success).toBe(false);
  expect(state.maxBytes).toBe(64);
  await expect(
    serveSnapshot(state, { ...source, read: () => ({ n: 0.1 }) }),
  ).rejects.toThrow(z.ZodError);
  await expect(
    serveSnapshot(defineSnapshot('/text', z.string(), 4), {
      ...source,
      read: () => 'éé',
    }),
  ).rejects.toThrow('oversized');
  const pending = serveSnapshot(state, {
    ...source,
    read: () => Promise.withResolvers<never>().promise,
  });
  life.abort();
  await pending;
  expect(active).toBe(0);
});

test('an authorized Bun socket delivers complete snapshots, stays idle and reconnects once', async () => {
  let n = 1;
  let opens = 0;
  let reads = 0;
  const listeners = new Set<(value: { n: number }) => void>();
  const deliveries: number[] = [];
  let session = new AbortController();
  let seen = Promise.withResolvers<void>();
  const server = Bun.serve<AbortController>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      if (
        new URL(req.url).pathname !== state.path ||
        req.headers.get('authorization') !== 'Bearer test'
      )
        return new Response(null, { status: 403 });
      if (server.upgrade(req, { data: new AbortController() })) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      open(socket) {
        opens++;
        void serveSnapshot(state, {
          signal: socket.data.signal,
          read() {
            reads++;
            return { n };
          },
          listen(fn) {
            listeners.add(fn);
            return () => {
              listeners.delete(fn);
            };
          },
          send(text) {
            socket.send(text);
          },
        }).catch(() => socket.close(1011));
      },
      message() {
        throw new Error('unexpected client poll');
      },
      close(socket) {
        socket.data.abort();
      },
    },
  });
  const origin = `ws://127.0.0.1:${server.port}`;
  function connect() {
    return subscribeSnapshot(state, {
      origin,
      signal: session.signal,
      open(url) {
        expect(url).toBe(origin + state.path);
        // lib.dom shadows Bun's options overload for the global constructor.
        const options = {
          headers: { authorization: 'Bearer test' },
        } satisfies Bun.WebSocketOptions;
        return Reflect.construct(WebSocket, [url, options]);
      },
      next(value) {
        deliveries.push(value.n);
        seen.resolve();
      },
    });
  }
  try {
    const first = connect();
    await seen.promise;
    await Bun.sleep(20);
    expect([opens, reads, listeners.size]).toEqual([1, 1, 1]);
    seen = Promise.withResolvers();
    n++;
    for (const listener of listeners) listener({ n });
    await seen.promise;
    session.abort();
    expect(await first).toBe('cancelled');
    session = new AbortController();
    seen = Promise.withResolvers();
    n++;
    const second = connect();
    await seen.promise;
    session.abort();
    expect(await second).toBe('cancelled');
    expect(deliveries).toEqual([1, 2, 3]);
    expect([opens, reads]).toEqual([2, 2]);
  } finally {
    session.abort();
    await server.stop(true);
  }
});

test('a session ends once on denial, expiry, failure or invalid frames without resubscribing', async () => {
  let action = 'expired';
  let opens = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        opens++;
        if (action === 'invalid') ws.send('{"n":"bad"}');
        else if (action === 'malformed') ws.send('{');
        else if (action === 'large') ws.send(`${' '.repeat(64)}{"n":1}`);
        else if (action === 'offline') ws.terminate();
        else ws.close(action === 'expired' ? 4401 : action === 'closed' ? 1000 : 4403);
      },
      message() {
        throw new Error('unexpected client poll');
      },
    },
  });
  const client = {
    origin: `ws://127.0.0.1:${server.port}`,
    signal: AbortSignal.timeout(4000),
    open: (url: string) => new WebSocket(url),
    next: () => {
      throw new Error('late delivery');
    },
  };
  try {
    for (const mode of [
      'expired',
      'forbidden',
      'closed',
      'invalid',
      'malformed',
      'large',
      'offline',
    ] as const) {
      action = mode;
      const expected = mode === 'malformed' || mode === 'large' ? 'invalid' : mode;
      expect(await subscribeSnapshot(state, client)).toBe(expected);
    }
    expect(opens).toBe(7);
    const withUser = new URL('wss://example.test');
    withUser.username = 'fixture';
    withUser.password = 'fixture';
    for (const origin of [
      withUser.href,
      'ws://example.com/?token=x',
      'ws://example.com/path',
    ])
      await expect(subscribeSnapshot(state, { ...client, origin })).rejects.toThrow(
        'origin',
      );
    expect(() => defineSnapshot('//other', z.string())).toThrow('path');
    await expect(
      subscribeSnapshot(
        { ...state, path: withUser.href },
        { ...client, origin: withUser.origin },
      ),
    ).rejects.toThrow('path');
    expect(() => defineSnapshot('/state?token=secret', z.string())).toThrow('path');
    expect(() => defineSnapshot('/state', z.string(), 0)).toThrow('maxBytes');
    expect(
      await subscribeSnapshot(state, { ...client, signal: AbortSignal.abort() }),
    ).toBe('cancelled');
    expect(opens).toBe(7);
  } finally {
    await server.stop(true);
  }
});
