import { abortReason, linkAbortSignals } from '../internal/abort-race';
import { assertPositiveSafeInteger } from '../internal/positive-integer';

export interface MapConcurrentlyOptions<T, R> {
  /** How many calls of `run` may be open at once, one or more. */
  readonly limit: number;
  /** Stops the work: nothing further starts, and the caller gets this signal's reason. */
  readonly signal?: AbortSignal;
  /** `signal` aborts when the caller stops the work or an item before this one fails. */
  readonly run: (
    item: T,
    context: { readonly index: number; readonly signal: AbortSignal },
  ) => Promise<R>;
}

/**
 * Run one task per item, at most `limit` at once, and answer in the order of `items`.
 *
 * It fails as a loop over the items would: with the error of the first item in the list that
 * fails, whichever failed first by the clock. After a failure nothing further starts, the open
 * calls of later items are told through their signal and those of earlier items run on, because
 * one of them may be the first. The error is thrown once all have ended, so no call outlives the
 * one that made it.
 */
export async function mapConcurrently<T, R>(
  items: readonly T[],
  options: MapConcurrentlyOptions<T, R>,
): Promise<R[]> {
  assertPositiveSafeInteger('mapConcurrently limit', options.limit, RangeError);
  const results = new Map<number, R>();
  const open = new Map<number, AbortController>();
  // Later items are stopped by a failure, so each next failure is of an earlier item.
  const failures: unknown[] = [];
  const queue = items.entries();
  const worker = async (): Promise<void> => {
    // One iterator for all workers, so each item is taken once.
    for (const [index, item] of queue) {
      if (failures.length > 0 || options.signal?.aborted) return;
      const stop = new AbortController();
      const { signal, release } = linkAbortSignals(options.signal, stop.signal);
      open.set(index, stop);
      try {
        results.set(index, await options.run(item, { index, signal }));
      } catch (error) {
        // What fails after it was stopped fails because of that.
        if (signal.aborted) return;
        failures.push(error);
        for (const [later, call] of open) if (later > index) call.abort(error);
      } finally {
        open.delete(index);
        release();
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(options.limit, items.length) }, worker),
  );
  if (options.signal?.aborted) throw abortReason(options.signal);
  if (failures.length > 0) throw failures.at(-1);
  return [...results].sort(([left], [right]) => left - right).map(([, result]) => result);
}
