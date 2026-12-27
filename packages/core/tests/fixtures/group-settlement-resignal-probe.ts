import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as identity from '../../src/internal/process-identity';
import { stopCommandGroup } from '../../src/process/group';
import { GroupSettlementError } from '../../src/process/group-diagnostics';
import { GROUP_EXIT_QUICK_LOOKS } from '../../src/process/group-settlement';
import * as processes from '../../src/process/process-table';

const root = await mkdtemp(join(tmpdir(), 'group-resignal-'));
const ps = join(root, 'ps');
mock.module('../../src/internal/process-identity', () => ({
  ...identity,
  psProgram: () => ps,
}));
// The list a machine without the addon reads: here every answer of it can be written.
mock.module('../../src/process/process-table', () => ({
  ...processes,
  readProcessTable: processes.processTableByPs,
}));
const realKill = process.kill;
const realNow = performance.now;
const row = (state: string) => `9 1 ${group} ${state} then`;
const group = 2147483600;
const stop = {
  pid: group,
  policy: { target: 'group', signal: 'SIGTERM', graceMs: 0 },
  cleanupTimeoutMs: 2000,
  force: true,
} satisfies Parameters<typeof stopCommandGroup>[0];
// The first look, the quick looks before any snapshot, then the look after the snapshot.
const afterSnapshot = 2 + GROUP_EXIT_QUICK_LOOKS;
const absent = () => Object.assign(new Error('owned group gone'), { code: 'ESRCH' });
const table = (rows: string) =>
  writeFile(ps, `#!/bin/sh\nprintf '%s\\n' '${rows}'\n`, { mode: 0o700 });
try {
  await table(row('S<'));
  let kills = 0;
  let probes = 0;
  const track = (target: number, signal?: string | number) => {
    assert.equal(target, -group, 'signals stay inside the owned group');
    if (signal === 0) probes++;
    else {
      assert.equal(signal, 'SIGKILL');
      kills++;
    }
  };

  // A member surviving the first KILL is stopped by the second, within the same budget.
  process.kill = (target, signal) => {
    track(target, signal);
    if (signal === 0 && kills === 2) throw absent();
    return true;
  };
  await stopCommandGroup(stop);
  assert.equal(kills, 2);

  // Fresh kernel absence overrides a live snapshot: never signal a possibly reused id.
  kills = probes = 0;
  process.kill = (target, signal) => {
    track(target, signal);
    if (signal === 0 && probes === afterSnapshot) throw absent();
    return true;
  };
  await stopCommandGroup(stop);
  assert.equal(kills, 1);
  assert.equal(probes, afterSnapshot);

  // Absence within the quick looks ends the stop before any snapshot is taken.
  kills = probes = 0;
  process.kill = (target, signal) => {
    track(target, signal);
    if (signal === 0 && probes === 2) throw absent();
    return true;
  };
  await table('this table would refuse the stop if it were read');
  await stopCommandGroup(stop);
  assert.equal(kills, 1);
  assert.equal(probes, 2);
  await table(row('S<'));

  // Absence at the repeated KILL is terminal too: no next probe or signal.
  kills = probes = 0;
  process.kill = (target, signal) => {
    track(target, signal);
    if (signal === 'SIGKILL' && kills === 2) throw absent();
    return true;
  };
  await stopCommandGroup(stop);
  assert.equal(kills, 2);
  assert.equal(probes, afterSnapshot);

  // Dead members, invalid tables and failed observations never cause a blind re-signal.
  for (const rows of [`${row('Z')}\n${row('X')}`, 'invalid table', 'exit 73']) {
    kills = probes = 0;
    process.kill = (target, signal) => {
      track(target, signal);
      return true;
    };
    if (rows === 'exit 73') await writeFile(ps, '#!/bin/sh\nexit 73\n');
    else await table(rows);
    if (rows.includes(' Z')) await stopCommandGroup(stop);
    else
      await assert.rejects(stopCommandGroup(stop), (error: unknown) => {
        assert.ok(error instanceof GroupSettlementError);
        assert.ok(error.cause instanceof Error);
        return true;
      });
    assert.equal(kills, 1);
  }

  await table(row('S<'));
  // Persistent live states still hit the original absolute bound, with observations.
  let clock = 0;
  Object.defineProperty(performance, 'now', { value: () => clock, configurable: true });
  kills = probes = 0;
  process.kill = (target, signal) => {
    track(target, signal);
    if (signal === 'SIGKILL' && kills === 3) clock = 2000;
    return true;
  };
  await assert.rejects(stopCommandGroup(stop), (error: unknown) => {
    assert.ok(error instanceof GroupSettlementError);
    assert.match(error.message, /"failure":"deadline"/);
    assert.match(error.message, /"lastStates":\["S<"\]/);
    return true;
  });
  assert.equal(kills, 3);

  // A ps snapshot using the last budget does not earn one signal beyond the deadline.
  clock = 0;
  kills = probes = 0;
  process.kill = (target, signal) => {
    track(target, signal);
    if (signal === 0 && probes === afterSnapshot) clock = 2000;
    return true;
  };
  await assert.rejects(stopCommandGroup(stop), /settlement was not confirmed/);
  assert.equal(kills, 1);

  // A refused repeated signal keeps its exact cause; it is never interpreted as death.
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  clock = 0;
  kills = probes = 0;
  const denied = Object.assign(new Error('repeat permission refused'), { code: 'EPERM' });
  process.kill = (target, signal) => {
    track(target, signal);
    if (signal === 'SIGKILL' && kills >= 2) {
      clock += 1000;
      throw denied;
    }
    return true;
  };
  await assert.rejects(stopCommandGroup(stop), (error: unknown) => {
    assert.ok(error instanceof GroupSettlementError);
    assert.equal(error.cause, denied);
    return true;
  });
  assert.equal(kills, 3, 'Darwin refusal retries inside the same deadline');
  assert.equal(clock, 2000);

  // On macOS a group where one is still exiting refuses every signal. The rest of the command is
  // stopped all the same, the group is not signalled again, and the refusal names its state.
  await table(row('?E'));
  const steps: string[] = [];
  const sent: unknown[] = [];
  const tree = {
    look: async () => void steps.push('look'),
    signal: () => steps.push('signal') > 0,
    present: () => false,
    kill: async () => steps.push('kill') > 0,
    settled: async () => void steps.push('settled'),
  };
  const refused = (force: boolean) => {
    clock = steps.length = sent.length = 0;
    process.kill = (target, signal) => {
      assert.equal(target, -group);
      if (signal === 0) clock += 100;
      else sent.push(signal);
      throw denied;
    };
    return stopCommandGroup({ ...stop, tree, force });
  };
  for (const force of [true, false]) {
    await assert.rejects(refused(force), (error: unknown) => {
      assert.ok(error instanceof GroupSettlementError);
      assert.match(error.message, /"failure":"deadline"/);
      assert.match(error.message, new RegExp(`"groupId":${group}`));
      assert.match(error.message, /"lastStates":\["\?E"\]/);
      return true;
    });
    assert.deepEqual(steps, force ? ['kill'] : ['look', 'signal', 'kill']);
    assert.deepEqual(sent, force ? ['SIGKILL'] : ['SIGTERM', 'SIGKILL']);
  }
  // Once it is only a zombie, the same refusals end the stop.
  await table(row('Z'));
  assert.equal(await refused(true), true);
  assert.deepEqual(steps, ['kill', 'settled']);
  console.log('bounded live-group re-signal controls: ok');
} finally {
  process.kill = realKill;
  Object.defineProperty(performance, 'now', { value: realNow });
  await rm(root, { recursive: true, force: true });
}
