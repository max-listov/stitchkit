/**
 * The way into a room and back into it, on the client.
 *
 * A reconnected socket is not a room: after every loss the entry asks again with the same attempt
 * and installs a fresh snapshot. Only that request is repeated, because the server recognises it;
 * no other command is. Every wait has a limit and every end has a reason and one thing to do.
 */
import { type BoundRealtimeClient, createLiveStateController } from 'stitchkit';
import {
  boundedStep,
  type EntryStep,
  type RequestOutcome,
  type RequestRecord,
  StepStopped,
  settleRequest,
} from './request-outcome';
import {
  ROOM_PROTOCOL,
  type RoomFrame,
  type RoomSnapshot,
  type roomContract,
} from './room-contract';

export type RoomClient = BoundRealtimeClient<
  typeof roomContract.serverToClient,
  typeof roomContract.clientToServer
>;

export interface RoomStop {
  readonly step: EntryStep;
  /** A word for the screen and the journal; never a message from a peer or a stack. */
  readonly reason: string;
  readonly action: 'retry' | 'update-client' | 'ask-for-invitation' | 'none';
}

export type RoomEntryState =
  | { readonly phase: 'entering'; readonly step: EntryStep }
  | { readonly phase: 'ready'; readonly view: RoomSnapshot }
  | { readonly phase: 'interrupted' }
  | { readonly phase: 'stopped'; readonly stop: RoomStop };

/** `sessionStorage`, or nothing: private windows refuse it, and the entry works without it. */
export interface AttemptStore {
  read(): string | null;
  write(attempt: string): void;
  clear(): void;
}

export interface RoomEntryOptions {
  readonly client: RoomClient;
  readonly invitation: string;
  readonly attempts?: AttemptStore;
  /** Generation 1 does not know the field. */
  readonly protocol?: number | 'unsupported';
  readonly stepTimeoutMs: number;
  /** Joins sent before giving up, counted from the last time the room was ready. */
  readonly maxRequests: number;
  readonly loadAssets?: (signal: AbortSignal) => Promise<void>;
  readonly firstFrame?: (view: RoomSnapshot, signal: AbortSignal) => Promise<void>;
  /** The work one frame costs this client before the frame counts as applied. */
  readonly work?: (frame: RoomFrame) => Promise<void>;
  readonly record?: (record: RequestRecord) => void;
}

const UPDATE = new Set(['protocol-missing', 'client-outdated']);

function recallAttempt(store: AttemptStore | undefined): string {
  try {
    const kept = store?.read();
    if (kept) return kept;
  } catch {
    // Storage that refuses a read refuses the write below too.
  }
  // `getRandomValues` and not `randomUUID`: the latter needs a secure context.
  const attempt = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  try {
    store?.write(attempt);
  } catch {
    // The attempt lives as long as this page; a reload needs a new invitation.
  }
  return attempt;
}

export function applyRoomFrame(view: RoomSnapshot, frame: RoomFrame) {
  // A frame of the stream before this snapshot says nothing about it.
  if (frame.stream !== view.stream || frame.revision <= view.revision) {
    return { outcome: 'duplicate' as const };
  }
  if (frame.revision !== view.revision + 1) return { outcome: 'gap' as const };
  const { revision } = frame;
  const applied = (change: Partial<RoomSnapshot>) => ({
    outcome: 'applied' as const,
    state: { ...view, ...change, revision },
  });
  if (frame.kind === 'moved')
    return applied({ items: { ...view.items, ...frame.items } });
  if (frame.kind === 'presence') {
    return applied({ presence: { ...view.presence, [frame.role]: frame.state } });
  }
  const { turn, position } = frame;
  return applied({ items: { ...view.items, [frame.id]: frame.item }, turn, position });
}

function stopFor(
  outcome: RequestOutcome<{ ok: true } | { ok: false; reason: string }>,
): RoomStop {
  const step = 'admission';
  if (outcome.category === 'refused') {
    const { reason } = outcome.reply;
    if (UPDATE.has(reason)) return { step, reason, action: 'update-client' };
    const action = reason === 'server-outdated' ? 'retry' : 'ask-for-invitation';
    return { step, reason, action };
  }
  const action = outcome.category === 'incompatible' ? 'update-client' : 'retry';
  return { step, reason: outcome.category, action };
}

