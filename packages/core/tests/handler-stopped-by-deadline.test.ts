/** A handler that stops because its time is up says so by throwing the reason of its signal. */
import { expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { AppError, createHandler, implement } from '../src/entrypoints/server';

const contract = defineContract(
  { prefix: 'late' },
  {
    call: {
      method: 'POST',
      path: '/call',
      desc: 'A call that takes too long',
      input: z.object({ ends: z.enum(['stops', 'fails', 'answers']) }),
      output: z.object({ done: z.boolean() }),
      timeout: 30,
    },
  },
);
const failures: unknown[] = [];
const over = (signal: AbortSignal | undefined) =>
  new Promise<AbortSignal>((resolve) => {
    signal?.addEventListener('abort', () => resolve(signal), { once: true });
  });
const handler = createHandler({
  hooks: {
    onError: (_context, error) => {
      failures.push(error);
    },
  },
  services: [
    implement(contract, {
      call: async ({ input, signal }) => {
        const ended = await over(signal);
        if (input.ends === 'stops') ended.throwIfAborted();
        if (input.ends === 'fails') throw new Error('the disk is full');
        return { done: true };
      },
    }),
  ],
});
const call = (ends: string, signal?: AbortSignal) =>
  handler(
    new Request('http://local/late/call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ends }),
      ...(signal && { signal }),
    }),
  );

test('a handler that stops at its deadline answers 408, and the hook gets the cause', async () => {
  const response = await call('stops');
  expect(response.status).toBe(408);
  expect(await response.json()).toMatchObject({ error: { code: 'REQUEST_TIMEOUT' } });
  const [failure] = failures.splice(0);
  expect(failure).toBeInstanceOf(AppError);
  expect(failure).toMatchObject({ cause: { name: 'TimeoutError' } });
});

test('what else a late handler does stays what it is', async () => {
  // Its own failure is not the deadline, and an answer it has is an answer.
  expect((await call('fails')).status).toBe(500);
  const response = await call('answers');
  expect([response.status, await response.json()]).toEqual([200, { done: true }]);
});

test('a caller that left is no deadline', async () => {
  const caller = new AbortController();
  const response = call('stops', caller.signal);
  caller.abort();
  expect((await response).status).not.toBe(408);
});
