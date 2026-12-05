import { z } from 'zod';
import { RingQueue } from './ring-queue';

const PositiveSafeIntegerSchema = z.number().int().positive().safe();

export const BoundedChannelPolicySchema = z.enum(['ordered', 'latest']);
export type BoundedChannelPolicy = z.infer<typeof BoundedChannelPolicySchema>;

export const BoundedChannelStateSchema = z.enum(['open', 'draining', 'closed', 'failed']);
export type BoundedChannelState = z.infer<typeof BoundedChannelStateSchema>;

export const BoundedChannelSnapshotSchema = z
  .object({
    state: BoundedChannelStateSchema,
    policy: BoundedChannelPolicySchema,
    queuedItems: z.number().int().nonnegative(),
    queuedBytes: z.number().int().nonnegative(),
    waitingReader: z.boolean(),
    offered: z.number().int().nonnegative(),
    delivered: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    coalesced: z.number().int().nonnegative(),
    refused: z.number().int().nonnegative(),
    discarded: z.number().int().nonnegative(),
  })
  .strict()
  .readonly();
export type BoundedChannelSnapshot = z.infer<typeof BoundedChannelSnapshotSchema>;

export interface BoundedChannelConfig<T> {
  readonly policy: BoundedChannelPolicy;
  readonly maxItems: number;
  readonly maxBytes: number;
  /** Exact retained-byte accounting chosen by the caller. */
  readonly sizeOf: (value: T) => number;
  /** Abort closes with discard semantics. */
  readonly signal?: AbortSignal;
}

export type BoundedChannelOfferResult =
  | { readonly outcome: 'delivered' }
  | { readonly outcome: 'queued' }
  | { readonly outcome: 'coalesced'; readonly replaced: 1 }
  | {
      readonly outcome: 'refused';
      readonly reason: 'not-open' | 'item-too-large' | 'item-capacity' | 'byte-capacity';
    };

export interface BoundedChannelCloseOptions {
  /** Default `drain`. */
  readonly mode?: 'drain' | 'discard';
}

export interface BoundedChannel<T> extends AsyncIterableIterator<T> {
  /** Non-blocking offer. There is deliberately no hidden writer queue. */
  offer(value: T): BoundedChannelOfferResult;
  close(options?: BoundedChannelCloseOptions): BoundedChannelSnapshot;
  fail(error: unknown): BoundedChannelSnapshot;
  getSnapshot(): BoundedChannelSnapshot;
}

export class BoundedChannelReaderError extends Error {
  constructor() {
    super('A bounded channel permits only one pending next() call');
    this.name = 'BoundedChannelReaderError';
  }
}

interface QueuedValue<T> {
  readonly value: T;
  readonly bytes: number;
}

interface WaitingReader<T> {
  resolve(result: IteratorResult<T>): void;
  reject(error: unknown): void;
}

export interface DrainableBoundedChannel<T> {
  readonly channel: BoundedChannel<T>;
  drainWhile(shouldTake: (value: T) => boolean): T[];
}

