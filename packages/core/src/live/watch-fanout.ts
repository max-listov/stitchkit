/**
 * Multi-client watch fanout for a local relay host that shares one upstream
 * watch socket across multiple downstream clients (for example, several
 * desktop windows talking to one local runtime process).
 */
import { serializeCanonicalJson } from '../internal/canonical-json';
import { assertTimerMs } from '../internal/deadline';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import {
  type WatchAccepted,
  type WatchHave,
  type WatchKey,
  type WatchOpenInput,
  type WatchStateFrame,
  type WatchValueFrame,
  watchKeyString,
} from './watch-contract';
import {
  allEntryRoutes,
  applyIncomingValueFrame,
  attachEntryRoute,
  broadcastStateFrame,
  createFanoutEntry,
  deliverStateToRoute,
  deliverValueToRoute,
  detachEntryRoute,
  type FanoutEntry,
  type HolderRoute,
  isEntryRouteLive,
  replayRouteSnapshot,
  sharedKeyString,
} from './watch-fanout-frame';
import {
  awaitWithOptionalTimeout,
  type InFlightOpen,
  type UpstreamOpenOutcome,
  unavailableStateFrame,
  WatchOpenTimeoutError,
} from './watch-fanout-open';

/** Upstream single-socket watch transport driven by {@link createWatchFanout}. */
export interface WatchFanoutUpstream {
  open(input: WatchOpenInput): WatchAccepted | Promise<WatchAccepted>;
  close(key: WatchKey): void | Promise<void>;
}

/** Per-client delivery sink for downstream watch value and state frames. */
export interface WatchFanoutDelivery<TClient> {
  /** Deliver one value frame to one client. Return `false` if the client dropped it. */
  readonly value:
    | ((client: TClient, frame: WatchValueFrame) => boolean)
    | ((client: TClient, frame: WatchValueFrame) => void);
  /** Deliver one state frame to one client. Return `false` if the client dropped it. */
  readonly state:
    | ((client: TClient, frame: WatchStateFrame) => boolean)
    | ((client: TClient, frame: WatchStateFrame) => void);
}

/** Configuration for {@link createWatchFanout}. */
export interface WatchFanoutConfig<TClient = string> {
  /** Shared upstream watch channel (opened for the first holder, closed after the last). */
  readonly upstream: WatchFanoutUpstream;
  /** Targeted downstream frame delivery per client. */
  readonly deliver: WatchFanoutDelivery<TClient>;
  /** Maximum distinct shared watch keys held simultaneously. Default `1024`. */
  readonly maxKeys?: number;
  /** Maximum downstream holder routes per shared key. Default `128`. */
  readonly maxHoldersPerKey?: number;
  /**
   * Optional timeout in milliseconds for each upstream `open()` call. When
   * exceeded, the in-flight open settles with `{ accepted: false }`, notifies
   * `onUpstreamError`, announces `unavailable` to any remaining holders, and
   * releases the `maxKeys` slot if no holders remain.
   */
  readonly openTimeoutMs?: number;
  /** Invoked when `deliver.value` or `deliver.state` throws; isolates other holders. */
  readonly onDeliveryError?: (error: unknown, client: TClient, key: WatchKey) => void;
  /** Invoked when an upstream `open`, `close`, or `resync` throws or rejects. */
  readonly onUpstreamError?: (
    error: unknown,
    operation: 'open' | 'close' | 'resync',
    key: WatchKey,
  ) => void;
}

/** Multi-client watch relay returned by {@link createWatchFanout}. */
export interface WatchFanout<TClient = string> {
  /**
   * Subscribe `client` to `input.key`, opening upstream only on the first holder.
   * Transient upstream errors other than `openTimeoutMs` (or `forget()` while in flight) retain
   * the holder in `unavailable` state so `reopen()` recovers it once upstream returns; explicit
   * `{ accepted: false }` refusals and `openTimeoutMs` roll back new holders.
   */
  open(client: TClient, input: WatchOpenInput): Promise<WatchAccepted>;
  /** Unsubscribe `client` from `key`, closing upstream only after the last holder leaves. */
  close(client: TClient, key: WatchKey): void;
  /** Release every key held by `client`, closing any upstream key that becomes empty. */
  release(client: TClient): void;
  /** Ingest an upstream value frame and fan it out only to holders of that key. */
  value(frame: WatchValueFrame): void;
  /** Ingest an upstream state frame and fan it out only to holders of that key. */
  state(frame: WatchStateFrame): void;
  /** Mark the upstream connection lost without closing local holders; announces `unavailable`. */
  forget(reason?: string): void;
  /** Re-open every still-held key on a restored upstream connection, offering host `have`. */
  reopen(): Promise<void>;
  /** Number of shared keys currently tracked by this fanout. */
  size(): number;
}