export function createRoomEntry(options: RoomEntryOptions) {
  const { client, stepTimeoutMs: timeoutMs } = options;
  const attempt = recallAttempt(options.attempts);
  const cancelled = new AbortController();
  const limit = { timeoutMs, signal: cancelled.signal };
  const listeners = new Set<(state: RoomEntryState) => void>();
  const protocol = options.protocol ?? ROOM_PROTOCOL;
  let state: RoomEntryState = { phase: 'entering', step: 'socket' };
  let assetsLoaded = false;
  let running: Promise<RoomEntryState> | undefined;
  let outcome: Awaited<ReturnType<typeof join>> | undefined;
  const takeOutcome = () => {
    const taken = outcome;
    outcome = undefined;
    return taken;
  };

  const publish = (next: RoomEntryState): RoomEntryState => {
    state = next;
    for (const listener of listeners) listener(next);
    return next;
  };

  function join() {
    const request = {
      invitation: options.invitation,
      attempt,
      ...(protocol !== 'unsupported' && { protocol }),
    };
    return settleRequest(
      'room:join',
      (onPhase) => client.request('room:join', request, { timeoutMs, onPhase }),
      options.record,
    );
  }

  const live = createLiveStateController<RoomSnapshot, RoomFrame>({
    signal: cancelled.signal,
    maxBufferedEvents: 256,
    maxBufferedBytes: 256 * 1024,
    sizeOfEvent: (frame) => JSON.stringify(frame).length,
    applyEvent: applyRoomFrame,
    source: {
      async open({ signal, onEvent, onUnavailable }) {
        let applying = Promise.resolve();
        const off = [
          client.on('room:frame', (frame) => {
            applying = applying.then(async () => {
              await options.work?.(frame);
              if (signal.aborted) return;
              onEvent(frame);
              const { stream, revision } = frame;
              client.emit('room:applied', { stream, revision });
            });
          }),
          client.on('room:lost', () => {
            applying = applying.then(onUnavailable);
          }),
          client.onConnectionChange((connected) => {
            if (!connected) onUnavailable();
          }),
        ];
        const close = (): void => {
          for (const stop of off.splice(0)) stop();
        };
        signal.addEventListener('abort', close, { once: true });
        outcome = await join();
        if (outcome.category === 'accepted') {
          return { snapshot: outcome.reply.snapshot, close };
        }
        close();
        throw new Error('not admitted');
      },
    },
  });

  const connected = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (client.connected) return resolve();
      const off = client.onConnectionChange((up) => {
        if (!up) return;
        off();
        resolve();
      });
      signal.addEventListener('abort', off, { once: true });
    });

  async function enter(): Promise<RoomEntryState> {
    for (let requests = 1; ; requests += 1) {
      publish({ phase: 'entering', step: 'socket' });
      await boundedStep('socket', limit, connected);
      publish({ phase: 'entering', step: 'admission' });
      takeOutcome();
      const opened = await live.resync();
      cancelled.signal.throwIfAborted();
      if (opened.phase === 'live') {
        if (!assetsLoaded) {
          publish({ phase: 'entering', step: 'assets' });
          await boundedStep('assets', limit, async (signal) =>
            options.loadAssets?.(signal),
          );
          assetsLoaded = true;
        }
        // The room went on while the assets loaded; a lost one needs another admission.
        const { phase, value } = live.getSnapshot();
        if (phase === 'live' && value) {
          publish({ phase: 'entering', step: 'first-frame' });
          await boundedStep('first-frame', limit, async (signal) =>
            options.firstFrame?.(value, signal),
          );
          const shown = live.getSnapshot();
          if (shown.phase === 'live' && shown.value) {
            return publish({ phase: 'ready', view: shown.value });
          }
        }
      }
      const refusal = takeOutcome();
      const stop =
        refusal && refusal.category !== 'accepted' ? stopFor(refusal) : undefined;
      const final = stop && stop.action !== 'retry';
      if (final || requests >= options.maxRequests) {
        const lost: RoomStop = {
          step: 'admission',
          reason: 'disconnected',
          action: 'retry',
        };
        return publish({ phase: 'stopped', stop: stop ?? lost });
      }
    }
  }

  const run = (): Promise<RoomEntryState> => {
    running ??= enter()
      .catch((error: unknown) => {
        if (cancelled.signal.aborted) return state;
        if (!(error instanceof StepStopped)) throw error;
        const { step, reason } = error;
        return publish({ phase: 'stopped', stop: { step, reason, action: 'retry' } });
      })
      .finally(() => {
        running = undefined;
        if (state.phase === 'interrupted') void run();
      });
    return running;
  };

  live.subscribe(({ phase, value }) => {
    if (state.phase !== 'ready') return;
    if (phase === 'live' && value) publish({ phase: 'ready', view: value });
    else if (phase === 'unavailable' || phase === 'resync-required') {
      publish({ phase: 'interrupted' });
      void run();
    }
  });

  const cancel = (): void => {
    if (cancelled.signal.aborted) return;
    const step = state.phase === 'entering' ? state.step : 'socket';
    cancelled.abort();
    publish({ phase: 'stopped', stop: { step, reason: 'cancelled', action: 'none' } });
    listeners.clear();
  };

  return {
    /** Resolves ready or stopped. After a stop it may be called again: the attempt is the same. */
    start: run,
    getState: () => state,
    subscribe(listener: (state: RoomEntryState) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Stop waiting here; the server keeps the place until its reserve ends. */
    cancel,
    /** Give the place up. */
    async leave(): Promise<void> {
      await client.request('room:leave', { timeoutMs }).catch(() => undefined);
      try {
        options.attempts?.clear();
      } catch {
        // Nothing was kept.
      }
      cancel();
    },
  };
}
export type RoomEntry = ReturnType<typeof createRoomEntry>;
