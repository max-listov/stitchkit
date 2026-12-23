/**
 * One participant's outgoing frames: coordinates may be skipped, everything else may not.
 *
 * A move that has not been sent is replaced by a newer move of the same item. It is never carried
 * across a command: the command seals what came before it, so the recipient sees the positions the
 * command acted on. Frames leave against byte credit that the recipient returns by applying them,
 * so a slow participant fills its own queue and nobody else's. A full queue ends the stream
 * visibly; the recipient then asks for a snapshot instead of living with a hole.
 */
import { createBoundedChannel, createCreditWindow } from 'stitchkit/application';
import type { RoomChange, RoomFrame, RoomItem } from './room-contract';

export interface FeedLimits {
  readonly maxItems: number;
  readonly maxBytes: number;
  /** Bytes sent and not yet applied by the recipient. */
  readonly creditBytes: number;
  /** How long one frame may wait for that credit. */
  readonly stallMs: number;
}

export type FeedEnd = 'item-capacity' | 'byte-capacity' | 'item-too-large' | 'stalled';

export interface RecipientFeed {
  readonly stream: string;
  move(id: string, item: RoomItem): void;
  /** A command, a change of pose, a presence change: kept, and in order. */
  tell(change: RoomChange): void;
  applied(revision: number): void;
  close(): void;
  stats(): {
    sent: number;
    merged: number;
    refused: number;
    queuedItems: number;
    queuedBytes: number;
    maxQueuedItems: number;
    maxQueuedBytes: number;
    inFlightBytes: number;
  };
}

const sizeOf = (change: RoomChange): number => Buffer.byteLength(JSON.stringify(change));

export function createRecipientFeed(options: {
  readonly limits: FeedLimits;
  readonly send: (frame: RoomFrame) => void;
  readonly onEnd: (stream: string, reason: FeedEnd) => void;
}): RecipientFeed {
  const { limits, send, onEnd } = options;
  const stream = crypto.randomUUID();
  const closed = new AbortController();
  const queue = createBoundedChannel<RoomChange>({
    policy: 'ordered',
    maxItems: limits.maxItems,
    maxBytes: limits.maxBytes,
    sizeOf,
    signal: closed.signal,
  });
  const credit = createCreditWindow({ capacityBytes: limits.creditBytes });
  const inFlight = new Map<number, () => void>();
  const unsent = new Map<string, RoomItem>();
  let revision = 0;
  let merged = 0;
  let maxQueuedItems = 0;
  let maxQueuedBytes = 0;

  const close = (): void => {
    closed.abort();
    credit.close();
    inFlight.clear();
    unsent.clear();
  };
  const end = (reason: FeedEnd): void => {
    if (closed.signal.aborted) return;
    close();
    onEnd(stream, reason);
  };
  const push = (change: RoomChange): void => {
    const offered = queue.offer(change);
    const { queuedItems, queuedBytes } = queue.getSnapshot();
    maxQueuedItems = Math.max(maxQueuedItems, queuedItems);
    maxQueuedBytes = Math.max(maxQueuedBytes, queuedBytes);
    if (offered.outcome === 'refused' && offered.reason !== 'not-open')
      end(offered.reason);
  };
  const seal = (): void => {
    if (unsent.size === 0) return;
    const items = Object.fromEntries(unsent);
    unsent.clear();
    push({ kind: 'moved', items });
  };

  void (async () => {
    for await (const change of queue) {
      const bytes = sizeOf(change);
      const granted = await credit.acquire(bytes, {
        signal: closed.signal,
        timeoutMs: limits.stallMs,
      });
      if (granted.outcome === 'refused') {
        end(granted.reason === 'larger-than-window' ? 'item-too-large' : 'stalled');
        return;
      }
      if (closed.signal.aborted) return;
      revision += 1;
      inFlight.set(revision, () => granted.lease.release());
      send({ ...change, stream, revision });
      if (queue.getSnapshot().queuedItems === 0) seal();
    }
  })();

  return {
    stream,
    move(id, item) {
      if (closed.signal.aborted) return;
      if (unsent.has(id)) merged += 1;
      unsent.set(id, item);
      if (queue.getSnapshot().waitingReader) seal();
    },
    tell(change) {
      seal();
      push(change);
    },
    applied(upTo) {
      for (const [sent, release] of inFlight) {
        if (sent > upTo) continue;
        inFlight.delete(sent);
        release();
      }
    },
    close,
    stats() {
      const { queuedItems, queuedBytes, refused } = queue.getSnapshot();
      const inFlightBytes = credit.getSnapshot().leasedBytes;
      return {
        sent: revision,
        merged,
        refused,
        queuedItems: queuedItems + unsent.size,
        queuedBytes,
        maxQueuedItems,
        maxQueuedBytes,
        inFlightBytes,
      };
    },
  };
}
