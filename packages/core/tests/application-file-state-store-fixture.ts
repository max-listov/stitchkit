import type {
  StateStoreUpdateContext,
  WatchedStateStore,
} from '../src/application/state-store';

/** A real serialized in-memory transaction for application adapter tests. */
export function serialStateStore<TState>(
  initial: TState | null = null,
): WatchedStateStore<TState> {
  let state = initial;
  const watchers = new Set<() => void>();
  let tail: Promise<unknown> = Promise.resolve();
  return {
    read: async () => state,
    watch(changed) {
      watchers.add(changed);
      return () => watchers.delete(changed);
    },
    update(transition) {
      const result = tail.then(async () => {
        let active = true;
        const context: StateStoreUpdateContext = {
          async assertHeld() {
            if (!active) throw new Error('Memory state transaction is no longer active');
          },
        };
        try {
          const next = await transition(state, context);
          await context.assertHeld();
          state = next.state;
          for (const changed of watchers) changed();
          return next.result;
        } finally {
          active = false;
        }
      });
      tail = result.catch(() => undefined);
      return result;
    },
  };
}
