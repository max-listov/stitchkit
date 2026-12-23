/**
 * The difference between two answers to the same watched read.
 *
 * A watched read publishes the whole value on every change. For a small answer
 * that is the right thing — a difference has its own overhead, and below a few
 * hundred bytes the difference is the larger message. For a large one it is not:
 * the case this exists for is a ~75 KB list answer in which two timestamps move,
 * republished every fifteen seconds, which is a megabyte of socket per
 * subscriber per minute to carry a hundred bytes of news.
 *
 * ## What it is, and what it deliberately is not
 *
 * It is a *structural* difference over parsed JSON: objects by changed and
 * removed key, arrays by runs copied from the previous value plus the elements
 * that are genuinely new. It is not a text diff and not a patch format from
 * elsewhere (JSON Patch, RFC 7386 merge patch): both of those lose the one
 * property this has to keep — an array that shifted by one element must cost one
 * op, not N. RFC 7386 additionally cannot express removing an array element or
 * distinguish `null` from "delete", and a watched read's value is arbitrary
 * application JSON where both are ordinary.
 *
 * ## The rule that makes it safe to use
 *
 * **A difference that is not smaller than the value is not sent.** Every caller
 * measures — {@link watchDeltaWins} — because a difference can be larger: a list that
 * was replaced wholesale produces one `put` per element plus the framing. There
 * is no shape of value for which sending the delta is the only option, so the
 * failure mode of a bad diff is a wasted comparison, never a bigger frame.
 *
 * ## Fidelity
 *
 * `applyWatchDelta(previous, watchDiff(previous, next))` reconstructs `next` exactly, for every
 * value that survives `JSON.parse(JSON.stringify(x))` — which is every value a
 * contract read can return, because it crossed a socket to get here. The
 * property test over random pairs is the standing proof; it is a property rather
 * than examples because the interesting inputs are the ones nobody thinks to
 * write down.
 *
 * → the hub applies this per subscriber (`application/watch-hub`), the client
 * reassembles (`live/watch-client`).
 */

import { z } from 'zod';
import { serializeCanonicalJson } from '../internal/canonical-json';
import { setOwnMember } from '../internal/own-member';
import { isRecord } from '../internal/typed';

/** One step of rebuilding an array from the previous one. */
export type WatchArrayOp =
  /** Take `count` elements from the previous array starting at `from`. */
  | { readonly o: 'copy'; readonly from: number; readonly count: number }
  /** Take the element at `from` and apply a difference to it. */
  | { readonly o: 'patch'; readonly from: number; readonly d: WatchDelta }
  /** An element with no counterpart in the previous array. */
  | { readonly o: 'put'; readonly v: unknown };

/** The difference between two values. */
export type WatchDelta =
  /** Replace wholesale — the two values have nothing to share. */
  | { readonly t: 'set'; readonly v: unknown }
  | {
      readonly t: 'obj';
      /** Per changed or added key, the difference to apply to it. */
      readonly set?: Readonly<Record<string, WatchDelta>>;
      /** Keys present before and gone now. */
      readonly drop?: readonly string[];
    }
  | { readonly t: 'arr'; readonly ops: readonly WatchArrayOp[] };

export const WatchDeltaSchema: z.ZodType<WatchDelta> = z.lazy(() =>
  z.union([
    z.object({ t: z.literal('set'), v: z.unknown() }),
    z.object({
      t: z.literal('obj'),
      set: z.record(z.string(), WatchDeltaSchema).optional(),
      drop: z.array(z.string()).optional(),
    }),
    z.object({ t: z.literal('arr'), ops: z.array(WatchArrayOpSchema) }),
  ]),
);

export const WatchArrayOpSchema: z.ZodType<WatchArrayOp> = z.lazy(() =>
  z.union([
    z.object({
      o: z.literal('copy'),
      from: z.number().int().nonnegative(),
      count: z.number().int().positive(),
    }),
    z.object({
      o: z.literal('patch'),
      from: z.number().int().nonnegative(),
      d: WatchDeltaSchema,
    }),
    z.object({ o: z.literal('put'), v: z.unknown() }),
  ]),
);

