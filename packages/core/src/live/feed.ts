/** The serving half of a live feed: one state, any number of readers, each with a queue of its own. */
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { randomHex } from '../internal/random-hex';
import type { LiveFeedItem, LiveFeedSnapshotReason } from './feed-contract';

const DEFAULT_MAX_QUEUED_CHANGES = 256;

/** Configuration for {@link createLiveFeed}. */
export interface LiveFeedConfig<TState, TChange> {
  /** The state as it is now. Called when a reader needs all of it, never on a timer. */
  readonly state: () => TState;
  /**
   * What a change is about, for example the ID of a lamp. A later change takes the place of an
   * unread one with the same key, so a slider that moves gives a slow reader its last position. A
   * change without a key is never replaced.
   */
  readonly key?: (change: TChange) => string | undefined;
  /**
   * Changes kept for one reader that does not take them. One more and they are dropped: the reader
   * gets the state again, marked `behind`. Default 256.
   */
  readonly maxQueuedChanges?: number;
}

/**
 * What one reader is given. Both functions run when an item is handed over, so they decide by what
 * the reader may see at that moment. An error they throw ends this reader with it; one that says
 * `retryable: false` keeps the reader from opening the feed again.
 */
export interface LiveFeedReaderView<TState, TChange> {
  readonly state?: (state: TState) => TState;
  /** `undefined` leaves the change out. */
  readonly change?: (change: TChange) => TChange | undefined;
}

/** A live feed, returned by {@link createLiveFeed}. */
export interface LiveFeed<TState, TChange> {
  /**
   * Tells every reader what changed. Change the state first and call this in the same turn of the
   * event loop: a reader that opens in between would get the change twice.
   */
  publish(change: TChange): void;
  /**
   * Gives every reader the whole state again, through its own view. Call it when what a reader may
   * see has changed: without it the reader keeps what it was given before.
   */
  refresh(): void;
  /** What the handler of the stream returns. Each call is one reader; `view` is what it may see. */
  open(
    view?: LiveFeedReaderView<TState, TChange>,
  ): AsyncIterable<LiveFeedItem<TState, TChange>>;
  /** How many readers are open. */
  readonly readers: number;
  /** Ends every reader; the feed takes no more. For the shutdown of the service. */
  close(): void;
}

interface Waiting<TItem> {
  resolve(result: IteratorResult<TItem>): void;
  reject(error: unknown): void;
}

interface Reader<TState, TChange> {
  readonly view: LiveFeedReaderView<TState, TChange>;
  /** The state is owed, and this is why; the queue is then empty. */
  owed: LiveFeedSnapshotReason | undefined;
  /** Unread changes, oldest first. One without a key has a symbol of its own. */
  readonly queue: Map<string | symbol, TChange>;
  /** Items handed over: a reader counts what it was given, not what it was spared. */
  seq: number;
  waiting: Waiting<LiveFeedItem<TState, TChange>> | undefined;
  done: boolean;
}

/** Serve one state and its changes to readers that may come, go and be slow. */
export function createLiveFeed<TState, TChange>(
  config: LiveFeedConfig<TState, TChange>,
): LiveFeed<TState, TChange> {
  assertPositiveSafeInteger('createLiveFeed maxQueuedChanges', config.maxQueuedChanges);
  const maxQueued = config.maxQueuedChanges ?? DEFAULT_MAX_QUEUED_CHANGES;
  const epoch = randomHex(8);
  const readers = new Set<Reader<TState, TChange>>();
  let closed = false;

  type Item = LiveFeedItem<TState, TChange>;

  /** The next item this reader is given, or `undefined` when there is none for it now. */
  function take(reader: Reader<TState, TChange>): Item | undefined {
    const { view, queue } = reader;
    const reason = reader.owed;
    if (reason !== undefined) {
      // Read now and not when the reader fell behind: it gets the newest state there is.
      const whole = config.state();
      const state = view.state ? view.state(whole) : whole;
      reader.owed = undefined;
      reader.seq += 1;
      return { kind: 'snapshot', epoch, seq: reader.seq, reason, state };
    }
    for (const [key, unread] of queue) {
      queue.delete(key);
      const change = view.change ? view.change(unread) : unread;
      if (change === undefined) continue;
      reader.seq += 1;
      return { kind: 'change', epoch, seq: reader.seq, change };
    }
    return undefined;
  }

  function end(reader: Reader<TState, TChange>): Waiting<Item> | undefined {
    const { waiting } = reader;
    reader.done = true;
    reader.queue.clear();
    reader.waiting = undefined;
    readers.delete(reader);
    return waiting;
  }

  const leave = (reader: Reader<TState, TChange>) =>
    end(reader)?.resolve({ done: true, value: undefined });

  /** Hands a reader that waits its next item, if there is one for it. */
  function serve(reader: Reader<TState, TChange>): void {
    const { waiting } = reader;
    if (!waiting) return;
    try {
      const value = take(reader);
      if (value === undefined) return;
      reader.waiting = undefined;
      waiting.resolve({ done: false, value });
    } catch (error) {
      end(reader)?.reject(error);
    }
  }

  function owe(reader: Reader<TState, TChange>, reason: LiveFeedSnapshotReason): void {
    reader.queue.clear();
    // A reader that has nothing yet is still given its first state.
    reader.owed ??= reason;
  }

  return {
    publish(change) {
      if (closed) return;
      const key = config.key?.(change);
      for (const reader of [...readers]) {
        // The state it is owed will already hold this change.
        if (reader.owed !== undefined) continue;
        const { queue } = reader;
        // Behind the others, where it happened, and not where the change it replaces stood.
        if (key !== undefined) queue.delete(key);
        if (queue.size < maxQueued) queue.set(key ?? Symbol('change'), change);
        else owe(reader, 'behind');
        serve(reader);
      }
    },

    refresh() {
      for (const reader of [...readers]) {
        owe(reader, 'refreshed');
        serve(reader);
      }
    },

    open(view = {}) {
      return {
        [Symbol.asyncIterator]() {
          const reader: Reader<TState, TChange> = {
            view,
            owed: 'opened',
            queue: new Map(),
            seq: 0,
            waiting: undefined,
            done: closed,
          };
          if (!closed) readers.add(reader);
          return {
            // Not `async`: the state and the reader's place in the queue are settled in this call.
            next() {
              if (reader.done) return Promise.resolve({ done: true, value: undefined });
              return new Promise((resolve, reject) => {
                reader.waiting = { resolve, reject };
                serve(reader);
              });
            },
            return() {
              leave(reader);
              return Promise.resolve({ done: true, value: undefined });
            },
          };
        },
      };
    },

    get readers() {
      return readers.size;
    },

    close() {
      closed = true;
      for (const reader of [...readers]) leave(reader);
    },
  };
}
