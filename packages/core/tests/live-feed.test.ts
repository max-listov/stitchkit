/** A live feed over a real Unix socket: the state, its changes, breaks and slow readers. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { AppError, createClient, defineContract } from '../src/entrypoints';
import {
  createLiveFeed,
  type FollowLiveFeedConfig,
  followLiveFeed,
  type LiveFeed,
  type LiveFeedItem,
  liveFeedStream,
} from '../src/entrypoints/live';
import {
  createServer,
  createUnixClientTransport,
  implement,
} from '../src/entrypoints/server';
import {
  type MacosOwnerAskState,
  macosOwnerEndpoints,
} from '../src/entrypoints/service-host/macos/contract';
import { until } from './support/until';

const HomeSchema = z.object({ lamps: z.record(z.string(), z.boolean()) });
const ChangeSchema = z.object({
  lamp: z.string(),
  on: z.boolean(),
  pad: z.string().optional(),
});
type Home = z.infer<typeof HomeSchema>;
type Change = z.infer<typeof ChangeSchema>;

const contract = defineContract(
  { prefix: 'home' },
  {
    watch: {
      method: 'GET',
      path: '/watch',
      desc: 'Every lamp, and each change',
      stream: liveFeedStream({ state: HomeSchema, change: ChangeSchema }),
    },
  },
);
const apply = (home: Home, change: Change): Home => ({
  lamps: { ...home.lamps, [change.lamp]: change.on },
});

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

function socketPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sk-feed-'));
  closing.push(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'home.sock');
}

function serve(path: string, lamps: Record<string, boolean> = {}, refuse?: AppError) {
  const home: Home = { lamps: { ...lamps } };
  const feed = createLiveFeed<Home, Change>({ state: () => structuredClone(home) });
  const server = createServer({
    unix: { path, mode: 0o600 },
    services: [
      implement(contract, {
        watch: () => {
          if (refuse) throw refuse;
          return feed.open();
        },
      }),
    ],
  });
  const stop = async () => {
    feed.close();
    await server.shutdown({ gracePeriodMs: 50 });
  };
  closing.push(stop);
  return {
    feed,
    stop,
    set(lamp: string, on: boolean, pad?: string) {
      home.lamps[lamp] = on;
      feed.publish({ lamp, on, ...(pad !== undefined && { pad }) });
    },
  };
}

function follow(path: string, config: Partial<FollowLiveFeedConfig<Home, Change>> = {}) {
  const transport = createUnixClientTransport({
    socketPath: path,
    responseBodyMode: 'streaming',
  });
  const api = createClient(contract, { baseUrl: 'http://home', fetch: transport.fetch });
  const reader = followLiveFeed<Home, Change>({
    open: (signal) => api.watch.withOptions({ signal }),
    apply,
    retry: { minDelayMs: 5, maxDelayMs: 20, jitter: 0 },
    ...config,
  });
  closing.push(() => {
    reader.close();
    return transport.close();
  });
  return reader;
}

/** Reads a feed in this process, one item at a time. */
function pull<TState, TChange>(feed: LiveFeed<TState, TChange>) {
  const items = feed.open()[Symbol.asyncIterator]();
  return {
    next: async () => (await items.next()).value,
    leave: () => items.return?.(),
  };
}

