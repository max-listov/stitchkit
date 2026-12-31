import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { join, parse, resolve, sep } from 'node:path';
import { type BackoffPolicy, createBackoff } from '../internal/backoff';
import { assertTimerMs } from '../internal/deadline';
import { errnoOf } from '../internal/errno';
import {
  directoryIdentity,
  type OpenedWatch,
  REPEAT_LEFT_OUT_MS,
  type Watching,
  watching,
} from './watching';

/** An editor writes a file in several steps. */
const DEFAULT_SETTLE_MS = 50;
/** A watcher can miss what happens right after it starts; Bun on macOS measurably does. */
const LATE_LOOK_MS = 250;
/** As many as Linux follows. */
const MAX_LINKS = 40;
/** While the system refuses to watch, such as at its limit of watchers. */
const REFUSED: BackoffPolicy = { minDelayMs: 1_000, maxDelayMs: 60_000, jitter: 0.2 };

/** Options for {@link watchFile}. */
export interface WatchFileOptions {
  /**
   * How long after the first event `changed` is called, so that a file written in several steps is
   * read once. Events in between do not put it off. Default 50 ms.
   */
  readonly settleMs?: number;
  /** Gets why the file cannot be watched, once until it can be again. It is tried again by itself. */
  readonly onError?: (error: unknown) => void;
  /** Whether the watch keeps the process alive. Default `true`. */
  readonly keepAlive?: boolean;
}

interface Wanted {
  /** Entries of which anything that happens counts. */
  readonly names: Set<string>;
  /** The followed directory in this one, by its name: only another one in its place counts. */
  readonly folders: Map<string, Folder>;
}

interface Folder {
  readonly path: string;
  readonly identity: string | undefined;
}

type Places = Map<string, Wanted>;

/**
 * The directories in which something has to happen before the path names another file: its own, the
 * one of every link on the way, and the nearest that is there when a part is missing. Also the one
 * above the directory whose entries count, for a Mac does not tell who listens to a directory that this
 * directory was renamed. That one is `depth` parts before the end: 1 for a file, 0 for a directory.
 */
function placesOf(path: string, depth: 0 | 1): Places {
  const places: Places = new Map();
  const wantedIn = (directory: string): Wanted => {
    const wanted = places.get(directory) ?? { names: new Set(), folders: new Map() };
    places.set(directory, wanted);
    return wanted;
  };
  const add = (directory: string, name: string) => {
    wantedIn(directory).names.add(name);
  };
  let target = resolve(path);
  for (let links = 0; links <= MAX_LINKS; links += 1) {
    const { root } = parse(target);
    const parts = target.slice(root.length).split(sep);
    let at = root;
    let next: string | undefined;
    for (const [index, name] of parts.entries()) {
      const full = join(at, name);
      const found = lstatSync(full, { throwIfNoEntry: false });
      // A link in the root belongs to the system, such as `/tmp` of a Mac. Listening there would
      // wake the process for the whole disk.
      const isLink = found?.isSymbolicLink() && at !== root;
      const isFolder = index === parts.length - 1 - depth && found?.isDirectory();
      if (isFolder && (at !== root || depth === 0))
        wantedIn(at).folders.set(folded(name), {
          path: full,
          identity: identityAt(full),
        });
      else if (!found || isLink || index === parts.length - 1) add(at, name);
      if (!found) return places;
      if (found.isSymbolicLink()) {
        next = resolve(at, readlinkSync(full), ...parts.slice(index + 1));
        break;
      }
      // A file where a directory has to be: it is told of when that name changes.
      if (index < parts.length - 1 && !found.isDirectory()) {
        add(at, name);
        return places;
      }
      at = full;
    }
    if (next === undefined) return places;
    target = next;
  }
  return places;
}

/** Disks differ in whether they tell upper and lower case and forms of a letter apart. */
const folded = (name: string): string => name.normalize('NFC').toLowerCase();

interface Place {
  readonly watch: OpenedWatch;
  readonly identity: string;
  names: ReadonlySet<string>;
  folders: ReadonlyMap<string, Folder>;
}

function identityAt(path: string): string | undefined {
  try {
    return directoryIdentity(path);
  } catch {
    // It is gone, so it is no longer the one from before.
    return undefined;
  }
}

/** The directory at the path, when there is one. */
function directoryAt(path: string): string | undefined {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  return realpathSync(path);
}

/**
 * Calls `changed` after the file at `path` was written, replaced, removed or made, and has no timer
 * while nothing happens. Links on the way and directories that are not there yet are followed. Read
 * the file once after this call: what changes from then on is told. `changed` may also come when
 * nothing did, so compare what you read. Returns the way to stop.
 *
 * The directory that holds the file may be moved away and another put in its place: that is told, unless
 * it lies in the root of the disk. The same done to a directory above that one is not told. The system
 * tells of changes made on this machine: a file that another machine writes, on a network disk, is not
 * told of.
 */
