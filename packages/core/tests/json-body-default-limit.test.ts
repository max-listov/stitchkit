/**
 * A JSON body is bounded even when nothing configures a limit: an anonymous
 * client must not be able to make the server buffer a body of any size.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { createHandler, implement } from '../src/entrypoints/server';

const MiB = 1024 * 1024;

const contract = defineContract(
  { prefix: '/x' },
  {
    echo: {
      method: 'POST',
      path: '/echo',
      desc: 'Report the length of the posted string',
      input: z.object({ a: z.string() }),
      output: z.object({ n: z.number() }),
    },
  },
);

function serviceCounting(calls: { count: number }) {
  return implement(contract, {
    echo: ({ input }) => {
      calls.count += 1;
      return { n: input.a.length };
    },
  });
}

function jsonOf(length: number): string {
  return JSON.stringify({ a: 'x'.repeat(length) });
}

function post(body: BodyInit): Request {
  return new Request('http://h/x/echo', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
  });
}

/** A body streamed in 64 KiB chunks, counting how many the server pulled. */
function streamedBody(totalBytes: number): {
  body: ReadableStream<Uint8Array>;
  pulled: () => number;
} {
  const chunk = new Uint8Array(64 * 1024).fill(0x78);
  let sent = 0;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === 0) {
        controller.enqueue(new TextEncoder().encode('{"a":"'));
      }
      if (sent >= totalBytes) {
        controller.enqueue(new TextEncoder().encode('"}'));
        controller.close();
        return;
      }
      pulls += 1;
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return { body, pulled: () => pulls };
}

describe('the default JSON body ceiling', () => {
  test('a body past 1 MiB without any configured limit is refused before the handler runs', async () => {
    const calls = { count: 0 };
    const handler = createHandler({ services: [serviceCounting(calls)] });
    const res = await handler(post(jsonOf(MiB)));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: 'BAD_REQUEST', message: `JSON body exceeds the ${MiB}-byte limit` },
    });
    expect(calls.count).toBe(0);
  });

  test('a 50 MiB stream is cut at the ceiling, not buffered', async () => {
    const calls = { count: 0 };
    const handler = createHandler({ services: [serviceCounting(calls)] });
    const streamed = streamedBody(50 * MiB);
    const res = await handler(
      new Request('http://h/x/echo', {
        method: 'POST',
        body: streamed.body,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(res.status).toBe(400);
    expect(calls.count).toBe(0);
    // 1 MiB is 16 chunks of 64 KiB; the read stops at the one that crosses it
    // (plus what the stream queued ahead), never anywhere near 800 chunks.
    expect(streamed.pulled()).toBeLessThan(24);
  });

  test('a small body passes with the default', async () => {
    const calls = { count: 0 };
    const handler = createHandler({ services: [serviceCounting(calls)] });
    const res = await handler(post(jsonOf(10)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ n: 10 });
    expect(calls.count).toBe(1);
  });

  test('an explicit handler maxJsonBodyBytes raises the ceiling', async () => {
    const calls = { count: 0 };
    const handler = createHandler({
      services: [serviceCounting(calls)],
      maxJsonBodyBytes: 4 * MiB,
    });
    const res = await handler(post(jsonOf(2 * MiB)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ n: 2 * MiB });
  });
});
