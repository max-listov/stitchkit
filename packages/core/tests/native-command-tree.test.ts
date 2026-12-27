import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type NativeCommandOptions, runNativeCommand } from '../src/entrypoints/process';
import { commandMembers, commandTree } from '../src/process/command-tree';
import { stopCommandGroup } from '../src/process/group';
import {
  type ProcessRow,
  parseProcStat,
  processTableByPs,
  readProcessTable,
} from '../src/process/process-table';
import {
  reapAfterEachTest,
  trackGroupLeader,
  trackPidFile,
  trackProcess,
} from './support/process-reaper';
import { processAlive } from './support/process-state';
import { observe, until } from './support/until';

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

let root: string;
let pidFile: string;
reapAfterEachTest();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stitchkit-command-tree-'));
  pidFile = join(root, 'member.pid');
  trackPidFile(pidFile);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const recorded = (path = pidFile) =>
  observe(async () => {
    const pid = Number(await readFile(path, 'utf8').catch(() => ''));
    return pid > 0 ? pid : undefined;
  }, 'the member that recorded its pid');

const rowOf = async (pid: number) =>
  (await readProcessTable(5_000)).find((row) => row.pid === pid);

/** The leader starts one member in a group of its own and goes on running. */
const command = (
  options: Partial<NativeCommandOptions> = {},
  next: 'stay' | 'orphan' = 'stay',
): NativeCommandOptions => ({
  executable: '/bin/bash',
  args: [
    fixture('native-own-group-member.sh'),
    process.execPath,
    fixture('native-pid-member.mjs'),
    pidFile,
    next,
  ],
  env: { PATH: '/usr/bin:/bin' },
  timeoutMs: 30_000,
  onLeaderStarted: trackGroupLeader,
  ...options,
});

/** The same program in a session of its own: it must outlive every stop below. */
function startNeighbor(): number {
  const neighbor = spawn(
    process.execPath,
    [fixture('native-pid-member.mjs'), join(root, 'neighbor.pid')],
    { detached: true, stdio: 'ignore' },
  );
  if (neighbor.pid === undefined) throw new Error('neighbor started without a pid');
  trackProcess(neighbor.pid);
  return neighbor.pid;
}

describe('a stopped command leaves nobody in a group of its own', () => {
  for (const ownerLoss of [undefined, 'terminate'] as const)
    for (const target of ['group', 'leader'] as const)
      test(`a cancel, ownerLoss ${ownerLoss ?? 'absent'}, target ${target}`, async () => {
        const neighbor = startNeighbor();
        const cancel = new AbortController();
        let leader = 0;
        const run = runNativeCommand(
          command({
            signal: cancel.signal,
            stop: { target, signal: 'SIGTERM', graceMs: 200 },
            ...(ownerLoss && { ownerLoss }),
            onLeaderStarted: (event) => {
              leader = event.pid;
              trackGroupLeader(event);
            },
          }),
        );
        const settled = run.catch((error: unknown) => error);
        const member = await recorded();
        // The control: a signal to the command's group does not reach this one.
        expect(await rowOf(member)).toMatchObject({ pgid: member });
        expect(member).not.toBe(leader);
        const reason = new Error('no longer needed');
        cancel.abort(reason);
        expect(await settled).toBe(reason);
        expect(processAlive(member)).toBe(false);
        expect(processAlive(leader)).toBe(false);
        expect(processAlive(neighbor)).toBe(true);
      });

  test('the deadline', async () => {
    const neighbor = startNeighbor();
    const settled = runNativeCommand(command({ timeoutMs: 3_000 })).catch(
      (error: unknown) => error,
    );
    const member = await recorded();
    expect(await settled).toMatchObject({ code: 'COMMAND_LIMIT' });
    expect(processAlive(member)).toBe(false);
    expect(processAlive(neighbor)).toBe(true);
  });

  // macOS does not name the session of a process, so an orphan of an earlier time is not found there.
  test.skipIf(process.platform !== 'linux')(
    'a member whose parent ended long before',
    async () => {
      const cancel = new AbortController();
      const settled = runNativeCommand(
        command({ signal: cancel.signal }, 'orphan'),
      ).catch((error: unknown) => error);
      const member = await recorded();
      await until(async () => {
        const row = await rowOf(member);
        const parent = row && (await rowOf(row.ppid));
        return parent !== undefined && parent.sid !== row?.sid;
      }, 'the member to be an orphan');
      cancel.abort(new Error('stop'));
      await settled;
      expect(processAlive(member)).toBe(false);
    },
  );

  test('a daemon in a session of its own is left alone', async () => {
    const cancel = new AbortController();
    const settled = runNativeCommand(
      command({
        executable: process.execPath,
        args: [
          '-e',
          `require('node:child_process').spawn(process.execPath, ${JSON.stringify([
            fixture('native-pid-member.mjs'),
            pidFile,
          ])}, { detached: true, stdio: 'ignore' }); setInterval(() => {}, 1000)`,
        ],
        signal: cancel.signal,
      }),
    ).catch((error: unknown) => error);
    const daemon = await recorded();
    cancel.abort(new Error('stop'));
    await settled;
    expect(processAlive(daemon)).toBe(true);
  });
});

