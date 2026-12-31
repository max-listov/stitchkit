import { statSync, watch } from 'node:fs';
import { assertTimerMs } from '../internal/deadline';

/** This long after a watch was opened or closed the system is surely heard again: it takes a few milliseconds. */
const HEARD_AGAIN_MS = 300;
/** The same for somebody who waits for it. */
const SOON_HEARD_MS = 100;
/** Where watches come and go without a pause, somebody who may have missed something is told this often. */
const AT_MOST_EVERY_MS = 5_000;

/**
 * Bun leaves out an event that is equal to the one before it and comes within some 3 ms: a directory
 * that is removed and made again tells only of its end. So whoever looks sooner than this after an
 * event has to look once more.
 */
export const REPEAT_LEFT_OUT_MS = process.versions.bun === undefined ? 0 : 10;

/** `name` is the changed entry of the directory, or `null` when the system does not say. */
export type WatchedChange = (event: string, name: string | null) => void;

/** An open watch of a file or a directory. */
export interface OpenedWatch {
  close(): void;
  on(event: 'error', listener: (error: unknown) => void): unknown;
}

/** How a path is watched: `watch` of `node:fs`, or what a test puts in its place. */
export type OpenWatch = (
  path: string,
  options: { recursive: boolean; persistent: boolean },
  changed: WatchedChange,
) => OpenedWatch & { once(event: 'close', listener: () => void): unknown };

/** Options for {@link Watching.open}. */
export interface OpenWatchOptions {
  /** Also what happens in the directories below. Default `false`. */
  readonly recursive?: boolean;
  /** Whether the watch keeps the process alive. Default `true`. */
  readonly persistent?: boolean;
}

/** Options for {@link Watching.onMissed}. */
export interface OnMissedOptions {
  /** How often `look` is called at most, where watches come and go without a pause. Default 5 s. */
  readonly everyMs?: number;
}

/** Options for {@link createWatching}. */
export interface WatchingOptions {
  readonly openWatch?: OpenWatch;
  /** Whether one watch disturbs another. Default: on a Mac. */
  readonly isOneStream?: boolean;
}

/** Every watch of one process, see {@link watching}. */
export interface Watching {
  /** Opens a watch, like `watch` of `node:fs`. */
  open(path: string, changed: WatchedChange, options?: OpenWatchOptions): OpenedWatch;
  /** Resolves when what is written from now on is heard. */
  heard(): Promise<void>;
  /**
   * Calls `look` once after a moment in which a write may have gone unheard, with the time at which
   * it began (`Date.now`). Where such moments follow each other without a pause, it is called every
   * `everyMs` meanwhile, and once more when they are over. Returns the way to stop.
   */
  onMissed(look: (since: number) => void, options?: OnMissedOptions): () => void;
}

/** Something may have been missed: when that began, by the wall clock and by the one of the timers. */
interface Missed {
  readonly since: number;
  readonly at: number;
}

