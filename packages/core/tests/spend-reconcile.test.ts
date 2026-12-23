import { expect, test } from 'bun:test';
import { closeOrphanedSpend, reconcilePendingSpend } from '../src/entrypoints/spend';
import { memorySpendLedger } from './support/spend-ledger';

const attempt = (
  attemptId: string,
  gateway = 'models',
  startedAt = '2026-11-24T00:00:00.000Z',
) => ({
  attemptId,
  gateway,
  startedAt,
  attribution: { purpose: 'live' },
  request: { method: 'POST', origin: 'https://models.example', path: '/v1' },
});

async function seeded() {
  const ledger = memorySpendLedger();
  for (const [id, gateway] of [
    ['priced', 'models'],
    ['later', 'models'],
    ['broken', 'models'],
    ['foreign', 'other'],
  ] as const) {
    await ledger.store.begin(attempt(id, gateway));
    await ledger.store.settle({
      attemptId: id,
      rank: 1,
      at: '2026-11-24T00:00:01.000Z',
      outcome: 'succeeded',
      facts: { costStatus: 'pending', inputTokens: 7 },
    });
  }
  return ledger;
}

test('a pass settles what the provider now knows, leaves the rest pending, and counts failures', async () => {
  const ledger = await seeded();
  const errors: { attemptId: string; message: string }[] = [];
  const result = await reconcilePendingSpend({
    store: ledger.store,
    reconcilers: {
      models: async (record) => {
        if (record.attempt.attemptId === 'priced')
          return { costStatus: 'reported', costUsd: 0.25 };
        if (record.attempt.attemptId === 'broken') throw new Error('provider down');
        return undefined;
      },
    },
    now: () => new Date('2026-11-24T00:01:00.000Z'),
    onError: ({ record, error }) =>
      errors.push({
        attemptId: record.attempt.attemptId,
        message: String(error instanceof Error && error.message),
      }),
  });
  expect(result).toEqual({ checked: 4, reconciled: 1, stillPending: 2, failed: 1 });
  expect(errors).toEqual([{ attemptId: 'broken', message: 'provider down' }]);
  expect(ledger.receipts.get('priced')).toMatchObject({
    rank: 3,
    outcome: 'succeeded',
    facts: { costStatus: 'reported', costUsd: 0.25, inputTokens: 7 },
  });
  expect(ledger.receipts.get('later')?.facts.costStatus).toBe('pending');
});

test('a store without pendingCosts or openAttempts is refused, not silently skipped', async () => {
  const store = { begin: async () => undefined, settle: async () => undefined };
  await expect(reconcilePendingSpend({ store, reconcilers: {} })).rejects.toThrow(
    TypeError,
  );
  await expect(closeOrphanedSpend({ store, olderThanMs: 1 })).rejects.toThrow(TypeError);
});

test('an attempt nobody closed becomes orphaned with an unknown cost, never zero', async () => {
  const ledger = memorySpendLedger();
  await ledger.store.begin(attempt('old', 'models', '2026-11-23T23:30:00.000Z'));
  await ledger.store.begin(attempt('fresh', 'models', '2026-11-24T00:59:30.000Z'));
  const closed = await closeOrphanedSpend({
    store: ledger.store,
    olderThanMs: 60 * 60 * 1000,
    now: () => new Date('2026-11-24T01:00:00.000Z'),
  });
  expect(closed).toBe(1);
  expect(ledger.receipts.get('old')).toMatchObject({
    outcome: 'orphaned',
    facts: { costStatus: 'unknown', failureCode: 'orphaned' },
  });
  expect(ledger.receipts.get('old')?.facts.costUsd).toBeUndefined();
  expect(ledger.receipts.has('fresh')).toBe(false);
});