test('SIGKILL of the owner ends the member too', async () => {
  const neighbor = startNeighbor();
  const owner = spawn(
    process.execPath,
    [fixture('native-tree-owner.ts'), JSON.stringify(command().args)],
    { stdio: 'ignore' },
  );
  trackProcess(owner.pid);
  const member = await recorded();
  expect(await rowOf(member)).toMatchObject({ pgid: member });
  owner.kill('SIGKILL');
  await until(() => !processAlive(member), 'the member to end with its owner');
  expect(processAlive(neighbor)).toBe(true);
});

test('the kernel names the session of a member whose parent has ended', async () => {
  const leader = spawn('/bin/bash', [...(command({}, 'orphan').args ?? [])], {
    detached: true,
    stdio: 'ignore',
  });
  if (leader.pid === undefined) throw new Error('leader started without a pid');
  trackGroupLeader({ pid: leader.pid });
  const member = await rowOf(await recorded());
  expect(member?.sid).toBe(leader.pid);
  expect(member?.pgid).not.toBe(leader.pid);
  expect((await rowOf(process.pid))?.sid).not.toBe(leader.pid);
});

test('by ps, where the addon is not in the bundle, the same member is found, frozen and ended', async () => {
  const leader = spawn('/bin/bash', [...(command().args ?? [])], {
    detached: true,
    stdio: 'ignore',
  });
  if (leader.pid === undefined) throw new Error('leader started without a pid');
  trackGroupLeader({ pid: leader.pid });
  const member = await recorded();
  const tree = commandTree({
    pid: leader.pid,
    running: () => leader.exitCode === null && leader.signalCode === null,
    guarded: false,
    table: processTableByPs,
  });
  const deadline = performance.now() + 10_000;
  await tree.look(deadline);
  expect(tree.present()).toBe(true);
  expect(await tree.kill(deadline)).toBe(true);
  process.kill(-leader.pid, 'SIGKILL');
  await tree.settled(deadline);
  expect(processAlive(member)).toBe(false);
});

test('a member that never finishes exiting is waited for until the deadline and named', async () => {
  // A zombie nobody reaps: like a process the kernel holds, `kill` finds it and does not end it.
  const holder = spawn(
    '/bin/bash',
    ['-c', 'set -m; /bin/sleep 0.2 & echo $! >"$0"; exec /bin/sleep 60', pidFile],
    { detached: true, stdio: 'ignore' },
  );
  if (holder.pid === undefined) throw new Error('holder started without a pid');
  trackGroupLeader({ pid: holder.pid });
  const held = await recorded();
  await until(
    async () => (await rowOf(held))?.state === 'Z',
    'the member to be a zombie',
  );
  let state = 'S';
  const member = { pid: held, ppid: 1, pgid: held, leadsSession: false, started: 'then' };
  const tree = commandTree({
    pid: holder.pid,
    running: () => true,
    guarded: false,
    table: async () => [{ ...member, sid: holder.pid, state }],
  });
  await tree.look(performance.now() + 5_000);
  state = 'E';
  const began = performance.now();
  await expect(tree.settled(began + 200)).rejects.toThrow(
    `Processes of the command are still there: ${held} (E)`,
  );
  expect(performance.now() - began).toBeGreaterThan(100);
  expect(performance.now() - began).toBeLessThan(3_000);
  state = 'Z';
  await tree.settled(performance.now() + 5_000);
});

