/**
 * The log of a service that launchd runs. launchd opens the file for the output of the service and
 * never makes it shorter; nothing else on the Mac does either.
 */
import {
  closeSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readSync,
  type Stats,
  statSync,
  writeSync,
} from 'node:fs';
import { type OpenedWatch, watching } from '../files/watching';
import { assertTimerMs } from '../internal/deadline';
import { messageOf } from '../internal/error-message';
import { assertPositiveSafeInteger } from '../internal/positive-integer';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP_BYTES = 1024 * 1024;
const DEFAULT_CHECK_EVERY_MS = 60_000;
const STANDARD_OUTPUT = 1;
const NEW_LINE = 0x0a;

/** Options for {@link keepServiceLogShort}. */
export interface ServiceLogOptions {
  /** The `logPath` of the service. */
  readonly path: string;
  /** A longer file is cut. Default 5 MiB. */
  readonly maxBytes?: number;
  /** What is left of it: the newest lines, from the first whole one. Default 1 MiB. */
  readonly keepBytes?: number;
  /**
   * How long after a line was written the log is looked at: at most once in that time, and not at all
   * while nothing is written. Default one minute.
   */
  readonly checkEveryMs?: number;
  /**
   * Gets why the log could not be cut or watched, once until it can be again. The service runs on: a full disk
   * must not end it. Default: a line of `console.error`.
   */
  readonly onError?: (error: unknown) => void;
}

const sameFile = (one: Stats, other: Stats | undefined) =>
  one.dev === other?.dev && one.ino === other.ino;

/** Cuts the file standard output writes to. `false` when that is not the log. */
function cut(path: string, maxBytes: number, keepBytes: number): boolean {
  const written = fstatSync(STANDARD_OUTPUT);
  // A terminal, a pipe, or the file of somebody else.
  if (!written.isFile() || !sameFile(written, statSync(path, { throwIfNoEntry: false })))
    return false;
  // Only when it is not so yet: the watch below hears of this too.
  if ((written.mode & 0o777) !== 0o600) fchmodSync(STANDARD_OUTPUT, 0o600);
  if (written.size <= maxBytes) return true;
  const reader = openSync(path, 'r');
  try {
    // The log can be moved away between the two calls.
    if (!sameFile(written, fstatSync(reader))) return false;
    const buffer = Buffer.alloc(keepBytes);
    const read = readSync(reader, buffer, 0, keepBytes, written.size - keepBytes);
    const newest = buffer.subarray(0, read);
    ftruncateSync(STANDARD_OUTPUT, 0);
    // The file is open for appending, so what is written now is its beginning.
    writeSync(STANDARD_OUTPUT, newest.subarray(newest.indexOf(NEW_LINE) + 1));
  } finally {
    closeSync(reader);
  }
  return true;
}

/**
 * Keeps the log of this service private and short, now and after it has grown. Call it in the service
 * itself: only the process that writes the file can cut it without losing a line. Started from a
 * terminal, it does nothing. Returns the way to stop.
 */
export function keepServiceLogShort(options: ServiceLogOptions): () => void {
  const {
    path,
    maxBytes = DEFAULT_MAX_BYTES,
    keepBytes = DEFAULT_KEEP_BYTES,
    checkEveryMs = DEFAULT_CHECK_EVERY_MS,
    onError = (error) => console.error(`${path} could not be cut: ${messageOf(error)}`),
  } = options;
  assertPositiveSafeInteger('keepServiceLogShort maxBytes', maxBytes);
  assertPositiveSafeInteger('keepServiceLogShort keepBytes', keepBytes);
  assertTimerMs('keepServiceLogShort checkEveryMs', checkEveryMs);
  if (keepBytes > maxBytes)
    throw new RangeError('keepServiceLogShort keepBytes must not be more than maxBytes');
  let isFailing = false;
  const failed = (error: unknown) => {
    if (!isFailing) onError(error);
    isFailing = true;
  };
  const check = (): boolean => {
    try {
      const isLog = cut(path, maxBytes, keepBytes);
      isFailing = false;
      return isLog;
    } catch (error) {
      failed(error);
      return true;
    }
  };
  let isStopped = false;
  let watch: OpenedWatch | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookLater = () => {
    if (timer || isStopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      look();
    }, checkEveryMs);
    timer.unref();
  };
  const unwatched = (error: unknown) => {
    watch?.close();
    watch = undefined;
    failed(error);
    lookLater();
  };
  const look = () => {
    // What this process writes to does not change while it runs.
    if (!check() || watch) return;
    try {
      // The file itself and not its directory, where the logs of other programs grow. What is
      // written between the look and the watch is found after the next line.
      watch = watching.open(path, lookLater, { persistent: false });
      watch.on('error', unwatched);
    } catch (error) {
      unwatched(error);
    }
  };
  look();
  return () => {
    isStopped = true;
    clearTimeout(timer);
    watch?.close();
  };
}