test('closeOrphanedSpend closes pending attempts that already hold a receipt and is idempotent on repeat', async () => {
  const ledger = memorySpendLedger();
  const baseStore = ledger.store;
  let settleCalls = 0;
  const countingStore = {
    ...baseStore,
    async settle(receipt: Parameters<typeof baseStore.settle>[0]) {
      settleCalls += 1;
      return baseStore.settle(receipt);
    },
    async pendingCosts({ limit }: { limit: number }) {
      const records = [];
      for (const [id, entry] of ledger.attempts) {
        const receipt = ledger.receipts.get(id);
        if (receipt === undefined || receipt.facts.costStatus === 'pending') {
          records.push({ attempt: entry, ...(receipt !== undefined && { receipt }) });
        }
      }
      return records.slice(0, limit);
    },
  };

  // Attempt 1: receiptless attempt whose cost expired in reconcilePendingSpend (rank 3, pending, unknown).
  await countingStore.begin(
    attempt('reconciled-pending', 'models', '2026-11-23T22:00:00.000Z'),
  );
  const reconciled = await reconcilePendingSpend({
    store: countingStore,
    reconcilers: { models: async () => undefined },
    maxPendingAgeMs: 10 * 60 * 1000,
    now: () => new Date('2026-11-23T22:15:00.000Z'),
  });
  expect(reconciled).toEqual({ checked: 1, reconciled: 1, stillPending: 0, failed: 0 });
  expect(ledger.receipts.get('reconciled-pending')).toEqual({
    attemptId: 'reconciled-pending',
    rank: 3,
    at: '2026-11-23T22:15:00.000Z',
    outcome: 'pending',
    facts: { costStatus: 'unknown', failureCode: 'price-never-reported' },
  });

  // Attempt 2: pending attempt with an earlier rank-1 pending receipt.
  await countingStore.begin(
    attempt('rank1-pending', 'models', '2026-11-23T22:00:00.000Z'),
  );
  await countingStore.settle({
    attemptId: 'rank1-pending',
    rank: 1,
    at: '2026-11-23T22:00:05.000Z',
    outcome: 'pending',
    facts: { costStatus: 'pending', providerRequestId: 'gen-r1' },
  });

  // Attempt 3: pending attempt with a rank-2 pending receipt carrying a reported cost.
  await countingStore.begin(
    attempt('rank2-pending', 'models', '2026-11-23T22:00:00.000Z'),
  );
  await countingStore.settle({
    attemptId: 'rank2-pending',
    rank: 2,
    at: '2026-11-23T22:00:10.000Z',
    outcome: 'pending',
    facts: { costStatus: 'reported', costUsd: 0.04 },
  });

  // Negative controls: old attempts already closed with real outcomes must be excluded by openAttempts.
  const closedControls = [
    {
      id: 'closed-succeeded',
      outcome: 'succeeded' as const,
      facts: { costStatus: 'pending' as const },
    },
    {
      id: 'closed-failed',
      outcome: 'failed' as const,
      facts: { costStatus: 'unknown' as const, failureCode: 'http-500' },
    },
    {
      id: 'closed-aborted',
      outcome: 'aborted' as const,
      facts: { costStatus: 'pending' as const },
    },
    {
      id: 'closed-refused',
      outcome: 'refused' as const,
      facts: { costStatus: 'free' as const, costUsd: 0, failureCode: 'refused' },
    },
  ];
  for (const control of closedControls) {
    await countingStore.begin(attempt(control.id, 'models', '2026-11-23T22:00:00.000Z'));
    await countingStore.settle({
      attemptId: control.id,
      rank: 1,
      at: '2026-11-23T22:00:02.000Z',
      outcome: control.outcome,
      facts: control.facts,
    });
  }

  settleCalls = 0;
  const firstPass = await closeOrphanedSpend({
    store: countingStore,
    olderThanMs: 60 * 60 * 1000,
    now: () => new Date('2026-11-24T01:00:00.000Z'),
  });
  expect(firstPass).toBe(3);
  expect(settleCalls).toBe(3);
  for (const control of closedControls) {
    expect(ledger.receipts.get(control.id)).toEqual({
      attemptId: control.id,
      rank: 1,
      at: '2026-11-23T22:00:02.000Z',
      outcome: control.outcome,
      facts: control.facts,
    });
  }
  expect(ledger.receipts.get('reconciled-pending')).toEqual({
    attemptId: 'reconciled-pending',
    rank: 3,
    at: '2026-11-23T22:15:00.000Z',
    outcome: 'orphaned',
    facts: { costStatus: 'unknown', failureCode: 'price-never-reported' },
  });
  expect(ledger.receipts.get('rank1-pending')).toEqual({
    attemptId: 'rank1-pending',
    rank: 1,
    at: '2026-11-24T01:00:00.000Z',
    outcome: 'orphaned',
    facts: {
      costStatus: 'unknown',
      failureCode: 'orphaned',
      providerRequestId: 'gen-r1',
    },
  });
  expect(ledger.receipts.get('rank2-pending')).toEqual({
    attemptId: 'rank2-pending',
    rank: 2,
    at: '2026-11-23T22:00:10.000Z',
    outcome: 'orphaned',
    facts: { costStatus: 'reported', costUsd: 0.04, failureCode: 'orphaned' },
  });

  // Repeat pass on the same ledger finds nothing open and issues zero writes.
  settleCalls = 0;
  const secondPass = await closeOrphanedSpend({
    store: countingStore,
    olderThanMs: 60 * 60 * 1000,
    now: () => new Date('2026-11-24T01:05:00.000Z'),
  });
  expect(secondPass).toBe(0);
  expect(settleCalls).toBe(0);
});

