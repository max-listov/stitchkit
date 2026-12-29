import {
  type CreditAcquireWaitOptions,
  type CreditRefusalReason,
  type CreditWaitRefusalReason,
  createCreditQueue,
} from './credit-queue';
import { assertPositiveSafeInteger } from './positive-integer';

export type CreditGrantResult =
  | { readonly outcome: 'granted' }
  | { readonly outcome: 'refused'; readonly reason: 'closed' | 'exceeds-window' };

export type CreditSpendResult =
  | { readonly outcome: 'spent' }
  | { readonly outcome: 'refused'; readonly reason: CreditRefusalReason };

export type CreditSpendWaitResult =
  | { readonly outcome: 'spent' }
  | { readonly outcome: 'refused'; readonly reason: CreditWaitRefusalReason };

export interface RemoteCreditWindowConfig {
  /** The most credit that may stand unspent at once, in the unit of the protocol: bytes or frames. */
  readonly capacity: number;
}

export interface RemoteCreditWindow {
  /** Credit granted and not spent. */
  readonly available: number;
  /**
   * Credit arrived from the reader. More than the window holds is refused whole and changes
   * nothing: the other side has broken the protocol, and what that costs it is the caller's rule.
   */
  grant(units: number): CreditGrantResult;
  /** Non-blocking: spends or refuses against the credit available right now. */
  spend(units: number): CreditSpendResult;
  /** Waiting: resolves when the reader has granted enough, in the order of the calls. */
  spend(units: number, options: CreditAcquireWaitOptions): Promise<CreditSpendWaitResult>;
  /** Ends every wait with `closed` and takes no more grants. */
  close(): void;
}

/**
 * Permission to send that only the reader gives. It starts empty, and what was sent does not
 * come back by itself: the reader grants more after it has read.
 */
export function createRemoteCreditWindow(
  config: RemoteCreditWindowConfig,
): RemoteCreditWindow {
  const { capacity } = config;
  assertPositiveSafeInteger('Remote credit window capacity', capacity, RangeError);
  const queue = createCreditQueue({ capacity, available: 0 });

  function spend(units: number): CreditSpendResult;
  function spend(
    units: number,
    options: CreditAcquireWaitOptions,
  ): Promise<CreditSpendWaitResult>;
  function spend(
    units: number,
    options?: CreditAcquireWaitOptions,
  ): CreditSpendResult | Promise<CreditSpendWaitResult> {
    assertPositiveSafeInteger('Credit to spend', units, RangeError);
    if (options === undefined) {
      const reason = queue.take(units);
      return reason === undefined ? { outcome: 'spent' } : { outcome: 'refused', reason };
    }
    return queue
      .takeWaiting(units, options)
      .then((reason) =>
        reason === undefined ? { outcome: 'spent' } : { outcome: 'refused', reason },
      );
  }

  return {
    get available() {
      return queue.available;
    },
    grant(units) {
      assertPositiveSafeInteger('Credit to grant', units, RangeError);
      if (queue.closed) return { outcome: 'refused', reason: 'closed' };
      if (units > capacity - queue.available) {
        return { outcome: 'refused', reason: 'exceeds-window' };
      }
      queue.put(units);
      return { outcome: 'granted' };
    },
    spend,
    close: queue.close,
  };
}