test('a tree that cannot be listed is refused by name, and the group is ended first', async () => {
  const leader = spawn('/bin/bash', ['-c', 'while :; do sleep 1; done'], {
    detached: true,
    stdio: 'ignore',
  });
  const { pid } = leader;
  if (pid === undefined) throw new Error('leader started without a pid');
  trackGroupLeader({ pid });
  const refusal = new Error('no process table');
  await expect(
    stopCommandGroup({
      pid,
      policy: { target: 'group', signal: 'SIGTERM', graceMs: 0 },
      cleanupTimeoutMs: 5_000,
      force: true,
      tree: commandTree({
        pid,
        running: () => true,
        guarded: false,
        table: () => Promise.reject(refusal),
      }),
    }),
  ).rejects.toBe(refusal);
  await until(() => !processAlive(pid), 'the leader to end');
});

describe('who belongs to a command', () => {
  const row = (
    pid: number,
    ppid: number,
    pgid: number,
    more: Partial<ProcessRow> = {},
  ) => ({
    pid,
    ppid,
    pgid,
    leadsSession: false,
    state: 'S',
    started: `t${pid}`,
    ...more,
  });
  const pids = (rows: ProcessRow[]) => rows.map(({ pid }) => pid).sort((a, b) => a - b);
  const table = [
    row(10, 1, 10, { leadsSession: true }),
    row(11, 10, 10),
    row(12, 11, 12),
    row(13, 12, 12),
    // An orphan that stayed in the group of a member.
    row(14, 1, 12),
    // A daemon, and what the daemon started.
    row(20, 11, 20, { leadsSession: true }),
    row(21, 20, 21),
    row(30, 1, 30),
  ];

  test('without sessions: descendants and their groups, down to a session of their own', () => {
    expect(pids(commandMembers(table, { pid: 10, running: true }))).toEqual([
      10, 11, 12, 13, 14,
    ]);
  });

  test('with sessions: the session, whoever the parent is', () => {
    const rows = [
      row(10, 1, 10, { sid: 10 }),
      row(12, 1, 12, { sid: 10 }),
      row(20, 10, 20, { sid: 20, leadsSession: true }),
      row(30, 1, 30, { sid: 30 }),
    ];
    expect(pids(commandMembers(rows, { pid: 10, running: true }))).toEqual([10, 12]);
  });

  test('the number of a reaped leader that somebody else has now names nobody', () => {
    expect(commandMembers(table, { pid: 10, running: false })).toEqual([]);
    const reaped = table.filter(({ pid }) => pid !== 10);
    expect(pids(commandMembers(reaped, { pid: 10, running: false }))).toEqual([
      11, 12, 13, 14,
    ]);
  });

  test('a remembered process is known by its start, not by its number alone', () => {
    const rows = [row(40, 1, 40), row(41, 40, 41)];
    const root = { pid: 10, running: false };
    expect(pids(commandMembers(rows, root, new Map([[40, 't40']])))).toEqual([40, 41]);
    expect(commandMembers(rows, root, new Map([[40, 'earlier']]))).toEqual([]);
  });

  test('a name with spaces and parentheses does not move the fields', () => {
    const stat = `7 (a) b (c) S 3 5 6 ${'0 '.repeat(15)}998 0`;
    expect(parseProcStat(7, stat)).toEqual({
      pid: 7,
      ppid: 3,
      pgid: 5,
      sid: 6,
      leadsSession: false,
      state: 'S',
      started: '998',
    });
  });
});