test('limit bounds one pass, and now stamps the reconciled receipt', async () => {
  const ledger = await seeded();
  const seen: string[] = [];
  const result = await reconcilePendingSpend({
    store: ledger.store,
    reconcilers: {
      models: async (record) => {
        seen.push(record.attempt.attemptId);
        return { costStatus: 'reported', costUsd: 0.1 };
      },
    },
    limit: 1,
    now: () => new Date('2026-11-24T05:00:00.000Z'),
  });
  expect(result.checked).toBe(1);
  expect(seen).toEqual(['priced']);
  expect(ledger.receipts.get('priced')?.at).toBe('2026-11-24T05:00:00.000Z');
});

test('invalid reconciler facts and corrupt receipt merges route to onError without stopping the pass', async () => {
  const cases: { name: string; answer: () => Record<string, unknown> }[] = [
    { name: 'negative-cost', answer: () => ({ costStatus: 'reported', costUsd: -1 }) },
    {
      name: 'unknown-key',
      answer: () => JSON.parse('{"costStatus":"reported","costUsd":0.1,"extraKey":true}'),
    },
    { name: 'invalid-status', answer: () => JSON.parse('{"costStatus":"bogus"}') },
    { name: 'null-status', answer: () => JSON.parse('{"costStatus":null}') },
    { name: 'non-object', answer: () => JSON.parse('42') },
  ];

  for (const testCase of cases) {
    for (const withHandler of [true, false]) {
      const ledger = memorySpendLedger();
      for (const id of ['bad', 'good']) {
        await ledger.store.begin(attempt(id, 'models'));
        await ledger.store.settle({
          attemptId: id,
          rank: 1,
          at: '2026-11-24T00:00:01.000Z',
          outcome: 'succeeded',
          facts: { costStatus: 'pending', inputTokens: 7 },
        });
      }
      const errors: { attemptId: string; error: unknown }[] = [];
      const result = await reconcilePendingSpend({
        store: ledger.store,
        reconcilers: {
          models: async (record) =>
            record.attempt.attemptId === 'bad'
              ? testCase.answer()
              : { costStatus: 'reported', costUsd: 0.3 },
        },
        now: () => new Date('2026-11-24T00:02:00.000Z'),
        ...(withHandler && {
          onError: ({ record, error }) =>
            errors.push({ attemptId: record.attempt.attemptId, error }),
        }),
      });
      expect(result, `${testCase.name} (onError=${String(withHandler)})`).toEqual({
        checked: 2,
        reconciled: 1,
        stillPending: 0,
        failed: 1,
      });
      if (withHandler) {
        expect(errors).toHaveLength(1);
        expect(errors[0]?.attemptId).toBe('bad');
        expect(errors[0]?.error).toBeInstanceOf(Error);
      }
      expect(ledger.receipts.get('bad')?.facts.costStatus).toBe('pending');
      expect(ledger.receipts.get('good')).toMatchObject({
        rank: 3,
        facts: { costStatus: 'reported', costUsd: 0.3, inputTokens: 7 },
      });
    }
  }

  // Corrupt pending record whose receipt belongs to a different attemptId fails in mergeSpendReceipt.
  for (const withHandler of [true, false]) {
    const ledger = memorySpendLedger();
    await ledger.store.begin(attempt('good', 'models'));
    await ledger.store.settle({
      attemptId: 'good',
      rank: 1,
      at: '2026-11-24T00:00:01.000Z',
      outcome: 'succeeded',
      facts: { costStatus: 'pending', inputTokens: 7 },
    });
    const corruptStore = {
      ...ledger.store,
      pendingCosts: async () => [
        {
          attempt: attempt('corrupt', 'models'),
          receipt: {
            attemptId: 'other-attempt',
            rank: 1 as const,
            at: '2026-11-24T00:00:01.000Z',
            outcome: 'succeeded' as const,
            facts: { costStatus: 'pending' as const },
          },
        },
        ...((await ledger.store.pendingCosts?.({ limit: 10 })) ?? []),
      ],
    };
    const errors: { attemptId: string; error: unknown }[] = [];
    const result = await reconcilePendingSpend({
      store: corruptStore,
      reconcilers: {
        models: async () => ({ costStatus: 'reported', costUsd: 0.4 }),
      },
      now: () => new Date('2026-11-24T00:02:00.000Z'),
      ...(withHandler && {
        onError: ({ record, error }) =>
          errors.push({ attemptId: record.attempt.attemptId, error }),
      }),
    });
    expect(result).toEqual({ checked: 2, reconciled: 1, stillPending: 0, failed: 1 });
    if (withHandler) {
      expect(errors).toHaveLength(1);
      expect(errors[0]?.attemptId).toBe('corrupt');
      expect(errors[0]?.error).toBeInstanceOf(TypeError);
    }
    expect(ledger.receipts.get('good')).toMatchObject({
      rank: 3,
      facts: { costStatus: 'reported', costUsd: 0.4, inputTokens: 7 },
    });
  }
});

