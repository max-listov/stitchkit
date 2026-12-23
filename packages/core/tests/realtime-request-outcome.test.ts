import { describe, expect, spyOn, test } from 'bun:test';
import { io } from 'socket.io-client';
import { z } from 'zod';
import {
  boundedStep,
  NEXT_STEP,
  type RequestRecord,
  StepStopped,
  settleRequest,
} from '../examples/realtime/request-outcome';
import { silent, until } from '../examples/realtime/room-stage';
import { createRealtimeClient } from '../src/browser/socket-io';
import {
  bindRealtimeServer,
  createServer,
  createSocketIOServer,
} from '../src/entrypoints/server';
import { defineRealtimeContract, type RealtimeRequestPhaseEvent } from '../src/realtime';

const Old = z.strictObject({ x: z.number() });
const contractOf = <Item extends z.ZodType>(item: Item) =>
  defineRealtimeContract({
    serverToClient: {},
    clientToServer: {
      join: {
        args: z.tuple([z.string()]),
        ack: z.union([
          z.strictObject({ ok: z.literal(true), items: z.array(item) }),
          z.strictObject({ ok: z.literal(false), reason: z.string() }),
        ]),
      },
    },
  });
const current = contractOf(Old.extend({ angle: z.number().optional() }));
const previous = contractOf(Old);

/** Present in an argument, a reply and the address, so a journal that kept any of them shows it. */
const MARKER = 'marker-7f3a';
const filled = { ok: true as const, items: [{ x: 1, angle: 0 }] };

async function withServer(run: (url: string) => Promise<void>): Promise<void> {
  const socket = await createSocketIOServer({});
  bindRealtimeServer(current, socket).onConnection(({ raw, events }) => {
    let held: (() => void) | undefined;
    events.on('join', (name, reply) => {
      const test = name.split(' ')[0];
      if (test === 'empty') return reply({ ok: true, items: [] });
      if (test === 'filled') return reply(filled);
      if (test === 'denied') return reply({ ok: false, reason: `${MARKER} expired` });
      if (test === 'first') {
        held = () => reply(filled);
      } else if (test === 'second') {
        reply({ ok: false, reason: 'expired' });
        held?.();
      } else if (test === 'cut') {
        raw.conn.close();
        reply(filled);
      } else if (test === 'late') setTimeout(() => reply(filled), 120);
    });
  });
  const server = createServer({ port: 0, hostname: '127.0.0.1', groups: [], socket });
  try {
    await run(String(server.url));
  } finally {
    await server.shutdown();
  }
}

async function connect(contract: typeof current | typeof previous, url: string) {
  const client = createRealtimeClient(contract, {
    url: `${url}?key=${MARKER}`,
    peers: { client: () => Promise.resolve({ io }) },
    reconnectionDelay: 20,
    logger: silent,
  });
  client.connect();
  await until(() => client.connected, 'the client to connect');
  const records: RequestRecord[] = [];
  const phases: RealtimeRequestPhaseEvent[] = [];
  const join = (name: string, timeoutMs = 1_000) =>
    settleRequest(
      'join',
      (onPhase) =>
        client.request('join', `${name} ${MARKER}`, {
          timeoutMs,
          onPhase: (phase) => {
            phases.push(phase);
            onPhase(phase);
          },
        }),
      (record) => records.push(record),
    );
  return { client, join, records, phases };
}

