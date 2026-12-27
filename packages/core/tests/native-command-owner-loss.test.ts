import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNativeCommand } from '../src/entrypoints/process';
import { nativeOwnerLossGuardBinaryPath } from '../src/process/native-guard';
import { ownerLossAvailable } from '../src/process/owner-loss-protocol';
import {
  reapAfterEachTest,
  trackGroupLeader,
  trackPidFile,
  trackProcess,
} from './support/process-reaper';
import { processAlive } from './support/process-state';
import { observe, until } from './support/until';

let root: string;
reapAfterEachTest();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stitchkit-owner-loss-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const ownerFixture = fileURLToPath(
  new URL('./fixtures/native-owner-loss-owner.ts', import.meta.url),
);
const targetFixture = fileURLToPath(
  new URL('./fixtures/native-owner-loss-target.mjs', import.meta.url),
);

async function numberFile(name: string): Promise<number | undefined> {
  try {
    const value = Number(await readFile(join(root, name), 'utf8'));
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return undefined;
    throw error;
  }
}

async function marker(name: string): Promise<boolean> {
  try {
    await readFile(join(root, name));
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return false;
    throw error;
  }
}

interface Owner {
  readonly pid: number;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  output: string;
}

function startOwner(mode: 'guarded' | 'unguarded', phase: string): Owner {
  trackPidFile(join(root, 'target.pid'));
  trackPidFile(join(root, 'member.pid'));
  const child = spawn(
    process.execPath,
    [ownerFixture, mode, phase, root, targetFixture],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  trackProcess(child.pid);
  if (child.pid === undefined) throw new Error('owner started without a pid');
  const owner: Owner = { pid: child.pid, output: '' };
  // The owner's exit and output are its only account of a refused start: a start wait reads them.
  const keep = (chunk: string) => {
    owner.output = (owner.output + chunk).slice(-4096);
  };
  child.stdout.setEncoding('utf8').on('data', keep);
  child.stderr.setEncoding('utf8').on('data', keep);
  child.once('exit', (code, signal) => {
    owner.exit = { code, signal };
  });
  return owner;
}

/** A start fact read while its owner lives; an owner that exited first fails the wait at once. */
function whileOwnerLives<T>(owner: Owner, read: () => Promise<T>): () => Promise<T> {
  return async () => {
    const value = await read();
    if (owner.exit !== undefined && (value === undefined || value === false))
      throw new Error(
        `Owner exited code=${owner.exit.code} signal=${owner.exit.signal} before the start: ${owner.output.trim() || 'no output'}`,
      );
    return value;
  };
}

test('without an owner-loss guard, SIGKILL of the caller leaves its detached command alive', async () => {
  const owner = startOwner('unguarded', 'after-initialize');
  await until(
    whileOwnerLives(owner, () => marker('initialized')),
    'unguarded command initialization',
  );
  const leader = await observe(
    whileOwnerLives(owner, () => numberFile('leader.pid')),
    'unguarded group leader',
  );
  const target = await observe(
    whileOwnerLives(owner, () => numberFile('target.pid')),
    'unguarded target',
  );
  const member = await observe(
    whileOwnerLives(owner, () => numberFile('member.pid')),
    'unguarded descendant',
  );
  expect(leader).toBe(target);
  trackGroupLeader({ pid: leader });
  const ownerPid = owner.pid;
  process.kill(ownerPid, 'SIGKILL');
  await until(() => !processAlive(ownerPid), 'unguarded owner death');
  expect(processAlive(target)).toBe(true);
  expect(processAlive(member)).toBe(true);
  process.kill(-leader, 'SIGKILL');
  await until(
    () => !processAlive(target) && !processAlive(member),
    'negative-control cleanup',
  );
});

async function proveOwnerLossPhase(
  phase: 'before-listen' | 'after-initialize' | 'hanging-rpc',
): Promise<void> {
  const neighbor = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  if (neighbor.pid === undefined) throw new Error('neighbor started without a pid');
  trackGroupLeader({ pid: neighbor.pid });
  const owner = startOwner('guarded', phase);
  const leader = await observe(
    whileOwnerLives(owner, () => numberFile('leader.pid')),
    'owner-loss guard leader',
  );
  const target = await observe(
    whileOwnerLives(owner, () => numberFile('target.pid')),
    'guarded target',
  );
  const member = await observe(
    whileOwnerLives(owner, () => numberFile('member.pid')),
    'guarded descendant',
  );
  expect(leader).not.toBe(target);
  trackGroupLeader({ pid: leader });
  if (phase !== 'before-listen')
    await until(
      whileOwnerLives(owner, () =>
        marker(phase === 'hanging-rpc' ? 'rpc' : 'initialized'),
      ),
      `guarded ${phase} marker`,
    );
  process.kill(owner.pid, 'SIGKILL');
  await until(
    () => !processAlive(leader) && !processAlive(target) && !processAlive(member),
    `owner-loss cleanup during ${phase}`,
  );
  expect(processAlive(neighbor.pid)).toBe(true);
}

test('ownerLoss terminates the complete group before the target listens', () =>
  proveOwnerLossPhase('before-listen'));

test('ownerLoss terminates the complete group after target initialization', () =>
  proveOwnerLossPhase('after-initialize'));

test('a command held by its commandPid ends with its owner', async () => {
  const owner = startOwner('guarded', 'after-initialize');
  const fact = (name: string) =>
    observe(
      whileOwnerLives(owner, () => numberFile(name)),
      name,
    );
  const [leader, command, target] = await Promise.all([
    fact('leader.pid'),
    fact('command.pid'),
    fact('target.pid'),
  ]);
  trackGroupLeader({ pid: leader });
  expect(command).toBe(target);
  process.kill(command, 'SIGSTOP');
  process.kill(owner.pid, 'SIGKILL');
  await until(
    () => !processAlive(leader) && !processAlive(command),
    'the end of a held command',
  );
});

test('ownerLoss terminates the complete group during a hanging RPC', () =>
  proveOwnerLossPhase('hanging-rpc'));

test('ownerLoss preserves command output, exit status, deadlines and caller cancellation', async () => {
  const complete = await runNativeCommand({
    executable: process.execPath,
    args: [
      '-e',
      "process.stdout.write('catalog');process.stderr.write('evidence');process.exit(7)",
    ],
    ownerLoss: 'terminate',
    timeoutMs: 2000,
    capture: true,
    maxOutputBytes: 100,
  });
  expect(complete.exitCode).toBe(7);
  expect(new TextDecoder().decode(complete.stdout)).toBe('catalog');
  expect(new TextDecoder().decode(complete.stderr)).toBe('evidence');

  const inherited = await runNativeCommand({
    executable: process.execPath,
    args: ['-e', 'process.exit(0)'],
    ownerLoss: 'terminate',
    stdio: 'inherit',
    timeoutMs: 2000,
  });
  expect(inherited.exitCode).toBe(0);

  await expect(
    runNativeCommand({
      executable: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      ownerLoss: 'terminate',
      timeoutMs: 20,
      stop: { target: 'group', graceMs: 0 },
    }),
  ).rejects.toMatchObject({ code: 'COMMAND_LIMIT', reason: 'deadline' });

  // The guard's own start is not the command's time: a budget shorter than that start still
  // runs a command that finishes well within it. Wrap the guard with a small pre-exec delay so
  // the proof remains deterministic even when the native C11 guard starts in under 2 ms.
  const delayedGuard = join(root, 'delayed-guard.sh');
  const nativeGuard = nativeOwnerLossGuardBinaryPath();
  if (nativeGuard) {
    writeFileSync(
      delayedGuard,
      `#!/bin/sh\nsleep 0.03\nexec ${JSON.stringify(nativeGuard)} "$@"\n`,
    );
    chmodSync(delayedGuard, 0o755);
  }
  const savedGuardEnv = process.env.STITCHKIT_OWNER_LOSS_GUARD;
  if (nativeGuard) process.env.STITCHKIT_OWNER_LOSS_GUARD = delayedGuard;
  try {
    const measureGuardStart = async (): Promise<number> => {
      let elapsed = 0;
      const probeCreated = performance.now();
      const probe = await runNativeCommand({
        executable: '/usr/bin/true',
        ownerLoss: 'terminate',
        timeoutMs: 2_000,
        onLeaderStarted: () => {
          elapsed = performance.now() - probeCreated;
        },
      });
      expect(probe.exitCode).toBe(0);
      return elapsed;
    };
    await measureGuardStart();
    const warmStarts = [
      await measureGuardStart(),
      await measureGuardStart(),
      await measureGuardStart(),
    ];
    const minGuardStartMs = Math.min(...warmStarts);
    expect(minGuardStartMs).toBeGreaterThanOrEqual(2);
    const shortBudgetMs = Math.min(
      40,
      Math.max(
        1,
        Math.min(Math.floor(minGuardStartMs) - 1, Math.floor(minGuardStartMs * 0.6)),
      ),
    );
    let informative = 0;
    for (let attempt = 0; attempt < 20 && informative < 2; attempt += 1) {
      const created = performance.now();
      let startedAfter = 0;
      const quick = await runNativeCommand({
        executable: '/usr/bin/true',
        ownerLoss: 'terminate',
        timeoutMs: shortBudgetMs,
        onLeaderStarted: () => {
          startedAfter = performance.now() - created;
        },
      });
      expect(quick.exitCode).toBe(0);
      if (startedAfter > shortBudgetMs) informative += 1;
    }
    expect(informative).toBe(2);
  } finally {
    if (savedGuardEnv === undefined) delete process.env.STITCHKIT_OWNER_LOSS_GUARD;
    else process.env.STITCHKIT_OWNER_LOSS_GUARD = savedGuardEnv;
  }

  const controller = new AbortController();
  const reason = new Error('caller cancelled');
  const cancelled = runNativeCommand({
    executable: process.execPath,
    args: ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"],
    ownerLoss: 'terminate',
    signal: controller.signal,
    stop: { target: 'group', graceMs: 0 },
    onOutput: () => controller.abort(reason),
  });
  await expect(cancelled).rejects.toBe(reason);
});

test('ownerLoss preserves a leader-target cooperative stop', async () => {
  const stopped = join(root, 'cooperative-stop');
  const controller = new AbortController();
  const reason = new Error('stop cooperatively');
  const pending = runNativeCommand({
    executable: process.execPath,
    args: [
      '-e',
      `const fs=require('node:fs');process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(stopped)},'stopped');process.exit(0)});process.stdout.write('ready');setInterval(()=>{},1000)`,
    ],
    ownerLoss: 'terminate',
    signal: controller.signal,
    stop: { target: 'leader', graceMs: 1000 },
    onOutput: () => controller.abort(reason),
  });
  await expect(pending).rejects.toBe(reason);
  expect(await readFile(stopped, 'utf8')).toBe('stopped');
});

test('ownerLoss refuses an unavailable target, caller groups and uncertified platforms', async () => {
  await expect(
    runNativeCommand({
      executable: '/nonexistent-stitchkit-owner-loss-command',
      ownerLoss: 'terminate',
      timeoutMs: 2000,
    }),
  ).rejects.toMatchObject({ code: 'COMMAND_UNAVAILABLE' });
  expect(() =>
    runNativeCommand({
      executable: process.execPath,
      ownerLoss: 'terminate',
      group: 'caller',
      timeoutMs: 100,
    }),
  ).toThrow("ownerLoss: 'terminate' requires group: 'own'");
  expect(ownerLossAvailable('linux')).toBe(true);
  expect(ownerLossAvailable('darwin')).toBe(true);
  expect(ownerLossAvailable('win32')).toBe(false);
  expect(ownerLossAvailable('freebsd')).toBe(false);
});