test('a reconciler answer with explicit undefined costStatus keeps the unknown default', async () => {
  const ledger = memorySpendLedger();
  await ledger.store.begin(attempt('undef-status', 'models'));
  await ledger.store.settle({
    attemptId: 'undef-status',
    rank: 1,
    at: '2026-11-24T00:00:01.000Z',
    outcome: 'succeeded',
    facts: { costStatus: 'pending', inputTokens: 7 },
  });
  const errors: unknown[] = [];
  const result = await reconcilePendingSpend({
    store: ledger.store,
    reconcilers: {
      models: async () => ({ costStatus: undefined, outputTokens: 12 }),
    },
    now: () => new Date('2026-11-24T00:02:00.000Z'),
    onError: ({ error }) => errors.push(error),
  });
  expect(result).toEqual({ checked: 1, reconciled: 1, stillPending: 0, failed: 0 });
  expect(errors).toEqual([]);
  expect(ledger.receipts.get('undef-status')).toMatchObject({
    rank: 3,
    facts: { costStatus: 'unknown', inputTokens: 7, outputTokens: 12 },
  });
});

test('store.settle failure rejects reconcilePendingSpend and does not invoke onError (negative control)', async () => {
  const ledger = memorySpendLedger();
  await ledger.store.begin(attempt('priced', 'models'));
  await ledger.store.settle({
    attemptId: 'priced',
    rank: 1,
    at: '2026-11-24T00:00:01.000Z',
    outcome: 'succeeded',
    facts: { costStatus: 'pending' },
  });
  const errors: unknown[] = [];
  const failingSettleStore = {
    ...ledger.store,
    settle: async () => {
      throw new Error('db down');
    },
  };
  await expect(
    reconcilePendingSpend({
      store: failingSettleStore,
      reconcilers: {
        models: async () => ({ costStatus: 'reported', costUsd: 0.5 }),
      },
      onError: ({ error }) => errors.push(error),
    }),
  ).rejects.toThrow('db down');
  expect(errors).toEqual([]);
});

