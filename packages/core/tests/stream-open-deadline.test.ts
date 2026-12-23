import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { DEADLINE_BUDGET_HEADER, defineContract } from '../src/entrypoints/contract';
import { ApiError, createClient, createHttpClient } from '../src/entrypoints/http';
import {
  AppError,
  createHandler,
  createServer,
  implement,
} from '../src/entrypoints/server';

const EventSchema = z.object({
  step: z.string(),
});

const EnvelopeFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('data'), data: EventSchema }),
  z.object({ type: z.literal('end') }),
  z.object({
    type: z.literal('error'),
    error: z.object({ code: z.string(), message: z.string() }),
  }),
]);

type EnvelopeFrame = z.infer<typeof EnvelopeFrameSchema>;

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

async function readNdjsonFrames(response: Response): Promise<EnvelopeFrame[]> {
  if (!response.body) throw new Error('Expected streaming response body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const out: EnvelopeFrame[] = [];
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      for (
        let newline = buffer.indexOf('\n');
        newline >= 0;
        newline = buffer.indexOf('\n')
      ) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) {
          out.push(EnvelopeFrameSchema.parse(JSON.parse(line)));
        }
      }
    }
    const tail = buffer.trim();
    if (tail.length > 0) {
      out.push(EnvelopeFrameSchema.parse(JSON.parse(tail)));
    }
  } finally {
    reader.releaseLock();
  }
  return out;
}

const streamDeadlineContract = defineContract(
  { prefix: 'stream-deadline' },
  {
    followWithLifetime: {
      method: 'POST',
      path: '/follow-lifetime',
      desc: 'Stream with short open timeout and longer stream lifetime',
      timeout: 50,
      stream: { item: EventSchema, lifetimeMs: 300, heartbeatMs: 1_000 },
    },
    followUnbounded: {
      method: 'POST',
      path: '/follow-unbounded',
      desc: 'Stream with short open timeout and no stream lifetime',
      timeout: 50,
      stream: { item: EventSchema, heartbeatMs: 1_000 },
    },
    followLongLifetime: {
      method: 'POST',
      path: '/follow-long',
      desc: 'Stream with short open timeout and long stream lifetime for client cancel check',
      timeout: 50,
      stream: { item: EventSchema, lifetimeMs: 5_000, heartbeatMs: 1_000 },
    },
    rawStream: {
      method: 'GET',
      path: '/raw-stream',
      desc: 'Raw streaming response with short open timeout',
      timeout: 50,
      rawResponse: true,
    },
  },
);

function emptyRawResponse(): Response {
  return new Response(null, { status: 204 });
}

async function* emptyEvents(): AsyncGenerator<z.infer<typeof EventSchema>> {
  yield* [];
}

