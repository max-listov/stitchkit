import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import {
  type BunServerHandle,
  createServer,
  defineRequestIngress,
  implement,
  inheritRequestLifecycle,
  ndjsonRoute,
  type StreamingSourceContext,
} from '../src/entrypoints/server';

const handles: BunServerHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop();
    if (handle) {
      await handle
        .shutdown({ gracePeriodMs: 100, forceTimeoutMs: 500 })
        .catch(() => undefined);
    }
  }
});

function silentSource(): {
  readonly source: (
    request: Request,
    context: StreamingSourceContext,
  ) => AsyncGenerator<unknown>;
  readonly cancelled: Promise<void>;
} {
  const cancelled = Promise.withResolvers<void>();
  async function* generate(
    _request: Request,
    context: StreamingSourceContext,
  ): AsyncGenerator<unknown> {
    await new Promise<void>((resolve) => {
      if (context.signal.aborted) {
        resolve();
        return;
      }
      context.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    cancelled.resolve();
  }
  return { source: generate, cancelled: cancelled.promise };
}

describe('inheritRequestLifecycle', () => {
  test('quiet stream over a synthetic Request survives idleTimeout: 1 and shuts down cleanly when inherited, while failing both without inheritance', async () => {
    // 1. Red control — idleTimeout: without inheritRequestLifecycle, Bun closes the quiet
    //    stream at idleTimeout: 1 because server.timeout(forwarded, 0) misses the outer request.
    const redIdle = createServer({
      port: 0,
      bun: { idleTimeout: 1 },
      rawRoutes: [
        ndjsonRoute({
          path: '/events',
          heartbeatMs: 60_000,
          source: silentSource().source,
        }),
      ],
      wrapFetch: (next) => (request, server) =>
        next(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
          }),
          server,
        ),
    });
    handles.push(redIdle);

    const redController = new AbortController();
    const redResponse = await fetch(`${redIdle.url}/events`, {
      signal: redController.signal,
    });
    const redReader = redResponse.body?.getReader();
    expect(redReader).toBeDefined();
    if (!redReader) return;
    const redOpening = await redReader.read();
    expect(redOpening.done).toBe(false);

    // Bun's uWebSockets idleTimeout sweeps on a 4-second tick, so wait past one full sweep.
    const redOutcome = await Promise.race([
      redReader.read().then(
        (chunk) => (chunk.done ? 'closed' : 'unexpected-frame'),
        () => 'closed',
      ),
      Bun.sleep(5_500).then(() => 'still-open'),
    ]);
    redController.abort();
    expect(redOutcome).toBe('closed');

    // 2. Red control — graceful shutdown: without inheritRequestLifecycle, ownHttpStream misses
    //    the outer request, so server.shutdown() cannot cancel the stream and is forced.
    const redShutdown = createServer({
      port: 0,
      bun: { idleTimeout: 30 },
      rawRoutes: [
        ndjsonRoute({
          path: '/events',
          heartbeatMs: 60_000,
          source: silentSource().source,
        }),
      ],
      wrapFetch: (next) => (request, server) =>
        next(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
          }),
          server,
        ),
    });
    handles.push(redShutdown);

    const redShutdownAbort = new AbortController();
    const redShutdownRes = await fetch(`${redShutdown.url}/events`, {
      signal: redShutdownAbort.signal,
    });
    const redShutdownReader = redShutdownRes.body?.getReader();
    expect(redShutdownReader).toBeDefined();
    if (!redShutdownReader) return;
    expect((await redShutdownReader.read()).done).toBe(false);

    const forcedResult = await redShutdown.shutdown({
      gracePeriodMs: 120,
      forceTimeoutMs: 500,
    });
    redShutdownAbort.abort();
    expect(forcedResult.outcome).toBe('forced');
    expect(forcedResult.reason).toBe('deadline');

    // 3. Green control — with inheritRequestLifecycle, the quiet stream survives > 2s under
    //    idleTimeout: 1 AND server.shutdown() cancels and drains it cleanly.
    const greenStream = silentSource();
    const greenServer = createServer({
      port: 0,
      bun: { idleTimeout: 1 },
      rawRoutes: [
        ndjsonRoute({
          path: '/events',
          heartbeatMs: 60_000,
          source: greenStream.source,
        }),
      ],
      wrapFetch: (next) => (request, server) => {
        const forwarded = new Request(request.url, {
          method: request.method,
          headers: request.headers,
        });
        inheritRequestLifecycle(request, forwarded);
        return next(forwarded, server);
      },
    });
    handles.push(greenServer);

    const greenAbort = new AbortController();
    const greenResponse = await fetch(`${greenServer.url}/events`, {
      signal: greenAbort.signal,
    });
    const greenReader = greenResponse.body?.getReader();
    expect(greenReader).toBeDefined();
    if (!greenReader) return;
    expect((await greenReader.read()).done).toBe(false);

    const greenIdleOutcome = await Promise.race([
      greenReader.read().then(
        (chunk) => (chunk.done ? 'closed' : 'unexpected-frame'),
        () => 'closed',
      ),
      Bun.sleep(5_200).then(() => 'still-open'),
    ]);
    expect(greenIdleOutcome).toBe('still-open');

    const cleanResult = await greenServer.shutdown({
      gracePeriodMs: 2_000,
      forceTimeoutMs: 1_000,
    });
    await greenStream.cancelled;
    greenAbort.abort();
    expect(cleanResult.outcome).toBe('clean');
  }, 15_000);

  test('supports multi-hop forwarding chains, contract streams, cycle safety, and keeps RequestIngress isolated', async () => {
    const trustedTag = defineRequestIngress<string>('test-trusted-tag');
    let observedIngress: string | undefined = 'sentinel';
    const streamCancelled = Promise.withResolvers<void>();

    const contract = defineContract(
      { prefix: 'lifecycle-test' },
      {
        events: {
          method: 'GET',
          path: '/stream',
          desc: 'Stream events over a forwarded request',
          stream: {
            item: z.object({ n: z.number() }),
            heartbeatMs: 60_000,
          },
        },
      },
    );

    const server = createServer({
      port: 0,
      bun: { idleTimeout: 1 },
      services: [
        implement(contract, {
          events: async function* (ctx) {
            observedIngress = trustedTag.from(ctx);
            yield { n: 1 };
            await new Promise<void>((resolve) => {
              if (ctx.signal.aborted) {
                resolve();
                return;
              }
              ctx.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            streamCancelled.resolve();
          },
        }),
      ],
      wrapFetch: (next) => (request, runtime) => {
        trustedTag.attach(request, 'outer-only');
        const hop1 = new Request(request.url, {
          method: request.method,
          headers: request.headers,
        });
        const hop2 = new Request(hop1.url, {
          method: hop1.method,
          headers: hop1.headers,
        });
        // Chain A -> B -> C plus self/reverse calls that must not create a cycle.
        inheritRequestLifecycle(request, request);
        expect(inheritRequestLifecycle(request, hop1)).toBe(hop1);
        expect(inheritRequestLifecycle(hop1, hop2)).toBe(hop2);
        inheritRequestLifecycle(hop2, request);
        return next(hop2, runtime);
      },
    });
    handles.push(server);

    const abort = new AbortController();
    const response = await fetch(`${server.url}/lifecycle-test/stream`, {
      signal: abort.signal,
    });
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) return;

    // Read past the opening keep-alive byte until the first JSON frame `{ n: 1 }` arrives.
    const decoder = new TextDecoder();
    let received = '';
    while (!received.includes('"n":1')) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      received += decoder.decode(chunk.value, { stream: true });
    }
    expect(observedIngress).toBeUndefined();

    // Wait past one full 4s uWS idleTimeout sweep to confirm timeout clearing traversed hop2 -> hop1 -> request.
    const idleOutcome = await Promise.race([
      reader.read().then(
        (chunk) => (chunk.done ? 'closed' : 'unexpected-frame'),
        () => 'closed',
      ),
      Bun.sleep(5_200).then(() => 'still-open'),
    ]);
    expect(idleOutcome).toBe('still-open');

    const shutdown = await server.shutdown({ gracePeriodMs: 2_000 });
    await streamCancelled.promise;
    abort.abort();
    expect(shutdown.outcome).toBe('clean');
  }, 15_000);
});
