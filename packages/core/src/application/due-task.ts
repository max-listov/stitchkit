import { type BackoffPolicy, createBackoff } from '../internal/backoff';
import { createCoalescedTask } from '../internal/coalesced-task';
import { monotonicTimerClock, scheduleAt } from '../internal/timers';

/** The pause after a pass that failed as a whole, when nobody will tell that it can work again. */
const FAILED: BackoffPolicy = { minDelayMs: 1_000, maxDelayMs: 30_000, jitter: 0 };

export interface DueTask {
  /** Something changed: a pass runs now, or once more after the one that is running. */
  wake(): void;
  stop(): void;
}

/**
 * A job that runs when it is told of a change, and at the next moment it names itself. It has no
 * timer while nothing waits.
 */
export function createDueTask(config: {
  /** One pass. Resolves with the milliseconds until something falls due, `undefined` when nothing does. */
  readonly run: () => Promise<number | undefined>;
  readonly onError: (error: unknown) => void;
}): DueTask {
  let isStopped = false;
  let dueInMs: number | undefined;
  let due: { cancel(): void } | undefined;
  const task = createCoalescedTask({
    async run() {
      dueInMs = undefined;
      dueInMs = await config.run();
    },
    active: () => !isStopped,
    onError: config.onError,
    keepAlive: true,
    backoff: FAILED,
    onIdle() {
      due?.cancel();
      if (isStopped || task.pending || dueInMs === undefined) return;
      due = scheduleAt(monotonicTimerClock, performance.now() + dueInMs, task.trigger);
    },
  });
  return {
    wake: task.trigger,
    stop() {
      isStopped = true;
      due?.cancel();
      task.close();
    },
  };
}

/**
 * The pause of something that fails beside work that goes on. Tell it after each pass whether it
 * failed; it answers how long until the next try. Only a try at its own turn makes the pause longer,
 * not a pass that came for something else.
 */
export function createOwnPause(
  policy: BackoffPolicy,
): (failed: boolean) => number | undefined {
  const backoff = createBackoff(policy);
  let until: number | undefined;
  return (failed) => {
    const now = performance.now();
    if (!failed) {
      backoff.reset();
      until = undefined;
      return undefined;
    }
    if (until === undefined || now >= until) until = now + backoff.next();
    return until - now;
  };
}

/** Milliseconds from `now` until the first of these moments, `undefined` when there is none. */
export function untilFirst(moments: Iterable<number>, now: Date): number | undefined {
  let first = Number.POSITIVE_INFINITY;
  for (const moment of moments) first = Math.min(first, moment);
  return Number.isFinite(first) ? first - now.getTime() : undefined;
}

/** When a waiting entry may be taken: after its pause, and after the lease of whoever holds it. */
export const takeableAt = (entry: {
  readonly nextAttemptAt: string;
  readonly leaseUntil: string | null;
}): number =>
  Math.max(
    Date.parse(entry.nextAttemptAt),
    entry.leaseUntil === null ? 0 : Date.parse(entry.leaseUntil),
  );
