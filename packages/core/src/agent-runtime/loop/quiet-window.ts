import { assertTimerMs } from '../../internal/deadline';
import type { AgentRuntimeResult } from '../runtime-result';
import type {
  RuntimeAdmissionLanes,
  RuntimeAdmissionReservation,
} from './admission-lanes';
import type { AgentInputPolicy } from './coordinator';

/** Quiet-window bounds returned by `runs.quietWindow(input)` before starting a queued run. */
export interface AgentQuietWindow {
  /** Wait after the latest message before starting the run, in milliseconds. */
  readonly quietMs: number;
  /** Hard ceiling from the first message's `submit()` entry, in milliseconds (`>= quietMs`). */
  readonly maxMs: number;
}

/** Validate `quietMs` and `maxMs` eagerly before mutating runtime or lane state. */
export function assertAgentQuietWindow(
  window: AgentQuietWindow | undefined,
): AgentQuietWindow | undefined {
  if (window === undefined) return undefined;
  if (typeof window !== 'object' || window === null) {
    throw new TypeError('runs.quietWindow must return { quietMs, maxMs } or undefined');
  }
  assertTimerMs('runs.quietWindow.quietMs', window.quietMs, { absent: 'refused' });
  assertTimerMs('runs.quietWindow.maxMs', window.maxMs, { absent: 'refused' });
  if (window.maxMs < window.quietMs) {
    throw new RangeError(
      `runs.quietWindow.maxMs (${window.maxMs}) must be greater than or equal to quietMs (${window.quietMs})`,
    );
  }
  return window;
}

export interface QuietWindowCompletion {
  readonly promise: Promise<AgentRuntimeResult>;
  resolve(value: AgentRuntimeResult | PromiseLike<AgentRuntimeResult>): void;
  reject(reason?: unknown): void;
}

/** One durable write that the next one, and the start of the run, wait for. */
export interface QuietWindowWrite {
  readonly promise: Promise<void>;
  resolve(): void;
}

/** One open or closing quiet window attached to a queued run. */
export interface QuietWindowHandle {
  readonly key: string;
  readonly runId: string;
  readonly conversationId: string;
  readonly completion: QuietWindowCompletion;
  readonly firstAt: number;
  readonly closesAt: number;
  until: number;
  tail: Promise<void>;
  closed: boolean;
  firstAccepted: boolean;
  firstError?: unknown;
  /** Extend `until` up to `closesAt`, or close immediately when `next` is `undefined`. */
  extend(next: AgentQuietWindow | undefined, nowMs: number): void;
  /** Append one serialized durable-write barrier to `tail`. */
  enqueueWrite(): {
    readonly previous: Promise<void>;
    readonly done: QuietWindowWrite;
  };
  /** Close immediately so no further submissions join and wake any waiter. */
  close(): void;
  /**
   * Wait until `until` passes, `close()` is called, or `signal` aborts. Never throws:
   * on abort the window closes immediately so `executeRun` commits the canonical end.
   */
  waitUntilClosed(signal: AbortSignal): Promise<void>;
  /** Drain every write enqueued on `tail` before `close()` ran. */
  waitForWrites(): Promise<void>;
}

/** Process-local registry: at most one open quiet window per conversation of a `runs.key`. */
export interface QuietWindowRegistry {
  tryJoin(input: {
    readonly key: string;
    readonly conversationId: string;
    readonly next: AgentQuietWindow | undefined;
    readonly nowMs: number;
  }): QuietWindowHandle | undefined;
  open(input: {
    readonly key: string;
    readonly runId: string;
    readonly conversationId: string;
    readonly window: AgentQuietWindow;
    readonly nowMs: number;
    readonly completion?: QuietWindowCompletion;
  }): QuietWindowHandle;
  closeKey(key: string): void;
  closeAll(): void;
}

function createCompletion(): QuietWindowCompletion {
  const completion = Promise.withResolvers<AgentRuntimeResult>();
  // Observed here so a caller that only awaits `accepted` never turns a rejected run into an unhandled rejection.
  void completion.promise.catch(() => undefined);
  return completion;
}

