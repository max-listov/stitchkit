import type { StitchLogger } from '../internal/logger';

/** Listeners told after something was written. */
export interface ChangeSignal {
  /** Calls `listener` after each change; the returned function stops it. */
  onChange(listener: () => void): () => void;
  changed(): void;
}

/** Logs through the application's logger, or to the console when it gave none. */
export function reportFailure(
  logger: StitchLogger | undefined,
  message: string,
  data: Record<string, unknown>,
): void {
  if (logger) logger.error(message, data);
  else console.error(`[stitchkit] ${message}`, data);
}

/** The write has already happened, so a listener that throws is logged and changes nothing. */
export function createChangeSignal(
  owner: string,
  logger: StitchLogger | undefined,
): ChangeSignal {
  const listeners = new Set<() => void>();
  return {
    onChange(listener) {
      // Its own function: the same listener added twice is two subscriptions.
      const subscription = () => listener();
      listeners.add(subscription);
      return () => {
        listeners.delete(subscription);
      };
    },
    changed() {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (error) {
          reportFailure(logger, `${owner} change listener failed`, { error });
        }
      }
    },
  };
}