test('maxPendingAgeMs settles expired undefined reconciler answers as unknown with price-never-reported', async () => {
  const ledger = memorySpendLedger();
  // Aborted call with a receipt: reference timestamp is receipt.at (00:00:01.100Z).
  await ledger.store.begin(
    attempt('aborted-expired', 'models', '2026-11-24T00:00:00.000Z'),
  );
  await ledger.store.settle({
    attemptId: 'aborted-expired',
    rank: 1,
    at: '2026-11-24T00:00:01.100Z',
    outcome: 'aborted',
    facts: {
      provider: 'models',
      httpStatus: 200,
      providerRequestId: 'gen-aborted-01',
      costStatus: 'pending',
      durationMs: 1100,
    },
  });
  // Exact boundary (age === maxPendingAgeMs): settles as unknown.
  await ledger.store.begin(attempt('at-boundary', 'models', '2026-11-24T00:04:00.000Z'));
  await ledger.store.settle({
    attemptId: 'at-boundary',
    rank: 1,
    at: '2026-11-24T00:04:01.100Z',
    outcome: 'succeeded',
    facts: { costStatus: 'pending', inputTokens: 12 },
  });
  // 1 ms before the boundary: stays pending.
  await ledger.store.begin(
    attempt('before-boundary', 'models', '2026-11-24T00:04:00.000Z'),
  );
  await ledger.store.settle({
    attemptId: 'before-boundary',
    rank: 1,
    at: '2026-11-24T00:04:01.101Z',
    outcome: 'aborted',
    facts: { costStatus: 'pending', providerRequestId: 'gen-fresh-01' },
  });
  // Long stream whose startedAt is older than maxPendingAgeMs, but receipt.at is fresh: stays pending.
  await ledger.store.begin(attempt('long-stream', 'models', '2026-11-23T23:55:00.000Z'));
  await ledger.store.settle({
    attemptId: 'long-stream',
    rank: 1,
    at: '2026-11-24T00:13:30.000Z',
    outcome: 'succeeded',
    facts: { costStatus: 'pending', providerRequestId: 'gen-long-01' },
  });
  // Clock skew (receipt.at in the future relative to now): stays pending.
  await ledger.store.begin(attempt('future-skew', 'models', '2026-11-24T00:14:00.000Z'));
  await ledger.store.settle({
    attemptId: 'future-skew',
    rank: 1,
    at: '2026-11-24T00:15:00.000Z',
    outcome: 'succeeded',
    facts: { costStatus: 'pending' },
  });
  // Past maxPendingAgeMs, but the provider returns a price: still settles as reported.
  await ledger.store.begin(attempt('late-priced', 'models', '2026-11-23T23:00:00.000Z'));
  await ledger.store.settle({
    attemptId: 'late-priced',
    rank: 1,
    at: '2026-11-23T23:00:05.000Z',
    outcome: 'aborted',
    facts: { costStatus: 'pending', providerRequestId: 'gen-late-priced' },
  });
  // Past maxPendingAgeMs on a gateway without a reconciler: stays pending.
  await ledger.store.begin(attempt('no-reconciler', 'other', '2026-11-23T23:00:00.000Z'));
  await ledger.store.settle({
    attemptId: 'no-reconciler',
    rank: 1,
    at: '2026-11-23T23:00:01.000Z',
    outcome: 'aborted',
    facts: { costStatus: 'pending' },
  });
  // Past maxPendingAgeMs, but reconciler throws: counted as failed and stays pending.
  await ledger.store.begin(
    attempt('provider-error', 'models', '2026-11-23T23:00:00.000Z'),
  );
  await ledger.store.settle({
    attemptId: 'provider-error',
    rank: 1,
    at: '2026-11-23T23:00:01.000Z',
    outcome: 'aborted',
    facts: { costStatus: 'pending' },
  });

  const errors: string[] = [];
  const result = await reconcilePendingSpend({
    store: ledger.store,
    reconcilers: {
      models: async (record) => {
        if (record.attempt.attemptId === 'late-priced')
          return { costStatus: 'reported', costUsd: 0.006759 };
        if (record.attempt.attemptId === 'provider-error')
          throw new Error('upstream 500');
        return undefined;
      },
    },
    maxPendingAgeMs: 10 * 60 * 1000,
    now: () => new Date('2026-11-24T00:14:01.100Z'),
    onError: ({ record }) => errors.push(record.attempt.attemptId),
  });

  expect(result).toEqual({ checked: 8, reconciled: 3, stillPending: 4, failed: 1 });
  expect(errors).toEqual(['provider-error']);
  expect(ledger.receipts.get('aborted-expired')).toEqual({
    attemptId: 'aborted-expired',
    rank: 3,
    at: '2026-11-24T00:14:01.100Z',
    outcome: 'aborted',
    facts: {
      provider: 'models',
      httpStatus: 200,
      providerRequestId: 'gen-aborted-01',
      costStatus: 'unknown',
      durationMs: 1100,
      failureCode: 'price-never-reported',
    },
  });
  expect(ledger.receipts.get('aborted-expired')?.facts.costUsd).toBeUndefined();
  expect(ledger.receipts.get('at-boundary')).toMatchObject({
    rank: 3,
    outcome: 'succeeded',
    facts: {
      costStatus: 'unknown',
      failureCode: 'price-never-reported',
      inputTokens: 12,
    },
  });
  expect(ledger.receipts.get('late-priced')).toMatchObject({
    rank: 3,
    outcome: 'aborted',
    facts: {
      costStatus: 'reported',
      costUsd: 0.006759,
      providerRequestId: 'gen-late-priced',
    },
  });
  expect(ledger.receipts.get('late-priced')?.facts.failureCode).toBeUndefined();
  for (const id of [
    'before-boundary',
    'long-stream',
    'future-skew',
    'no-reconciler',
    'provider-error',
  ]) {
    expect(ledger.receipts.get(id)?.facts.costStatus, id).toBe('pending');
  }
  const remaining = (await ledger.store.pendingCosts?.({ limit: 100 })) ?? [];
  expect(remaining.map((r) => r.attempt.attemptId).sort()).toEqual([
    'before-boundary',
    'future-skew',
    'long-stream',
    'no-reconciler',
    'provider-error',
  ]);
});

