/**
 * The directory one local acceptance run keeps its file-backed state in.
 *
 * A role writes more than its database: the board keeps its notes in an SQLite
 * file whose default path is inside the checkout. Left there, a gate writes
 * rows into the board a developer is using, or — where `.env` names one — into
 * a deployment's; and a file added to the source changes the digest the build
 * was stamped with, so the artifact just proved is refused as stale.
 *
 * A directory and not a file: SQLite puts its `-wal` and `-shm` beside the
 * database, and removing the directory removes whatever it made.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';

export interface AcceptanceState {
  readonly directory: string;
  /** Stop what writes here, then remove it. Safe to call again. */
  release(): Promise<void>;
}

const INTERRUPTIONS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Create this run's directory, removed by `release()` or by an interruption.
 *
 * `stopWriters` runs first in both cases: a role still open on the file would
 * write into a directory that is gone. The roles lead process groups of their
 * own, so an interruption that only ended this script would leave them running.
 */
export function createAcceptanceState(stopWriters: () => Promise<void>): AcceptanceState {
  const directory = mkdtempSync(join(tmpdir(), 'acceptance-state-'));
  const stopAndRemove = async (): Promise<void> => {
    try {
      await stopWriters();
    } finally {
      rmSync(directory, { recursive: true, force: true });
      for (const signal of INTERRUPTIONS) process.off(signal, interrupted);
    }
  };
  // One release, shared: an interruption fails the gate in flight, whose own cleanup must wait
  // for the writers to stop instead of removing the directory under them.
  let released: Promise<void> | undefined;
  const release = (): Promise<void> => {
    released ??= stopAndRemove();
    return released;
  };
  const interrupted = (signal: NodeJS.Signals): void => {
    const exit = (): never => process.exit(128 + constants.signals[signal]);
    release().then(exit, (error: unknown) => {
      console.error(error);
      exit();
    });
  };
  for (const signal of INTERRUPTIONS) process.on(signal, interrupted);
  return { directory, release };
}
