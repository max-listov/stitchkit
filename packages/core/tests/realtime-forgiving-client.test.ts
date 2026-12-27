/**
 * A client on a socket reads what a newer server added as `createClient` reads it (ADR 0404):
 * a key it does not know is dropped at any depth, everything else is checked as before, and the
 * server stays strict about what a client sends.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { io } from 'socket.io-client';
import { z } from 'zod';
import { silent, until } from '../examples/realtime/room-stage';
import { createRealtimeClient } from '../src/browser/socket-io';
import { defineContract, forgivingSchema } from '../src/entrypoints/contract';
import {
  bindRealtimeServer,
  createServer,
  createSocketIOServer,
} from '../src/entrypoints/server';
import { argumentsDigest } from '../src/internal/stable-digest';
import { createWatchClient, type WatchTransport } from '../src/live/watch-client';
import { WATCH_VALUE, type WatchKey } from '../src/live/watch-contract';
import {
  defineRealtimeContract,
  type RealtimeRejectedEvent,
  RealtimeRequestInvalidAcknowledgementError,
  RealtimeRequestRejectedError,
} from '../src/realtime';

const Row = z.strictObject({ id: z.string() });
const NewRow = Row.extend({ later: z.number().optional() });

/** The app as it was released. */
const released = defineRealtimeContract({
  serverToClient: {
    changed: { args: z.tuple([z.strictObject({ rows: z.array(Row) })]) },
    question: { args: z.tuple([Row]), ack: z.strictObject({ taken: z.boolean() }) },
  },
  clientToServer: {
    save: { args: z.tuple([Row]), ack: Row },
    begin: { args: z.tuple([z.string()]) },
  },
});

/** The server a year later: new fields, one required field gone, and one more the client may send. */
const newer = defineRealtimeContract({
  serverToClient: {
    changed: {
      args: z.tuple([
        z.strictObject({
          rows: z.array(NewRow.partial({ id: true })),
          total: z.number().optional(),
        }),
      ]),
    },
    question: { args: z.tuple([NewRow]), ack: z.strictObject({ taken: z.boolean() }) },
  },
  clientToServer: {
    save: { args: z.tuple([Row]), ack: NewRow.partial({ id: true }) },
    begin: { args: z.tuple([z.string()]) },
  },
});

/** What an app that is newer than its server may send. */
const appAhead = defineRealtimeContract({
  serverToClient: {},
  clientToServer: { save: { args: z.tuple([NewRow]), ack: Row } },
});

async function served(run: (url: string, refused: unknown[]) => Promise<void>) {
  const socket = await createSocketIOServer({});
  const refused: unknown[] = [];
  bindRealtimeServer(newer, socket, {
    logger: silent,
    onRejected: ({ event, phase, reason }) => {
      refused.push({ event, phase, reason });
    },
  }).onConnection(({ events }) => {
    events.on('save', ({ id }, reply) => {
      reply(id === 'lost' ? { later: 1 } : { id, later: 1 });
    });
    events.on('begin', (what) => {
      if (what === 'question') {
        events.emit('question', { id: 'one', later: 1 }, () => undefined);
        return;
      }
      events.emit('changed', { rows: [{ later: 1 }] });
      events.emit('changed', { rows: [{ id: 'two', later: 1 }], total: 1 });
    });
  });
  const server = createServer({ port: 0, hostname: '127.0.0.1', groups: [], socket });
  try {
    await run(String(server.url), refused);
  } finally {
    await server.shutdown();
  }
}

async function releasedApp(url: string) {
  const rejected: RealtimeRejectedEvent[] = [];
  const client = createRealtimeClient(released, {
    url,
    peers: { client: () => Promise.resolve({ io }) },
    logger: silent,
    onRejected: (event) => {
      rejected.push(event);
    },
  });
  client.connect();
  await until(() => client.connected, 'the client to connect');
  return { client, rejected };
}

