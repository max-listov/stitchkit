/**
 * Internal state types and value/delta frame handling for {@link createWatchFanout}.
 *
 * Isolates upstream revision validation, delta reassembly (`applyWatchDelta` +
 * `argumentsDigest`), monotonic downstream revision translation (so cloud hub
 * restarts never get dropped as stale by connected local windows), and safe
 * resync triggering without mutating the host's held copy.
 */
import { argumentsDigest } from '../internal/stable-digest';
import type {
  WatchAccepted,
  WatchHave,
  WatchKey,
  WatchStateFrame,
  WatchValueFrame,
} from './watch-contract';
import { apply as applyWatchDelta } from './watch-delta';
import type { WatchFanoutDelivery } from './watch-fanout';

export interface HolderRoute<TClient> {
  readonly client: TClient;
  readonly routeId: string;
  key: WatchKey;
  pendingHave: WatchHave | undefined;
  baselineRevision: number | undefined;
  answered: boolean;
  stateSent: boolean;
}

export interface InFlightOpen {
  readonly epoch: number;
  readonly promise: Promise<WatchAccepted>;
  readonly cancel: (result: WatchAccepted) => void;
}

export interface FanoutEntry<TClient> {
  readonly id: string;
  readonly key: WatchKey;
  readonly args: unknown;
  readonly argsSignature: string;
  readonly holders: Map<TClient, Map<string, HolderRoute<TClient>>>;
  holderCount: number;
  upstreamOpened: boolean;
  answered: boolean;
  resyncing: boolean;
  hasValue: boolean;
  value: unknown;
  upstreamRevision: number;
  downstreamRevision: number;
  fingerprint: string | undefined;
  lastState: WatchStateFrame | undefined;
  inFlight: InFlightOpen | undefined;
}

export interface FanoutFrameOps<TClient> {
  allRoutes(entry: FanoutEntry<TClient>): HolderRoute<TClient>[];
  isRouteLive(entry: FanoutEntry<TClient>, route: HolderRoute<TClient>): boolean;
  deliverValue(
    entry: FanoutEntry<TClient>,
    route: HolderRoute<TClient>,
    frame: WatchValueFrame,
  ): { ok: boolean; error?: unknown };
  triggerResync(entry: FanoutEntry<TClient>, message: string): void;
}

export function sharedKey(key: WatchKey): WatchKey {
  return { service: key.service, action: key.action, digest: key.digest };
}