describe('why an acknowledged request stopped', () => {
  test('four different outcomes end in one phase, and only silence has its own', async () => {
    await withServer(async (url) => {
      const old = await connect(previous, url);
      const now = await connect(current, url);
      const outcomes = [
        await old.join('empty'),
        await old.join('filled'),
        await now.join('filled'),
        await now.join('denied'),
        await now.join('silent', 60),
      ];
      const records = [...old.records, ...now.records];
      expect(outcomes.map(({ category }) => category)).toEqual([
        'accepted',
        'incompatible',
        'accepted',
        'refused',
        'timeout',
      ]);
      expect(records.map(({ phase }) => phase)).toEqual([
        'settled',
        'settled',
        'settled',
        'settled',
        'timeout',
      ]);
      expect(outcomes.map(({ category }) => NEXT_STEP[category])).toEqual([
        'continue',
        'update-client',
        'continue',
        'show-reason',
        'retry',
      ]);
      // The negative control first: the marker did travel, so its absence below means something.
      expect(JSON.stringify(outcomes)).toContain(MARKER);
      expect(JSON.stringify(records)).not.toContain(MARKER);
      for (const record of records) {
        expect(Object.keys(record).sort()).toEqual([
          'category',
          'durationMs',
          'event',
          'phase',
          'requestId',
        ]);
      }
      old.client.disconnect();
      now.client.disconnect();
    });
  });

  test('two requests of one event answered in reverse keep their own identity', async () => {
    await withServer(async (url) => {
      const { client, join, records } = await connect(previous, url);
      const [first, second] = await Promise.all([join('first'), join('second')]);
      expect([first.category, second.category]).toEqual(['incompatible', 'refused']);
      expect(records.map(({ category }) => category)).toEqual([
        'refused',
        'incompatible',
      ]);
      expect(new Set(records.map(({ requestId }) => requestId)).size).toBe(2);
      client.disconnect();
    });
  });

  test('a lost connection ends a request once, and a late reply changes nothing', async () => {
    await withServer(async (url) => {
      const { client, join, records, phases } = await connect(current, url);
      expect((await join('cut')).category).toBe('disconnected');
      await until(() => client.connected, 'the client to return');
      expect((await join('late', 40)).category).toBe('timeout');
      const settled = phases.length;
      await Bun.sleep(150);
      expect(phases).toHaveLength(settled);
      expect(records.map(({ phase }) => phase)).toEqual(['disconnected', 'timeout']);
      expect((await join('filled')).category).toBe('accepted');
      client.disconnect();
    });
  });

  test('an error that is not about the request is not an outcome', async () => {
    const broken = settleRequest('join', () => Promise.reject(new TypeError('a bug')));
    expect(broken).rejects.toThrow('a bug');
  });
});

describe('a bounded step', () => {
  const limit = (timeoutMs: number, signal = new AbortController().signal) => ({
    timeoutMs,
    signal,
  });

  test('names the step and the reason for each way a wait ends', async () => {
    const never = () => new Promise<void>(() => undefined);
    const cancel = new AbortController();
    const cancelled = boundedStep('assets', limit(5_000, cancel.signal), never);
    cancel.abort();
    const results = await Promise.allSettled([
      boundedStep('socket', limit(5), never),
      cancelled,
      boundedStep('first-frame', limit(5_000), () => Promise.reject(new Error('secret'))),
      boundedStep('assets', limit(5_000), async () => 'done'),
    ]);
    expect(
      results.map((result) =>
        result.status === 'fulfilled'
          ? result.value
          : result.reason instanceof StepStopped && result.reason.message,
      ),
    ).toEqual(['socket: timeout', 'assets: cancelled', 'first-frame: failed', 'done']);
  });

  test('tells the work to stop when the limit passes', async () => {
    let told = false;
    const work = (signal: AbortSignal) =>
      new Promise<void>(() => signal.addEventListener('abort', () => (told = true)));
    await boundedStep('assets', limit(5), work).catch(() => undefined);
    expect(told).toBeTrue();
  });

  test('leaves no timer behind, whichever way it ends', async () => {
    const started = spyOn(globalThis, 'setTimeout');
    const cleared = spyOn(globalThis, 'clearTimeout');
    try {
      const gone = AbortSignal.abort();
      await Promise.allSettled([
        boundedStep('assets', limit(60_000), async () => 'done'),
        boundedStep('assets', limit(60_000), () => Promise.reject(new Error('x'))),
        boundedStep('assets', limit(60_000, gone), () => new Promise(() => undefined)),
      ]);
      const timers = started.mock.results.map((result) => result.value);
      expect(timers).toHaveLength(3);
      for (const timer of timers) expect(cleared).toHaveBeenCalledWith(timer);
    } finally {
      started.mockRestore();
      cleared.mockRestore();
    }
  });
});
