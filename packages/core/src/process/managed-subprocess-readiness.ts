import { abortReason, linkAbortSignals, raceAbort } from '../internal/abort-race';
import { withSignalDeadline } from '../internal/deadline';
import { sleep } from '../internal/timers';
import {
  ManagedSubprocessError,
  type ParsedManagedSubprocessReadiness,
} from './managed-subprocess-contract';

/** Exit observation delivered when a spawned attempt ends. */
export interface ObservedSubprocessExit {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly error?: unknown;
}

/** Subset of a running subprocess attempt read by {@link waitForSubprocessReadiness}. */
export interface ReadinessAttemptTarget {
  readonly attempt: number;
  readonly leaderStarted: Promise<number>;
  readonly settledExit: Promise<ObservedSubprocessExit>;
  isExited(): boolean;
  getExit(): ObservedSubprocessExit | undefined;
}

function exitSummary(exit: ObservedSubprocessExit): string {
  if (exit.exitCode !== null) return `exit code ${exit.exitCode}`;
  if (exit.signal !== null) return `signal ${exit.signal}`;
  return 'unexpected termination';
}

function startupExitedError(
  id: string,
  exit: ObservedSubprocessExit,
): ManagedSubprocessError {
  return new ManagedSubprocessError(
    'STARTUP_EXITED',
    `Managed subprocess "${id}" exited before becoming ready (${exitSummary(exit)})`,
    exit.error !== undefined ? { cause: exit.error } : undefined,
  );
}

function readinessTimeoutError(
  id: string,
  timeoutMs: number,
  lastProbeError: unknown,
): ManagedSubprocessError {
  return new ManagedSubprocessError(
    'READINESS_TIMEOUT',
    `Managed subprocess "${id}" did not pass readiness within ${timeoutMs}ms`,
    lastProbeError !== undefined ? { cause: lastProbeError } : undefined,
  );
}

/**
 * Wait for a newly spawned subprocess attempt to report its leader PID and (when configured)
 * pass its readiness probe sequentially within `readiness.timeoutMs`, racing against early exit
 * and cancellation.
 */
export async function waitForSubprocessReadiness(input: {
  readonly id: string;
  readonly generation: number;
  readonly target: ReadinessAttemptTarget;
  readonly readiness?: ParsedManagedSubprocessReadiness;
  readonly signal: AbortSignal;
  readonly now: () => number;
}): Promise<number> {
  const { id, generation, target, readiness, signal, now } = input;
  const checkEarlyExit = (): void => {
    const exit = target.getExit();
    if (exit !== undefined) throw startupExitedError(id, exit);
  };
  signal.throwIfAborted();
  checkEarlyExit();

  const exitAbort = new AbortController();
  void target.settledExit.then((exit) => {
    exitAbort.abort(startupExitedError(id, exit));
  });
  const linked = linkAbortSignals(signal, exitAbort.signal);
  try {
    const waitLeader = async (leaderSignal: AbortSignal): Promise<number> => {
      const pid = await raceAbort(target.leaderStarted, leaderSignal);
      checkEarlyExit();
      return pid;
    };

    if (!readiness) {
      return await waitLeader(linked.signal);
    }

    const deadlineAt = now() + readiness.timeoutMs;
    const pid = await withSignalDeadline(
      readiness.timeoutMs,
      linked.signal,
      () =>
        new ManagedSubprocessError(
          'READINESS_TIMEOUT',
          `Managed subprocess "${id}" did not start within ${readiness.timeoutMs}ms`,
        ),
      waitLeader,
    );

    let lastProbeError: unknown;
    for (;;) {
      signal.throwIfAborted();
      checkEarlyExit();
      const remaining = Math.floor(deadlineAt - now());
      if (remaining <= 0) {
        throw readinessTimeoutError(id, readiness.timeoutMs, lastProbeError);
      }

      const attemptBudget = Math.max(1, Math.min(readiness.probeTimeoutMs, remaining));
      let ready = false;
      try {
        ready = await withSignalDeadline(
          attemptBudget,
          linked.signal,
          () =>
            new ManagedSubprocessError(
              'READINESS_TIMEOUT',
              `Managed subprocess "${id}" readiness probe timed out after ${attemptBudget}ms`,
            ),
          (probeSignal) =>
            raceAbort(
              Promise.resolve().then(() =>
                readiness.probe({
                  pid,
                  generation,
                  attempt: target.attempt,
                  signal: probeSignal,
                }),
              ),
              probeSignal,
            ),
        );
      } catch (error) {
        if (signal.aborted) throw abortReason(signal);
        checkEarlyExit();
        lastProbeError = error;
      }

      if (ready === true) {
        signal.throwIfAborted();
        checkEarlyExit();
        return pid;
      }

      const remainingAfter = Math.floor(deadlineAt - now());
      if (remainingAfter <= 0) {
        throw readinessTimeoutError(id, readiness.timeoutMs, lastProbeError);
      }

      try {
        await sleep(Math.min(readiness.intervalMs, remainingAfter), linked.signal);
      } catch (error) {
        if (signal.aborted) throw abortReason(signal);
        checkEarlyExit();
        throw error;
      }
    }
  } finally {
    linked.release();
  }
}