const hasEnumerableOwn = (record: Record<string, unknown>, key: string): boolean =>
  Object.prototype.propertyIsEnumerable.call(record, key);

function isOmittedInObject(value: unknown): boolean {
  if (value === undefined || typeof value === 'symbol') return true;
  if (typeof value === 'function') return JSON.stringify(value) === undefined;
  return false;
}

/**
 * The identity of one array element as a canonical string — key order
 * normalised, JSON-omitted elements (`undefined`, plain functions, symbols)
 * normalised to `'null'` just as `serializeCanonicalJson([item])` does.
 */
function arrayElementSignature(value: unknown, cache: WeakMap<object, string>): string {
  if (isOmittedInObject(value)) return 'null';
  return serializeCanonicalJson(value, cache);
}

/**
 * The difference from `previous` to `next`, or `undefined` when they are equal.
 *
 * `undefined` is a real answer and the caller must handle it: a re-read that
 * produced the same bytes has no news in it, and the hub already declines to
 * publish one. It is returned rather than an empty delta so that "nothing
 * changed" cannot be confused with "everything at the top level was replaced by
 * an empty object".
 */
export function watchDiff(previous: unknown, next: unknown): WatchDelta | undefined {
  if (Object.is(previous, next)) return undefined;
  return diffValue(previous, next, new WeakMap());
}

function diffValue(
  previous: unknown,
  next: unknown,
  cache: WeakMap<object, string>,
): WatchDelta | undefined {
  if (Object.is(previous, next)) return undefined;
  if (Array.isArray(previous) && Array.isArray(next))
    return arrayDiff(previous, next, cache);
  if (isRecord(previous) && isRecord(next)) return objectDiff(previous, next, cache);
  if (typeof previous === 'function' || typeof next === 'function') {
    return serializeCanonicalJson(previous, cache) === serializeCanonicalJson(next, cache)
      ? undefined
      : { t: 'set', v: next };
  }
  if (
    isRecord(previous) ||
    Array.isArray(previous) ||
    isRecord(next) ||
    Array.isArray(next)
  ) {
    return { t: 'set', v: next };
  }
  if (previous === next || JSON.stringify(previous) === JSON.stringify(next)) {
    return undefined;
  }
  return { t: 'set', v: next };
}

function objectDiff(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
  cache: WeakMap<object, string>,
): WatchDelta | undefined {
  const set: Record<string, WatchDelta> = {};
  const drop: string[] = [];
  for (const key of Object.keys(next)) {
    const nextValue = next[key];
    if (isOmittedInObject(nextValue)) continue;
    if (!hasEnumerableOwn(previous, key) || isOmittedInObject(previous[key])) {
      setOwnMember(set, key, { t: 'set', v: nextValue });
      continue;
    }
    const nested = diffValue(previous[key], nextValue, cache);
    if (nested !== undefined) setOwnMember(set, key, nested);
  }
  for (const key of Object.keys(previous)) {
    if (isOmittedInObject(previous[key])) continue;
    if (!hasEnumerableOwn(next, key) || isOmittedInObject(next[key])) drop.push(key);
  }
  const hasSet = Object.keys(set).length > 0;
  if (!hasSet && drop.length === 0) return undefined;
  return {
    t: 'obj',
    ...(hasSet && { set }),
    ...(drop.length > 0 && { drop }),
  };
}

