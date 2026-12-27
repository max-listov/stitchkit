/** Keeps the computer awake while the service has something to finish. */
import { spawn } from 'node:child_process';
import { basename } from 'node:path';

const CAFFEINATE_PATH = '/usr/bin/caffeinate';
const INHIBIT_PATH = '/usr/bin/systemd-inhibit';

/** What asks the system to stay awake: a child that has to be there as long as anybody needs it. */
export type StayAwake = (onEnd: () => void) => { stop(): void };

const asking =
  (executable: string, args: readonly string[]): StayAwake =>
  (onEnd) => {
    const child = spawn(executable, args, { stdio: 'ignore' });
    child.once('exit', onEnd);
    // A computer that may fall asleep is no reason to refuse the work.
    child.once('error', onEnd);
    child.unref();
    return { stop: () => void child.kill() };
  };

/** `-i`: the screen may go dark. `-w`: it ends with this process, whatever happens to that. */
export const caffeinate = (executable = CAFFEINATE_PATH): StayAwake =>
  asking(executable, ['-i', '-w', String(process.pid)]);

/** systemd holds the lock as long as the command runs, and `tail` runs as long as this process. */
export const inhibitSleep = (executable = INHIBIT_PATH): StayAwake =>
  asking(executable, [
    '--what=idle',
    `--who=${basename(process.execPath)}`,
    '--why=It has something to finish',
    ...['tail', `--pid=${process.pid}`, '-f', '/dev/null'],
  ]);

/** Counts who needs the computer awake, over one child. */
export function createKeepAwake(stayAwake: StayAwake): () => () => void {
  const holders = new Set<symbol>();
  let running: { stop(): void } | undefined;
  return () => {
    const holder = Symbol('holder');
    holders.add(holder);
    if (!running) {
      const started = stayAwake(() => {
        if (running === started) running = undefined;
      });
      running = started;
    }
    return () => {
      holders.delete(holder);
      if (holders.size > 0) return;
      running?.stop();
      running = undefined;
    };
  };
}

const keep = createKeepAwake(
  process.platform === 'darwin' ? caffeinate() : inhibitSleep(),
);

/**
 * Keeps this computer from falling asleep by itself, also on its battery, until the returned function
 * is called. Any number of callers can hold it at a time, and it may sleep after the last one. The
 * screen may go dark, and the person can still put the computer to sleep or close it. It ends with this
 * process. It works on macOS and on Linux with systemd, and does nothing on another system.
 */
export function keepAwake(): () => void {
  return keep();
}
