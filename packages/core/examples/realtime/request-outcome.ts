/**
 * Why an acknowledged request stopped, and what the application does next.
 *
 * The last transport phase is the same — `settled` — for an accepted reply, for a refusal the
 * application wrote, and for a reply this client's schema cannot read. The decision is therefore
 * taken from the Promise; the phase only says how far the exchange got.
 */
import type { RealtimeRequestPhaseEvent, RealtimeRequestPhaseHook } from 'stitchkit';

type Reply = { readonly ok: boolean };

export type RequestOutcome<R extends Reply> =
  | { readonly category: 'accepted'; readonly reply: Extract<R, { ok: true }> }
  | { readonly category: 'refused'; readonly reply: Extract<R, { ok: false }> }
  | { readonly category: 'incompatible' | 'timeout' | 'disconnected' };

/** Everything the journal keeps: no argument, no reply, no address, no key. */
export interface RequestRecord {
  readonly requestId: string | undefined;
  readonly event: string;
  readonly durationMs: number;
  readonly phase: RealtimeRequestPhaseEvent['phase'] | undefined;
  readonly category: RequestOutcome<Reply>['category'];
}

/** `retry` is safe only for a request the server recognises when it arrives twice. */
export const NEXT_STEP = {
  accepted: 'continue',
  refused: 'show-reason',
  incompatible: 'update-client',
  timeout: 'retry',
  disconnected: 'retry',
} as const satisfies Record<RequestOutcome<Reply>['category'], string>;

function accepted<R extends Reply>(reply: R): reply is Extract<R, { ok: true }> {
  return reply.ok;
}
function refused<R extends Reply>(reply: R): reply is Extract<R, { ok: false }> {
  return !reply.ok;
}

/**
 * By the stable code, not by class: a bundle that holds two copies of the library has two classes
 * of one name, and `instanceof` misses the other one.
 */
const STOPPED: Readonly<Record<string, 'incompatible' | 'timeout' | 'disconnected'>> = {
  REALTIME_REQUEST_TIMEOUT: 'timeout',
  REALTIME_REQUEST_DISCONNECTED: 'disconnected',
  // One side could not read the other: the reply here, or the arguments there.
  REALTIME_REQUEST_INVALID_ACKNOWLEDGEMENT: 'incompatible',
  REALTIME_REQUEST_REJECTED: 'incompatible',
};

function classify(error: unknown): 'incompatible' | 'timeout' | 'disconnected' {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const category = typeof code === 'string' ? STOPPED[code] : undefined;
  if (category) return category;
  throw error;
}

/** Run one request; its phases are joined to its result by the hook's closure, not by time. */
export async function settleRequest<R extends Reply>(
  event: string,
  send: (onPhase: RealtimeRequestPhaseHook) => Promise<R>,
  record: (record: RequestRecord) => void = () => undefined,
): Promise<RequestOutcome<R>> {
  let last: RealtimeRequestPhaseEvent | undefined;
  const started = performance.now();
  const finish = (outcome: RequestOutcome<R>): RequestOutcome<R> => {
    record({
      requestId: last?.requestId,
      event,
      durationMs: Math.round(performance.now() - started),
      phase: last?.phase,
      category: outcome.category,
    });
    return outcome;
  };
  let reply: R;
  try {
    reply = await send((phase) => {
      last = phase;
    });
  } catch (error) {
    return finish({ category: classify(error) });
  }
  if (accepted(reply)) return finish({ category: 'accepted', reply });
  if (refused(reply)) return finish({ category: 'refused', reply });
  throw new TypeError(`${event}: a reply is accepted or refused`);
}

/** The application's own waits. Only `admission` is a request; the others have no phase at all. */
export const ENTRY_STEPS = ['socket', 'admission', 'assets', 'first-frame'] as const;
export type EntryStep = (typeof ENTRY_STEPS)[number];

/** A step that did not finish: the screen names the step and the reason, the cause stays inside. */
export class StepStopped extends Error {
  constructor(
    readonly step: EntryStep,
    readonly reason: 'timeout' | 'cancelled' | 'failed',
    options?: ErrorOptions,
  ) {
    super(`${step}: ${reason}`, options);
    this.name = 'StepStopped';
  }
}

/** Wait for one step no longer than its limit. Nothing is left running when it settles. */
export async function boundedStep<T>(
  step: EntryStep,
  limit: { readonly timeoutMs: number; readonly signal: AbortSignal },
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const own = new AbortController();
  const stopped = Promise.withResolvers<never>();
  const stop = (reason: 'timeout' | 'cancelled'): void => {
    stopped.reject(new StepStopped(step, reason));
    own.abort();
  };
  const cancel = (): void => stop('cancelled');
  const timer = setTimeout(() => stop('timeout'), limit.timeoutMs);
  limit.signal.addEventListener('abort', cancel, { once: true });
  if (limit.signal.aborted) cancel();
  try {
    return await Promise.race([
      stopped.promise,
      run(own.signal).catch((cause: unknown) => {
        throw new StepStopped(step, 'failed', { cause });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    limit.signal.removeEventListener('abort', cancel);
    own.abort();
  }
}