class WatchFanoutCore<TClient> {
  readonly entries = new Map<string, FanoutEntry<TClient>>();
  readonly clientKeys = new Map<TClient, Set<string>>();
  readonly maxKeys: number;
  readonly maxHoldersPerKey: number;
  readonly openTimeoutMs: number | undefined;
  connectionEpoch = 0;

  constructor(readonly config: WatchFanoutConfig<TClient>) {
    assertPositiveSafeInteger('createWatchFanout maxKeys', config.maxKeys);
    assertPositiveSafeInteger('createWatchFanout maxHoldersPerKey', config.maxHoldersPerKey);
    assertTimerMs('createWatchFanout openTimeoutMs', config.openTimeoutMs);
    this.maxKeys = config.maxKeys ?? 1024;
    this.maxHoldersPerKey = config.maxHoldersPerKey ?? 128;
    this.openTimeoutMs = config.openTimeoutMs;
  }

  allRoutes(entry: FanoutEntry<TClient>): HolderRoute<TClient>[] {
    return allEntryRoutes(entry);
  }

  isRouteLive(entry: FanoutEntry<TClient>, route: HolderRoute<TClient>): boolean {
    return isEntryRouteLive(this.entries, entry, route);
  }

  deliverValue(
    entry: FanoutEntry<TClient>,
    route: HolderRoute<TClient>,
    frame: WatchValueFrame,
  ): { ok: boolean; error?: unknown } {
    return deliverValueToRoute(
      this.entries,
      entry,
      route,
      frame,
      (client, f) => this.config.deliver.value(client, f),
      this.config.onDeliveryError,
    );
  }

  deliverState(
    entry: FanoutEntry<TClient>,
    route: HolderRoute<TClient>,
    frame: WatchStateFrame,
  ): { ok: boolean; error?: unknown } {
    return deliverStateToRoute(
      this.entries,
      entry,
      route,
      frame,
      (client, f) => this.config.deliver.state(client, f),
      this.config.onDeliveryError,
    );
  }

  private closeUpstreamSafe(key: WatchKey): void {
    try {
      void Promise.resolve(this.config.upstream.close(key)).catch((error) => {
        this.config.onUpstreamError?.(error, 'close', key);
      });
    } catch (error) {
      this.config.onUpstreamError?.(error, 'close', key);
    }
  }

  private replayToRoute(
    entry: FanoutEntry<TClient>,
    route: HolderRoute<TClient>,
  ): { ok: boolean; error?: unknown } {
    return replayRouteSnapshot(entry, route, this);
  }

  private removeRoute(entry: FanoutEntry<TClient>, client: TClient, routeId: string): boolean {
    return detachEntryRoute(this.entries, this.clientKeys, entry, client, routeId, (k) =>
      this.closeUpstreamSafe(k),
    );
  }

