import { assertTimerMs } from './deadline';

/** Why credit was not given at once. */
export type CreditRefusalReason = 'closed' | 'larger-than-window' | 'insufficient-credit';

/**
 * A waiting acquire's refusals.
 *
 * `insufficient-credit` is absent by construction: waiting is what the caller asked for instead
 * of that answer. What remains are the conditions no amount of waiting changes — a closed window
 * and a request larger than the window — plus the two ways a wait ends on the caller's terms.
 */
export type CreditWaitRefusalReason =
  | 'closed'
  | 'larger-than-window'
  | 'timed-out'
  | 'aborted';

export interface CreditAcquireWaitOptions {
  readonly signal?: AbortSignal;
  /** Caller wait budget. Absent means wait until credit, close or abort. */
  readonly timeoutMs?: number;
}

interface CreditWaiter {
  readonly units: number;
  settle(reason: CreditWaitRefusalReason | undefined): void;
}

/** Credit and the line of those who wait for it; who puts credit back is up to the window over it. */
export interface CreditQueue {
  readonly closed: boolean;
  readonly available: number;
  readonly acquired: number;
  readonly refused: number;
  readonly waiting: number;
  /** `undefined` when the credit was taken, the reason when it was not. */
  take(units: number): CreditRefusalReason | undefined;
  takeWaiting(
    units: number,
    options: CreditAcquireWaitOptions,
  ): Promise<CreditWaitRefusalReason | undefined>;
  put(units: number): void;
  close(): void;
}

export function createCreditQueue(config: {
  readonly capacity: number;
  readonly available: number;
}): CreditQueue {
  const { capacity } = config;
  let available = config.available;
  let closed = false;
  let acquired = 0;
  let refused = 0;
  const waiters = new Set<CreditWaiter>();

  /** The decision, with no bookkeeping: the waiting form is not charged for being sent to wait. */
  const reasonAgainst = (units: number): CreditRefusalReason | undefined => {
    if (closed) return 'closed';
    if (units > capacity) return 'larger-than-window';
    return units > available ? 'insufficient-credit' : undefined;
  };

  const grant = (units: number): void => {
    available -= units;
    acquired += 1;
  };

  /**
   * Hand freed credit to whoever has been waiting longest, and stop at the first waiter that
   * still does not fit. Skipping it to serve a smaller request behind it is how a large producer
   * starves on a busy window, so the queue blocks instead of reordering.
   */
  const serveWaiters = (): void => {
    for (const waiter of waiters) {
      if (waiter.units > available) return;
      grant(waiter.units);
      waiter.settle(undefined);
    }
  };

  const wait = (
    units: number,
    options: CreditAcquireWaitOptions,
  ): Promise<CreditWaitRefusalReason | undefined> =>
    new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Every ending goes through one door, and the counting lives inside it. A budget that
      // expires, an abort and a close all race each other by construction; counting at each
      // call site is how one wait becomes two refusals in the snapshot.
      const waiter: CreditWaiter = {
        units,
        settle(reason) {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          waiters.delete(waiter);
          if (reason !== undefined) refused += 1;
          resolve(reason);
        },
      };
      // Whoever leaves the line may have been the one that did not fit: the next one is asked.
      const giveUp = (reason: CreditWaitRefusalReason): void => {
        waiter.settle(reason);
        serveWaiters();
      };
      function onAbort(): void {
        giveUp('aborted');
      }
      waiters.add(waiter);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => giveUp('timed-out'), options.timeoutMs);
      }
    });

  return {
    get closed() {
      return closed;
    },
    get available() {
      return available;
    },
    get acquired() {
      return acquired;
    },
    get refused() {
      return refused;
    },
    get waiting() {
      return waiters.size;
    },
    take(units) {
      const reason = reasonAgainst(units);
      if (reason === undefined) grant(units);
      else refused += 1;
      return reason;
    },
    takeWaiting(units, options) {
      assertTimerMs('Credit window wait timeoutMs', options.timeoutMs);
      // Anything a wait cannot change is answered before one is created.
      const reason = reasonAgainst(units);
      if (reason === undefined && waiters.size === 0) {
        grant(units);
        return Promise.resolve(undefined);
      }
      if (reason === 'closed' || reason === 'larger-than-window') {
        refused += 1;
        return Promise.resolve(reason);
      }
      if (options.signal?.aborted) {
        refused += 1;
        return Promise.resolve('aborted');
      }
      return wait(units, options);
    },
    put(units) {
      available += units;
      serveWaiters();
    },
    close() {
      closed = true;
      // A parked waiter is not woken by a closed window unless someone says so; leaving them
      // parked is the defect this pair exists to remove.
      for (const waiter of [...waiters]) waiter.settle('closed');
    },
  };
}
