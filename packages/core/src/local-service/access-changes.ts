/** How a change of the rights is made, and what follows from one. */
import { type SteppedTimerClock, scheduleAt, wallTimerClock } from '../internal/timers';

/**
 * One way to change anything: what ran out by itself is written down first, and once the change is
 * written what goes on is asked again, the next end gets its timer and the readers are told.
 */
export function createAccessChanges(parts: {
  now: () => number;
  atomically: <T>(step: () => T) => T;
  /** Writes down what ran out and what a stopped program had. */
  settle: () => void;
  /** When the next right or request runs out by itself. */
  nextEnd: () => number | null;
  tell: () => void;
}) {
  const clock: SteppedTimerClock = { ...wallTimerClock, now: parts.now };
  let timer: { cancel(): void } | undefined;
  let closed = false;

  function change<T>(step: () => T): T {
    const value = parts.atomically(() => {
      parts.settle();
      return step();
    });
    if (closed) return value;
    timer?.cancel();
    const next = parts.nextEnd();
    timer = next === null ? undefined : scheduleAt(clock, next, sweep);
    parts.tell();
    return value;
  }
  const sweep = (): void => change(() => undefined);

  return {
    change,
    sweep,
    close(): void {
      closed = true;
      timer?.cancel();
    },
  };
}