describe('over a Unix socket', () => {
  test('three readers see a change, and the slowest sees it within 50 ms', async () => {
    const path = socketPath();
    const home = serve(path, { kitchen: false });
    const readers = [follow(path), follow(path), follow(path)];
    await Promise.all(readers.map((reader) => reader.ready()));
    const delays: number[] = [];
    for (let round = 0; round < 20; round += 1) {
      const on = round % 2 === 0;
      const started = performance.now();
      home.set('kitchen', on);
      await until(
        () => readers.every((reader) => reader.getSnapshot().state?.lamps.kitchen === on),
        'every reader',
      );
      delays.push(performance.now() - started);
    }
    expect(Math.max(...delays)).toBeLessThan(50);
  });

  test('a service that starts again gives its new state, and the old one is never shown as current', async () => {
    const path = socketPath();
    const first = serve(path, { kitchen: true, hall: true });
    const reader = follow(path);
    await reader.ready();
    const seen: [string, boolean | undefined][] = [];
    reader.subscribe(() => {
      const { phase, state } = reader.getSnapshot();
      seen.push([phase, state?.lamps.kitchen]);
    });
    await first.stop();
    await until(() => reader.getSnapshot().phase === 'unavailable', 'the break');
    expect(reader.getSnapshot().state?.lamps).toEqual({ kitchen: true, hall: true });
    serve(path, { kitchen: false });
    expect(await reader.ready()).toEqual({ lamps: { kitchen: false } });
    expect(seen).toEqual([
      ['unavailable', true],
      ['live', false],
    ]);
  });

  test('a reader that does not read delays nobody and is given the state again', async () => {
    const path = socketPath();
    const home = serve(path);
    const stuck = connect(path);
    stuck.write('GET /home/watch HTTP/1.1\r\nhost: home\r\n\r\n');
    stuck.pause();
    const reader = follow(path);
    await reader.ready();
    await until(() => home.feed.readers === 2, 'both readers');
    const pad = 'x'.repeat(16 * 1024);
    let slowest = 0;
    for (let change = 0; change < 2_000; change += 1) {
      const started = performance.now();
      home.set('kitchen', change % 2 === 0, pad);
      if (change % 100 !== 99) continue;
      await until(
        () => reader.getSnapshot().state?.lamps.kitchen === false,
        'the other reader',
      );
      slowest = Math.max(slowest, performance.now() - started);
    }
    expect(slowest).toBeLessThan(500);
    let text = '';
    stuck.on('data', (chunk) => {
      text += chunk;
    });
    stuck.resume();
    await until(
      () => text.includes('"reason":"behind"'),
      'the state for the slow reader',
    );
    stuck.destroy();
    await until(() => home.feed.readers === 1, 'the slow reader to be gone');
  });

  test('a right that is taken away ends the reader that lost it, and only that one', async () => {
    const path = socketPath();
    const home: Home = { lamps: {} };
    const feed = createLiveFeed<Home, Change>({ state: () => structuredClone(home) });
    const revoked = new Set<string>();
    const may = (reader: string) => {
      if (revoked.has(reader))
        throw new AppError('CLIENT_KEY_REVOKED', { status: 401, retryable: false });
    };
    let opened = 0;
    const server = createServer({
      unix: { path, mode: 0o600 },
      services: [
        implement(contract, {
          watch: () => {
            opened += 1;
            const reader = opened === 1 ? 'panel' : 'phone';
            return feed.open({
              state(state) {
                may(reader);
                return state;
              },
            });
          },
        }),
      ],
    });
    closing.push(async () => {
      feed.close();
      await server.shutdown({ gracePeriodMs: 50 });
    });
    const breaks: boolean[] = [];
    const panel = follow(path, { onBreak: ({ final }) => breaks.push(final) });
    await panel.ready();
    const phone = follow(path);
    await phone.ready();
    revoked.add('panel');
    // Nobody changed a lamp: the reader is told at once and not with the next change.
    feed.refresh();
    await until(() => panel.getSnapshot().phase === 'closed', 'the end of the panel');
    expect(breaks).toEqual([true]);
    await expect(panel.ready()).rejects.toMatchObject({ code: 'CLIENT_KEY_REVOKED' });
    home.lamps.desk = true;
    feed.publish({ lamp: 'desk', on: true });
    await until(() => phone.getSnapshot().state?.lamps.desk === true, 'the phone');
    expect(opened).toBe(2);
  });

  test('an answer that would be the same again ends the feed, any other one is tried again', async () => {
    const path = socketPath();
    const refusal = new AppError('CLIENT_KEY_REVOKED', { message: 'Revoked' });
    const refusing = serve(path, {}, refusal);
    const breaks: boolean[] = [];
    const reader = follow(path, { onBreak: ({ final }) => void breaks.push(final) });
    await expect(reader.ready()).rejects.toMatchObject({ code: 'CLIENT_KEY_REVOKED' });
    expect(reader.getSnapshot().phase).toBe('closed');
    expect(breaks).toEqual([true]);
    await refusing.stop();

    const patient = follow(path, { isFinal: () => false });
    await until(() => patient.getSnapshot().phase === 'unavailable', 'the first break');
    serve(path, { hall: true });
    expect((await patient.ready()).lamps).toEqual({ hall: true });
  });

  test('a refusal that says it may be tried again is, whatever its status', async () => {
    const path = socketPath();
    const busy = new AppError('SERVICE_STARTING', { status: 409, retryable: true });
    const refusing = serve(path, {}, busy);
    const breaks: boolean[] = [];
    const reader = follow(path, { onBreak: ({ final }) => void breaks.push(final) });
    await until(() => breaks.length > 1, 'a second attempt');
    expect(breaks).not.toContain(true);
    await refusing.stop();
    serve(path, { hall: true });
    expect((await reader.ready()).lamps).toEqual({ hall: true });
  });
});

