import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createSpooledSink, type RequestEvent } from '../src/entrypoints/observability';
import { createSpooledSpendStore } from '../src/entrypoints/spend';
import { createSpoolCore } from '../src/observability/spool-core';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sk-spool-redeliver-'));
  path = join(dir, 'spool.ndjson');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeEvent(id: string): RequestEvent {
  return {
    source: 'http',
    kind: 'request',
    method: 'POST',
    path: `/events/${id}`,
    traceId: `trace-${id}`,
    spanId: id,
    ok: true,
    statusCode: 200,
    durationMs: 5,
    payload: null,
    resultSize: 0,
    responseBytes: 0,
    startedAt: new Date('2026-12-04T00:00:00.000Z'),
  };
}

describe('spooled sink & core in-process redelivery and flush()', () => {
  test('customer reproduction: pending() reaches 0 in the same process without recover() and idempotent store keeps one row', async () => {
    let down = true;
    const rows = new Map<string, RequestEvent>();
    let writeCalls = 0;

    const sink = createSpooledSink({
      path,
      write: async (event) => {
        writeCalls += 1;
        if (down) throw new Error('db unreachable');
        rows.set(event.spanId, event);
      },
    });

    await sink.recover();
    await expect(sink.write(makeEvent('one'))).rejects.toThrow('db unreachable');
    expect(sink.pending()).toBe(1);

    down = false;
    await sink.write(makeEvent('two'));
    // Wait for background auto-drain (both pending() -> 0 AND disk ack) WITHOUT calling flush() first!
    const deadline = Date.now() + 2_000;
    while (
      (sink.pending() > 0 || !readFileSync(path, 'utf8').includes('"a":"one"')) &&
      Date.now() < deadline
    ) {
      await Bun.sleep(10);
    }

    expect(sink.pending()).toBe(0);
    expect([...rows.keys()].sort()).toEqual(['one', 'two']);
    expect(readFileSync(path, 'utf8')).toContain('"a":"one"');
    expect(writeCalls).toBe(3);

    // Calling flush() when auto-drain has already emptied the spool performs zero extra writes
    const empty = await sink.flush();
    expect(empty).toEqual({ replayed: 0, failed: 0 });
    expect(writeCalls).toBe(3);
  });

  test('single-flight flush() never delivers the same record concurrently and dirty-bit drains records that failed mid-flush', async () => {
    const RowSchema = z.strictObject({ id: z.string() });
    type Row = z.infer<typeof RowSchema>;

    let failAll = true;
    const active = new Set<string>();
    let maxConcurrentPerKey = 0;
    const delivered: string[] = [];
    let releaseOne: (() => void) | undefined;
    let oneStarted: (() => void) | undefined;
    const oneStartedPromise = new Promise<void>((resolve) => {
      oneStarted = resolve;
    });

    const core = createSpoolCore<Row>({
      path,
      key: (r) => r.id,
      encode: (r) => r,
      decode: (v) => RowSchema.parse(v),
      write: async (row) => {
        if (failAll) throw new Error('down');
        if (active.has(row.id)) maxConcurrentPerKey = Math.max(maxConcurrentPerKey, 2);
        active.add(row.id);
        maxConcurrentPerKey = Math.max(maxConcurrentPerKey, 1);
        try {
          if (row.id === 'one') {
            oneStarted?.();
            await new Promise<void>((resolve) => {
              releaseOne = resolve;
            });
          }
          delivered.push(row.id);
        } finally {
          active.delete(row.id);
        }
      },
    });

    expect((await core.write({ id: 'one' })).outcome).toBe('spooled');
    expect(core.pending()).toBe(1);

    failAll = false;
    // Start two concurrent flush() calls: second joins single-flight
    const flushA = core.flush();
    const flushB = core.flush();
    await oneStartedPromise;

    // While 'one' is still in-flight, 'three' fails and then 'four' succeeds (triggers dirty follow-up)
    failAll = true;
    expect((await core.write({ id: 'three' })).outcome).toBe('spooled');
    failAll = false;
    expect((await core.write({ id: 'four' })).outcome).toBe('delivered');

    releaseOne?.();
    const [resA, resB] = await Promise.all([flushA, flushB]);
    expect(resA).toEqual(resB);
    expect(maxConcurrentPerKey).toBe(1);

    // Wait for follow-up dirty pass triggered by 'four'
    await core.flush();
    expect(core.pending()).toBe(0);
    expect(delivered).toContain('one');
    expect(delivered).toContain('three');
    expect(delivered).toContain('four');
  });

  test('group ordering holds between flush() and drainAhead(): never delivers settle ahead of begin or twice in parallel', async () => {
    const RowSchema = z.strictObject({ id: z.string(), group: z.string() });
    type Row = z.infer<typeof RowSchema>;

    let failAll = true;
    let releaseBegin: (() => void) | undefined;
    let beginInFlight: (() => void) | undefined;
    const beginInFlightPromise = new Promise<void>((resolve) => {
      beginInFlight = resolve;
    });
    const order: string[] = [];
    let beginCalls = 0;

    const core = createSpoolCore<Row>({
      path,
      key: (r) => r.id,
      group: (r) => r.group,
      encode: (r) => r,
      decode: (v) => RowSchema.parse(v),
      write: async (row) => {
        if (failAll) throw new Error('down');
        if (row.id === 'begin:g1') {
          beginCalls += 1;
          beginInFlight?.();
          await new Promise<void>((resolve) => {
            releaseBegin = resolve;
          });
        }
        order.push(row.id);
      },
    });

    await core.write({ id: 'begin:g1', group: 'g1' });
    await core.write({ id: 'settle1:g1', group: 'g1' });
    expect(core.pending()).toBe(2);

    failAll = false;
    // Start settle2:g1 which runs drainAhead('g1', 'settle2:g1') -> begins delivering begin:g1
    const liveSettle2 = core.write({ id: 'settle2:g1', group: 'g1' });
    await beginInFlightPromise;

    // Concurrent flush() must NOT jump past in-flight begin:g1 or invoke begin:g1 a second time
    const concurrentFlush = core.flush();
    releaseBegin?.();

    const [writeRes] = await Promise.all([liveSettle2, concurrentFlush]);
    expect(writeRes.outcome).toBe('delivered');
    expect(beginCalls).toBe(1);
    expect(order).toEqual(['begin:g1', 'settle1:g1', 'settle2:g1']);
    expect(core.pending()).toBe(0);
  });

  test('ungrouped poison record does not block healthy rows behind it in auto-drain, while a dead store stops after 3 consecutive refusals', async () => {
    let down = true;
    const delivered: string[] = [];
    let attemptsWhenDown = 0;

    const sink = createSpooledSink({
      path,
      write: async (event) => {
        if (down) {
          attemptsWhenDown += 1;
          throw new Error('db down');
        }
        if (event.spanId === 'poison') throw new Error('constraint violation');
        delivered.push(event.spanId);
      },
    });

    await expect(sink.write(makeEvent('poison'))).rejects.toThrow();
    await expect(sink.write(makeEvent('healthy-1'))).rejects.toThrow();
    await expect(sink.write(makeEvent('healthy-2'))).rejects.toThrow();
    await expect(sink.write(makeEvent('healthy-3'))).rejects.toThrow();
    expect(sink.pending()).toBe(4);

    // Recover DB: trigger auto-drain via one healthy write; poison fails once, healthy-1..3 still deliver!
    down = false;
    await sink.write(makeEvent('trigger'));
    await sink.flush();
    expect(delivered).toContain('healthy-1');
    expect(delivered).toContain('healthy-2');
    expect(delivered).toContain('healthy-3');
    expect(delivered).toContain('trigger');
    expect(sink.pending()).toBe(1); // only poison remains

    // Now simulate store going completely down with 5 pending rows: auto-drain stops after 3 consecutive failures
    down = true;
    for (let i = 1; i <= 5; i += 1) {
      await expect(sink.write(makeEvent(`outage-${i}`))).rejects.toThrow();
    }
    attemptsWhenDown = 0;
    // Let one write succeed, then fail all subsequent writes to trigger background auto-drain
    let allowOne = true;
    const boundedSink = createSpooledSink({
      path: join(dir, 'bounded.ndjson'),
      write: async (event) => {
        if (allowOne && event.spanId === 'ok-once') {
          allowOne = false;
          return;
        }
        attemptsWhenDown += 1;
        throw new Error('db down');
      },
    });
    for (let i = 1; i <= 6; i += 1) {
      await expect(boundedSink.write(makeEvent(`b-${i}`))).rejects.toThrow();
    }
    attemptsWhenDown = 0;
    await boundedSink.write(makeEvent('ok-once'));
    await Bun.sleep(50);
    // Bounded to 3 consecutive refusals, not all 6
    expect(attemptsWhenDown).toBe(3);
  });

  test('SpooledSpendStore exposes flush() and serializes with recover()', async () => {
    let down = true;
    const begun: string[] = [];
    const settled: string[] = [];
    const store = createSpooledSpendStore({
      path,
      store: {
        begin: async (attempt) => {
          if (down) throw new Error('db down');
          begun.push(attempt.attemptId);
        },
        settle: async (receipt) => {
          if (down) throw new Error('db down');
          settled.push(receipt.attemptId);
        },
      },
    });

    await store.begin({
      attemptId: 'att-1',
      gateway: 'models',
      startedAt: '2026-12-04T00:00:00.000Z',
      attribution: { purpose: 'live' },
      request: { method: 'POST', origin: 'https://models.example', path: '/v1/chat' },
    });
    await store.settle({
      attemptId: 'att-1',
      rank: 2,
      at: '2026-12-04T00:00:01.000Z',
      outcome: 'succeeded',
      facts: {
        costStatus: 'reported',
        costUsd: 0.01,
      },
    });
    expect(store.pending()).toBe(2);

    down = false;
    const [flushed, recovered] = await Promise.all([store.flush(), store.recover()]);
    expect(flushed.failed).toBe(0);
    expect(recovered.failed).toBe(0);
    expect(store.pending()).toBe(0);
    expect(begun).toEqual(['att-1']);
    expect(settled).toEqual(['att-1']);
  });

  test('drainAhead waits on an in-flight live writer in the same group and does not overtake when the earlier writer fails', async () => {
    const RowSchema = z.strictObject({ id: z.string(), group: z.string() });
    type Row = z.infer<typeof RowSchema>;

    let releaseFirst: (() => void) | undefined;
    let firstEnteredStore: (() => void) | undefined;
    const firstEntered = new Promise<void>((resolve) => {
      firstEnteredStore = resolve;
    });
    let firstShouldFail = true;
    const storeCalls: string[] = [];

    const core = createSpoolCore<Row>({
      path,
      key: (r) => r.id,
      group: (r) => r.group,
      encode: (r) => r,
      decode: (v) => RowSchema.parse(v),
      write: async (row) => {
        storeCalls.push(row.id);
        if (row.id === 'r1') {
          firstEnteredStore?.();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          if (firstShouldFail) throw new Error('r1 failed');
        }
      },
    });

    // Live writer for r1 spools r1 and pauses inside store.write(r1).
    const p1 = core.write({ id: 'r1', group: 'g1' });
    await firstEntered;

    // Concurrent r2 in the SAME group must wait on liveWriters.get('r1') (never call r1 twice or jump ahead!).
    const p2 = core.write({ id: 'r2', group: 'g1' });
    await Bun.sleep(25);
    expect(storeCalls).toEqual(['r1']);

    // Release r1 to fail: r2 must stay spooled behind r1 without attempting store.write('r2').
    releaseFirst?.();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.outcome).toBe('spooled');
    expect(res2.outcome).toBe('spooled');
    expect(storeCalls).toEqual(['r1']);
    expect(core.pending()).toBe(2);

    // Once r1 can succeed, flush() delivers r1 then r2 strictly in order.
    firstShouldFail = false;
    const flushPromise = core.flush();
    await Bun.sleep(15);
    releaseFirst?.();
    const flushed = await flushPromise;
    expect(flushed).toEqual({ replayed: 2, failed: 0 });
    expect(storeCalls).toEqual(['r1', 'r1', 'r2']);
    expect(core.pending()).toBe(0);
  });

  test('regression: grouped auto-drain enforces 3-failure circuit breaker, flush() awaits disk compaction, and flush #2 retries keys that already failed in flush #1', async () => {
    // 1. Grouped spool auto-drain stops after 3 consecutive group failures instead of storming N groups.
    const RowSchema = z.strictObject({ id: z.string(), group: z.string() });
    type Row = z.infer<typeof RowSchema>;
    const failGrouped = true;
    let groupedAttempts = 0;
    const groupedCore = createSpoolCore<Row>({
      path: join(dir, 'grouped-breaker.jsonl'),
      key: (r) => r.id,
      group: (r) => r.group,
      encode: (r) => r,
      decode: (v) => RowSchema.parse(v),
      write: async (row) => {
        if (row.group === 'healthy') return;
        groupedAttempts += 1;
        if (failGrouped) throw new Error('db down');
      },
    });
    for (let i = 1; i <= 6; i += 1) {
      await groupedCore.write({ id: `g-${i}`, group: `grp-${i}` });
    }
    groupedAttempts = 0;
    await groupedCore.write({ id: 'ok', group: 'healthy' });
    await Bun.sleep(50);
    expect(groupedAttempts).toBe(3);

    // 2. flush #2 arriving AFTER k1 already failed in flush #1 retries k1 once store recovers.
    let failK1 = true;
    let releaseK2: (() => void) | undefined;
    let k2Entered: (() => void) | undefined;
    const k2Ready = new Promise<void>((resolve) => {
      k2Entered = resolve;
    });
    const delivered: string[] = [];
    const retryCore = createSpoolCore<Row>({
      path: join(dir, 'flush-retry.jsonl'),
      key: (r) => r.id,
      encode: (r) => r,
      decode: (v) => RowSchema.parse(v),
      write: async (row) => {
        if (row.id === 'k1' && failK1) throw new Error('k1 transient failure');
        if (row.id === 'k2' && k2Entered) {
          const notify = k2Entered;
          k2Entered = undefined;
          notify();
          await new Promise<void>((resolve) => {
            releaseK2 = resolve;
          });
        }
        delivered.push(row.id);
      },
    });
    await retryCore.write({ id: 'k1', group: 'a' });
    let failK2Once = true;
    const retryCore2 = createSpoolCore<Row>({
      path: join(dir, 'flush-retry-2.jsonl'),
      key: (r) => r.id,
      encode: (r) => r,
      decode: (v) => RowSchema.parse(v),
      write: async (row) => {
        if (row.id === 'k1' && failK1) throw new Error('k1 transient failure');
        if (row.id === 'k2' && failK2Once) {
          failK2Once = false;
          throw new Error('k2 initial fail');
        }
        if (row.id === 'k2' && k2Entered) {
          const notify = k2Entered;
          k2Entered = undefined;
          notify();
          await new Promise<void>((resolve) => {
            releaseK2 = resolve;
          });
        }
        delivered.push(row.id);
      },
    });
    await retryCore2.write({ id: 'k1', group: 'a' });
    await retryCore2.write({ id: 'k2', group: 'b' });
    expect(retryCore2.pending()).toBe(2);

    // flush #1 tries k1 (fails!), then pauses on k2.
    const flush1 = retryCore2.flush();
    await k2Ready;

    // Now k1 can succeed — flush #2 MUST NOT coalesce onto flush #1 where k1 already failed!
    failK1 = false;
    const flush2 = retryCore2.flush();
    releaseK2?.();
    const [r1, r2] = await Promise.all([flush1, flush2]);
    expect(r1).toEqual({ replayed: 2, failed: 1 });
    expect(r2).toEqual({ replayed: 1, failed: 0 });
    expect(retryCore2.pending()).toBe(0);
    expect(delivered).toContain('k1');
    expect(delivered).toContain('k2');
    // Disk compaction finished before flush() returned: spool file has 0 pending rows on disk.
    const freshReader = createSpoolCore<Row>({
      path: join(dir, 'flush-retry-2.jsonl'),
      key: (r) => r.id,
      encode: (r) => r,
      decode: (v) => RowSchema.parse(v),
      write: async () => undefined,
    });
    expect(freshReader.pending()).toBe(0);
    // Keep unused helper quiet.
    expect(retryCore.pending()).toBe(1);
  });
});