  private startUpstreamOpen(
    entry: FanoutEntry<TClient>,
    offerHave: boolean,
    operation: 'open' | 'resync',
    announceTimeoutToHolders = false,
  ): Promise<UpstreamOpenOutcome> {
    if (entry.inFlight) return entry.inFlight.promise;
    const epoch = this.connectionEpoch;
    let settled = false;
    let cancelTimeout: () => void = () => undefined;
    let resolveWaiter: (result: UpstreamOpenOutcome) => void = () => undefined;
    const promise = new Promise<UpstreamOpenOutcome>((resolve) => {
      resolveWaiter = resolve;
    });
    const finish = (result: UpstreamOpenOutcome): void => {
      if (settled) return;
      settled = true;
      cancelTimeout();
      resolveWaiter(result);
    };
    const flight: InFlightOpen = { epoch, promise, cancel: finish };
    entry.inFlight = flight;
    entry.answered = false;

    const have: WatchHave | undefined =
      offerHave && entry.hasValue && entry.fingerprint !== undefined
        ? { revision: entry.upstreamRevision, fingerprint: entry.fingerprint }
        : undefined;
    const openInput: WatchOpenInput = {
      key: entry.key,
      args: entry.args,
      ...(have !== undefined && { have }),
    };

    const run = async (): Promise<void> => {
      try {
        const work = Promise.resolve(this.config.upstream.open(openInput));
        const bounded = awaitWithOptionalTimeout(work, this.openTimeoutMs, () => {
          if (epoch !== this.connectionEpoch) return;
          const current = this.entries.get(entry.id);
          if (!current || (!current.upstreamOpened && !current.inFlight)) {
            this.closeUpstreamSafe(entry.key);
          }
        });
        cancelTimeout = bounded.cancel;
        const ack = await bounded.promise;
        if (epoch !== this.connectionEpoch) {
          finish({
            kind: 'transient',
            reason: 'Upstream watch connection closed',
            announced: true,
          });
          return;
        }
        if (entry.inFlight !== flight) return;
        entry.inFlight = undefined;
        if (ack.accepted) {
          if (entry.holderCount === 0) {
            this.entries.delete(entry.id);
            this.closeUpstreamSafe(entry.key);
          } else {
            entry.upstreamOpened = true;
          }
          finish({ kind: 'accepted' });
          return;
        }
        entry.resyncing = false;
        if (entry.holderCount === 0) this.entries.delete(entry.id);
        finish({ kind: 'refused', ack });
      } catch (error) {
        this.config.onUpstreamError?.(error, operation, entry.key);
        const reason = error instanceof Error ? error.message : String(error);
        if (epoch !== this.connectionEpoch) {
          finish({ kind: 'transient', reason, announced: true });
          return;
        }
        if (entry.inFlight !== flight) return;
        entry.inFlight = undefined;
        entry.resyncing = false;
        if (error instanceof WatchOpenTimeoutError) {
          if (entry.holderCount === 0) this.entries.delete(entry.id);
          else if (announceTimeoutToHolders) this.announceUnavailable(entry, reason);
          finish({ kind: 'timeout', reason });
          return;
        }
        if (entry.holderCount === 0) this.entries.delete(entry.id);
        else entry.lastState = unavailableStateFrame(entry.key, reason);
        finish({ kind: 'transient', reason, announced: false });
      }
    };
    void run();
    return promise;
  }

  private rollbackDeliveryError(
    entry: FanoutEntry<TClient>,
    route: HolderRoute<TClient>,
    isNewRoute: boolean,
    error: unknown,
  ): WatchAccepted {
    if (isNewRoute && this.isRouteLive(entry, route)) {
      this.removeRoute(entry, route.client, route.routeId);
    }
    return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
  }

  private announceUnavailable(entry: FanoutEntry<TClient>, message: string | undefined): void {
    broadcastStateFrame(entry, unavailableStateFrame(entry.key, message), this);
  }

  triggerResync(entry: FanoutEntry<TClient>, message: string): void {
    if (entry.resyncing) return;
    entry.resyncing = true;
    entry.answered = false;
    broadcastStateFrame(entry, { key: entry.key, phase: 'resync-required', message }, this);
    if (this.entries.get(entry.id) !== entry || entry.holderCount === 0) return;

    const priorFlight = entry.inFlight;
    const hadUpstream = entry.upstreamOpened || priorFlight !== undefined;
    entry.inFlight = undefined;
    if (hadUpstream) {
      entry.upstreamOpened = false;
      this.closeUpstreamSafe(entry.key);
    }
    const epoch = this.connectionEpoch;
    const resyncPromise = this.startUpstreamOpen(entry, false, 'resync');
    void resyncPromise.then((outcome) => {
      priorFlight?.cancel(outcome);
      if (
        outcome.kind !== 'accepted' &&
        epoch === this.connectionEpoch &&
        this.entries.get(entry.id) === entry &&
        entry.holderCount > 0
      ) {
        const reason = outcome.kind === 'refused' ? outcome.ack.reason : outcome.reason;
        this.announceUnavailable(entry, reason);
      }
    });
  }

