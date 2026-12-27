import { errnoOf } from '../internal/errno';
import { sleep } from '../internal/timers';
import { hasEnded, type ProcessRow, readProcessTable } from './process-table';

/** The command whose processes are looked for. */
export interface CommandTreeRoot {
  /** The leader of the command's session and group. */
  readonly pid: number;
  /** Whether the leader has not been seen to exit. */
  readonly running: () => boolean;
  /**
   * The leader is this package's guard. It starts nothing more, and it has to stay able to act
   * if the owner dies in the middle of a stop, so it is never frozen.
   */
  readonly guarded: boolean;
  /** How processes are listed; the platform's own way when absent. */
  readonly table?: (timeoutMs: number) => Promise<ProcessRow[]>;
}

/** The processes of a command that a signal to its group does not reach. */
export interface CommandTree {
  /** Remember who is outside the group now, while their parents are alive to tell. */
  look(deadline: number): Promise<void>;
  /** Signal those remembered; `true` when one received it. */
  signal(signal: NodeJS.Signals): boolean;
  /** Whether one of those remembered is still there. */
  present(): boolean;
  /**
   * Freeze the whole command, so nobody starts another process while the list is read, and KILL
   * everything outside the group. The caller kills the group next, whatever this answers.
   */
  kill(deadline: number): Promise<boolean>;
  /**
   * Wait until every process that was killed is gone, and refuse at the deadline. A process that the
   * kernel does not let finish exiting is refused too: no signal ends it, and it is not gone.
   */
  settled(deadline: number): Promise<void>;
}

type Remembered = Map<number, string>;

const isRemembered = (row: ProcessRow, remembered: Remembered) =>
  remembered.get(row.pid) === row.started;

/**
 * The processes of the command led by `root`, those of the group included.
 *
 * A process group is not the boundary: a compiler driver or a shell with job control gives each
 * child a group of its own. The session is: a member leaves it only with `setsid`, which is how a
 * daemon says it is to outlive the command. The system names the session of every process. `ps` on
 * macOS does not: by its list the members are the descendants, down to one that leads a session of
 * its own, and one whose parent had already ended before the first look is not found.
 */
export function commandMembers(
  rows: readonly ProcessRow[],
  root: { pid: number; running: boolean },
  remembered: Remembered = new Map(),
): ProcessRow[] {
  // The leader was reaped and its number is a live process: the number belongs to somebody else.
  const reused =
    !root.running && rows.some((row) => row.pid === root.pid && !hasEnded(row));
  const members = new Map<number, ProcessRow>();
  const groups = new Set<number>(reused ? [] : [root.pid]);
  const left = new Set(rows);
  for (let grown = true; grown; ) {
    grown = false;
    for (const row of left) {
      const ours =
        isRemembered(row, remembered) ||
        (row.sid === undefined
          ? !(row.leadsSession && row.pid !== root.pid) &&
            (groups.has(row.pgid) || members.has(row.ppid))
          : !reused && row.sid === root.pid);
      if (!ours) continue;
      left.delete(row);
      members.set(row.pid, row);
      // A group never spans two sessions, so whoever shares one with a member is a member.
      groups.add(row.pgid);
      grown = true;
    }
  }
  return [...members.values()];
}

function send(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    const code = errnoOf(error);
    // Gone, or run by another account: `settled` answers for whoever is still there.
    if (code === 'ESRCH' || code === 'EPERM') return false;
    throw error;
  }
}

/** Whether the kernel knows no such process; one of another account is there, and refuses. */
function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errnoOf(error) === 'ESRCH';
  }
}

const REMAINING_NAMED = 16;

export function commandTree(root: CommandTreeRoot): CommandTree {
  const table = root.table ?? readProcessTable;
  const outside: Remembered = new Map();
  const members = async (deadline: number): Promise<ProcessRow[]> => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0)
      throw new Error('No time was left to list the processes of a command');
    const rows = await table(remaining);
    return commandMembers(rows, { pid: root.pid, running: root.running() }, outside);
  };
  const remember = (rows: readonly ProcessRow[]) => {
    for (const row of rows)
      if (row.pgid !== root.pid && !hasEnded(row)) outside.set(row.pid, row.started);
  };
  /** Lists the command until nobody is left running who could start more; `seen` gets each list. */
  const freeze = async (deadline: number, seen: (rows: ProcessRow[]) => void) => {
    const frozen: Remembered = new Map();
    for (;;) {
      const rows = await members(deadline);
      remember(rows);
      seen(rows);
      const moving = rows.filter(
        (row) =>
          !hasEnded(row) &&
          row.pid !== process.pid &&
          !(root.guarded && row.pid === root.pid) &&
          !isRemembered(row, frozen),
      );
      if (moving.length === 0) return;
      for (const row of moving) {
        send(row.pid, 'SIGSTOP');
        frozen.set(row.pid, row.started);
      }
    }
  };
  return {
    async look(deadline) {
      // A list that cannot be read now is read again, and answered for, by `kill`.
      await members(deadline).then(remember, () => undefined);
    },
    signal(signal) {
      let reached = false;
      for (const pid of outside.keys()) reached = send(pid, signal) || reached;
      return reached;
    },
    present() {
      for (const pid of outside.keys()) if (send(pid, 0)) return true;
      return false;
    },
    async kill(deadline) {
      let reached = false;
      // Only what the last list shows is killed: a number remembered before a grace may be reused.
      let last: ProcessRow[] = [];
      try {
        await freeze(deadline, (rows) => {
          last = rows;
        });
      } finally {
        for (const row of last)
          if (row.pgid !== root.pid && !hasEnded(row))
            reached = send(row.pid, 'SIGKILL') || reached;
      }
      return reached;
    },
    async settled(deadline) {
      let interval = 1;
      // The kernel answers for a process that is gone without a list of all the others.
      while (![...outside.keys()].every(isGone)) {
        const rows = await members(deadline);
        const alive = rows.filter((row) => !hasEnded(row) && row.pgid !== root.pid);
        if (alive.length === 0) return;
        if (performance.now() + interval >= deadline)
          throw new Error(
            `Processes of the command are still there: ${alive
              .slice(0, REMAINING_NAMED)
              .map((row) => `${row.pid} (${row.state})`)
              .join(', ')}`,
          );
        for (const row of alive) send(row.pid, 'SIGKILL');
        await sleep(interval);
        interval = Math.min(interval * 2, 50);
      }
    },
  };
}