describe('a released app on a newer server', () => {
  test('takes an event without the new fields, and still refuses one without a required field', async () => {
    await served(async (url) => {
      const { client, rejected } = await releasedApp(url);
      const seen: unknown[] = [];
      client.on('changed', (value) => seen.push(value));
      client.emit('begin', 'events');
      await until(() => seen.length > 0, 'the readable event');
      expect(seen).toEqual([{ rows: [{ id: 'two' }] }]);
      expect(rejected.map(({ event, reason }) => ({ event, reason }))).toEqual([
        { event: 'changed', reason: 'invalid-arguments' },
      ]);
      client.disconnect();
    });
  });

  test('takes an answer without the new field, by request and by callback', async () => {
    await served(async (url) => {
      const { client, rejected } = await releasedApp(url);
      expect(await client.request('save', { id: 'a' }, { timeoutMs: 1_000 })).toEqual({
        id: 'a',
      });
      const answers: unknown[] = [];
      client.emit('save', { id: 'b' }, (answer) => answers.push(answer));
      await until(() => answers.length > 0, 'the answer');
      expect(answers).toEqual([{ id: 'b' }]);
      expect(rejected).toEqual([]);
      await expect(
        client.request('save', { id: 'lost' }, { timeoutMs: 1_000 }),
      ).rejects.toBeInstanceOf(RealtimeRequestInvalidAcknowledgementError);
      client.disconnect();
    });
  });

  test('refuses a question it knows only in part, and the server is told', async () => {
    await served(async (url, refused) => {
      const { client, rejected } = await releasedApp(url);
      const asked: unknown[] = [];
      client.on('question', (row, reply) => {
        asked.push(row);
        reply({ taken: true });
      });
      client.emit('begin', 'question');
      await until(() => refused.length > 0, 'the refusal to reach the server');
      expect(asked).toEqual([]);
      expect(rejected.map(({ event }) => event)).toEqual(['question']);
      expect(refused).toEqual([
        { event: 'question', phase: 'arguments', reason: 'rejected-by-peer' },
      ]);
      client.disconnect();
    });
  });
});

test('a server still refuses a field it does not know from a client', async () => {
  await served(async (url) => {
    const client = createRealtimeClient(appAhead, {
      url,
      peers: { client: () => Promise.resolve({ io }) },
      logger: silent,
    });
    client.connect();
    await until(() => client.connected, 'the client to connect');
    const refusal = client.request('save', { id: 'a', later: 1 }, { timeoutMs: 1_000 });
    await expect(refusal).rejects.toBeInstanceOf(RealtimeRequestRejectedError);
    client.disconnect();
  });
});

