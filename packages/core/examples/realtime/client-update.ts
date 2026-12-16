/**
 * Moving an open page to a new build once, and never in a circle.
 *
 * An API restart is not a new client: the socket comes back and the room is entered again without
 * navigation. This controller answers only the other question — is the code in this page still the
 * code being served — and leaves saving, the message and the navigation to the application.
 */
export type UpdateState =
  | { readonly phase: 'idle' | 'checking' }
  | { readonly phase: 'saving' | 'navigating'; readonly target: string }
  | {
      readonly phase: 'blocked';
      readonly target: string;
      /** `stale-asset`: the page was already moved to this build and the old code loaded again. */
      readonly reason: 'save-failed' | 'stale-asset' | 'no-memory';
    };

/** Survives the navigation: `sessionStorage`, or a parameter of the address. */
export interface UpdateMemory {
  read(): string | null;
  write(target: string): void;
  clear(): void;
}

export interface ClientUpdateOptions {
  /** The build this code came from, compiled into it — not read from the server. */
  readonly loadedBuild: string;
  /** The build served now and ready to be loaded; `undefined` for an error or an answer without one. */
  readonly probe: (signal: AbortSignal) => Promise<string | undefined>;
  readonly memory: UpdateMemory;
  /** Consecutive equal answers before a build counts as served. During a rollout one means little. */
  readonly confirmations: number;
  readonly maxProbes: number;
  readonly intervalMs: number;
  readonly save: (target: string, signal: AbortSignal) => Promise<void>;
  readonly navigate: (target: string) => void;
  readonly onState?: (state: UpdateState) => void;
}

export function createClientUpdate(options: ClientUpdateOptions) {
  const { loadedBuild, memory } = options;
  const cancelled = new AbortController();
  const { signal } = cancelled;
  let state: UpdateState = { phase: 'idle' };
  let running: Promise<UpdateState> | undefined;

  const publish = (next: UpdateState): UpdateState => {
    state = next;
    options.onState?.(next);
    return next;
  };
  const block = (
    target: string,
    reason: Extract<UpdateState, { phase: 'blocked' }>['reason'],
  ): UpdateState => publish({ phase: 'blocked', target, reason });

  const remembered = (): string | null => {
    try {
      return memory.read();
    } catch {
      // Storage that refuses a read refuses the write too, and that one is reported.
      return null;
    }
  };

  const pause = (): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, options.intervalMs);
      signal.addEventListener('abort', done, { once: true });
    });

  /** The build that answered `confirmations` times in a row, or nothing within the limit. */
  async function servedBuild(): Promise<string | undefined> {
    let candidate: string | undefined;
    let seen = 0;
    for (let probes = 1; probes <= options.maxProbes && !signal.aborted; probes += 1) {
      if (probes > 1) await pause();
      if (signal.aborted) return undefined;
      const answer = await options.probe(signal).catch(() => undefined);
      seen = answer !== undefined && answer === candidate ? seen + 1 : 1;
      candidate = answer;
      if (answer !== undefined && seen >= options.confirmations) return answer;
    }
    return undefined;
  }

  async function move(manual: boolean): Promise<UpdateState> {
    publish({ phase: 'checking' });
    const target = await servedBuild();
    if (signal.aborted || target === undefined || target === loadedBuild) {
      return publish({ phase: 'idle' });
    }
    if (!manual && remembered() === target) return block(target, 'stale-asset');
    publish({ phase: 'saving', target });
    try {
      await options.save(target, signal);
    } catch {
      return signal.aborted ? publish({ phase: 'idle' }) : block(target, 'save-failed');
    }
    if (signal.aborted) return publish({ phase: 'idle' });
    try {
      memory.write(target);
    } catch {
      // Without a trace of this navigation the next page could not stop the circle.
      if (!manual) return block(target, 'no-memory');
    }
    publish({ phase: 'navigating', target });
    options.navigate(target);
    return state;
  }

  const run = (manual: boolean): Promise<UpdateState> => {
    if (signal.aborted || state.phase === 'navigating') return Promise.resolve(state);
    running ??= move(manual).finally(() => {
      running = undefined;
    });
    return running;
  };

  if (remembered() === loadedBuild) memory.clear();

  return {
    /** A reconnect, a hot-reload message, a timer: any of them, any number of times. */
    check(): Promise<UpdateState> {
      // A blocked update waits for a person; a signal is not one.
      return state.phase === 'blocked' ? Promise.resolve(state) : run(false);
    },
    /** The button beside the reason. */
    retry: () => run(true),
    getState: () => state,
    cancel: () => cancelled.abort(),
  };
}