test('maxPendingAgeMs falls back to attempt.startedAt when no receipt exists and does not read now when omitted', async () => {
  const settled: unknown[] = [];
  const receiptlessStore = {
    begin: async () => undefined,
    settle: async (receipt: unknown) => {
      settled.push(receipt);
    },
    pendingCosts: async () => [
      { attempt: attempt('no-receipt', 'models', '2026-11-24T00:00:00.000Z') },
    ],
  };

  let nowCalls = 0;
  const withoutLimit = await reconcilePendingSpend({
    store: receiptlessStore,
    reconcilers: { models: async () => undefined },
    now: () => {
      nowCalls += 1;
      return new Date('2026-11-24T05:00:00.000Z');
    },
  });
  expect(withoutLimit).toEqual({ checked: 1, reconciled: 0, stillPending: 1, failed: 0 });
  expect(nowCalls).toBe(0);
  expect(settled).toEqual([]);

  const withLimit = await reconcilePendingSpend({
    store: receiptlessStore,
    reconcilers: { models: async () => undefined },
    maxPendingAgeMs: 60_000,
    now: () => new Date('2026-11-24T00:01:00.000Z'),
  });
  expect(withLimit).toEqual({ checked: 1, reconciled: 1, stillPending: 0, failed: 0 });
  expect(settled).toEqual([
    {
      attemptId: 'no-receipt',
      rank: 3,
      at: '2026-11-24T00:01:00.000Z',
      outcome: 'pending',
      facts: { costStatus: 'unknown', failureCode: 'price-never-reported' },
    },
  ]);
});

