/**
 * In-flight upstream open outcome, timeout bounding, and unavailable state helpers
 * for {@link createWatchFanout}.
 */
import type {
  WatchAccepted,
  WatchKey,
  WatchOpenInput,
  WatchStateFrame,
} from './watch-contract';
import {
  countClientRoutes,
  createFanoutEntry,
  type FanoutEntry,
} from './watch-fanout-frame';

export type UpstreamOpenOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly ack: WatchAccepted }
  | { readonly kind: 'timeout'; readonly reason: string }
  | {
      readonly kind: 'transient';
      readonly reason?: string;
      readonly announced?: boolean;
    };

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

export interface FanoutOpenLimits {
  readonly maxKeys: number;
  readonly maxHoldersPerKey: number;
  readonly maxKeysPerClient: number | undefined;
}

/** Validate args parity and per-client/key/holder limits before attaching a route. */
export function admitFanoutOpen<TClient>(
  entries: Map<string, FanoutEntry<TClient>>,
  clientKeys: Map<TClient, Set<string>>,
  limits: FanoutOpenLimits,
  client: TClient,
  id: string,
  routeId: string,
  input: WatchOpenInput,
  argsSignature: string,
): { readonly entry: FanoutEntry<TClient> } | { readonly refused: WatchAccepted } {
  let entry = entries.get(id);
  if (entry && entry.argsSignature !== argsSignature) {
    return {
      refused: {
        accepted: false,
        reason: 'Watch arguments do not match existing subscription for this key',
      },
    };
  }
  const existingRoute = entry?.holders.get(client)?.get(routeId);
  if (existingRoute === undefined && limits.maxKeysPerClient !== undefined) {
    const watched = countClientRoutes(entries, clientKeys, client);
    if (watched >= limits.maxKeysPerClient) {
      return {
        refused: {
          accepted: false,
          reason: `this client is already watching ${watched} reads (limit ${limits.maxKeysPerClient})`,
        },
      };
    }
  }
  if (!entry) {
    if (entries.size >= limits.maxKeys) {
      return { refused: { accepted: false, reason: 'Watch key capacity exceeded' } };
    }
    entry = createFanoutEntry(id, input.key, input.args, argsSignature);
    entries.set(id, entry);
  }
  if (existingRoute === undefined && entry.holderCount >= limits.maxHoldersPerKey) {
    if (entry.holderCount === 0 && !entry.inFlight) entries.delete(id);
    return { refused: { accepted: false, reason: 'Watch holder capacity exceeded' } };
  }
  return { entry };
}
