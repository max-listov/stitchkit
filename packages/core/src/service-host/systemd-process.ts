/** What Linux says of the processes of a service. */
import { readFile, readlink, stat } from 'node:fs/promises';

/** Whether two processes stand in one control group, as those of one service do. */
export async function shareGroup(...pids: [number, number]): Promise<boolean> {
  const [one, other] = await Promise.all(
    pids.map((pid) => readFile(`/proc/${pid}/cgroup`, 'utf8').catch(() => undefined)),
  );
  return one !== undefined && one === other;
}

/** Whether a process still is the program at its path: an update puts a new file there. */
export async function runsWhatStands(
  pid: number,
  named: string | undefined,
): Promise<boolean> {
  const running = `/proc/${pid}/exe`;
  if (named === undefined)
    return !(await readlink(running).catch(() => '')).endsWith(' (deleted)');
  // The name it was started by keeps the earlier file until the next start.
  const [one, other] = await Promise.all(
    [running, named].map((file) => stat(file).catch(() => undefined)),
  );
  return one !== undefined && one.ino === other?.ino && one.dev === other.dev;
}