test('reconcilePendingSpend validates maxPendingAgeMs upfront and handles invalid timestamps, broken clocks, and settle failures', async () => {
  let pendingCostsCalls = 0;
  const spyStore = {
    begin: async () => undefined,
    settle: async () => undefined,
    pendingCosts: async () => {
      pendingCostsCalls += 1;
      return [];
    },
  };
  for (const invalid of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    JSON.parse('"60000"'),
    JSON.parse('null'),
  ]) {
    await expect(
      reconcilePendingSpend({
        store: spyStore,
        reconcilers: {},
        maxPendingAgeMs: invalid,
      }),
    ).rejects.toThrow(TypeError);
  }
  expect(pendingCostsCalls).toBe(0);

  // Invalid record timestamps route to failed + onError without stopping the pass.
  for (const badTimestamp of ['1', '9999', '2026-11-24T00:00:00', 'not-a-date']) {
    const ledger = memorySpendLedger();
    await ledger.store.begin(attempt('good', 'models', '2026-11-24T00:00:00.000Z'));
    await ledger.store.settle({
      attemptId: 'good',
      rank: 1,
      at: '2026-11-24T00:00:01.000Z',
      outcome: 'aborted',
      facts: { costStatus: 'pending' },
    });
    const corruptStore = {
      ...ledger.store,
      pendingCosts: async () => [
        { attempt: attempt('bad-ts', 'models', badTimestamp) },
        ...((await ledger.store.pendingCosts?.({ limit: 10 })) ?? []),
      ],
    };
    const errors: { attemptId: string; error: unknown }[] = [];
    const res = await reconcilePendingSpend({
      store: corruptStore,
      reconcilers: { models: async () => undefined },
      maxPendingAgeMs: 60_000,
      now: () => new Date('2026-11-24T00:10:00.000Z'),
      onError: ({ record, error }) =>
        errors.push({ attemptId: record.attempt.attemptId, error }),
    });
    expect(res, badTimestamp).toEqual({
      checked: 2,
      reconciled: 1,
      stillPending: 0,
      failed: 1,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.attemptId).toBe('bad-ts');
    expect(errors[0]?.error).toBeInstanceOf(TypeError);
    expect(ledger.receipts.get('good')?.facts).toMatchObject({
      costStatus: 'unknown',
      failureCode: 'price-never-reported',
    });
  }

  // An invalid record.receipt.at also routes to failed + onError even when attempt.startedAt is valid.
  {
    const ledger = memorySpendLedger();
    await ledger.store.begin(
      attempt('good-after-bad-receipt-at', 'models', '2026-11-24T00:00:00.000Z'),
    );
    await ledger.store.settle({
      attemptId: 'good-after-bad-receipt-at',
      rank: 1,
      at: '2026-11-24T00:00:01.000Z',
      outcome: 'aborted',
      facts: { costStatus: 'pending' },
    });
    const badReceiptStore = {
      ...ledger.store,
      pendingCosts: async () => [
        {
          attempt: attempt('bad-receipt-at', 'models', '2026-11-24T00:00:00.000Z'),
          receipt: {
            attemptId: 'bad-receipt-at',
            rank: 1 as const,
            at: 'not-a-date',
            outcome: 'aborted' as const,
            facts: { costStatus: 'pending' as const },
          },
        },
        ...((await ledger.store.pendingCosts?.({ limit: 10 })) ?? []),
      ],
    };
    const errors: { attemptId: string; error: unknown }[] = [];
    const res = await reconcilePendingSpend({
      store: badReceiptStore,
      reconcilers: { models: async () => undefined },
      maxPendingAgeMs: 60_000,
      now: () => new Date('2026-11-24T00:10:00.000Z'),
      onError: ({ record, error }) =>
        errors.push({ attemptId: record.attempt.attemptId, error }),
    });
    expect(res).toEqual({ checked: 2, reconciled: 1, stillPending: 0, failed: 1 });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.attemptId).toBe('bad-receipt-at');
    expect(errors[0]?.error).toBeInstanceOf(TypeError);
    expect(ledger.receipts.get('good-after-bad-receipt-at')?.facts).toMatchObject({
      costStatus: 'unknown',
      failureCode: 'price-never-reported',
    });
  }

  // A broken clock rejects reconcilePendingSpend without invoking onError (both on expiry and on priced paths).
  const ledger = memorySpendLedger();
  await ledger.store.begin(attempt('a1', 'models', '2026-11-24T00:00:00.000Z'));
  await ledger.store.settle({
    attemptId: 'a1',
    rank: 1,
    at: '2026-11-24T00:00:01.000Z',
    outcome: 'aborted',
    facts: { costStatus: 'pending' },
  });
  const clockErrors: unknown[] = [];
  const brokenClockCases: Array<{
    name: string;
    now: () => Date;
    errorType: typeof Error;
  }> = [
    {
      name: 'throws',
      now: () => {
        throw new Error('clock broken');
      },
      errorType: Error,
    },
    { name: 'NaN date', now: () => new Date(Number.NaN), errorType: RangeError },
    {
      name: 'out-of-range year date',
      now: () => new Date(1_790_000_000_000_000),
      errorType: RangeError,
    },
    {
      name: '+Infinity getTime',
      now: () =>
        Object.assign(new Date('2026-11-24T00:00:00.000Z'), {
          getTime: () => Number.POSITIVE_INFINITY,
        }),
      errorType: RangeError,
    },
    {
      name: '-Infinity getTime',
      now: () =>
        Object.assign(new Date('2026-11-24T00:00:00.000Z'), {
          getTime: () => Number.NEGATIVE_INFINITY,
        }),
      errorType: RangeError,
    },
    {
      name: 'non-string toISOString',
      now: () =>
        Object.assign(new Date('2026-11-24T00:00:00.000Z'), {
          toISOString: () => JSON.parse('123'),
        }),
      errorType: TypeError,
    },
    {
      name: 'non-ISO toISOString',
      now: () =>
        Object.assign(new Date('2026-11-24T00:00:00.000Z'), {
          toISOString: () => 'not-iso',
        }),
      errorType: RangeError,
    },
    {
      name: 'divergent getTime and toISOString',
      now: () =>
        Object.assign(new Date('2026-11-24T00:00:00.000Z'), {
          getTime: () => 2_000_000_000_000,
        }),
      errorType: RangeError,
    },
    { name: 'null', now: () => JSON.parse('null'), errorType: TypeError },
  ];
  for (const broken of brokenClockCases) {
    await expect(
      reconcilePendingSpend({
        store: ledger.store,
        reconcilers: { models: async () => undefined },
        maxPendingAgeMs: 60_000,
        now: broken.now,
        onError: ({ error }) => clockErrors.push(error),
      }),
      `expired path: ${broken.name}`,
    ).rejects.toThrow(broken.errorType);
    await expect(
      reconcilePendingSpend({
        store: ledger.store,
        reconcilers: { models: async () => ({ costStatus: 'reported', costUsd: 0.1 }) },
        now: broken.now,
        onError: ({ error }) => clockErrors.push(error),
      }),
      `priced path: ${broken.name}`,
    ).rejects.toThrow(broken.errorType);
  }
  expect(clockErrors).toEqual([]);

  // store.settle failure on maxPendingAgeMs expiry rejects without invoking onError.
  const settleErrors: unknown[] = [];
  await expect(
    reconcilePendingSpend({
      store: {
        ...ledger.store,
        settle: async () => {
          throw new Error('settle failed on expiry');
        },
      },
      reconcilers: { models: async () => undefined },
      maxPendingAgeMs: 60_000,
      now: () => new Date('2026-11-24T00:10:00.000Z'),
      onError: ({ error }) => settleErrors.push(error),
    }),
  ).rejects.toThrow('settle failed on expiry');
  expect(settleErrors).toEqual([]);
});
