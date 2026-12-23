import { execFile } from 'node:child_process';
import { errnoOf } from '../internal/errno';
import { sleep } from '../internal/timers';
import { GroupSettlementError } from './group-diagnostics';
import { processGroupExists } from './group-presence';

/** `killpg(..., 0)` also sees Linux zombies; only live members can still perform work. */
export function hasLiveGroupMember(table: string, group: number): boolean {
  for (const row of table.split(/\r?\n/)) {
    if (!row.trim()) continue;
    const fields = /^\s*(\d+)\s+(\S+)\s*$/.exec(row);
    if (!fields) throw new Error('Invalid process group observation');
    if (Number(fields[1]) === group && !/^[ZX]/.test(fields[2] ?? '')) return true;
  }
  return false;
}

function processGroups(timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-axo', 'pgid=,stat='],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/** A bounded name for what stopped the observation; caller messages stay out of diagnostics. */
export function observationFailureReason(cause: unknown): string {
  if (!(cause instanceof Error)) return 'unknown';
  const signal =
    'signal' in cause && typeof cause.signal === 'string' ? cause.signal : undefined;
  return (errnoOf(cause) ?? signal ?? cause.name).slice(0, 32);
}

/** How many times the kernel is asked, a millisecond apart, before the first process-table snapshot. */
export const GROUP_EXIT_QUICK_LOOKS = 8;

/** Whether the group is absent after a few one-millisecond looks at the kernel. */
async function groupLeavesShortly(pid: number, deadline: number): Promise<boolean> {
  for (let look = 0; look < GROUP_EXIT_QUICK_LOOKS; look += 1) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(1, remaining));
    if (!processGroupExists(pid)) return true;
  }
  return false;
}

/** A delivered SIGKILL is asynchronous; do not report cleanup until every group member is dead. */
export async function waitForProcessGroupExit(
  pid: number | undefined,
  deadline: number,
  killLiveMembers?: () => Promise<boolean>,
): Promise<void> {
  if (pid === undefined) return;
  let observations = 0;
  let lastStates: string[] = [];
  const startedAt = performance.now();
  const observation = () => ({
    groupId: pid,
    observations,
    lastStates,
    elapsedMs: Math.max(0, Math.ceil(performance.now() - startedAt)),
  });
  try {
    for (;;) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0)
        // Node's default nested Error inspection hides arrays. Keep the bounded
        // observation in the message as well as the structured cause, so an actual
        // CI failure carries its states through AggregateError and assertion layers.
        throw new GroupSettlementError(
          'Command process group settlement was not confirmed after SIGKILL',
          { ...observation(), failure: 'deadline' },
        );
      if (!processGroupExists(pid)) return;
      // A killed member is gone, and its zombie reaped, within a scheduler tick or
      // two. Ask the kernel again before paying for a process-table snapshot: that
      // is a spawned command, and on a busy host it alone can outlast the budget.
      if (observations === 0 && (await groupLeavesShortly(pid, deadline))) return;
      const table = await processGroups(remaining);
      observations++;
      if (!hasLiveGroupMember(table, pid)) return;
      lastStates = table
        .split(/\r?\n/)
        .flatMap((row) => {
          const fields = /^\s*(\d+)\s+(\S+)\s*$/.exec(row);
          return Number(fields?.[1]) === pid
            ? [(fields?.[2] ?? 'unknown').slice(0, 32)]
            : [];
        })
        .slice(0, 16);
      // ps is a snapshot: do not let a stale row override a newer kernel absence,
      // including a snapshot that used the last of the observation budget.
      if (!processGroupExists(pid)) return;
      // A group can gain a member while its first KILL is being delivered. Keep
      // stopping confirmed live members within the original bound; an ESRCH
      // ends ownership immediately, before the numeric group id can be reused.
      if (killLiveMembers && performance.now() < deadline && !(await killLiveMembers()))
        return;
      await sleep(Math.min(5, Math.max(0, deadline - performance.now())));
    }
  } catch (cause) {
    if (cause instanceof GroupSettlementError) throw cause;
    throw new GroupSettlementError(
      'Could not observe command process group settlement',
      {
        ...observation(),
        failure: 'observation',
        reason: observationFailureReason(cause),
      },
      cause,
    );
  }
}
