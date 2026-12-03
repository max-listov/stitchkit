import {
  type SpendCostStatus,
  type SpendFacts,
  type SpendReceipt,
  SpendReceiptSchema,
} from './schemas';

/** A cost that counts as a fact. `estimated` never does, and `pending`/`unknown` have no number. */
const isFactual = (status: SpendCostStatus) => status === 'reported' || status === 'free';

const RECONCILER_FAILURE_FIELDS = new Set<string>(['failureCode', 'failureMessage']);

function pickFacts(
  facts: SpendFacts,
  options: { readonly dropReconcilerFailure: boolean },
): Partial<SpendFacts> {
  return Object.fromEntries(
    Object.entries(facts).filter(
      ([key, value]) =>
        value !== undefined &&
        (!options.dropReconcilerFailure || !RECONCILER_FAILURE_FIELDS.has(key)),
    ),
  );
}

type CostFields = Pick<SpendFacts, 'costStatus' | 'costUsd'>;

function costOf(facts: SpendFacts): CostFields {
  return {
    costStatus: facts.costStatus,
    ...(facts.costUsd !== undefined &&
      facts.costStatus !== 'pending' &&
      facts.costStatus !== 'unknown' && { costUsd: facts.costUsd }),
  };
}

/** A factual cost is never replaced by a non-factual one; otherwise the newer observer decides. */
function mergedCost(older: SpendFacts, newer: SpendFacts): CostFields {
  if (isFactual(older.costStatus) && !isFactual(newer.costStatus)) return costOf(older);
  return costOf(newer);
}

/**
 * Fold a receipt into what is known of its attempt. Monotone, so replays and
 * out-of-order delivery converge: a field the higher-ranked receipt knows wins, a
 * field it does not know keeps the other's value, a closed outcome never returns
 * to `pending`, and a provider-reported cost is never erased by a later guess.
 * Equal ranks: the receipt with the later `at` wins, whatever order they arrive in
 * (and a factual cost breaks an exact-timestamp tie). A non-factual rank-3
 * reconciler receipt never overwrites or leaves behind a reconciler `failureCode` /
 * `failureMessage` alongside a factual (`reported` or `free`) cost, while transport
 * failure codes from ranks 1–2 stay intact. An `orphaned` close (a sweep found
 * nothing) never replaces a real one. Fields are ranked by receipt, not each: it
 * assumes one transport-side receipt per attempt (the gateway writes exactly one),
 * followed by reconciler receipts.
 */
export function mergeSpendReceipt(
  previous: SpendReceipt | undefined,
  next: SpendReceipt,
): SpendReceipt {
  const incoming = SpendReceiptSchema.parse(next);
  if (previous === undefined) return incoming;
  const known = SpendReceiptSchema.parse(previous);
  if (known.attemptId !== incoming.attemptId)
    throw new TypeError('A spend receipt merges only with its own attempt');
  // An orphan says only that nothing came back: it never replaces a close, and
  // whatever does come back replaces it whole.
  if (incoming.outcome === 'orphaned') return known;
  if (known.outcome === 'orphaned') return incoming;
  const incomingAt = Date.parse(incoming.at);
  const knownAt = Date.parse(known.at);
  const newerWins =
    incoming.rank > known.rank ||
    (incoming.rank === known.rank &&
      (incomingAt > knownAt ||
        (incomingAt === knownAt &&
          (!isFactual(known.facts.costStatus) || isFactual(incoming.facts.costStatus)))));
  const [older, newer] = newerWins ? [known, incoming] : [incoming, known];
  const olderFactual = isFactual(older.facts.costStatus);
  const newerFactual = isFactual(newer.facts.costStatus);
  const baseFacts = pickFacts(older.facts, {
    dropReconcilerFailure: older.rank === 3 && !olderFactual && newerFactual,
  });
  const newerFacts = pickFacts(newer.facts, {
    dropReconcilerFailure: newer.rank === 3 && olderFactual && !newerFactual,
  });
  const facts: SpendFacts = {
    ...baseFacts,
    ...newerFacts,
    costStatus: newer.facts.costStatus,
  };
  const outcome =
    newer.outcome === 'pending' && older.outcome !== 'pending' ? older.outcome : newer.outcome;
  const cost = mergedCost(older.facts, newer.facts);
  const { costUsd: _dropped, ...withoutCost } = facts;
  return SpendReceiptSchema.parse({
    attemptId: known.attemptId,
    rank: newerWins ? incoming.rank : known.rank,
    at: newer.at,
    outcome,
    facts: { ...withoutCost, ...cost },
  });
}
