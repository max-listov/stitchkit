import type { ProcessSignalName, SignalSource } from './process-signals';

export const DEFAULT_PROCESS_SIGNALS: readonly ProcessSignalName[] = [
  'SIGINT',
  'SIGTERM',
];

export const defaultSignalSource: SignalSource = {
  on: (signal, handler) => {
    process.on(signal, handler);
  },
  off: (signal, handler) => {
    process.off(signal, handler);
  },
  raiseDefault: (signal) => {
    if (process.listenerCount(signal) > 0) return false;
    process.kill(process.pid, signal);
    return true;
  },
};

/**
 * How long a repeated signal still belongs to the first press.
 *
 * Ctrl-C goes to every process of the terminal, and `bun run` and `npm run` pass
 * it on besides, so one press reaches a program started through them two or three
 * times. The copies arrive within 2 ms; a person needs longer to press again.
 */
export const ONE_PRESS_MS = 100;

/** Tells a copy of the first signal from a second press. */
export function createPress(): { begin(): void; isRepeat(): boolean } {
  let startedAt = Number.NEGATIVE_INFINITY;
  return {
    begin: () => {
      startedAt = performance.now();
    },
    isRepeat: () => performance.now() - startedAt < ONE_PRESS_MS,
  };
}

export function reportSignalError<TPhase extends string>(
  phase: TPhase,
  error: unknown,
  onError: ((phase: TPhase, error: unknown) => void) | undefined,
): void {
  try {
    onError?.(phase, error);
  } catch {
    // An error reporter has no further safe reporting path.
  }
}

export function guardSignalCallback<TPhase extends string>(
  run: () => void,
  phase: TPhase,
  onError: ((phase: TPhase, error: unknown) => void) | undefined,
): void {
  try {
    run();
  } catch (error) {
    reportSignalError(phase, error, onError);
  }
}