describe('a forgiving union keeps what both sides know', () => {
  const Short = z.strictObject({ id: z.string() });
  const Named = z.strictObject({ id: z.string(), name: z.string() });
  const read = (schema: z.ZodType, value: unknown) =>
    z.parse(forgivingSchema(schema), value);

  test('the branch of the author is taken when the value is one it knows', () => {
    const value = { id: 'a', name: 'b' };
    expect(read(z.union([Short, Named]), value)).toEqual(value);
    const Left = Short.extend({ left: z.number().optional() });
    const Right = Short.extend({ right: z.number().optional() });
    expect(read(z.union([Left, Right]), { id: 'a', right: 1 })).toEqual({
      id: 'a',
      right: 1,
    });
  });

  test('with a new field beside it, the branch that requires more is tried first', () => {
    const schema = z.union([Short, Named]);
    expect(read(schema, { id: 'a', name: 'b', later: 1 })).toEqual({
      id: 'a',
      name: 'b',
    });
    expect(read(schema, { id: 'a', later: 1 })).toEqual({ id: 'a' });
    expect(() => read(schema, { name: 'b', later: 1 })).toThrow();
  });

  test('a union that contains itself is read to the bottom', () => {
    const Node = z.strictObject({
      id: z.string(),
      get child() {
        return z.union([z.string(), Node]).optional();
      },
    });
    const value = { id: 'a', later: 1, child: { id: 'b', later: 1, child: 'c' } };
    expect(read(Node, value)).toEqual({ id: 'a', child: { id: 'b', child: 'c' } });
  });

  test('an exclusive union still takes exactly one branch', () => {
    const schema = z.xor([Short, z.strictObject({ name: z.string() })]);
    expect(read(schema, { id: 'a', later: 1 })).toEqual({ id: 'a' });
  });

  test('works on z.union and z.json() when Array.prototype.toSorted is unavailable (Hermes)', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, 'toSorted');
    try {
      Object.defineProperty(Array.prototype, 'toSorted', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const unionSchema = forgivingSchema(z.union([Short, Named]));
      expect(z.parse(unionSchema, { id: 'a', name: 'b', later: 1 })).toEqual({
        id: 'a',
        name: 'b',
      });
      // z.json() wraps a ZodUnion inside ZodLazy; verify both first and subsequent parses succeed.
      const feedSchema = forgivingSchema(
        z.strictObject({
          changes: z.array(z.record(z.string(), z.json())),
        }),
      );
      const sample = {
        changes: [{ id: '1', nested: { ok: true, count: 2 } }],
        extraField: 'ignored',
      };
      expect(feedSchema.safeParse(sample)).toEqual({
        success: true,
        data: { changes: [{ id: '1', nested: { ok: true, count: 2 } }] },
      });
      expect(feedSchema.safeParse(sample)).toEqual({
        success: true,
        data: { changes: [{ id: '1', nested: { ok: true, count: 2 } }] },
      });
    } finally {
      if (descriptor) {
        Object.defineProperty(Array.prototype, 'toSorted', descriptor);
      }
    }
  });

  test('client-reachable source modules contain no Array.prototype.toSorted calls', () => {
    const srcRoot = resolve(import.meta.dir, '../src');
    const clientParts = [
      'internal',
      'contract',
      'http',
      'realtime',
      'sync',
      'live',
      'browser',
      'react',
      'tracking',
    ];
    const offenders: string[] = [];
    const scanDir = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          scanDir(full);
          continue;
        }
        if (!entry.endsWith('.ts')) continue;
        const source = readFileSync(full, 'utf8');
        if (source.includes('.toSorted(')) offenders.push(full);
      }
    };
    for (const part of clientParts) {
      const dir = join(srcRoot, part);
      try {
        if (statSync(dir).isDirectory()) scanDir(dir);
      } catch {
        // Optional part directory may not exist.
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('the value of a watched read, which the library hands over unread', () => {
  const notes = defineContract(
    { prefix: 'notes', scope: 'public' },
    {
      list: {
        method: 'GET',
        path: '/list',
        desc: 'the notes',
        output: z.strictObject({ rows: z.array(z.strictObject({ id: z.string() })) }),
      },
    },
  );

  /** What the application gets for `value` of the newer server. */
  async function handed(value: unknown): Promise<unknown> {
    const opened = Promise.withResolvers<WatchKey>();
    let push: ((frame: unknown) => void) | undefined;
    const transport: WatchTransport = {
      on(event, handler) {
        if (event === WATCH_VALUE)
          push = (frame) => Reflect.apply(handler, null, [frame]);
        return () => undefined;
      },
      emit: () => true,
      request: (_event, { key }) => {
        opened.resolve(key);
        return Promise.resolve({ accepted: true });
      },
      onConnectionChange: () => () => undefined,
    };
    const got = Promise.withResolvers<unknown>();
    const stop = createWatchClient(notes, { transport })
      .list()
      .subscribe({ value: got.resolve, state: () => undefined });
    const key = await opened.promise;
    const fingerprint = argumentsDigest({ value });
    push?.({ kind: 'full', key, revision: 1, fingerprint, value });
    const result = await got.promise;
    stop();
    return result;
  }

  test('is read without the new fields, at the top and inside', async () => {
    const value = await handed({ rows: [{ id: 'a', later: 1 }], total: 1 });
    const { output } = notes.endpoints.list;
    expect(output.safeParse(value).success).toBe(false);
    const read = forgivingSchema(output).parse(value);
    // The type is the one of the contract: `rows` and `id` are known here.
    expect(read.rows.map(({ id }) => id)).toEqual(['a']);
    expect(read).toEqual({ rows: [{ id: 'a' }] });
  });

  test('is refused with the path of a required field that is missing', async () => {
    const value = await handed({ rows: [{ id: 'a' }, { later: 1 }], total: 1 });
    const { error } = forgivingSchema(notes.endpoints.list.output).safeParse(value);
    expect(error?.issues.map(({ path }) => path)).toEqual([['rows', 1, 'id']]);
  });

  test('the rule reaches a browser bundle without server code', async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, 'fixtures/forgiving-browser-entry.ts')],
      target: 'browser',
      metafile: true,
      throw: true,
    });
    const inputs = Object.keys(built.metafile?.inputs ?? {});
    expect(inputs.some((file) => file.endsWith('internal/forgiving-schema.ts'))).toBe(
      true,
    );
    expect(inputs.filter((file) => /src\/server\/|^node:|^bun:/.test(file))).toEqual([]);
    const text = await built.outputs[0]?.text();
    expect(text).not.toMatch(/from ?"(node|bun):|require\("(node|bun):/);
  });
});
