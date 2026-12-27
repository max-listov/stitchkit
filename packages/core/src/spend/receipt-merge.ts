import {
  type SpendCostStatus,
  type SpendFacts,
  type SpendOutcome,
  type SpendReceipt,
  SpendReceiptSchema,
} from './schemas';

/** A cost that counts as a fact. `estimated` never does, and `pending`/`unknown` have no number. */
const isFactual = (status: SpendCostStatus) => status === 'reported' || status === 'free';

/** A real close from the gateway or provider, as opposed to `pending` or an orphan sweep. */
const isRealClose = (outcome: SpendOutcome) =>
  outcome !== 'pending' && outcome !== 'orphaned';

/** A non-success real close that can never be reclassified as `discarded`. */
const isNonSuccessClose = (outcome: SpendOutcome) =>
  outcome === 'failed' || outcome === 'aborted' || outcome === 'refused';

/** Monotone finality order: `pending` < `orphaned` < real close. */
function outcomeOrder(outcome: SpendOutcome): 0 | 1 | 2 {
  if (outcome === 'pending') return 0;
  if (outcome === 'orphaned') return 1;
  return 2;
}

/**
 * Merge two outcomes monotonically: `pending` < `orphaned` < real close, and
 * `discarded` refines `succeeded` in either order so late rank-3 reconciliation
 * never rolls a discarded call back to `succeeded`.
 */
function mergeOutcome(older: SpendOutcome, newer: SpendOutcome): SpendOutcome {
  if (older === newer) return newer;
  if (
    (older === 'discarded' && newer === 'succeeded') ||
    (older === 'succeeded' && newer === 'discarded')
  ) {
    return 'discarded';
  }
  return outcomeOrder(older) > outcomeOrder(newer) ? older : newer;
}

const RECONCILER_FAILURE_FIELDS = new Set<string>(['failureCode', 'failureMessage']);

function pickFacts(
  facts: SpendFacts,
  options: {
    readonly dropReconcilerFailure: boolean;
    readonly dropOrphanFailure: boolean;
  },
): Partial<SpendFacts> {
  return Object.fromEntries(
    Object.entries(facts).filter(
      ([key, value]) =>
        value !== undefined &&
        (!options.dropReconcilerFailure || !RECONCILER_FAILURE_FIELDS.has(key)) &&
        (!options.dropOrphanFailure || !(key === 'failureCode' && value === 'orphaned')),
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
 * Total precedence between two receipts of the same attempt: higher rank wins; at rank 1 a real
 * close outranks `pending` and `orphaned` regardless of timestamp (so a later sweep never overrides
 * a real transport close); otherwise equal ranks compare `at`, then factual cost, then outcome
 * finality (`pending` < `orphaned` < real close).
 */
function incomingWins(
  known: SpendReceipt,
  incoming: SpendReceipt,
  knownAt: number,
  incomingAt: number,
): boolean {
  if (incoming.rank !== known.rank) return incoming.rank > known.rank;
  if (
    incoming.rank === 1 &&
    isRealClose(incoming.outcome) !== isRealClose(known.outcome)
  ) {
    return isRealClose(incoming.outcome);
  }
  if (incomingAt !== knownAt) return incomingAt > knownAt;
  const incomingFactual = isFactual(incoming.facts.costStatus);
  const knownFactual = isFactual(known.facts.costStatus);
  if (incomingFactual !== knownFactual) return incomingFactual;
  const incomingOutcome = outcomeOrder(incoming.outcome);
  const knownOutcome = outcomeOrder(known.outcome);
  if (incomingOutcome !== knownOutcome) return incomingOutcome > knownOutcome;
  return true;
}

/**
 * Fold a receipt into what is known of its attempt. Monotone, so replays and
 * out-of-order delivery converge: a field the higher-ranked receipt knows wins, a
 * field it does not know keeps the other's value, outcomes advance strictly along
 * `pending` < `orphaned` < real close (`succeeded` / `failed` / `aborted` /
 * `refused`), and a provider-reported cost is never erased by a later guess.
 * At equal rank, rank-1 real closes outrank `pending` and `orphaned` regardless
 * of `at`; otherwise equal ranks resolve by later `at`, breaking exact-timestamp
 * ties by factual cost and then outcome finality. A non-factual rank-3
 * reconciler receipt never overwrites or leaves behind a reconciler `failureCode` /
 * `failureMessage` alongside a factual (`reported` or `free`) cost, while transport
 * failure codes from ranks 1–2 stay intact. An `orphaned` sweep closes a `pending`
 * attempt even when a `pending` receipt of any rank already exists, never returns
 * to `pending`, and never replaces a real close — when a real close supersedes
 * `orphaned`, `failureCode: 'orphaned'` is dropped while higher-ranked facts and
 * factual costs remain intact. Fields are ranked by receipt, not each: it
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
  // A non-success close (`failed`, `aborted`, `refused`) is never reclassified as `discarded`
  // and must not have its failure/cost facts overwritten by a discard marker.
  if (isNonSuccessClose(known.outcome) && incoming.outcome === 'discarded') return known;
  if (known.outcome === 'discarded' && isNonSuccessClose(incoming.outcome)) {
    return incoming;
  }
  const incomingAt = Date.parse(incoming.at);
  const knownAt = Date.parse(known.at);
  const newerWins = incomingWins(known, incoming, knownAt, incomingAt);
  const [older, newer] = newerWins ? [known, incoming] : [incoming, known];
  const olderFactual = isFactual(older.facts.costStatus);
  const newerFactual = isFactual(newer.facts.costStatus);
  const baseFacts = pickFacts(older.facts, {
    dropReconcilerFailure: older.rank === 3 && !olderFactual && newerFactual,
    dropOrphanFailure: older.outcome === 'orphaned' && isRealClose(newer.outcome),
  });
  const newerFacts = pickFacts(newer.facts, {
    dropReconcilerFailure: newer.rank === 3 && olderFactual && !newerFactual,
    dropOrphanFailure: newer.outcome === 'orphaned' && isRealClose(older.outcome),
  });
  const facts: SpendFacts = {
    ...baseFacts,
    ...newerFacts,
    costStatus: newer.facts.costStatus,
  };
  const outcome = mergeOutcome(older.outcome, newer.outcome);
  const cost = mergedCost(older.facts, newer.facts);
  const { costUsd: _dropped, ...withoutCost } = facts;
  return SpendReceiptSchema.parse({
    attemptId: known.attemptId,
    rank: newer.rank,
    at: newer.at,
    outcome,
    facts: { ...withoutCost, ...cost },
  });
}
