/**
 * The program's half of a command that runs once: it makes the request ID, and when the connection
 * breaks after the command left, it asks again with the same ID instead of reporting a failure.
 */
import { ApiError } from '../browser/api-error';
import { isFinalAnswer } from '../browser/final-answer';
import { createBackoff } from '../internal/backoff';
import { assertTimerMs } from '../internal/deadline';
import { sleep } from '../internal/timers';
import { UnixClientTransportError } from '../internal/unix-client-error';

const DEFAULT_REPEAT_FOR_MS = 5_000;
const PAUSE = { minDelayMs: 50, maxDelayMs: 1_000, jitter: 0.2 };
const MAX_CAUSES = 8;

/** Options for {@link sendCommand}. */
export interface SendCommandOptions {
  /** The ID of a command that was begun before. Default: a new one. */
  readonly requestId?: string;
  /** Ends the wait with a rejection. The command itself may run on. */
  readonly signal?: AbortSignal;
  /**
   * How long a command whose answer was lost is asked for again. Default five seconds; `0` does not
   * ask again.
   */
  readonly repeatForMs?: number;
  /**
   * Whether an error of the service is the stored outcome of this command. It matters only when the
   * command is asked for again: an error that says nothing about it, such as a key that was revoked
   * in the meantime, leaves the outcome unknown. Needed when the service throws failed outcomes
   * instead of returning them.
   */
  readonly isOutcome?: (error: unknown) => boolean;
}

/**
 * What became of a command. `unknown`: it left, and no answer about it came back. Read the state
 * then, and do not send a new command in its place.
 */
export type SentCommand<TAnswer> =
  | { readonly state: 'answered'; readonly requestId: string; readonly answer: TAnswer }
  | { readonly state: 'unknown'; readonly requestId: string; readonly cause: unknown };

/** `not-sent`: nothing reached the service. `lost`: it may have, and there is no answer. */
function deliveryOf(error: unknown): 'not-sent' | 'lost' | 'answered' {
  let next = error;
  for (let depth = 0; depth < MAX_CAUSES && next instanceof Error; depth += 1) {
    if (UnixClientTransportError.is(next))
      return next.delivery === 'not-dispatched' ? 'not-sent' : 'lost';
    next = next.cause;
  }
  // A client puts `0` where a status would be: the call ended without an answer of the service.
  return ApiError.is(error) && error.status === 0 ? 'lost' : 'answered';
}

/**
 * Sends a command that the service runs with `createCommandReceipts`:
 * `sendCommand((requestId) => clients.home.set({ requestId, on: true }))`.
 *
 * It rejects with what the service answered, or when nothing was sent at all. A connection that
 * breaks after the command left is no failure: it is answered with the outcome the service stored,
 * or with `unknown`.
 */
export async function sendCommand<TAnswer>(
  send: (requestId: string) => Promise<TAnswer>,
  options: SendCommandOptions = {},
): Promise<SentCommand<TAnswer>> {
  const { signal, repeatForMs = DEFAULT_REPEAT_FOR_MS, isOutcome } = options;
  assertTimerMs('sendCommand repeatForMs', repeatForMs, { min: 0 });
  const requestId = options.requestId ?? crypto.randomUUID();
  const pause = createBackoff(PAUSE);
  let lost: { readonly cause: unknown; readonly deadline: number } | undefined;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return { state: 'answered', requestId, answer: await send(requestId) };
    } catch (error) {
      signal?.throwIfAborted();
      const delivery = deliveryOf(error);
      if (lost === undefined) {
        if (delivery !== 'lost') throw error;
        lost = { cause: error, deadline: performance.now() + repeatForMs };
      } else if (delivery === 'answered') {
        if (isOutcome?.(error)) throw error;
        // It speaks of the asking and not of the command, and asking again would change nothing.
        if (isFinalAnswer(error)) return { state: 'unknown', requestId, cause: error };
      }
    }
    const wait = pause.next();
    if (performance.now() + wait > lost.deadline)
      return { state: 'unknown', requestId, cause: lost.cause };
    await sleep(wait, signal);
  }
}