export function watchFile(
  path: string,
  changed: () => void,
  options: WatchFileOptions = {},
): () => void {
  return watchFileWith(watching, path, changed, options);
}

/** The same for the entries of the directory at `path` whose name `accepts`, and for the directory. */
export function watchEntries(
  path: string,
  accepts: (name: string) => boolean,
  changed: () => void,
  options: WatchFileOptions = {},
): () => void {
  return watchFileWith(watching, path, changed, options, accepts);
}

/** {@link watchFile} over given watches; with `accepts`, {@link watchEntries}. */
export function watchFileWith(
  watches: Watching,
  path: string,
  changed: () => void,
  options: WatchFileOptions = {},
  accepts?: (name: string) => boolean,
): () => void {
  const { settleMs = DEFAULT_SETTLE_MS, onError, keepAlive = true } = options;
  assertTimerMs('watchFile settleMs', settleMs);
  const backoff = createBackoff(REFUSED);
  const places = new Map<string, Place>();
  /** The directory whose entries count, as the system names it. */
  let inside: string | undefined;
  const timers = new Map<'settle' | 'late', ReturnType<typeof setTimeout>>();
  let heardAt = Number.NEGATIVE_INFINITY;
  let isRefused = false;
  let isStopped = false;

  const later = (name: 'settle' | 'late', delayMs: number) => {
    clearTimeout(timers.get(name));
    const timer = setTimeout(() => {
      timers.delete(name);
      look();
    }, delayMs);
    timers.set(name, timer);
    if (!keepAlive) timer.unref();
  };
  const leave = () => {
    for (const { watch } of places.values()) watch.close();
    places.clear();
  };
  const refused = (error: unknown) => {
    leave();
    if (isStopped) return;
    // It went away between the look and the watch: look again soon, and say nothing.
    if (errnoOf(error) === 'ENOENT' || errnoOf(error) === 'ENOTDIR')
      return later('settle', LATE_LOOK_MS);
    const isFirst = !isRefused;
    isRefused = true;
    later('settle', backoff.next());
    if (isFirst) onError?.(error);
  };
  /** The first event decides when to look, so a file that is written all the time is read too. */
  const heard = () => {
    heardAt = performance.now();
    if (!isStopped && !timers.has('settle')) later('settle', settleMs);
  };
  /**
   * A Mac tells of a directory under its own name for every entry that is made in it. Whoever reads the
   * entries may lock them with a file beside them, and would hear of itself without an end.
   */
  const counts = (
    directory: string,
    { identity, names, folders }: Place,
    name: string,
  ) => {
    const own = folded(name);
    if (names.has(own) || (directory === inside && accepts?.(name))) return true;
    const folder = folders.get(own);
    if (folder && identityAt(folder.path) !== folder.identity) return true;
    // It tells of its own end under its own name.
    return own === folded(parse(directory).base) && identityAt(directory) !== identity;
  };
  const open = (
    directory: string,
    { names, folders }: Pick<Place, 'names' | 'folders'>,
  ) => {
    // Before the watch: a directory that is replaced in between is found by the late look.
    const identity = directoryIdentity(directory);
    const watch = watches.open(
      directory,
      (_event, name) => {
        const place = places.get(directory);
        if (place?.watch !== watch) return;
        if (name === null || counts(directory, place, name)) heard();
      },
      { persistent: keepAlive },
    );
    places.set(directory, { watch, identity, names, folders });
    watch.on('error', (error) => {
      if (places.get(directory)?.watch === watch) refused(error);
    });
  };
  /** Keeps every watch that still holds: to open one or to close it disturbs the others of a Mac. */
  const arm = (): boolean => {
    try {
      const wanted = placesOf(path, accepts ? 0 : 1);
      inside = accepts && directoryAt(path);
      if (inside !== undefined && !wanted.has(inside))
        wanted.set(inside, { names: new Set(), folders: new Map() });
      for (const [directory, place] of places) {
        if (wanted.has(directory) && directoryIdentity(directory) === place.identity)
          continue;
        places.delete(directory);
        place.watch.close();
      }
      let isOpened = false;
      for (const [directory, given] of wanted) {
        const { folders } = given;
        const names = new Set([...given.names].map(folded));
        const place = places.get(directory);
        if (place) {
          place.names = names;
          place.folders = folders;
          continue;
        }
        open(directory, { names, folders });
        isOpened = true;
      }
      if (isOpened) later('late', LATE_LOOK_MS);
    } catch (error) {
      refused(error);
      return false;
    }
    isRefused = false;
    backoff.reset();
    return true;
  };
  /** Listens first and tells then, so nothing falls between the two. */
  const look = () => {
    if (!arm()) return;
    const isSoon = performance.now() - heardAt < REPEAT_LEFT_OUT_MS;
    if (isSoon && !timers.has('settle')) later('settle', REPEAT_LEFT_OUT_MS);
    changed();
  };

  const forget = watches.onMissed(heard);
  arm();
  return () => {
    isStopped = true;
    forget();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    leave();
  };
}
