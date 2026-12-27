import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSpooledSpendStore,
  markSpendDiscarded,
  mergeSpendReceipt,
  reconcilePendingSpend,
  type SpendAttempt,
  SpendOutcomeSchema,
  type SpendReceipt,
} from '../src/entrypoints/spend';
import { memorySpendLedger } from './support/spend-ledger';

const T1 = '2026-12-26T10:00:00.000Z';
const T2 = '2026-12-26T10:00:05.000Z';
const T3 = '2026-12-26T10:01:00.000Z';

function makeAttempt(attemptId: string, runId = 'run-1'): SpendAttempt {
  return {
    attemptId,
    gateway: 'openrouter',
    startedAt: T1,
    attribution: {
      purpose: 'live',
      scope: 'tenant-1',
      runId,
    },
    request: {
      method: 'POST',
      origin: 'https://openrouter.ai',
      path: '/api/v1/chat/completions',
    },
  };
}

describe('discarded paid calls in stitchkit/spend', () => {
  test('SpendOutcomeSchema accepts discarded and mergeSpendReceipt transitions succeeded -> discarded while preserving all billing facts', () => {
    expect(SpendOutcomeSchema.parse('discarded')).toBe('discarded');

    const succeeded: SpendReceipt = {
      attemptId: 'att-1',
      rank: 2,
      at: T1,
      outcome: 'succeeded',
      facts: {
        provider: 'openrouter',
        model: 'openai/gpt-4o',
        providerRequestId: 'gen-1',
        inputTokens: 1200,
        outputTokens: 350,
        reasoningTokens: 40,
        cacheReadTokens: 200,
        costUsd: 0.0085,
        costStatus: 'reported',
        durationMs: 920,
      },
    };
    const discardMarker: SpendReceipt = {
      attemptId: 'att-1',
      rank: 2,
      at: T2,
      outcome: 'discarded',
      facts: {
        costStatus: 'pending',
      },
    };

    const merged = mergeSpendReceipt(succeeded, discardMarker);
    expect(merged.outcome).toBe('discarded');
    expect(merged.facts.inputTokens).toBe(1200);
    expect(merged.facts.outputTokens).toBe(350);
    expect(merged.facts.reasoningTokens).toBe(40);
    expect(merged.facts.cacheReadTokens).toBe(200);
    expect(merged.facts.costUsd).toBe(0.0085);
    expect(merged.facts.costStatus).toBe('reported');
    expect(merged.facts.providerRequestId).toBe('gen-1');
    expect(merged.facts.model).toBe('openai/gpt-4o');

    // Idempotent replay keeps exact same outcome and cost.
    const replayed = mergeSpendReceipt(merged, discardMarker);
    expect(replayed.outcome).toBe('discarded');
    expect(replayed.facts.costUsd).toBe(0.0085);
    expect(replayed.facts.costStatus).toBe('reported');
  });

  test('late rank-3 reconciler receipt updates cost without rolling back discarded, and post-reconciliation discard preserves rank-3 cost', () => {
    // Path A: pending cost marked discarded first, then rank-3 reconciler delivers cost with outcome: succeeded.
    const pendingSucceeded: SpendReceipt = {
      attemptId: 'att-pending',
      rank: 2,
      at: T1,
      outcome: 'succeeded',
      facts: {
        providerRequestId: 'gen-pending',
        inputTokens: 500,
        outputTokens: 100,
        costStatus: 'pending',
      },
    };
    const markedDiscarded = mergeSpendReceipt(pendingSucceeded, {
      attemptId: 'att-pending',
      rank: 2,
      at: T2,
      outcome: 'discarded',
      facts: { costStatus: 'pending' },
    });
    expect(markedDiscarded.outcome).toBe('discarded');
    expect(markedDiscarded.facts.costStatus).toBe('pending');

    const rank3Update: SpendReceipt = {
      attemptId: 'att-pending',
      rank: 3,
      at: T3,
      outcome: 'succeeded',
      facts: {
        costUsd: 0.0123,
        costStatus: 'reported',
      },
    };
    const reconciled = mergeSpendReceipt(markedDiscarded, rank3Update);
    expect(reconciled.outcome).toBe('discarded');
    expect(reconciled.facts.costUsd).toBe(0.0123);
    expect(reconciled.facts.costStatus).toBe('reported');
    expect(reconciled.facts.inputTokens).toBe(500);
    expect(reconciled.facts.outputTokens).toBe(100);

    // Path B: rank-3 reconciler already delivered cost, then rank-2 discard arrives later.
    const alreadyReconciled = mergeSpendReceipt(pendingSucceeded, rank3Update);
    expect(alreadyReconciled.outcome).toBe('succeeded');
    const discardedAfterReconcile = mergeSpendReceipt(alreadyReconciled, {
      attemptId: 'att-pending',
      rank: 2,
      at: T3,
      outcome: 'discarded',
      facts: { costStatus: 'pending' },
    });
    expect(discardedAfterReconcile.outcome).toBe('discarded');
    expect(discardedAfterReconcile.facts.costUsd).toBe(0.0123);
    expect(discardedAfterReconcile.facts.costStatus).toBe('reported');
    expect(discardedAfterReconcile.facts.inputTokens).toBe(500);
  });

  test('marking aborted, failed, or refused as discarded never changes the outcome or degrades facts (in either order)', () => {
    for (const nonSuccess of ['aborted', 'failed', 'refused'] as const) {
      const closed: SpendReceipt = {
        attemptId: `att-${nonSuccess}`,
        rank: 2,
        at: T1,
        outcome: nonSuccess,
        facts: {
          costStatus: 'unknown',
          failureCode: `${nonSuccess}-code`,
          inputTokens: 10,
        },
      };
      const discardAttempt: SpendReceipt = {
        attemptId: `att-${nonSuccess}`,
        rank: 2,
        at: T2,
        outcome: 'discarded',
        facts: { costStatus: 'pending' },
      };

      const forward = mergeSpendReceipt(closed, discardAttempt);
      expect(forward.outcome).toBe(nonSuccess);
      expect(forward.facts.costStatus).toBe('unknown');
      expect(forward.facts.failureCode).toBe(`${nonSuccess}-code`);
      expect(forward.facts.inputTokens).toBe(10);

      const reverse = mergeSpendReceipt(discardAttempt, closed);
      expect(reverse.outcome).toBe(nonSuccess);
      expect(reverse.facts.costStatus).toBe('unknown');
      expect(reverse.facts.failureCode).toBe(`${nonSuccess}-code`);
    }
  });

  test('markSpendDiscarded discards only succeeded attempts of a run idempotently and preserves rank-3 reconciliation', async () => {
    const ledger = memorySpendLedger();
    await ledger.store.begin(makeAttempt('att-ok-reported', 'run-superseded'));
    await ledger.store.settle({
      attemptId: 'att-ok-reported',
      rank: 2,
      at: T1,
      outcome: 'succeeded',
      facts: {
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.002,
        costStatus: 'reported',
      },
    });

    await ledger.store.begin(makeAttempt('att-ok-pending', 'run-superseded'));
    await ledger.store.settle({
      attemptId: 'att-ok-pending',
      rank: 2,
      at: T1,
      outcome: 'succeeded',
      facts: {
        providerRequestId: 'gen-2',
        inputTokens: 250,
        outputTokens: 60,
        costStatus: 'pending',
      },
    });

    await ledger.store.begin(makeAttempt('att-aborted', 'run-superseded'));
    await ledger.store.settle({
      attemptId: 'att-aborted',
      rank: 1,
      at: T1,
      outcome: 'aborted',
      facts: { costStatus: 'unknown', failureCode: 'aborted' },
    });

    await ledger.store.begin(makeAttempt('att-failed', 'run-superseded'));
    await ledger.store.settle({
      attemptId: 'att-failed',
      rank: 1,
      at: T1,
      outcome: 'failed',
      facts: { httpStatus: 500, costStatus: 'unknown', failureCode: 'http-500' },
    });

    await ledger.store.begin(makeAttempt('att-other-run', 'run-kept'));
    await ledger.store.settle({
      attemptId: 'att-other-run',
      rank: 2,
      at: T1,
      outcome: 'succeeded',
      facts: {
        inputTokens: 80,
        outputTokens: 10,
        costUsd: 0.001,
        costStatus: 'reported',
      },
    });

    const first = await markSpendDiscarded({
      store: ledger.store,
      runId: 'run-superseded',
      now: () => new Date(T2),
    });
    expect(first).toEqual({
      checked: 4,
      discarded: 2,
      skipped: 2,
      attemptIds: ['att-ok-reported', 'att-ok-pending'],
    });

    expect(ledger.receipts.get('att-ok-reported')?.outcome).toBe('discarded');
    expect(ledger.receipts.get('att-ok-reported')?.facts.costUsd).toBe(0.002);
    expect(ledger.receipts.get('att-ok-reported')?.facts.inputTokens).toBe(100);

    expect(ledger.receipts.get('att-ok-pending')?.outcome).toBe('discarded');
    expect(ledger.receipts.get('att-ok-pending')?.facts.costStatus).toBe('pending');

    expect(ledger.receipts.get('att-aborted')?.outcome).toBe('aborted');
    expect(ledger.receipts.get('att-failed')?.outcome).toBe('failed');
    expect(ledger.receipts.get('att-other-run')?.outcome).toBe('succeeded');

    // Second call is an idempotent no-op (zero extra settle calls).
    const orderBeforeRepeat = ledger.order.length;
    const second = await markSpendDiscarded({
      store: ledger.store,
      runId: 'run-superseded',
      now: () => new Date(T3),
    });
    expect(second).toEqual({
      checked: 4,
      discarded: 0,
      skipped: 4,
      attemptIds: [],
    });
    expect(ledger.order.length).toBe(orderBeforeRepeat);

    // Late rank-3 reconciliation still reconciles att-ok-pending and keeps outcome: discarded.
    const reconciled = await reconcilePendingSpend({
      store: ledger.store,
      reconcilers: {
        openrouter: async (record) =>
          record.attempt.attemptId === 'att-ok-pending'
            ? { costUsd: 0.0045, costStatus: 'reported' }
            : undefined,
      },
      now: () => new Date(T3),
    });
    expect(reconciled).toEqual({ checked: 1, reconciled: 1, stillPending: 0, failed: 0 });
    expect(ledger.receipts.get('att-ok-pending')?.outcome).toBe('discarded');
    expect(ledger.receipts.get('att-ok-pending')?.facts.costUsd).toBe(0.0045);
    expect(ledger.receipts.get('att-ok-pending')?.facts.costStatus).toBe('reported');
  });

  test('markSpendDiscarded supports attemptIds, limit, spooled store forwarding, and rejects invalid arguments', async () => {
    const ledger = memorySpendLedger();
    const dir = mkdtempSync(join(tmpdir(), 'stitchkit-spend-discard-'));
    try {
      const spooled = createSpooledSpendStore({
        store: ledger.store,
        path: join(dir, 'spend.jsonl'),
      });
      await spooled.begin(makeAttempt('att-a', 'run-x'));
      await spooled.settle({
        attemptId: 'att-a',
        rank: 2,
        at: T1,
        outcome: 'succeeded',
        facts: { costUsd: 0.003, costStatus: 'reported' },
      });
      await spooled.begin(makeAttempt('att-b', 'run-x'));
      await spooled.settle({
        attemptId: 'att-b',
        rank: 2,
        at: T1,
        outcome: 'succeeded',
        facts: { costUsd: 0.004, costStatus: 'reported' },
      });

      const limited = await markSpendDiscarded({
        store: spooled,
        attemptIds: ['att-a', 'att-b'],
        limit: 1,
        now: () => new Date(T2),
      });
      expect(limited.checked).toBe(1);
      expect(limited.discarded).toBe(1);
      expect(limited.attemptIds).toEqual(['att-a']);
      expect(ledger.receipts.get('att-a')?.outcome).toBe('discarded');
      expect(ledger.receipts.get('att-b')?.outcome).toBe('succeeded');

      // Negative controls.
      await expect(
        markSpendDiscarded({
          store: { begin: ledger.store.begin, settle: ledger.store.settle },
          runId: 'run-x',
        }),
      ).rejects.toThrow(TypeError);

      await expect(markSpendDiscarded({ store: ledger.store })).rejects.toThrow(
        TypeError,
      );

      await expect(
        markSpendDiscarded({ store: ledger.store, attemptIds: [] }),
      ).rejects.toThrow(TypeError);

      await expect(
        markSpendDiscarded({ store: ledger.store, runId: 'run-x', limit: 0 }),
      ).rejects.toThrow(TypeError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
