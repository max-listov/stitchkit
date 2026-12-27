import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runNativeCommand } from '../src/entrypoints/process';
import { waitForProcessGroupExit } from '../src/process/group-settlement';
import { hasEnded, type ProcessRow } from '../src/process/process-table';
import { reapAfterEachTest, trackGroupLeader } from './support/process-reaper';

reapAfterEachTest();

test('a zombie has ended, and a stopped or sleeping process has not', () => {
  const row = (state: string): ProcessRow => ({
    ...{ pid: 1, ppid: 1, pgid: 1, leadsSession: false, started: '1' },
    state,
  });
  expect(['Z', 'Zs', 'X'].map((state) => hasEnded(row(state)))).toEqual([
    true,
    true,
    true,
  ]);
  expect(['R', 'S+', 'T', 'U'].some((state) => hasEnded(row(state)))).toBe(false);
});

test('an exhausted group cleanup deadline is refused, not reported as a completed stop', async () => {
  await expect(waitForProcessGroupExit(123, performance.now() - 1)).rejects.toThrow(
    'settlement was not confirmed',
  );
});

test('a ps that somebody put on PATH is not asked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sk-ps-'));
  const mark = join(root, 'asked');
  const { PATH } = process.env;
  try {
    writeFileSync(join(root, 'ps'), `#!/bin/sh\n: > '${mark}'\n`, { mode: 0o755 });
    process.env.PATH = `${root}:${PATH}`;
    const child = Bun.spawn(['/bin/sleep', '20'], { detached: true });
    trackGroupLeader(child);
    await expect(
      waitForProcessGroupExit(child.pid, performance.now() + 500),
    ).rejects.toThrow(/"lastStates":\["S/);
    expect(existsSync(mark)).toBe(false);
    // The control: whoever asks by name gets that one.
    Bun.spawnSync(['ps'], { env: process.env });
    expect(existsSync(mark)).toBe(true);
  } finally {
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    rmSync(root, { recursive: true, force: true });
  }
});

test('force, killOn and early leader exit do not lend the skipped grace to cleanup', async () => {
  const result = await runNativeCommand({
    executable: process.execPath,
    args: [`${import.meta.dir}/fixtures/group-settlement-budget-probe.ts`],
    timeoutMs: 2000,
    capture: true,
    maxOutputBytes: 4096,
    onLeaderStarted: trackGroupLeader,
  });
  expect(result.exitCode).toBe(0);
  expect(new TextDecoder().decode(result.stdout)).toContain(
    'bounded group settlement: ok',
  );
});

test('fresh kernel absence overrides stale ps while permission and observation failures stay errors', async () => {
  const result = await runNativeCommand({
    executable: process.execPath,
    args: [`${import.meta.dir}/fixtures/group-settlement-observation-probe.ts`],
    timeoutMs: 10_000,
    capture: true,
    maxOutputBytes: 4096,
    onLeaderStarted: trackGroupLeader,
  });
  expect(result.exitCode).toBe(0);
  expect(new TextDecoder().decode(result.stdout)).toContain(
    'kernel and process-table settlement controls: ok',
  );
});

test('live members are re-signalled inside the original bound while absence and invalid observations stop signals', async () => {
  const result = await runNativeCommand({
    executable: process.execPath,
    args: [`${import.meta.dir}/fixtures/group-settlement-resignal-probe.ts`],
    timeoutMs: 10_000,
    capture: true,
    maxOutputBytes: 4096,
    onLeaderStarted: trackGroupLeader,
  });
  expect(result.exitCode).toBe(0);
  expect(new TextDecoder().decode(result.stdout)).toContain(
    'bounded live-group re-signal controls: ok',
  );
});