export function sharedKeyString(key: WatchKey): string {
  return `${key.service}/${key.action}/${key.digest}`;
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

export function allEntryRoutes<TClient>(entry: FanoutEntry<TClient>): HolderRoute<TClient>[] {
  const list: HolderRoute<TClient>[] = [];
  for (const routes of entry.holders.values()) {
    for (const route of routes.values()) list.push(route);
  }
  return list;
}

export function isEntryRouteLive<TClient>(
  entries: Map<string, FanoutEntry<TClient>>,
  entry: FanoutEntry<TClient>,
  route: HolderRoute<TClient>,
): boolean {
  return (
    entries.get(entry.id) === entry &&
    entry.holders.get(route.client)?.get(route.routeId) === route
  );
}

export function deliverValueToRoute<TClient>(
  entries: Map<string, FanoutEntry<TClient>>,
  entry: FanoutEntry<TClient>,
  route: HolderRoute<TClient>,
  frame: WatchValueFrame,
  deliverValue: WatchFanoutDelivery<TClient>['value'],
  onDeliveryError?: (error: unknown, client: TClient, key: WatchKey) => void,
): { ok: boolean; error?: unknown } {
  try {
    const accepted = deliverValue(route.client, frame);
    if (accepted === false) return { ok: false };
    if (isEntryRouteLive(entries, entry, route)) {
      route.answered = true;
      route.pendingHave = undefined;
      route.baselineRevision = frame.revision;
    }
    return { ok: true };
  } catch (error) {
    onDeliveryError?.(error, route.client, route.key);
    return { ok: false, error };
  }
}

export function deliverStateToRoute<TClient>(
  entries: Map<string, FanoutEntry<TClient>>,
  entry: FanoutEntry<TClient>,
  route: HolderRoute<TClient>,
  frame: WatchStateFrame,
  deliverState: WatchFanoutDelivery<TClient>['state'],
  onDeliveryError?: (error: unknown, client: TClient, key: WatchKey) => void,
): { ok: boolean; error?: unknown } {
  try {
    const accepted = deliverState(route.client, frame);
    if (accepted === false) return { ok: false };
    if (isEntryRouteLive(entries, entry, route)) route.stateSent = true;
    return { ok: true };
  } catch (error) {
    onDeliveryError?.(error, route.client, route.key);
    return { ok: false, error };
  }
}

export function detachEntryRoute<TClient>(
  entries: Map<string, FanoutEntry<TClient>>,
  clientKeys: Map<TClient, Set<string>>,
  entry: FanoutEntry<TClient>,
  client: TClient,
  routeId: string,
  closeUpstream: (key: WatchKey) => void,
): boolean {
  const routes = entry.holders.get(client);
  if (!routes?.delete(routeId)) return false;
  entry.holderCount -= 1;
  if (routes.size === 0) {
    entry.holders.delete(client);
    const keys = clientKeys.get(client);
    keys?.delete(entry.id);
    if (keys && keys.size === 0) clientKeys.delete(client);
  }
  if (entry.holderCount === 0 && !entry.inFlight) {
    entries.delete(entry.id);
    if (entry.upstreamOpened) {
      entry.upstreamOpened = false;
      closeUpstream(entry.key);
    }
  }
  return true;
}

export function broadcastStateFrame<TClient>(
  entry: FanoutEntry<TClient>,
  frame: WatchStateFrame,
  ops: Pick<FanoutFrameOps<TClient>, 'allRoutes' | 'isRouteLive'> & {
    deliverState(
      entry: FanoutEntry<TClient>,
      route: HolderRoute<TClient>,
      stateFrame: WatchStateFrame,
    ): { ok: boolean; error?: unknown };
  },
): void {
  entry.lastState = frame;
  for (const route of ops.allRoutes(entry)) {
    if (ops.isRouteLive(entry, route)) {
      ops.deliverState(entry, route, { ...frame, key: route.key });
    }
  }
}

export function createFanoutEntry<TClient>(
  id: string,
  key: WatchKey,
  args: unknown,
  argsSignature: string,
): FanoutEntry<TClient> {
  return {
    id,
    key: sharedKey(key),
    args,
    argsSignature,
    holders: new Map(),
    holderCount: 0,
    upstreamOpened: false,
    answered: false,
    resyncing: false,
    hasValue: false,
    value: undefined,
    upstreamRevision: 0,
    downstreamRevision: 0,
    fingerprint: undefined,
    lastState: undefined,
    inFlight: undefined,
  };
}

export function replayRouteSnapshot<TClient>(
  entry: FanoutEntry<TClient>,
  route: HolderRoute<TClient>,
  ops: Pick<FanoutFrameOps<TClient>, 'isRouteLive' | 'deliverValue'> & {
    deliverState(
      entry: FanoutEntry<TClient>,
      route: HolderRoute<TClient>,
      frame: WatchStateFrame,
    ): { ok: boolean; error?: unknown };
  },
): { ok: boolean; error?: unknown } {
  if (entry.hasValue && entry.fingerprint !== undefined) {
    const matchesHave =
      route.pendingHave !== undefined &&
      route.pendingHave.revision === entry.downstreamRevision &&
      route.pendingHave.fingerprint === entry.fingerprint;
    const frame: WatchValueFrame = matchesHave
      ? {
          kind: 'unchanged',
          key: route.key,
          revision: entry.downstreamRevision,
          fingerprint: entry.fingerprint,
        }
      : {
          kind: 'full',
          key: route.key,
          revision: entry.downstreamRevision,
          fingerprint: entry.fingerprint,
          value: entry.value,
        };
    const valueRes = ops.deliverValue(entry, route, frame);
    if (valueRes.error !== undefined) return valueRes;
  }
  if (entry.lastState !== undefined && ops.isRouteLive(entry, route)) {
    const stateRes = ops.deliverState(entry, route, { ...entry.lastState, key: route.key });
    if (stateRes.error !== undefined) return stateRes;
  }
  return { ok: true };
}

function clearTransientState<TClient>(entry: FanoutEntry<TClient>): void {
  if (
    entry.lastState?.phase === 'resync-required' ||
    entry.lastState?.phase === 'unavailable'
  ) {
    entry.lastState = undefined;
  }
}

export function applyIncomingValueFrame<TClient>(
  entry: FanoutEntry<TClient>,
  frame: WatchValueFrame,
  ops: FanoutFrameOps<TClient>,
): void {
  if (frame.kind === 'unchanged') {
    if (entry.resyncing) return;
    if (!entry.hasValue || entry.fingerprint !== frame.fingerprint) {
      ops.triggerResync(entry, 'Upstream confirmed a value this host does not hold');
      return;
    }
    clearTransientState(entry);
    entry.upstreamRevision = frame.revision;
    entry.downstreamRevision = Math.max(entry.downstreamRevision, frame.revision);
    entry.answered = true;
    for (const route of ops.allRoutes(entry)) {
      if (!ops.isRouteLive(entry, route)) continue;
      const routeHasCopy =
        route.baselineRevision === entry.downstreamRevision ||
        (route.pendingHave !== undefined &&
          route.pendingHave.revision === entry.downstreamRevision &&
          route.pendingHave.fingerprint === frame.fingerprint);
      const outbound: WatchValueFrame = routeHasCopy
        ? {
            kind: 'unchanged',
            key: route.key,
            revision: entry.downstreamRevision,
            fingerprint: frame.fingerprint,
          }
        : {
            kind: 'full',
            key: route.key,
            revision: entry.downstreamRevision,
            fingerprint: frame.fingerprint,
            value: entry.value,
          };
      ops.deliverValue(entry, route, outbound);
    }
    return;
  }

  if (frame.kind === 'delta') {
    if (entry.resyncing) return;
    if (entry.hasValue && entry.answered && frame.revision <= entry.upstreamRevision) return;
    if (!entry.hasValue || entry.upstreamRevision !== frame.base) {
      ops.triggerResync(
        entry,
        `Delta base ${frame.base} arrived while holding ${entry.hasValue ? String(entry.upstreamRevision) : 'nothing'}`,
      );
      return;
    }
    let nextValue: unknown;
    try {
      nextValue = applyWatchDelta(entry.value, frame.delta);
    } catch (error) {
      ops.triggerResync(entry, error instanceof Error ? error.message : String(error));
      return;
    }
    if (argumentsDigest({ value: nextValue }) !== frame.fingerprint) {
      ops.triggerResync(entry, 'Rebuilt delta value did not match upstream fingerprint');
      return;
    }
    const prevDownstream = entry.downstreamRevision;
    const nextDownstream = Math.max(frame.revision, prevDownstream + 1);
    clearTransientState(entry);
    entry.value = nextValue;
    entry.upstreamRevision = frame.revision;
    entry.downstreamRevision = nextDownstream;
    entry.fingerprint = frame.fingerprint;
    entry.answered = true;
    for (const route of ops.allRoutes(entry)) {
      if (!ops.isRouteLive(entry, route)) continue;
      const outbound: WatchValueFrame =
        route.baselineRevision === prevDownstream
          ? {
              kind: 'delta',
              key: route.key,
              revision: nextDownstream,
              base: prevDownstream,
              fingerprint: frame.fingerprint,
              delta: frame.delta,
            }
          : {
              kind: 'full',
              key: route.key,
              revision: nextDownstream,
              fingerprint: frame.fingerprint,
              value: nextValue,
            };
      ops.deliverValue(entry, route, outbound);
    }
    return;
  }

  if (
    !entry.resyncing &&
    entry.hasValue &&
    entry.answered &&
    frame.revision <= entry.upstreamRevision
  ) {
    return;
  }
  const nextDownstream = entry.hasValue
    ? Math.max(frame.revision, entry.downstreamRevision + 1)
    : frame.revision;
  entry.resyncing = false;
  clearTransientState(entry);
  entry.value = frame.value;
  entry.upstreamRevision = frame.revision;
  entry.downstreamRevision = nextDownstream;
  entry.fingerprint = frame.fingerprint;
  entry.hasValue = true;
  entry.answered = true;
  for (const route of ops.allRoutes(entry)) {
    if (!ops.isRouteLive(entry, route)) continue;
    const matchesHave =
      route.pendingHave !== undefined &&
      route.pendingHave.revision === nextDownstream &&
      route.pendingHave.fingerprint === frame.fingerprint;
    const outbound: WatchValueFrame = matchesHave
      ? {
          kind: 'unchanged',
          key: route.key,
          revision: nextDownstream,
          fingerprint: frame.fingerprint,
        }
      : {
          kind: 'full',
          key: route.key,
          revision: nextDownstream,
          fingerprint: frame.fingerprint,
          value: frame.value,
        };
    ops.deliverValue(entry, route, outbound);
  }
}