/** Internal channel factory exposing a non-blocking drain handle beside the public channel. */
export function createDrainableBoundedChannel<T>(
  config: BoundedChannelConfig<T>,
): DrainableBoundedChannel<T> {
  const policy = BoundedChannelPolicySchema.parse(config.policy);
  const maxItems = PositiveSafeIntegerSchema.parse(config.maxItems);
  const maxBytes = PositiveSafeIntegerSchema.parse(config.maxBytes);
  const queue = new RingQueue<QueuedValue<T>>(policy === 'latest' ? 1 : 16);
  let state: BoundedChannelState = 'open';
  let queuedBytes = 0;
  let waiting: WaitingReader<T> | undefined;
  let failure: unknown;
  let hasFailure = false;
  let offered = 0;
  let delivered = 0;
  let queued = 0;
  let coalesced = 0;
  let refused = 0;
  let discarded = 0;

  const removeAbortListener = (): void => {
    config.signal?.removeEventListener('abort', abortChannel);
  };

  const snapshot = (): BoundedChannelSnapshot =>
    Object.freeze({
      state,
      policy,
      queuedItems: queue.size,
      queuedBytes,
      waitingReader: waiting !== undefined,
      offered,
      delivered,
      queued,
      coalesced,
      refused,
      discarded,
    });

  const clearQueue = (): void => {
    discarded += queue.size;
    queue.clear();
    queuedBytes = 0;
  };

  const finishClosed = (): void => {
    state = 'closed';
    removeAbortListener();
    const reader = waiting;
    waiting = undefined;
    reader?.resolve({ done: true, value: undefined });
  };

  const settleClosed = (): void => {
    if (state === 'draining' && queue.size === 0) finishClosed();
  };

  const refuseOffer = (
    reason: 'not-open' | 'item-too-large' | 'item-capacity' | 'byte-capacity',
  ): BoundedChannelOfferResult => {
    refused += 1;
    return { outcome: 'refused', reason };
  };

  const close = (options: BoundedChannelCloseOptions = {}): BoundedChannelSnapshot => {
    if (state === 'closed' || state === 'failed') return snapshot();
    const mode = options.mode ?? 'drain';
    if (mode !== 'drain' && mode !== 'discard') {
      throw new TypeError('Bounded channel close mode must be drain or discard');
    }
    if (mode === 'discard') {
      clearQueue();
      finishClosed();
      return snapshot();
    }
    state = 'draining';
    settleClosed();
    return snapshot();
  };

  function abortChannel(): void {
    close({ mode: 'discard' });
  }

  const drainWhile = (shouldTake: (value: T) => boolean): T[] => {
    if (hasFailure || waiting !== undefined || queue.size === 0) return [];
    const drained: T[] = [];
    try {
      while (queue.size > 0) {
        const head = queue.peek();
        if (!head || !shouldTake(head.value)) break;
        const taken = queue.shift();
        if (!taken) break;
        queuedBytes -= taken.bytes;
        delivered += 1;
        drained.push(taken.value);
      }
    } finally {
      settleClosed();
    }
    return drained;
  };

  const channel: BoundedChannel<T> = {
    [Symbol.asyncIterator]() {
      return channel;
    },
    offer(value) {
      offered += 1;
      if (state !== 'open') return refuseOffer('not-open');
      const bytes = config.sizeOf(value);
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        throw new TypeError(
          'Bounded channel sizeOf() must return a non-negative safe integer',
        );
      }
      if (bytes > maxBytes) return refuseOffer('item-too-large');

      const reader = waiting;
      if (reader) {
        waiting = undefined;
        delivered += 1;
        reader.resolve({ done: false, value });
        return { outcome: 'delivered' };
      }

      if (policy === 'latest' && queue.size > 0) {
        const previous = queue.replaceHead({ value, bytes });
        if (!previous) throw new Error('Bounded latest channel lost its pending value');
        queuedBytes += bytes - previous.bytes;
        coalesced += 1;
        return { outcome: 'coalesced', replaced: 1 };
      }
      if (queue.size >= maxItems) return refuseOffer('item-capacity');
      if (queuedBytes + bytes > maxBytes) return refuseOffer('byte-capacity');
      queue.push({ value, bytes });
      queuedBytes += bytes;
      queued += 1;
      return { outcome: 'queued' };
    },
    next() {
      if (hasFailure) return Promise.reject(failure);
      const next = queue.shift();
      if (next) {
        queuedBytes -= next.bytes;
        delivered += 1;
        settleClosed();
        return Promise.resolve({ done: false, value: next.value });
      }
      if (state === 'closed' || state === 'draining') {
        settleClosed();
        return Promise.resolve({ done: true, value: undefined });
      }
      if (waiting) return Promise.reject(new BoundedChannelReaderError());
      return new Promise<IteratorResult<T>>((resolve, reject) => {
        waiting = { resolve, reject };
      });
    },
    return() {
      close({ mode: 'discard' });
      return Promise.resolve({ done: true, value: undefined });
    },
    throw(error?: unknown) {
      channel.fail(error);
      return Promise.reject(error);
    },
    close,
    fail(error) {
      if (state === 'closed' || state === 'failed') return snapshot();
      failure = error;
      hasFailure = true;
      state = 'failed';
      clearQueue();
      removeAbortListener();
      const reader = waiting;
      waiting = undefined;
      reader?.reject(error);
      return snapshot();
    },
    getSnapshot: snapshot,
  };

  if (config.signal?.aborted) abortChannel();
  else config.signal?.addEventListener('abort', abortChannel, { once: true });
  return { channel, drainWhile };
}

/** Finite process-local async delivery with explicit ordered/latest overflow policy. */
export function createBoundedChannel<T>(config: BoundedChannelConfig<T>): BoundedChannel<T> {
  return createDrainableBoundedChannel(config).channel;
}