  async open(client: TClient, input: WatchOpenInput): Promise<WatchAccepted> {
    const id = sharedKeyString(input.key);
    const routeId = watchKeyString(input.key);
    const argsSignature = serializeCanonicalJson(input.args);

    let entry = this.entries.get(id);
    if (entry) {
      if (entry.argsSignature !== argsSignature) {
        return {
          accepted: false,
          reason: 'Watch arguments do not match existing subscription for this key',
        };
      }
    } else {
      if (this.entries.size >= this.maxKeys) {
        return { accepted: false, reason: 'Watch key capacity exceeded' };
      }
      entry = createFanoutEntry(id, input.key, input.args, argsSignature);
      this.entries.set(id, entry);
    }

    const existingRoute = entry.holders.get(client)?.get(routeId);
    if (existingRoute === undefined && entry.holderCount >= this.maxHoldersPerKey) {
      if (entry.holderCount === 0 && !entry.inFlight) this.entries.delete(id);
      return { accepted: false, reason: 'Watch holder capacity exceeded' };
    }
    const { route, isNewRoute } = attachEntryRoute(
      this.clientKeys,
      entry,
      client,
      routeId,
      input,
    );

    if (entry.upstreamOpened && !entry.inFlight) {
      const replay = this.replayToRoute(entry, route);
      return replay.error !== undefined
        ? this.rollbackDeliveryError(entry, route, isNewRoute, replay.error)
        : { accepted: true };
    }

    const outcome = await this.startUpstreamOpen(entry, false, 'open', true);
    if (outcome.kind === 'refused' || outcome.kind === 'timeout') {
      if (isNewRoute && this.isRouteLive(entry, route))
        this.removeRoute(entry, client, routeId);
      return outcome.kind === 'refused'
        ? outcome.ack
        : { accepted: false, reason: outcome.reason };
    }
    if (outcome.kind === 'transient') {
      if (this.isRouteLive(entry, route) && !outcome.announced && !route.stateSent) {
        const deliveryErr = this.deliverState(
          entry,
          route,
          unavailableStateFrame(route.key, outcome.reason),
        ).error;
        if (deliveryErr !== undefined) {
          return this.rollbackDeliveryError(entry, route, isNewRoute, deliveryErr);
        }
      }
      return { accepted: true };
    }

    if (this.isRouteLive(entry, route)) {
      let deliveryErr: unknown;
      if (!route.answered && entry.hasValue) {
        deliveryErr = this.replayToRoute(entry, route).error;
      } else if (!route.stateSent && entry.lastState !== undefined) {
        deliveryErr = this.deliverState(entry, route, {
          ...entry.lastState,
          key: route.key,
        }).error;
      }
      if (deliveryErr !== undefined) {
        return this.rollbackDeliveryError(entry, route, isNewRoute, deliveryErr);
      }
    }
    return { accepted: true };
  }

  close(client: TClient, key: WatchKey): void {
    const entry = this.entries.get(sharedKeyString(key));
    if (entry) this.removeRoute(entry, client, watchKeyString(key));
  }

  release(client: TClient): void {
    const held = this.clientKeys.get(client);
    if (!held) return;
    for (const id of [...held]) {
      const entry = this.entries.get(id);
      const routes = entry?.holders.get(client);
      if (!entry || !routes) continue;
      for (const routeId of [...routes.keys()]) this.removeRoute(entry, client, routeId);
    }
  }

  value(frame: WatchValueFrame): void {
    const entry = this.entries.get(sharedKeyString(frame.key));
    if (!entry || entry.holderCount === 0) return;
    applyIncomingValueFrame(entry, frame, this);
  }

  state(frame: WatchStateFrame): void {
    const entry = this.entries.get(sharedKeyString(frame.key));
    if (!entry || entry.holderCount === 0) return;
    broadcastStateFrame(entry, frame, this);
  }

  forget(reason?: string): void {
    this.connectionEpoch += 1;
    const message = reason ?? 'Upstream watch connection closed';
    for (const entry of [...this.entries.values()]) {
      const flight = entry.inFlight;
      entry.inFlight = undefined;
      entry.upstreamOpened = false;
      entry.answered = false;
      entry.resyncing = false;
      flight?.cancel({ kind: 'transient', reason: message, announced: true });
      if (entry.holderCount === 0) {
        this.entries.delete(entry.id);
        continue;
      }
      this.announceUnavailable(entry, reason);
    }
  }

  async reopen(): Promise<void> {
    const epoch = this.connectionEpoch;
    const targets = [...this.entries.values()].filter(
      (entry) => entry.holderCount > 0 && !entry.upstreamOpened,
    );
    await Promise.allSettled(
      targets.map(async (entry) => {
        const outcome = await this.startUpstreamOpen(entry, true, 'open');
        if (
          outcome.kind !== 'accepted' &&
          epoch === this.connectionEpoch &&
          this.entries.get(entry.id) === entry &&
          entry.holderCount > 0
        ) {
          const reason = outcome.kind === 'refused' ? outcome.ack.reason : outcome.reason;
          this.announceUnavailable(entry, reason);
        }
      }),
    );
  }
}

/** Create a multi-client watch fanout sharing one upstream subscription per watched key. */
export function createWatchFanout<TClient = string>(
  config: WatchFanoutConfig<TClient>,
): WatchFanout<TClient> {
  const core = new WatchFanoutCore(config);
  return {
    open: (client, input) => core.open(client, input),
    close: (client, key) => core.close(client, key),
    release: (client) => core.release(client),
    value: (frame) => core.value(frame),
    state: (frame) => core.state(frame),
    forget: (reason) => core.forget(reason),
    reopen: () => core.reopen(),
    size: () => core.entries.size,
  };
}
