import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { isRecord, withoutUndefined } from '../internal/typed';
import { mergeSpendReceipt } from './receipt-merge';
import {
  type SpendFacts,
  SpendFactsSchema,
  type SpendLedgerStore,
  type SpendReceipt,
  type SpendRecord,
  SpendTimestampSchema,
} from './schemas';

/**
 * Ask one provider what an attempt cost, after the fact (OpenRouter's
 * `GET /api/v1/generation?id=`). `undefined` — not known yet, try again later;
 * facts with `costStatus: 'unknown'` — it will not be known, stop asking.
 */
export type SpendReconciler = (
  record: SpendRecord,
) => Promise<Partial<SpendFacts> | undefined>;

/** The ledger and the per-gateway reconcilers of one reconciliation pass. */
export interface ReconcilePendingSpendOptions {
  store: SpendLedgerStore;
  /** By gateway name; a pending attempt of a gateway without one is left as it is. */
  reconcilers: Readonly<Record<string, SpendReconciler>>;
  limit?: number;
  /**
   * Once a pending attempt has waited at least this many milliseconds since its
   * latest receipt (`record.receipt.at`, or `record.attempt.startedAt` when no
   * receipt exists) and its reconciler still returns `undefined`, settle it as
   * `costStatus: 'unknown'` with `failureCode: 'price-never-reported'` instead
   * of leaving it `pending` forever.
   */
  maxPendingAgeMs?: number;
  now?: () => Date;
  /** A reconciler that threw or returned invalid facts, an invalid record timestamp, or a receipt-merge failure: the attempt stays pending, and here is why (for `reconcileError`). */
  onError?: (failure: { record: SpendRecord; error: unknown }) => void;
}

/** What one reconciliation pass did: checked, reconciled, still pending, failed. */
export interface SpendReconcileResult {
  checked: number;
  reconciled: number;
  stillPending: number;
  failed: number;
}

function readCheckedAt(now: () => Date): {
  readonly epoch: number;
  readonly iso: string;
} {
  const value: unknown = now();
  if (!isRecord(value)) {
    throw new TypeError(
      `reconcilePendingSpend now() must return a Date, received ${String(value)}`,
    );
  }
  const getTime: unknown = Reflect.get(value, 'getTime');
  const toISOString: unknown = Reflect.get(value, 'toISOString');
  if (typeof getTime !== 'function' || typeof toISOString !== 'function') {
    throw new TypeError(
      `reconcilePendingSpend now() must return a Date, received ${String(value)}`,
    );
  }
  const epoch: unknown = Reflect.apply(getTime, value, []);
  if (typeof epoch !== 'number' || !Number.isFinite(epoch)) {
    throw new RangeError('reconcilePendingSpend now() returned an invalid Date');
  }
  const iso: unknown = Reflect.apply(toISOString, value, []);
  if (typeof iso !== 'string') {
    throw new TypeError('reconcilePendingSpend now() must return a Date');
  }
  const parsedIso = SpendTimestampSchema.safeParse(iso);
  if (!parsedIso.success || Date.parse(parsedIso.data) !== epoch) {
    throw new RangeError('reconcilePendingSpend now() returned an invalid Date');
  }
  return { epoch, iso: parsedIso.data };
}

function parsePendingSinceEpoch(record: SpendRecord): number {
  const since = record.receipt?.at ?? record.attempt.startedAt;
  const parsed = SpendTimestampSchema.safeParse(since);
  if (!parsed.success) {
    throw new TypeError(
      `Spend record "${record.attempt.attemptId}" has an invalid timestamp: ${String(since)}`,
    );
  }
  const sinceEpoch = Date.parse(parsed.data);
  if (!Number.isFinite(sinceEpoch)) {
    throw new TypeError(
      `Spend record "${record.attempt.attemptId}" has an unparseable timestamp: ${parsed.data}`,
    );
  }
  return sinceEpoch;
}