describe('streaming endpoint open timeout vs stream.lifetimeMs', () => {
  test('does not abort ctx.signal at endpoint.timeout after response open and finishes on stream.lifetimeMs', async () => {
    let remainingDuringOpen: number | undefined;
    let remainingAfterOpen: number | undefined;
    let abortedAfterOpenTimeout: boolean | undefined;
    let cleanedUp = 0;

    const handler = createHandler({
      services: [
        implement(streamDeadlineContract, {
          followWithLifetime: async (ctx) => {
            remainingDuringOpen = ctx.remainingTimeoutMs?.();
            return (async function* () {
              try {
                remainingAfterOpen = ctx.remainingTimeoutMs?.();
                await Bun.sleep(120);
                abortedAfterOpenTimeout = ctx.signal.aborted;
                yield { step: 'delivered-past-open-timeout' };
                await waitForAbort(ctx.signal);
              } finally {
                cleanedUp += 1;
              }
            })();
          },
          followUnbounded: emptyEvents,
          followLongLifetime: emptyEvents,
          rawStream: emptyRawResponse,
        }),
      ],
    });

    const started = performance.now();
    const response = await handler(
      new Request('http://local/stream-deadline/follow-lifetime', {
        method: 'POST',
        headers: { [DEADLINE_BUDGET_HEADER]: '50' },
      }),
    );
    expect(response.status).toBe(200);

    const frames = await readNdjsonFrames(response);
    const elapsedMs = performance.now() - started;

    expect(remainingDuringOpen).toBeDefined();
    expect(remainingDuringOpen ?? 0).toBeLessThanOrEqual(50);
    expect(remainingAfterOpen).toBeDefined();
    expect(remainingAfterOpen ?? 0).toBeGreaterThan(50);
    expect(remainingAfterOpen ?? 0).toBeLessThanOrEqual(300);
    expect(abortedAfterOpenTimeout).toBe(false);
    expect(frames).toEqual([
      { type: 'data', data: { step: 'delivered-past-open-timeout' } },
      {
        type: 'error',
        error: {
          code: 'STREAM_LIFETIME_EXCEEDED',
          message: expect.any(String),
        },
      },
    ]);
    expect(elapsedMs).toBeGreaterThanOrEqual(250);
    expect(cleanedUp).toBe(1);
  });

  test('disarms endpoint.timeout and inbound deadline header after open even without stream.lifetimeMs', async () => {
    let remainingAfterOpen: number | undefined = -1;
    let abortedAfterTimeout: boolean | undefined;

    const handler = createHandler({
      services: [
        implement(streamDeadlineContract, {
          followWithLifetime: emptyEvents,
          followUnbounded: async (ctx) => {
            return (async function* () {
              remainingAfterOpen = ctx.remainingTimeoutMs?.();
              await Bun.sleep(110);
              abortedAfterTimeout = ctx.signal.aborted;
              yield { step: 'still-alive-without-lifetime' };
            })();
          },
          followLongLifetime: emptyEvents,
          rawStream: emptyRawResponse,
        }),
      ],
    });

    const response = await handler(
      new Request('http://local/stream-deadline/follow-unbounded', {
        method: 'POST',
        headers: { [DEADLINE_BUDGET_HEADER]: '40' },
      }),
    );
    expect(response.status).toBe(200);
    const frames = await readNdjsonFrames(response);

    expect(remainingAfterOpen).toBeUndefined();
    expect(abortedAfterTimeout).toBe(false);
    expect(frames).toEqual([
      { type: 'data', data: { step: 'still-alive-without-lifetime' } },
      { type: 'end' },
    ]);
  });

  test('still aborts a hanging open phase before AsyncIterable return and refuses late or pre-expired opens', async () => {
    let cooperativeReasonName: string | undefined;
    let cooperativeReleases = 0;
    let lateIteratorClosed = false;
    let preExpiredCalls = 0;

    const handler = createHandler({
      services: [
        implement(streamDeadlineContract, {
          followWithLifetime: async (ctx) => {
            preExpiredCalls += 1;
            try {
              await waitForAbort(ctx.signal);
              cooperativeReasonName =
                ctx.signal.reason instanceof Error ? ctx.signal.reason.name : undefined;
              throw new AppError('REQUEST_TIMEOUT', {
                status: 504,
                message: 'Stream open timed out',
              });
            } finally {
              cooperativeReleases += 1;
            }
          },
          followUnbounded: async () => {
            // Non-cooperative open: ignores ctx.signal and returns an iterable after the 50ms open timeout.
            await Bun.sleep(100);
            return {
              [Symbol.asyncIterator]() {
                return {
                  next: () =>
                    Promise.resolve({ done: false as const, value: { step: 'late' } }),
                  return: () => {
                    lateIteratorClosed = true;
                    return Promise.resolve({ done: true as const, value: undefined });
                  },
                };
              },
            };
          },
          followLongLifetime: emptyEvents,
          rawStream: emptyRawResponse,
        }),
      ],
    });

    // 1. Cooperative open hangs → ctx.signal aborts at timeout (~50ms) and cleanup runs once.
    const cooperativeRes = await handler(
      new Request('http://local/stream-deadline/follow-lifetime', { method: 'POST' }),
    );
    expect(cooperativeRes.status).toBe(504);
    expect(cooperativeReasonName).toBe('TimeoutError');
    expect(cooperativeReleases).toBe(1);

    // 2. Non-cooperative open returns an iterable after open timeout → 408 REQUEST_TIMEOUT + iterator closed.
    const lateRes = await handler(
      new Request('http://local/stream-deadline/follow-unbounded', { method: 'POST' }),
    );
    expect(lateRes.status).toBe(408);
    expect(await lateRes.json()).toMatchObject({ error: { code: 'REQUEST_TIMEOUT' } });
    expect(lateIteratorClosed).toBe(true);

    // 3. Pre-expired '0' deadline header still fails fast with 408 before handler runs.
    const callsBefore = preExpiredCalls;
    const expiredRes = await handler(
      new Request('http://local/stream-deadline/follow-lifetime', {
        method: 'POST',
        headers: { [DEADLINE_BUDGET_HEADER]: '0' },
      }),
    );
    expect(expiredRes.status).toBe(408);
    expect(preExpiredCalls).toBe(callsBefore);
  });

  test('client disconnect (req.signal) still aborts ctx.signal and releases resources after open timeout passes', async () => {
    const cleanedUp = Promise.withResolvers<void>();
    let cleanupCount = 0;
    let abortedBeforeCancel: boolean | undefined;

    const server = createServer({
      port: 0,
      logging: false,
      services: [
        implement(streamDeadlineContract, {
          followWithLifetime: emptyEvents,
          followUnbounded: emptyEvents,
          followLongLifetime: async (ctx) => {
            return (async function* () {
              try {
                await Bun.sleep(100);
                abortedBeforeCancel = ctx.signal.aborted;
                yield { step: 'ready-past-open-timeout' };
                await waitForAbort(ctx.signal);
              } finally {
                cleanupCount += 1;
                cleanedUp.resolve();
              }
            })();
          },
          rawStream: emptyRawResponse,
        }),
      ],
    });

    const clientAbort = new AbortController();
    try {
      const response = await fetch(`${server.url}/stream-deadline/follow-long`, {
        method: 'POST',
        signal: clientAbort.signal,
      });
      expect(response.status).toBe(200);
      if (!response.body) throw new Error('Expected response body');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let seenReady = false;
      while (!seenReady) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (decoder.decode(chunk.value).includes('ready-past-open-timeout')) {
          seenReady = true;
        }
      }
      expect(seenReady).toBe(true);
      expect(abortedBeforeCancel).toBe(false);

      const cancelAt = performance.now();
      clientAbort.abort();
      await cleanedUp.promise;
      expect(performance.now() - cancelAt).toBeLessThan(1_000);
      expect(cleanupCount).toBe(1);
      await reader.cancel().catch(() => undefined);
    } finally {
      const shutdown = await server.shutdown({ gracePeriodMs: 500 });
      expect(shutdown.outcome).toBe('clean');
      expect(server.status.pendingRequests).toBe(0);
    }
  });

  test('createClient streaming call with endpoint.timeout propagates open deadline without cutting the open stream short', async () => {
    const server = createServer({
      port: 0,
      logging: false,
      services: [
        implement(streamDeadlineContract, {
          followWithLifetime: async (ctx) => {
            return (async function* () {
              await Bun.sleep(110);
              yield { step: 'client-received-past-timeout' };
              await waitForAbort(ctx.signal);
            })();
          },
          followUnbounded: emptyEvents,
          followLongLifetime: emptyEvents,
          rawStream: emptyRawResponse,
        }),
      ],
    });

    try {
      const client = createClient(streamDeadlineContract, { baseUrl: server.url });
      const stream = await client.followWithLifetime();
      const received: string[] = [];
      let failure: unknown;
      try {
        for await (const item of stream) {
          received.push(item.step);
        }
      } catch (error) {
        failure = error;
      }
      expect(received).toEqual(['client-received-past-timeout']);
      expect(ApiError.is(failure) ? failure.code : undefined).toBe(
        'STREAM_LIFETIME_EXCEEDED',
      );
    } finally {
      const shutdown = await server.shutdown({ gracePeriodMs: 500 });
      expect(shutdown.outcome).toBe('clean');
    }
  });

  test('createClient over createHttpClient (Ky) streaming call with endpoint.timeout survives past open timeout and ends on stream.lifetimeMs', async () => {
    const server = createServer({
      port: 0,
      logging: false,
      services: [
        implement(streamDeadlineContract, {
          followWithLifetime: async (ctx) => {
            return (async function* () {
              await Bun.sleep(110);
              yield { step: 'ky-received-past-timeout' };
              await waitForAbort(ctx.signal);
            })();
          },
          followUnbounded: emptyEvents,
          followLongLifetime: emptyEvents,
          rawStream: emptyRawResponse,
        }),
      ],
    });

    try {
      const http = createHttpClient({ baseUrl: server.url });
      const client = createClient(streamDeadlineContract, http);
      const stream = await client.followWithLifetime();
      const received: string[] = [];
      let failure: unknown;
      try {
        for await (const item of stream) {
          received.push(item.step);
        }
      } catch (error) {
        failure = error;
      }
      expect(received).toEqual(['ky-received-past-timeout']);
      expect(ApiError.is(failure) ? failure.code : undefined).toBe(
        'STREAM_LIFETIME_EXCEEDED',
      );
    } finally {
      const shutdown = await server.shutdown({ gracePeriodMs: 500 });
      expect(shutdown.outcome).toBe('clean');
    }
  });

  test('rawResponse streaming body with endpoint.timeout disarms open timeout and still receives client disconnect on ctx.signal', async () => {
    const cleanedUp = Promise.withResolvers<void>();
    let cleanupCount = 0;
    let abortedAfterOpenTimeout: boolean | undefined;
    let remainingAfterOpen: number | undefined = -1;

    const server = createServer({
      port: 0,
      logging: false,
      services: [
        implement(streamDeadlineContract, {
          followWithLifetime: emptyEvents,
          followUnbounded: emptyEvents,
          followLongLifetime: emptyEvents,
          rawStream: (ctx) => {
            const encoder = new TextEncoder();
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                const signal = ctx.signal;
                if (!signal) {
                  controller.error(
                    new Error('Expected ctx.signal on rawResponse endpoint'),
                  );
                  return;
                }
                const finish = (): void => {
                  if (cleanupCount > 0) return;
                  cleanupCount += 1;
                  cleanedUp.resolve();
                  try {
                    controller.close();
                  } catch {
                    // Already closed.
                  }
                };
                signal.addEventListener('abort', finish, { once: true });
                void (async () => {
                  await Bun.sleep(100);
                  abortedAfterOpenTimeout = signal.aborted;
                  remainingAfterOpen = ctx.remainingTimeoutMs?.();
                  if (signal.aborted) return;
                  controller.enqueue(encoder.encode('raw-past-open-timeout\n'));
                })();
              },
            });
            return new Response(body, {
              headers: { 'content-type': 'text/plain; charset=utf-8' },
            });
          },
        }),
      ],
    });

    const clientAbort = new AbortController();
    try {
      const response = await fetch(`${server.url}/stream-deadline/raw-stream`, {
        signal: clientAbort.signal,
      });
      expect(response.status).toBe(200);
      if (!response.body) throw new Error('Expected raw streaming response body');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let seenReady = false;
      while (!seenReady) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (decoder.decode(chunk.value).includes('raw-past-open-timeout')) {
          seenReady = true;
        }
      }
      expect(seenReady).toBe(true);
      expect(abortedAfterOpenTimeout).toBe(false);
      expect(remainingAfterOpen).toBeUndefined();

      const cancelAt = performance.now();
      clientAbort.abort();
      await cleanedUp.promise;
      expect(performance.now() - cancelAt).toBeLessThan(1_000);
      expect(cleanupCount).toBe(1);
      await reader.cancel().catch(() => undefined);
    } finally {
      const shutdown = await server.shutdown({ gracePeriodMs: 500 });
      expect(shutdown.outcome).toBe('clean');
    }
  });
});
