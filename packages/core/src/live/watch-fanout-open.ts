/**
 * In-flight upstream open outcome, timeout bounding, and unavailable state helpers
 * for {@link createWatchFanout}.
 */
import type { WatchAccepted, WatchKey, WatchStateFrame } from './watch-contract';

export type UpstreamOpenOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly ack: WatchAccepted }
  | { readonly kind: 'timeout'; readonly reason: string }
  | { readonly kind: 'transient'; readonly reason?: string; readonly announced?: boolean };

export interface InFlightOpen {
  readonly epoch: number;
  readonly promise: Promise<UpstreamOpenOutcome>;
  readonly cancel: (outcome: UpstreamOpenOutcome) => void;
}

export function unavailableStateFrame(
  key: WatchKey,
  message: string | undefined,
): WatchStateFrame {
  return {
    key,
    phase: 'unavailable',
    reason: 'source-unavailable',
    ...(message !== undefined && { message }),
  };
}

export class WatchOpenTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Upstream watch open timed out after ${timeoutMs}ms`);
    this.name = 'WatchOpenTimeoutError';
  }
}

export function awaitWithOptionalTimeout(
  work: Promise<WatchAccepted>,
  timeoutMs: number | undefined,
  onLateAccepted: () => void,
): { readonly promise: Promise<WatchAccepted>; readonly cancel: () => void } {
  if (timeoutMs === undefined) {
    return { promise: work, cancel: () => undefined };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let settled = false;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const promise = new Promise<WatchAccepted>((resolve, reject) => {
    timer = setTimeout(() => {
      timer = undefined;
      if (settled) return;
      settled = true;
      timedOut = true;
      reject(new WatchOpenTimeoutError(timeoutMs));
    }, timeoutMs);
    work.then(
      (ack) => {
        clear();
        if (timedOut) {
          if (ack.accepted) onLateAccepted();
          return;
        }
        if (settled) return;
        settled = true;
        resolve(ack);
      },
      (error: unknown) => {
        clear();
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
  return {
    promise,
    cancel() {
      settled = true;
      clear();
    },
  };
}