/**
 * One pass over the attempts whose cost is still `pending`: each reconciler's
 * answer is settled as a rank-3 receipt, merged so it only ever adds what the
 * provider now knows. When `maxPendingAgeMs` is set and a reconciler still
 * returns `undefined` once at least that many milliseconds have passed since
 * `record.receipt.at` (or `record.attempt.startedAt` when no receipt exists),
 * the attempt is settled as `costStatus: 'unknown'` with
 * `failureCode: 'price-never-reported'`. A reconciler that throws or returns
 * invalid facts, an invalid record timestamp, or a receipt-merge failure is
 * counted and its attempt stays pending for the next pass.
 */
export async function reconcilePendingSpend(
  options: ReconcilePendingSpendOptions,
): Promise<SpendReconcileResult> {
  const { store, maxPendingAgeMs } = options;
  if (!store.pendingCosts)
    throw new TypeError('reconcilePendingSpend needs a store with pendingCosts');
  assertPositiveSafeInteger('maxPendingAgeMs', maxPendingAgeMs);
  const now = options.now ?? (() => new Date());
  const result: SpendReconcileResult = {
    checked: 0,
    reconciled: 0,
    stillPending: 0,
    failed: 0,
  };
  for (const record of await store.pendingCosts({ limit: options.limit ?? 100 })) {
    result.checked += 1;
    const reconcile = options.reconcilers[record.attempt.gateway];
    if (!reconcile) {
      result.stillPending += 1;
      continue;
    }
    let learned: Partial<SpendFacts> | undefined;
    try {
      learned = await reconcile(record);
      if (learned !== undefined && !isRecord(learned)) {
        throw new TypeError('Spend reconciler must return a facts object or undefined');
      }
    } catch (error) {
      result.failed += 1;
      options.onError?.({ record, error });
      continue;
    }
    if (learned === undefined && maxPendingAgeMs === undefined) {
      result.stillPending += 1;
      continue;
    }
    const checkedAt = readCheckedAt(now);
    let receipt: SpendReceipt;
    try {
      const facts: Partial<SpendFacts> | undefined =
        learned ??
        (maxPendingAgeMs !== undefined &&
        checkedAt.epoch - parsePendingSinceEpoch(record) >= maxPendingAgeMs
          ? { costStatus: 'unknown', failureCode: 'price-never-reported' }
          : undefined);
      if (facts === undefined) {
        result.stillPending += 1;
        continue;
      }
      receipt = mergeSpendReceipt(record.receipt, {
        attemptId: record.attempt.attemptId,
        rank: 3,
        at: checkedAt.iso,
        outcome: record.receipt?.outcome ?? 'pending',
        facts: SpendFactsSchema.parse({
          costStatus: 'unknown',
          ...withoutUndefined(facts),
        }),
      });
    } catch (error) {
      result.failed += 1;
      options.onError?.({ record, error });
      continue;
    }
    await store.settle(receipt);
    result.reconciled += 1;
  }
  return result;
}

/**
 * Close attempts nobody closed: their process died between the call and its
 * receipt. Each becomes `orphaned` with an `unknown` cost — never a guessed zero.
 */
export async function closeOrphanedSpend(options: {
  store: SpendLedgerStore;
  olderThanMs: number;
  limit?: number;
  now?: () => Date;
}): Promise<number> {
  const { store } = options;
  if (!store.openAttempts)
    throw new TypeError('closeOrphanedSpend needs a store with openAttempts');
  const now = (options.now ?? (() => new Date()))();
  const open = await store.openAttempts({
    startedBefore: new Date(now.getTime() - options.olderThanMs).toISOString(),
    limit: options.limit ?? 100,
  });
  for (const attempt of open)
    await store.settle({
      attemptId: attempt.attemptId,
      rank: 1,
      at: now.toISOString(),
      outcome: 'orphaned',
      facts: { costStatus: 'unknown', failureCode: 'orphaned' },
    });
  return open.length;
}