export function createQuietWindowRegistry(): QuietWindowRegistry {
  // Conversations may share one `runs.key`: they wait for each other, but never join.
  const openByKey = new Map<string, Map<string, QuietWindowHandle>>();

  const forget = (handle: QuietWindowHandle): void => {
    const conversations = openByKey.get(handle.key);
    if (conversations?.get(handle.conversationId) !== handle) return;
    conversations.delete(handle.conversationId);
    if (conversations.size === 0) openByKey.delete(handle.key);
  };
  const closeKey = (key: string): void => {
    for (const handle of [...(openByKey.get(key)?.values() ?? [])]) handle.close();
  };

  const buildHandle = (input: {
    readonly key: string;
    readonly runId: string;
    readonly conversationId: string;
    readonly window: AgentQuietWindow;
    readonly nowMs: number;
    readonly completion: QuietWindowCompletion;
  }): QuietWindowHandle => {
    const firstAt = input.nowMs;
    const closesAt = firstAt + input.window.maxMs;
    let wakeWaiter: (() => void) | undefined;

    const handle: QuietWindowHandle = {
      key: input.key,
      runId: input.runId,
      conversationId: input.conversationId,
      completion: input.completion,
      firstAt,
      closesAt,
      until: Math.min(closesAt, firstAt + input.window.quietMs),
      tail: Promise.resolve(),
      closed: false,
      firstAccepted: false,

      extend(next, nowMs) {
        if (handle.closed) return;
        if (next === undefined) {
          handle.close();
          return;
        }
        handle.until = Math.min(handle.closesAt, nowMs + next.quietMs);
        wakeWaiter?.();
      },

      enqueueWrite() {
        const previous = handle.tail;
        const done = Promise.withResolvers<void>();
        handle.tail = previous.catch(() => undefined).then(() => done.promise);
        return { previous, done };
      },

      close() {
        if (handle.closed) return;
        handle.closed = true;
        forget(handle);
        wakeWaiter?.();
      },

      async waitUntilClosed(signal) {
        while (!handle.closed && !signal.aborted) {
          const remaining = Math.ceil(handle.until - performance.now());
          if (remaining <= 0) break;
          await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const done = () => {
              if (timer !== undefined) clearTimeout(timer);
              signal.removeEventListener('abort', done);
              if (wakeWaiter === done) wakeWaiter = undefined;
              resolve();
            };
            wakeWaiter = done;
            signal.addEventListener('abort', done, { once: true });
            timer = setTimeout(done, remaining);
          });
        }
        handle.close();
      },

      async waitForWrites() {
        while (true) {
          const tail = handle.tail;
          await tail.catch(() => undefined);
          if (tail === handle.tail) return;
        }
      },
    };
    return handle;
  };

  return {
    tryJoin({ key, conversationId, next, nowMs }) {
      const current = openByKey.get(key)?.get(conversationId);
      if (!current) return undefined;
      if (nowMs >= current.until) {
        current.close();
        return undefined;
      }
      current.extend(next, nowMs);
      return current;
    },

    open({ key, runId, conversationId, window, nowMs, completion }) {
      const handle = buildHandle({
        key,
        runId,
        conversationId,
        window,
        nowMs,
        completion: completion ?? createCompletion(),
      });
      const conversations = openByKey.get(key) ?? new Map<string, QuietWindowHandle>();
      conversations.set(conversationId, handle);
      openByKey.set(key, conversations);
      return handle;
    },

    closeKey,

    closeAll() {
      for (const key of [...openByKey.keys()]) closeKey(key);
    },
  };
}

export interface SubmissionLaneReservation {
  readonly reservation?: RuntimeAdmissionReservation;
  readonly openedWindow?: QuietWindowHandle;
  readonly joinedWindow?: QuietWindowHandle;
  readonly previousWindowWrite?: Promise<void>;
  readonly windowWriteDone?: QuietWindowWrite;
}

/**
 * Reserve quiet-window membership BEFORE `admissionLanes.reserve` so human messages join an
 * open quiet window regardless of `coalescePending` or `inputPolicy`, while `role: 'tool'`
 * closes any open window and proceeds normally.
 */
