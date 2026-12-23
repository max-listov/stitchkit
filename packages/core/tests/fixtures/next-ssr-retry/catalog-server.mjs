import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createApplication,
  createApplicationOperationalHandlers,
  createBoundedAdmission,
  defineManagedResource,
} from 'stitchkit/application';
import { DEADLINE_BUDGET_HEADER } from 'stitchkit/contract';
import { AppError, createHandler, implement } from 'stitchkit/handler';
import { resolveTraceContext } from 'stitchkit/observability';
import { catalog, errors } from './catalog.mjs';
import { listen } from './probe-server.mjs';

export async function startCatalog() {
  let health;
  const app = createApplication({
    id: 'catalog',
    resources: [
      defineManagedResource({
        id: 'source',
        start({ reportHealth }) {
          health = reportHealth;
        },
      }),
    ],
  });
  await app.start();
  const probes = createApplicationOperationalHandlers(app);
  const admission = createBoundedAdmission({ policy: { global: { maxConcurrent: 16 } } });
  const slow = createBoundedAdmission({ policy: { global: { maxConcurrent: 1 } } });
  const release = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const reads = new Map();
  let peak = 0;
  let nextStage = 0;
  const handler = createHandler({
    traceId: (request) => resolveTraceContext(request).traceId,
    services: [
      implement(catalog, {
        async read(ctx) {
          const { locale, id } = ctx.params;
          const reader = ctx.headers.get('x-reader');
          const budget = Number(ctx.headers.get(DEADLINE_BUDGET_HEADER));
          const prior = reads.get(reader);
          reads.set(reader, {
            count: (prior?.count ?? 0) + 1,
            trace: ctx.traceId,
            locale,
            id,
            budget,
            remaining: ctx.remainingTimeoutMs(),
          });
          ctx.signal.throwIfAborted();
          const capacity = id === 'slow' ? slow : admission;
          const result = capacity.acquire();
          if (result.outcome === 'refused') throw errors.OVERLOADED();
          try {
            peak = Math.max(peak, capacity.getSnapshot().active);
            if (id === 'missing') throw errors.ITEM_MISSING();
            if (id === 'failure') throw errors.SOURCE_FAILED();
            if (id === 'delay') await delay(120);
            if (id === 'slow') {
              ctx.signal.addEventListener('abort', aborted.resolve, { once: true });
              // The dependency cannot cancel work already in progress.
              await release.promise;
            }
            if (ctx.signal.aborted) {
              throw new AppError('REQUEST_TIMEOUT', {
                status: 408,
                message: 'Read expired',
              });
            }
            if (id === 'slow') nextStage++;
            return { locale, id, reader, trace: ctx.traceId };
          } finally {
            result.lease.release();
            if (id === 'slow') settled.resolve();
          }
        },
      }),
    ],
  });
  const server = await listen(async (req, res) => {
    const response =
      req.url === '/ready'
        ? probes.readiness()
        : req.url === '/live'
          ? probes.liveness()
          : await handler(
              new Request(new URL(req.url, 'http://localhost'), { headers: req.headers }),
            );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(new Uint8Array(await response.arrayBuffer()));
  });
  function assertIdle() {
    for (const pool of [admission, slow]) {
      const { active, accepted, released } = pool.getSnapshot();
      assert.equal(active, 0, 'unreleased operation');
      assert.equal(released, accepted);
    }
    assert.equal(nextStage, 0, 'continued after cancellation');
    assert.equal(reads.size, 0, 'unaccounted API calls');
  }
  return {
    ...server,
    health,
    reads,
    slow,
    aborted,
    release,
    settled,
    assertIdle,
    get peak() {
      return peak;
    },
    async close() {
      release.resolve();
      await server.close();
      for (const pool of [admission, slow]) await pool.drain({ timeoutMs: 2000 });
      await app.shutdown();
      assertIdle();
    },
  };
}
