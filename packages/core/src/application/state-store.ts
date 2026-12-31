/** A value and the result produced by one atomic state transition. */
export interface StateStoreUpdate<TState, TResult> {
  readonly state: TState;
  readonly result: TResult;
}

/** The still-active protected transaction that owns a state transition. */
export interface StateStoreUpdateContext {
  /** Refuse when the transaction ended or its exclusive generation was lost. */
  assertHeld(): Promise<void>;
}

/**
 * Persistence boundary for small application state machines.
 *
 * `update` owns the read/modify/write critical section. Keeping that operation
 * on the store, rather than building it from public `read` and `write` calls,
 * is what lets file and database adapters protect two application processes
 * from silently overwriting one another.
 *
 * A transition whose resulting state equals the state it started from changes nothing: an
 * adapter may commit no write for it.
 */
export interface StateStore<TState> {
  read(): Promise<TState | null>;
  update<TResult>(
    transition: (
      current: TState | null,
      context: StateStoreUpdateContext,
    ) => StateStoreUpdate<TState, TResult> | Promise<StateStoreUpdate<TState, TResult>>,
  ): Promise<TResult>;
}

/** A store that tells when its state was changed, also by another process. */
export interface WatchedStateStore<TState> extends StateStore<TState> {
  /**
   * Calls `changed` after every change, and once after a time in which it could miss some, such as
   * a lost connection. It may call without a change. `failed` gets why it cannot tell now. Returns
   * the way to stop.
   *
   * A store that only this process writes returns an empty function: `watch: () => () => undefined`.
   */
  watch(changed: () => void, failed: (error: unknown) => void): () => void;
}