describe('the declaration', () => {
  test('gives the stream its largest item and its heartbeat, and only when they are asked for', () => {
    const shape = { state: HomeSchema, change: ChangeSchema };
    expect(Object.keys(liveFeedStream(shape))).toEqual(['item']);
    expect(
      liveFeedStream({ ...shape, maxFrameBytes: 1_000, heartbeatMs: 50 }),
    ).toMatchObject({
      maxFrameBytes: 1_000,
      heartbeatMs: 50,
    });
    const { item } = liveFeedStream(shape);
    const place = { epoch: 'a', seq: 1 };
    const change = { lamp: 'x', on: true };
    expect(item.safeParse({ kind: 'change', ...place, change }).success).toBe(true);
    expect(
      item.safeParse({ kind: 'change', ...place, change: { lamp: 1 } }).success,
    ).toBe(false);
    expect(
      item.safeParse({
        kind: 'snapshot',
        ...place,
        reason: 'opened',
        state: { lamps: 1 },
      }).success,
    ).toBe(false);
  });
});

describe('the reader', () => {
  const change = (seq: number, epoch = 'a'): LiveFeedItem<number, number> => ({
    kind: 'change',
    epoch,
    seq,
    change: seq,
  });
  const state = (
    value: number,
    seq: number,
    epoch = 'a',
  ): LiveFeedItem<number, number> => ({
    kind: 'snapshot',
    epoch,
    seq,
    reason: 'opened',
    state: value,
  });
  /** Opens one of the given streams after another; the last one stays open. */
  function reading(...streams: LiveFeedItem<number, number>[][]) {
    let opened = 0;
    const reader = followLiveFeed<number, number>({
      open: async function* () {
        const items = streams[opened] ?? [];
        opened += 1;
        yield* items;
        if (opened >= streams.length) await new Promise(() => undefined);
      },
      apply: (held, given) => held + given,
      retry: { minDelayMs: 1, maxDelayMs: 1, jitter: 0 },
    });
    closing.push(() => reader.close());
    return { reader, opened: () => opened };
  }
  const settled = (
    reader: { getSnapshot(): { phase: string; state: unknown } },
    value: number,
  ) =>
    until(() => {
      const view = reader.getSnapshot();
      return view.phase === 'live' && view.state === value;
    }, `live ${value}`);

  test('a missing change is not passed over: the feed is opened again', async () => {
    const { reader, opened } = reading(
      [state(100, 1), change(2), change(4)],
      [state(200, 4), change(5)],
    );
    await settled(reader, 205);
    expect(opened()).toBe(2);
  });

  test('a change it already has is not applied twice', async () => {
    const { reader, opened } = reading([state(100, 3), change(3), change(4)]);
    await settled(reader, 104);
    expect(opened()).toBe(1);
  });

  test('a change of another life of the service is a gap even with the right number', async () => {
    const { reader } = reading([state(100, 1), change(2, 'b')], [state(7, 2, 'b')]);
    await settled(reader, 7);
  });

  test('the state in the middle of a stream replaces what it holds', async () => {
    const { reader, opened } = reading([
      state(100, 1),
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      { ...state(50, 9), reason: 'behind' },
      change(10),
    ]);
    await settled(reader, 60);
    expect(opened()).toBe(1);
  });

  test('a stream that does not begin with the state is refused and opened again', async () => {
    const { reader } = reading([change(1)], [state(5, 1)]);
    await settled(reader, 5);
  });

  test('ready stops waiting with its signal, and close ends it', async () => {
    const reader = followLiveFeed<number, number>({
      open: () => new Promise(() => undefined),
      apply: (held) => held,
    });
    const signal = AbortSignal.abort(new Error('left'));
    await expect(reader.ready({ signal })).rejects.toThrow('left');
    const waiting = reader.ready();
    reader.close();
    await expect(waiting).rejects.toThrow('closed');
    expect(reader.getSnapshot().phase).toBe('closed');
  });

  test('the view is one object until something changes', async () => {
    const { reader } = reading([state(1, 1)]);
    await settled(reader, 1);
    expect(reader.getSnapshot()).toBe(reader.getSnapshot());
  });
});