/**
 * Arrays by runs, so a window that slid costs one op rather than N.
 *
 * The walk is greedy, and the order of its attempts is the
 * whole design. First it strips identical prefix and suffix runs by `Object.is`
 * without serialising them. Over the remaining middle slice, it tries to
 * *continue* the run it is already copying:
 * that is what turns "drop k from the head, append a tail" — the shape every
 * paged and tailing list has — into one `copy` plus the new elements, and it is
 * the reason this is not a plain longest-common-subsequence, which would find
 * the same elements but not cheaply express them as runs. Second it looks the
 * element up by identity anywhere in the previous middle slice, which is what carries a
 * reordering without resending the elements that merely moved. Only then does it
 * fall back to a difference against the element sitting at the cursor, provided
 * that value is not needed by a later exact match, and finally to sending the
 * element. Remaining signature counts protect those future copies from patches.
 * Each identity bucket has a forward-only offset: even interleaved duplicates
 * visit each previous index at most once during lookup. Matching is linear in
 * array length after canonical signatures are computed, with linear workspace.
 *
 * Greedy is a deliberate limit, not an oversight: an optimal alignment is
 * quadratic, and the caller measures the result anyway — a worse alignment can
 * only lose the size comparison and send the value.
 */
function arrayDiff(
  previous: readonly unknown[],
  next: readonly unknown[],
  cache: WeakMap<object, string>,
): WatchDelta | undefined {
  const minLength = Math.min(previous.length, next.length);
  let prefix = 0;
  while (prefix < minLength && Object.is(previous[prefix], next[prefix])) {
    prefix += 1;
  }
  if (prefix === previous.length && prefix === next.length) return undefined;

  let suffix = 0;
  const maxSuffix = minLength - prefix;
  while (
    suffix < maxSuffix &&
    Object.is(previous[previous.length - 1 - suffix], next[next.length - 1 - suffix])
  ) {
    suffix += 1;
  }

  const prevEnd = previous.length - suffix;
  const nextEnd = next.length - suffix;
  const prevMidLen = prevEnd - prefix;
  const nextMidLen = nextEnd - prefix;

  const ops: WatchArrayOp[] = [];
  const appendCopy = (from: number, count: number): void => {
    if (count <= 0) return;
    const last = ops.at(-1);
    if (last?.o === 'copy' && last.from + last.count === from) {
      ops[ops.length - 1] = { o: 'copy', from: last.from, count: last.count + count };
      return;
    }
    ops.push({ o: 'copy', from, count });
  };

  appendCopy(0, prefix);
  if (prevMidLen === 0) {
    for (let index = prefix; index < nextEnd; index += 1)
      ops.push({ o: 'put', v: next[index] });
    appendCopy(prevEnd, suffix);
    return { t: 'arr', ops };
  }
  if (nextMidLen === 0) {
    appendCopy(prevEnd, suffix);
    return { t: 'arr', ops };
  }

  const previousSignatures: string[] = [];
  for (let index = prefix; index < prevEnd; index += 1) {
    previousSignatures.push(arrayElementSignature(previous[index], cache));
  }
  const nextSignatures: string[] = [];
  let middleEqual = prevMidLen === nextMidLen;
  for (let index = prefix; index < nextEnd; index += 1) {
    const sig = arrayElementSignature(next[index], cache);
    if (middleEqual && sig !== previousSignatures[index - prefix]) middleEqual = false;
    nextSignatures.push(sig);
  }
  if (middleEqual) return undefined;

  const remaining = new Map<string, number>();
  for (const sig of nextSignatures) remaining.set(sig, (remaining.get(sig) ?? 0) + 1);
  const positions = new Map<string, number[]>();
  previousSignatures.forEach((sig, offsetIndex) => {
    const prevIndex = prefix + offsetIndex;
    const bucket = positions.get(sig);
    if (bucket) bucket.push(prevIndex);
    else positions.set(sig, [prevIndex]);
  });
  const offsets = new Map<string, number>();
  const taken = new Set<number>();
  let cursor = prefix;

  for (const [offsetIndex, wanted] of nextSignatures.entries()) {
    const element = next[prefix + offsetIndex];
    remaining.set(wanted, (remaining.get(wanted) ?? 0) - 1);
    // 1. Continue the run in progress within the middle slice.
    const last = ops.at(-1);
    const continuation = last?.o === 'copy' ? last.from + last.count : undefined;
    if (
      continuation !== undefined &&
      continuation >= prefix &&
      continuation < prevEnd &&
      previousSignatures[continuation - prefix] === wanted &&
      !taken.has(continuation)
    ) {
      taken.add(continuation);
      appendCopy(continuation, 1);
      cursor = continuation + 1;
      continue;
    }
    // 2. The same element somewhere else in the middle slice — a move, not a rewrite.
    const bucket = positions.get(wanted);
    let offset = offsets.get(wanted) ?? 0;
    let found = bucket?.[offset];
    while (found !== undefined && taken.has(found)) {
      offset += 1;
      found = bucket?.[offset];
    }
    offsets.set(wanted, found === undefined ? offset : offset + 1);
    if (found !== undefined) {
      taken.add(found);
      appendCopy(found, 1);
      cursor = found + 1;
      continue;
    }
    // 3. Patch only a middle base that no later exact match needs.
    const candidate = cursor < prevEnd ? previousSignatures[cursor - prefix] : undefined;
    const counterpart =
      candidate !== undefined && !taken.has(cursor) && !remaining.get(candidate)
        ? cursor
        : undefined;
    const nested =
      counterpart === undefined
        ? undefined
        : diffValue(previous[counterpart], element, cache);
    if (counterpart !== undefined && nested !== undefined) {
      taken.add(counterpart);
      ops.push({ o: 'patch', from: counterpart, d: nested });
      cursor = counterpart + 1;
      continue;
    }
    // 4. New.
    ops.push({ o: 'put', v: element });
  }
  appendCopy(prevEnd, suffix);
  return { t: 'arr', ops };
}