/** Somebody who has no other way to notice what the system did not tell. */
interface Looker {
  readonly look: (since: number) => void;
  readonly everyMs: number;
  told: number;
  missed: Missed | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** One watch that somebody holds; the one of the system below it may be replaced. */
interface Opened {
  readonly changed: WatchedChange;
  readonly options: { recursive: boolean; persistent: boolean };
  readonly failed: ((error: unknown) => void)[];
  identity: string | undefined;
  native: ReturnType<OpenWatch> | undefined;
}

/** `undefined` when nothing is there; the watch itself says why it cannot be opened then. */
function identityOf(path: string): string | undefined {
  try {
    return directoryIdentity(path);
  } catch {
    return undefined;
  }
}

/** {@link watching} for a test, over another `watch` or as on another system. */
export function createWatching(options: WatchingOptions = {}): Watching {
  const { openWatch = watch, isOneStream = process.platform === 'darwin' } = options;
  const lookers = new Set<Looker>();
  let last = Number.NEGATIVE_INFINITY;

  /**
   * When all is heard again. Where watches come and go without a pause that never happens, so the
   * look comes after `everyMs` all the same.
   */
  const dueAt = ({ told, everyMs }: Looker, missed: Missed) =>
    Math.min(
      Math.max(last + HEARD_AGAIN_MS, told + everyMs),
      Math.max(missed.at, told) + Math.max(everyMs, HEARD_AGAIN_MS),
    );
  const wait = (looker: Looker, missed: Missed) => {
    looker.timer = setTimeout(
      () => {
        looker.timer = undefined;
        const now = performance.now();
        if (now < dueAt(looker, missed)) return wait(looker, missed);
        looker.told = now;
        looker.missed = undefined;
        // Not all is heard yet, so what is written after this look may be missed again.
        if (now < last + HEARD_AGAIN_MS) miss(looker, Date.now());
        looker.look(missed.since);
      },
      Math.max(0, Math.ceil(dueAt(looker, missed) - performance.now())),
    );
    looker.timer.unref();
  };
  const miss = (looker: Looker, since: number) => {
    if (looker.missed) return;
    looker.missed = { since, at: performance.now() };
    wait(looker, looker.missed);
  };
  const disturbed = (began: number) => {
    if (!isOneStream) return;
    last = performance.now();
    for (const looker of lookers) miss(looker, began);
  };

  /** Every open watch by its path. */
  const opened = new Map<string, Set<Opened>>();

  const listen = (one: Opened, path: string) => {
    const opening = Date.now();
    const native = openWatch(path, one.options, one.changed);
    one.native = native;
    disturbed(opening);
    // Its event comes later than the closing: what is written in between is missed as well.
    native.once('close', () => disturbed(Date.now()));
    native.on('error', (error) => {
      if (one.native === native) for (const failed of one.failed) failed(error);
    });
  };
  const leave = (one: Opened) => {
    const { native } = one;
    if (!native) return;
    one.native = undefined;
    const closing = Date.now();
    native.close();
    disturbed(closing);
  };
  /** Opens again what listened to a directory that is gone, and says that it may have missed something. */
  const renew = (one: Opened, path: string, identity: string | undefined) => {
    one.identity = identity;
    let error: unknown;
    try {
      listen(one, path);
    } catch (refusal) {
      error = refusal;
    }
    queueMicrotask(() => {
      if (!opened.get(path)?.has(one)) return;
      if (one.native) one.changed('rename', null);
      else for (const failed of one.failed) failed(error);
    });
  };

  return {
    open(path, changed, { recursive = false, persistent = true } = {}) {
      const identity = identityOf(path);
      const beside = opened.get(path) ?? new Set<Opened>();
      // Bun gives a new watch to an open one of the same path, also when that one listens to a
      // directory that was replaced, and both are deaf then. So all of them are closed first.
      const stale = [...beside].some((other) => other.identity !== identity)
        ? [...beside]
        : [];
      for (const other of stale) leave(other);
      const own: Opened = {
        changed,
        options: { recursive, persistent },
        failed: [],
        identity,
        native: undefined,
      };
      try {
        listen(own, path);
        opened.set(path, beside.add(own));
      } finally {
        for (const other of stale) renew(other, path, identity);
      }
      return {
        close() {
          if (!beside.delete(own)) return;
          if (beside.size === 0 && opened.get(path) === beside) opened.delete(path);
          leave(own);
        },
        on: (_event, listener) => own.failed.push(listener),
      };
    },
    async heard() {
      const left = last + SOON_HEARD_MS - performance.now();
      if (left > 0) await new Promise<void>((resolve) => setTimeout(resolve, left));
    },
    onMissed(look, { everyMs = AT_MOST_EVERY_MS } = {}) {
      assertTimerMs('onMissed everyMs', everyMs, { min: 0 });
      const looker: Looker = {
        look,
        everyMs,
        told: Number.NEGATIVE_INFINITY,
        missed: undefined,
        timer: undefined,
      };
      lookers.add(looker);
      return () => {
        lookers.delete(looker);
        clearTimeout(looker.timer);
      };
    },
  };
}

/**
 * Every watch of a file or a directory is opened here, because on a Mac one is not independent of
 * another. Bun has one stream of events for the whole process and makes it anew when any watch is
 * opened or closed (oven-sh/bun#44385); Node loses events at the same place. What is written in that
 * moment is told to nobody, not even later. So whoever has no other way to notice it is told once
 * afterwards that something may have been missed, and looks.
 */
export const watching: Watching = createWatching();

/** Which directory this is now: one that was made again at the same place is another. */
export function directoryIdentity(directory: string): string {
  const { dev, ino, birthtimeNs } = statSync(directory, { bigint: true });
  // The number of a removed directory is given to the next one, so the time of its birth counts too.
  // A disk that does not keep it says 0.
  return `${dev}:${ino}:${birthtimeNs}`;
}