export function reserveSubmissionLanes(input: {
  readonly key: string;
  readonly runId: string;
  readonly conversationId: string;
  readonly role: 'user' | 'tool';
  readonly policy: AgentInputPolicy;
  readonly coalescePending: boolean;
  readonly declaredWindow: AgentQuietWindow | undefined;
  readonly quietWindows: QuietWindowRegistry;
  readonly admissionLanes: RuntimeAdmissionLanes;
  readonly nowMs: number;
}): SubmissionLaneReservation {
  const {
    key,
    runId,
    conversationId,
    role,
    policy,
    coalescePending,
    declaredWindow,
    quietWindows,
    admissionLanes,
    nowMs,
  } = input;
  if (role === 'tool') {
    quietWindows.closeKey(key);
    return {};
  }
  const joinedWindow = quietWindows.tryJoin({
    key,
    conversationId,
    next: declaredWindow,
    nowMs,
  });
  if (joinedWindow) {
    const barrier = joinedWindow.enqueueWrite();
    return {
      joinedWindow,
      previousWindowWrite: barrier.previous,
      windowWriteDone: barrier.done,
    };
  }
  const reservation =
    coalescePending && policy !== 'interrupt-next'
      ? admissionLanes.reserve(key, conversationId, runId)
      : undefined;
  if (declaredWindow && (!reservation || reservation.shouldSchedule)) {
    const openedWindow = quietWindows.open({
      key,
      runId,
      conversationId,
      window: declaredWindow,
      nowMs,
      ...(reservation && { completion: reservation.admission.completion }),
    });
    const barrier = openedWindow.enqueueWrite();
    return {
      ...(reservation && { reservation }),
      openedWindow,
      previousWindowWrite: barrier.previous,
      windowWriteDone: barrier.done,
    };
  }
  return reservation ? { reservation } : {};
}

/** Resolve which existing queued run id this submission coalesces into, if any. */
export function resolveSubmissionCoalesceRunId(
  joinedWindow: QuietWindowHandle | undefined,
  reservation: RuntimeAdmissionReservation | undefined,
): string | undefined {
  if (joinedWindow !== undefined) {
    return joinedWindow.firstAccepted ? joinedWindow.runId : undefined;
  }
  return reservation && !reservation.shouldSchedule
    ? reservation.admission.runId
    : undefined;
}

/** Resolve the shared run completion when this submission coalesced into an earlier queued run. */
export function resolveJoinedCompletion(
  joinedWindow: QuietWindowHandle | undefined,
  reservation: RuntimeAdmissionReservation | undefined,
  coalesceIntoRunId: string | undefined,
): QuietWindowCompletion | undefined {
  if (joinedWindow && coalesceIntoRunId === joinedWindow.runId) {
    return joinedWindow.completion;
  }
  return reservation && !reservation.shouldSchedule
    ? reservation.admission.completion
    : undefined;
}

/**
 * Wait out a quiet window, close it atomically, and drain all joined writes. Resolves to whether
 * the run may start.
 *
 * A run still waiting here has not started, so a closing runtime leaves it queued in the store for
 * `recover()`, like any other queued run. A run the user stopped goes on, to record that end.
 */
export async function settleQuietWindow(
  handle: QuietWindowHandle,
  signal: AbortSignal,
  runtimeClosed: () => boolean,
): Promise<boolean> {
  await handle.waitUntilClosed(signal);
  await handle.waitForWrites();
  return !runtimeClosed() || (signal.aborted && signal.reason !== 'shutdown');
}

/** Close an opened quiet window on admission failure and reject its standalone completion. */
export function failOpenedQuietWindow(
  handle: QuietWindowHandle,
  error: unknown,
  hasLaneReservation: boolean,
): void {
  handle.firstError = error;
  handle.close();
  if (!hasLaneReservation) handle.completion.reject(error);
}

/** Bridge a coordinator ticket's result through lane/window completions to the caller's outer promise. */
export function bridgeSubmissionResult(input: {
  readonly ticketResult: Promise<AgentRuntimeResult>;
  readonly outerResult: QuietWindowCompletion;
  readonly key: string;
  readonly reservation: RuntimeAdmissionReservation | undefined;
  readonly openedWindow: QuietWindowHandle | undefined;
  readonly admissionLanes: RuntimeAdmissionLanes;
}): void {
  const { ticketResult, outerResult, key, reservation, openedWindow, admissionLanes } =
    input;
  if (reservation) {
    void ticketResult.then(
      reservation.admission.completion.resolve,
      reservation.admission.completion.reject,
    );
    void reservation.admission.completion.promise.then(
      (value) => {
        admissionLanes.settle(key, reservation.admission);
        outerResult.resolve(value);
      },
      (error) => {
        admissionLanes.settle(key, reservation.admission);
        outerResult.reject(error);
      },
    );
    return;
  }
  if (openedWindow) {
    void ticketResult.then(
      openedWindow.completion.resolve,
      openedWindow.completion.reject,
    );
    void openedWindow.completion.promise.then(outerResult.resolve, outerResult.reject);
    return;
  }
  void ticketResult.then(outerResult.resolve, outerResult.reject);
}
