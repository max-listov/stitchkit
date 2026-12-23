import { abortReason } from '../internal/abort-race';

/**
 * Reads again after each change until `done`, and answers with what it read last when the time is
 * over. Rejects with the signal's reason when the caller stops waiting.
 */
export function waitForChange<T>(input: {
  read: () => T;
  done: (value: T) => boolean;
  onChange: (listener: () => void) => () => void;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<T> {
  const { signal } = input;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      signal?.removeEventListener('abort', aborted);
      settle();
    };
    const look = (last: boolean): void => {
      try {
        const value = input.read();
        if (last || input.done(value)) finish(() => resolve(value));
      } catch (error) {
        finish(() => reject(error));
      }
    };
    const aborted = (): void => {
      if (signal) finish(() => reject(abortReason(signal)));
    };
    const timer = setTimeout(() => look(true), input.timeoutMs);
    const stop = input.onChange(() => look(false));
    signal?.addEventListener('abort', aborted, { once: true });
    look(false);
  });
}
