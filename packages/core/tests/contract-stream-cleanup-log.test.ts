import { expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { AppError, createHandler, implement } from '../src/entrypoints/server';
import { createHttpStreamTracker } from '../src/server/http-stream-lifetime';

const contract = defineContract(
  { prefix: 'camera' },
  {
    watch: {
      method: 'GET',
      path: '/',
      desc: 'Watch a camera',
      stream: { item: z.object({ ready: z.boolean() }) },
    },
  },
);

/** What the log says of a stream that its client closes as soon as it has read `until`. */
async function logOf(
  source: (signal: AbortSignal | undefined) => AsyncIterable<{ ready: boolean }>,
  until: string,
  leave: { when?: Promise<void>; byShutdown?: boolean } = {},
): Promise<string[]> {
  const errors = spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const handler = createHandler({
      services: [implement(contract, { watch: ({ signal }) => source(signal) })],
      logging: false,
    });
    const tracker = createHttpStreamTracker();
    const settled = Promise.withResolvers<void>();
    const request = new Request('http://home/camera');
    const handled = tracker.bind(request, () => settled.resolve());
    const response = await handler(request);
    handled();
    const reader = response.body?.getReader();
    let text = '';
    while (!text.includes(until)) {
      const next = await reader?.read();
      expect(next?.done).toBe(false);
      text += new TextDecoder().decode(next?.value);
    }
    // No turn of the event loop may pass here unasked: the stream would end before its client leaves.
    if (leave.when) await leave.when;
    if (leave.byShutdown) {
      tracker.cancel();
      await tracker.drain();
    } else await reader?.cancel();
    await settled.promise;
    expect(tracker.pendingRequests).toBe(0);
    return errors.mock.calls.map((call) => Bun.inspect(call));
  } finally {
    errors.mockRestore();
  }
}
const revoked = () =>
  new AppError('ACCESS_REVOKED', { message: 'No longer', status: 403 });
const untilAborted = (signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) =>
    signal?.addEventListener('abort', () => resolve(), { once: true }),
  );

test('a refusal the client has read is no cleanup failure, however soon it leaves', async () => {
  const log = await logOf(async function* () {
    yield { ready: true };
    throw revoked();
  }, 'ACCESS_REVOKED');
  expect(log).toEqual([]);
});

test('a shutdown that meets such a stream is clean', async () => {
  const log = await logOf(
    async function* () {
      yield { ready: true };
      throw revoked();
    },
    'ACCESS_REVOKED',
    { byShutdown: true },
  );
  expect(log).toEqual([]);
});

test('a source that cannot close after a refusal is still reported, and only for that', async () => {
  const log = await logOf(
    () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(revoked()),
        return: () => Promise.reject(new Error('the camera stays open')),
      }),
    }),
    'ACCESS_REVOKED',
  );
  expect(log).toHaveLength(1);
  expect(log[0]).toContain('HTTP stream cleanup failed');
  expect(log[0]).toContain('the camera stays open');
  expect(log[0]).not.toContain('ACCESS_REVOKED');
});

test('a source that throws from its finally is still reported', async () => {
  const log = await logOf(async function* (signal) {
    try {
      yield { ready: true };
      await untilAborted(signal);
    } finally {
      // biome-ignore lint/correctness/noUnsafeFinally: the broken cleanup is what is tested.
      throw new Error('the camera stays open');
    }
  }, 'ready');
  expect(log).toHaveLength(1);
  expect(log[0]).toContain('the camera stays open');
});

test('a source that fails after the client has left is still reported', async () => {
  const waiting = Promise.withResolvers<void>();
  const log = await logOf(
    async function* (signal) {
      yield { ready: true };
      waiting.resolve();
      await untilAborted(signal);
      throw revoked();
    },
    'ready',
    { when: waiting.promise },
  );
  expect(log).toHaveLength(1);
  expect(log[0]).toContain('ACCESS_REVOKED');
});
