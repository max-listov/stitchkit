import { z } from 'zod';
import {
  type CreditAcquireWaitOptions,
  type CreditRefusalReason,
  type CreditWaitRefusalReason,
  createCreditQueue,
} from './credit-queue';

export type { CreditAcquireWaitOptions, CreditRefusalReason, CreditWaitRefusalReason };

const PositiveSafeIntegerSchema = z.number().int().positive();

export const CreditWindowSnapshotSchema = z
  .object({
    state: z.enum(['open', 'closed']),
    capacityBytes: PositiveSafeIntegerSchema,
    availableBytes: z.number().int().nonnegative(),
    leasedBytes: z.number().int().nonnegative(),
    acquired: z.number().int().nonnegative(),
    refused: z.number().int().nonnegative(),
    replenishedBytes: z.number().int().nonnegative(),
    /** Producers parked in the waiting form. A number that only grows is a stalled consumer. */
    waiting: z.number().int().nonnegative(),
  })
  .strict()
  .readonly();
export type CreditWindowSnapshot = z.infer<typeof CreditWindowSnapshotSchema>;

export interface CreditLease {
  readonly bytes: number;
  readonly released: boolean;
  release(): void;
}

export type CreditAcquireResult =
  | { readonly outcome: 'leased'; readonly lease: CreditLease }
  | { readonly outcome: 'refused'; readonly reason: CreditRefusalReason };

export type CreditWaitResult =
  | { readonly outcome: 'leased'; readonly lease: CreditLease }
  | { readonly outcome: 'refused'; readonly reason: CreditWaitRefusalReason };

export interface CreditWindow {
  /** Non-blocking: grants or refuses against the credit available right now. */
  acquire(bytes: number): CreditAcquireResult;
  /**
   * Waiting: resolves when the consumer replenishes enough credit, or refuses with a named
   * reason. Waiters are served in arrival order, so a large request ahead of a small one delays
   * it rather than being overtaken — predictable ordering is worth more here than throughput.
   */
  acquire(bytes: number, options: CreditAcquireWaitOptions): Promise<CreditWaitResult>;
  close(): CreditWindowSnapshot;
  getSnapshot(): CreditWindowSnapshot;
}

/** Finite byte permission; release is local accounting, not delivery acknowledgement. */
export function createCreditWindow(config: {
  readonly capacityBytes: number;
}): CreditWindow {
  const capacityBytes = PositiveSafeIntegerSchema.parse(config.capacityBytes);
  const queue = createCreditQueue({ capacity: capacityBytes, available: capacityBytes });
  let replenishedBytes = 0;

  const snapshot = (): CreditWindowSnapshot =>
    CreditWindowSnapshotSchema.parse({
      state: queue.closed ? 'closed' : 'open',
      capacityBytes,
      availableBytes: queue.available,
      leasedBytes: capacityBytes - queue.available,
      acquired: queue.acquired,
      refused: queue.refused,
      replenishedBytes,
      waiting: queue.waiting,
    });

  const lease = (bytes: number): CreditLease => {
    let released = false;
    return {
      bytes,
      get released() {
        return released;
      },
      release() {
        if (released) return;
        released = true;
        replenishedBytes += bytes;
        queue.put(bytes);
      },
    };
  };

  function acquire(bytes: number): CreditAcquireResult;
  function acquire(
    bytes: number,
    options: CreditAcquireWaitOptions,
  ): Promise<CreditWaitResult>;
  function acquire(
    bytes: number,
    options?: CreditAcquireWaitOptions,
  ): CreditAcquireResult | Promise<CreditWaitResult> {
    const requested = PositiveSafeIntegerSchema.parse(bytes);
    if (options === undefined) {
      const reason = queue.take(requested);
      return reason === undefined
        ? { outcome: 'leased', lease: lease(requested) }
        : { outcome: 'refused', reason };
    }
    return queue
      .takeWaiting(requested, options)
      .then((reason) =>
        reason === undefined
          ? { outcome: 'leased', lease: lease(requested) }
          : { outcome: 'refused', reason },
      );
  }

  return {
    acquire,
    close() {
      queue.close();
      return snapshot();
    },
    getSnapshot: snapshot,
  };
}
