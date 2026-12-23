/**
 * The sockets of processes on Linux. `/proc/net/tcp` gives a connection its inode, and the
 * descriptors in `/proc/<pid>/fd` are links that name the inode.
 */
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { errnoOf } from './errno';
import type { ClientEnd, ProcessTable } from './loopback-peer-search';
import { linuxExecutable } from './unix-peer';

/** What `/proc` answers about a process that ended or belongs to another user. */
const HIDDEN = new Set(['ENOENT', 'ESRCH', 'EACCES', 'EPERM']);
function visible<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (HIDDEN.has(errnoOf(error) ?? '')) return undefined;
    throw error;
  }
}

const hex = (value: number, digits: number) =>
  value.toString(16).toUpperCase().padStart(digits, '0');

/** `/proc/net/tcp` prints an address as 32-bit words in the byte order of the machine. */
function words(bytes: readonly number[]): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 4)
    text += bytes
      .slice(at, at + 4)
      .reverse()
      .map((byte) => hex(byte, 2))
      .join('');
  return text;
}

/** Exported for its test: the inodes of the client's end in the text of `/proc/net/tcp{,6}`. */
export function socketInodes(table: string, client: ClientEnd): string[] {
  const address = words(client.address);
  // A socket made for IPv6 holds an IPv4 address behind this prefix.
  const mapped = `${words([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255])}${address}`;
  const port = `:${hex(client.port, 4)}`;
  const server = `:${hex(client.serverPort, 4)}`;
  const inodes: string[] = [];
  for (const line of table.split('\n').slice(1)) {
    const [, local, remote, , , , , , , inode] = line.trim().split(/\s+/);
    if (local !== `${address}${port}` && local !== `${mapped}${port}`) continue;
    // A closed connection stays in the table without a socket: its inode is 0.
    if (remote?.endsWith(server) && inode && inode !== '0') inodes.push(inode);
  }
  return inodes;
}

/** The parent in `/proc/<pid>/stat`. The name before it may hold spaces and brackets. */
function parentIn(stat: string): number | undefined {
  const parent = Number(
    stat
      .slice(stat.lastIndexOf(')') + 1)
      .trim()
      .split(' ')[1],
  );
  return Number.isInteger(parent) && parent > 0 ? parent : undefined;
}

/** The last field of `/proc/loadavg`: the number given to the process started last. */
function lastStarted(): number {
  const load = visible(() => readFileSync('/proc/loadavg', 'utf8')) ?? '';
  return Number(load.trim().split(' ').at(-1)) || 0;
}

/**
 * Exported for its test. A command that calls has just started. Numbers are given in turn and
 * begin again after the largest, so the ones above `last` are the oldest.
 */
export function newestFirst(pids: readonly number[], last: number): number[] {
  const isOld = (pid: number) => Number(pid > last);
  return [...pids].sort((a, b) => isOld(a) - isOld(b) || b - a);
}

export function linuxTable(client: ClientEnd): ProcessTable | undefined {
  const inodes = ['/proc/net/tcp', '/proc/net/tcp6'].flatMap((path) =>
    socketInodes(visible(() => readFileSync(path, 'utf8')) ?? '', client),
  );
  // Two servers may share a port on two addresses, and then nothing tells the callers apart.
  if (inodes.length !== 1) return undefined;
  const link = `socket:[${inodes[0]}]`;
  const read = (pid: number, name: string) =>
    visible(() => readFileSync(`/proc/${pid}/${name}`, 'utf8'));
  return {
    processes() {
      const pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
      return newestFirst(pids.map(Number), lastStarted());
    },
    holds(pid) {
      const directory = `/proc/${pid}/fd`;
      return (visible(() => readdirSync(directory)) ?? []).some(
        (name) => visible(() => readlinkSync(`${directory}/${name}`)) === link,
      );
    },
    parentOf: (pid) => parentIn(read(pid, 'stat') ?? ''),
    describe: (pid) => ({
      executable: linuxExecutable(pid),
      name: read(pid, 'comm')?.trimEnd() || null,
      workingDirectory: visible(() => readlinkSync(`/proc/${pid}/cwd`)) ?? null,
    }),
  };
}
