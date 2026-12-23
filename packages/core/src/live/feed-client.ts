/**
 * The reading half of a live feed: the state kept current, over a connection that may break.
 *
 * The state machine is the live-state controller of the package; what stands here is the source it
 * reads — one contract stream per generation — and the rule for opening the next one.
 */
import { isFinalAnswer } from '../browser/final-answer';
import {
  createLiveStateController,
  type LiveStateEventDecision,
  type LiveStatePhase,
} from '../browser/live-state';
import { raceAbort } from '../internal/abort-race';
import { type BackoffPolicy, createBackoff } from '../internal/backoff';
import type { LiveFeedItem } from './feed-contract';

const DEFAULT_RETRY: BackoffPolicy = { minDelayMs: 50, maxDelayMs: 2_000, jitter: 0.2 };
/** Items wait only for the turn in which the first one is applied. */
const MAX_BUFFERED_ITEMS = 1_024;

/** What a reader knows now. */
export interface LiveFeedView<TState> {
  /**
   * `live`: `state` is current. Anything else: it is the last one known, or `undefined` before the
   * first, and has to be shown as such.
   */
  readonly phase: LiveStatePhase;
  readonly state: TState | undefined;
}

/** Configuration for {@link followLiveFeed}. */
export interface FollowLiveFeedConfig<TState, TChange> {
  /** Opens the stream: `(signal) => api.home.watch.withOptions({ signal })`. Called again after every break. */
  readonly open: (
    signal: AbortSignal,
  ) =>
    | AsyncIterable<LiveFeedItem<TState, TChange>>
    | Promise<AsyncIterable<LiveFeedItem<TState, TChange>>>;
  /** The state after a change. Returns a new value; the old one may still be on a screen. */
  readonly apply: (state: TState, change: TChange) => TState;
  /** Pauses between attempts. Default 50 ms, doubling to two seconds. */
  readonly retry?: BackoffPolicy;
  /**
   * Whether an error ends the feed instead of being tried again. Default: an answer of the service
   * that another attempt would repeat. The service says so with `retryable`; without it, that is any
   * `4xx` but `408` and `429`.
   */
  readonly isFinal?: (error: unknown) => boolean;
  /** Told about every break, and whether the reader goes on. */
  readonly onBreak?: (event: {
    readonly error: unknown;
    readonly final: boolean;
  }) => void;
}

/** A reader of a live feed, returned by {@link followLiveFeed}. */
export interface LiveFeedReader<TState> {
  /** The same object until something changes, so a UI store can compare it. */
  getSnapshot(): LiveFeedView<TState>;
  subscribe(listener: () => void): () => void;
  /** The state, once it is current. Rejects when the feed ended before that, or with the signal. */
  ready(options?: { signal?: AbortSignal }): Promise<TState>;
  close(): void;
}

/** The stream broke a rule of the feed: a first item that is no state, or an end nobody asked for. */
export class LiveFeedBrokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveFeedBrokenError';
  }
}

interface Placed<TState> {
  readonly epoch: string;
  readonly seq: number;
  readonly state: TState;
}

/** Follow a live feed until `close`: reads the state, applies the changes, and starts over after a break. */
export function followLiveFeed<TState, TChange>(
  config: FollowLiveFeedConfig<TState, TChange>,
): LiveFeedReader<TState> {
  type Item = LiveFeedItem<TState, TChange>;
  const backoff = createBackoff(config.retry ?? DEFAULT_RETRY);
  const isFinal = config.isFinal ?? isFinalAnswer;
  const listeners = new Set<() => void>();
  let view: LiveFeedView<TState> = { phase: 'opening', state: undefined };
  let failure: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;

  const placed = (item: Extract<Item, { kind: 'snapshot' }>): Placed<TState> => ({
    epoch: item.epoch,
    seq: item.seq,
    state: item.state,
  });

  const controller = createLiveStateController<Placed<TState>, Item>({
    maxBufferedEvents: MAX_BUFFERED_ITEMS,
    maxBufferedBytes: MAX_BUFFERED_ITEMS,
    sizeOfEvent: () => 1,
    onControllerError: ({ error }) => {
      failure = error;
    },
    source: {
      async open({ signal, onEvent, onUnavailable }) {
        failure = undefined;
        const stream = await config.open(signal);
        const items = stream[Symbol.asyncIterator]();
        const close = async () => {
          await items.return?.();
        };
        const first = await raceAbort(items.next(), signal);
        if (first.done || first.value.kind !== 'snapshot') {
          await close();
          throw new LiveFeedBrokenError('A live feed has to begin with its state');
        }
        const pump = async () => {
          try {
            for (;;) {
              const next = await items.next();
              if (next.done) throw new LiveFeedBrokenError('The live feed ended');
              onEvent(next.value);
            }
          } catch (error) {
            if (signal.aborted) return;
            failure = error;
            onUnavailable();
          }
        };
        // After the state is handed over, so no change is applied before it.
        queueMicrotask(() => void pump());
        return { snapshot: placed(first.value), close };
      },
    },
    applyEvent(held, item): LiveStateEventDecision<Placed<TState>> {
      if (item.kind === 'snapshot') return { outcome: 'applied', state: placed(item) };
      if (item.epoch !== held.epoch || item.seq > held.seq + 1) {
        failure = new LiveFeedBrokenError('A change is missing from the live feed');
        return { outcome: 'gap' };
      }
      if (item.seq <= held.seq) return { outcome: 'duplicate' };
      const state = config.apply(held.state, item.change);
      return { outcome: 'applied', state: { epoch: item.epoch, seq: item.seq, state } };
    },
  });

  function show(next: LiveFeedView<TState>): void {
    if (next.phase === view.phase && next.state === view.state) return;
    view = next;
    for (const listener of [...listeners]) listener();
  }

  /** The feed is over: nothing opens it again. */
  function finish(): void {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    void controller.close();
    show({ phase: 'closed', state: view.state });
    listeners.clear();
  }

  function again(): void {
    if (ended || timer !== undefined) return;
    const error = failure;
    const final = isFinal(error);
    config.onBreak?.({ error, final });
    if (final) {
      finish();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      void controller.resync();
    }, backoff.next());
  }

  controller.subscribe((snapshot) => {
    if (ended) return;
    const state = snapshot.value?.state;
    if (snapshot.phase === 'live') {
      backoff.reset();
      show({ phase: 'live', state });
      return;
    }
    // An attempt that is under way after a break is still a break for whoever looks at it.
    if (snapshot.phase === 'opening') return;
    show({ phase: 'unavailable', state });
    again();
  });
  void controller.start();

  function subscribe(listener: () => void): () => void {
    const subscription = () => listener();
    if (!ended) listeners.add(subscription);
    return () => {
      listeners.delete(subscription);
    };
  }

  return {
    getSnapshot: () => view,
    subscribe,
    ready(options = {}) {
      const waited = new Promise<TState>((resolve, reject) => {
        const look = () => {
          if (view.phase === 'live' && view.state !== undefined) resolve(view.state);
          else if (view.phase === 'closed')
            reject(failure ?? new LiveFeedBrokenError('The live feed is closed'));
          else return false;
          return true;
        };
        if (look()) return;
        const stop = subscribe(() => {
          if (look()) stop();
        });
      });
      return options.signal ? raceAbort(waited, options.signal) : waited;
    },
    close: finish,
  };
}
