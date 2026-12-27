/** Whether a service answers, asked by its own `ready`. */
import { linkAbortSignals, raceAbort } from '../internal/abort-race';
import { withSignalDeadline } from '../internal/deadline';
import { messageOf } from '../internal/error-message';
import { sleep } from '../internal/timers';

/**
 * Asks the service itself once, over whatever it answers on. It rejects while there is no answer. The
 * PID of the service is not told: that a process runs does not say that it works.
 */
export type ServiceReady = (
  signal: AbortSignal,
  service: { readonly owns: (pid: number) => Promise<boolean> },
) => Promise<'current' | 'outdated'>;

const PAUSE_MS = 200;
/** How often a question that takes long is checked against the process it asks. */
const WATCH_MS = 500;
/** A service that has been running answers at once; one that does not in this time hangs. */
const HEALTHY_WITHIN_MS = 10_000;

export function createServiceReadiness({
  inspect,
  notReady,
  owns,
  ready,
  readyTimeoutMs,
}: {
  /** What the service manager says of the service now. */
  readonly inspect: () => Promise<{ readonly pid: number | null }>;
  readonly notReady: (why: string, cause: unknown) => Error;
  readonly owns: (
    service: { readonly pid: number | null },
    pid: number,
  ) => Promise<boolean>;
  readonly ready: ServiceReady;
  readonly readyTimeoutMs: number;
}) {
  /** Fails when the process that is asked ends: the service manager starts another, which ends the same way. */
  async function processEnds(signal: AbortSignal): Promise<never> {
    let started: number | null = null;
    for (;;) {
      const { pid } = await inspect();
      if (started !== null && pid !== started)
        throw new Error(`its process ${started} ended before it answered`);
      started = pid;
      await sleep(WATCH_MS, signal);
    }
  }

  /** Asks for so long, and answers whether `isEnough` said yes. A service that starts refuses at first. */
  async function ask(
    limitMs: number,
    isEnough: (answer: 'current' | 'outdated') => boolean,
  ): Promise<void> {
    let refusal: unknown;
    const timedOut = () =>
      new Error(
        `no answer within ${limitMs} ms${refusal === undefined ? '' : `: ${messageOf(refusal)}`}`,
        { cause: refusal },
      );
    const service = { owns: async (pid: number) => owns(await inspect(), pid) };
    async function questions(signal: AbortSignal): Promise<void> {
      for (;;) {
        try {
          const answer = await raceAbort(ready(signal, service), signal);
          if (isEnough(answer)) return;
          refusal = new Error('an earlier build still answers');
        } catch (error) {
          signal.throwIfAborted();
          refusal = error;
        }
        await sleep(PAUSE_MS, signal);
      }
    }
    await withSignalDeadline(limitMs, undefined, timedOut, async (deadline) => {
      const over = new AbortController();
      const { signal, release } = linkAbortSignals(deadline, over.signal);
      try {
        await Promise.race([questions(signal), processEnds(signal)]);
      } finally {
        over.abort();
        release();
      }
    });
  }

  /** Whether a service that nobody has just started answers, and with the installed build. */
  async function isHealthy(): Promise<boolean> {
    const limitMs = Math.min(readyTimeoutMs, HEALTHY_WITHIN_MS);
    let isCurrent = false;
    // Why it does not answer is told by the start that follows, if that one fails too.
    await ask(limitMs, (answer) => {
      isCurrent = answer === 'current';
      return true;
    }).catch(() => undefined);
    return isCurrent;
  }

  /** Waits until the process that was just started answers. */
  async function waitUntilReady(): Promise<void> {
    try {
      // Until the old process has let go of the socket it may still answer.
      await ask(readyTimeoutMs, (answer) => answer === 'current');
    } catch (cause) {
      throw notReady(messageOf(cause), cause);
    }
  }

  /**
   * What to say of the service from before, once it answers again or has had its time. Which build
   * answers does not matter: the installed one is the one that failed.
   */
  const backAgain = (): Promise<string> =>
    ask(readyTimeoutMs, () => true).then(
      () => 'The earlier service is in its place again.',
      (cause: unknown) =>
        `The earlier service is in its place again and does not answer yet: ${messageOf(cause)}`,
    );

  return { backAgain, isHealthy, waitUntilReady };
}