describe('the feed', () => {
  test('begins with the state and numbers what follows', async () => {
    let value = 1;
    const feed = createLiveFeed<number, string>({ state: () => value });
    feed.publish('before anyone came');
    const reader = pull(feed);
    expect(await reader.next()).toMatchObject({ kind: 'snapshot', seq: 1, state: 1 });
    const waited = reader.next();
    value = 2;
    feed.publish('two');
    feed.publish('three');
    expect(await waited).toMatchObject({ kind: 'change', seq: 2, change: 'two' });
    expect(await reader.next()).toMatchObject({ seq: 3, change: 'three' });
  });

  test('keeps a bounded queue for a reader that is behind, then owes it the newest state', async () => {
    let value = 0;
    const feed = createLiveFeed<number, number>({
      state: () => value,
      maxQueuedChanges: 3,
    });
    const slow = pull(feed);
    const quick = pull(feed);
    await slow.next();
    await quick.next();
    for (value = 1; value <= 10; value += 1) {
      feed.publish(value);
      expect(await quick.next()).toMatchObject({ change: value });
    }
    value = 10;
    expect(await slow.next()).toMatchObject({
      kind: 'snapshot',
      reason: 'behind',
      seq: 2,
      state: 10,
    });
    feed.publish(11);
    expect(await slow.next()).toMatchObject({ kind: 'change', seq: 3, change: 11 });
  });

  test('a later change takes the place of an unread one with the same key', async () => {
    type Move = { lamp?: string; to: number };
    const feed = createLiveFeed<number, Move>({
      state: () => 0,
      key: ({ lamp }) => lamp,
      maxQueuedChanges: 4,
    });
    const reader = pull(feed);
    await reader.next();
    for (let to = 1; to <= 50; to += 1) feed.publish({ lamp: 'desk', to });
    feed.publish({ to: 0 });
    feed.publish({ to: 0 });
    feed.publish({ lamp: 'hall', to: 7 });
    feed.publish({ lamp: 'desk', to: 51 });
    // Where the last one happened, numbered without a gap; what has no key is all there.
    const given = [];
    for (let item = 0; item < 4; item += 1) given.push(await reader.next());
    expect(given).toMatchObject([
      { kind: 'change', seq: 2, change: { to: 0 } },
      { kind: 'change', seq: 3, change: { to: 0 } },
      { kind: 'change', seq: 4, change: { lamp: 'hall', to: 7 } },
      { kind: 'change', seq: 5, change: { lamp: 'desk', to: 51 } },
    ]);
  });

  test('a reader is given what it may see when the item is handed over', async () => {
    const home = { lamp: 1, guard: 1 };
    type Part = Partial<typeof home>;
    const feed = createLiveFeed<Part, Part>({ state: () => ({ ...home }) });
    const may = { guard: false };
    const guest = feed
      .open({
        state: (state) => (may.guard ? state : { lamp: state.lamp }),
        change: (change) =>
          may.guard || change.guard === undefined ? change : undefined,
      })
      [Symbol.asyncIterator]();
    const owner = pull(feed);
    const next = async () => (await guest.next()).value;
    expect(await next()).toMatchObject({ seq: 1, state: { lamp: 1 } });
    expect((await owner.next())?.kind).toBe('snapshot');

    const waited = next();
    feed.publish({ guard: 2 });
    feed.publish({ lamp: 2 });
    // The hidden change leaves no gap that would make the reader start over.
    expect(await waited).toMatchObject({ kind: 'change', seq: 2, change: { lamp: 2 } });
    expect(await owner.next()).toMatchObject({ change: { guard: 2 } });

    home.guard = 3;
    feed.publish({ guard: 3 });
    may.guard = true;
    feed.refresh();
    expect(await next()).toMatchObject({
      kind: 'snapshot',
      seq: 3,
      reason: 'refreshed',
      state: { lamp: 1, guard: 3 },
    });
  });

  test('a reader that leaves is forgotten, also while it waits', async () => {
    const feed = createLiveFeed<number, number>({ state: () => 0 });
    const reader = pull(feed);
    await reader.next();
    const waited = reader.next();
    expect(feed.readers).toBe(1);
    await reader.leave();
    expect(await waited).toBeUndefined();
    expect(feed.readers).toBe(0);
  });

  test('two feeds are told apart, and a closed one ends its readers', async () => {
    const [one, two] = [0, 0].map((value) =>
      createLiveFeed<number, number>({ state: () => value }),
    );
    if (!one || !two) throw new Error('two feeds');
    const reader = pull(one);
    const first = await reader.next();
    expect(first?.epoch).not.toBe((await pull(two).next())?.epoch);
    const waited = reader.next();
    one.close();
    expect(await waited).toBeUndefined();
    expect(await pull(one).next()).toBeUndefined();
  });
});

test('an app that is closed no longer counts as one that hears the questions to its owner', async () => {
  const owner = defineContract({ prefix: 'owner' }, macosOwnerEndpoints);
  const nothing = { ask: null, phone: null };
  const feed = createLiveFeed<MacosOwnerAskState, MacosOwnerAskState>({
    state: () => nothing,
  });
  closing.push(() => feed.close());
  const path = socketPath();
  const server = createServer({
    unix: path,
    services: [
      implement(owner, {
        asks: () => feed.open(),
        answer: () => ({ ok: true as const }),
      }),
    ],
  });
  closing.push(() => server.shutdown());
  const transport = createUnixClientTransport({ socketPath: path });
  closing.push(() => transport.close());
  const app = createClient(owner, { baseUrl: 'http://service', fetch: transport.fetch });
  for await (const item of await app.asks()) {
    expect(item).toMatchObject({ kind: 'snapshot', state: nothing });
    expect(feed.readers).toBe(1);
    break;
  }
  await until(() => feed.readers === 0, 'the app to be gone');
});
