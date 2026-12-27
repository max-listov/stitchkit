import type { RealtimeServerHandle, ServiceDef } from 'stitchkit/server';

/**
 * A read that a browser may watch instead of asking again.
 *
 * The server repeats the read when `onChange` says the answer may be different,
 * and sends it to everyone who watches. One read serves them all.
 */
export interface WatchedRead {
  /** The action of the contract this read answers: the plain `GET` returns the same. */
  action: string;
  read(): unknown;
  /** Calls `changed` after the change is stored, never before. Returns how to stop. */
  onChange(changed: () => void): () => void;
}

/** One vertical slice of the product, as the API role runs it. */
export interface Feature {
  service: ServiceDef;
  /** `GET` actions that change nothing; the tool-surface check refuses one left out. */
  reads: readonly string[];
  watched?: readonly WatchedRead[];
  /** Closed after the last request, before the database. */
  close?(): Promise<void>;
}

/** What a feature may need from the role when it opens. */
export interface FeatureContext {
  /** For a feature with events of its own; watched reads do not need it. */
  socket: RealtimeServerHandle;
}