/**
 * Rebuild the new value from the old one and a difference.
 *
 * **Throws when the difference does not fit the value it was given.** That is
 * the contract, and the reason it is not a tolerant merge: a difference applied
 * to the wrong base produces a plausible object that is not what the server
 * holds, and a watched read whose face is quietly wrong is the exact failure the
 * revision and the fingerprint exist to prevent. The caller catches and
 * resynchronises that one key.
 */
export function applyWatchDelta(previous: unknown, delta: WatchDelta): unknown {
  if (delta.t === 'set') return delta.v;
  if (delta.t === 'obj') {
    if (!isRecord(previous))
      throw new Error('an object difference needs an object to apply to');
    const result: Record<string, unknown> = { ...previous };
    for (const key of delta.drop ?? []) delete result[key];
    for (const [key, nested] of Object.entries(delta.set ?? {})) {
      setOwnMember(
        result,
        key,
        applyWatchDelta(Object.hasOwn(result, key) ? result[key] : undefined, nested),
      );
    }
    return result;
  }
  if (!Array.isArray(previous))
    throw new Error('an array difference needs an array to apply to');
  const result: unknown[] = [];
  for (const op of delta.ops) {
    if (op.o === 'put') {
      result.push(op.v);
      continue;
    }
    if (op.from >= previous.length) {
      throw new Error(
        `the difference reads element ${op.from} of an array of ${previous.length}`,
      );
    }
    if (op.o === 'patch') {
      result.push(applyWatchDelta(previous[op.from], op.d));
      continue;
    }
    if (op.from + op.count > previous.length) {
      throw new Error(
        `the difference copies ${op.count} from ${op.from} of an array of ${previous.length}`,
      );
    }
    result.push(...previous.slice(op.from, op.from + op.count));
  }
  return result;
}

/**
 * Whether sending the difference actually saves anything.
 *
 * Measured on the encoded length of both, because that is what crosses the
 * socket — a delta with fewer *nodes* can still be the longer message once its
 * framing is written out. Ties go to the value: identical cost, one fewer thing
 * that can go wrong at the other end.
 */
export function watchDeltaWins(delta: WatchDelta, value: unknown): boolean {
  return JSON.stringify(delta).length < (JSON.stringify(value) ?? 'null').length;
}
