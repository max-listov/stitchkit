import { assertTimerMs } from '../internal/deadline';

const DEFAULT_CHECK_EVERY_MS = 1_000;
const DEFAULT_GAP_MS = 5_000;

/** Options for {@link onWake}. */
export interface WakeOptions {
  /** Default one second. */
  readonly checkEveryMs?: number;
  /** How late a check has to be to mean that the computer slept. Default five seconds. */
  readonly gapMs?: number;
  /** The wall clock, which runs on while the computer sleeps. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * Calls `listener` after the computer slept, or stood still for as long. A connection that was open
 * and a command that waited mean nothing then: read the devices again. Returns the way to stop.
 */
export function onWake(listener: () => void, options: WakeOptions = {}): () => void {
  const {
    checkEveryMs = DEFAULT_CHECK_EVERY_MS,
    gapMs = DEFAULT_GAP_MS,
    now = Date.now,
  } = options;
  assertTimerMs('onWake checkEveryMs', checkEveryMs);
  assertTimerMs('onWake gapMs', gapMs);
  let last = now();
  const timer = setInterval(() => {
    const at = now();
    const slept = at - last - checkEveryMs > gapMs;
    last = at;
    if (slept) listener();
  }, checkEveryMs);
  timer.unref();
  return () => clearInterval(timer);
}
