import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import * as identity from '../../src/internal/process-identity';
import { waitForProcessGroupExit } from '../../src/process/group-settlement';
import * as processes from '../../src/process/process-table';

const root = await mkdtemp(join(tmpdir(), 'group-observation-'));
const table = join(root, 'table');
const failed = join(root, 'failed');
await writeFile(
  join(root, 'ps'),
  `#!/bin/sh
if [ -f '${failed}' ]; then exit 73; fi
/bin/cat '${table}'
`,
  { mode: 0o700 },
);
const row = (state: string, group = 123) => `9 1 ${group} ${state} then\n`;
await writeFile(table, row('S'));
// The list a machine without the addon reads: here every answer of it can be written.
mock.module('../../src/process/process-table', () => ({
  ...processes,
  readProcessTable: processes.processTableByPs,
}));
mock.module('../../src/internal/process-identity', () => ({
  ...identity,
  psProgram: () => join(root, 'ps'),
}));
const realKill = process.kill;
const realNow = performance.now;
let clock = 0;
try {
  // A stale process-table entry cannot override a fresh kernel absence.
  process.kill = () => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  };
  await waitForProcessGroupExit(123, performance.now() + 3000);

  // A live snapshot can become stale while ps is running, including at the deadline.
  Object.defineProperty(performance, 'now', { value: () => clock });
  let calls = 0;
  process.kill = () => {
    if (++calls === 2) throw Object.assign(new Error('now gone'), { code: 'ESRCH' });
    clock += 3000;
    return true;
  };
  await waitForProcessGroupExit(123, clock + 3000);
  assert.equal(calls, 2);
  // Permission refusal and unknown states are not proof of death.
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  process.kill = () => {
    clock += 1000;
    throw Object.assign(new Error('denied'), { code: 'EPERM' });
  };
  await writeFile(table, row('?E'));
  await assert.rejects(
    waitForProcessGroupExit(123, performance.now() + 3000),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /settlement was not confirmed/);
      assert.ok(error.cause && typeof error.cause === 'object');
      assert.ok('observations' in error.cause && Number(error.cause.observations) > 0);
      assert.ok('lastStates' in error.cause);
      assert.deepEqual(error.cause.lastStates, ['?E']);
      const nested = new AggregateError(
        [new Error('leader exited'), error],
        'cleanup failed',
      );
      assert.match(inspect(nested), /"lastStates":\["\?E"\]/);
      return true;
    },
  );
  // A known zombie is dead even when the kernel still exposes its group.
  await writeFile(table, row('Z') + row('S', 456));
  await waitForProcessGroupExit(123, performance.now() + 3000);
  await writeFile(table, row('R').repeat(32));
  await assert.rejects(
    waitForProcessGroupExit(123, performance.now() + 3000),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(
        error.cause && typeof error.cause === 'object' && 'lastStates' in error.cause,
      );
      assert.ok(Array.isArray(error.cause.lastStates));
      assert.equal(error.cause.lastStates.length, 16);
      // Each look at the kernel costs this clock a second: the quick looks spend the
      // budget of the second snapshot.
      assert.match(error.message, /"observations":1/);
      assert.match(error.message, /"elapsedMs":/);
      return true;
    },
  );
  // Failed observation remains a failure with the exact underlying cause.
  await writeFile(failed, 'refused');
  await assert.rejects(
    waitForProcessGroupExit(123, performance.now() + 3000),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.cause instanceof Error);
      assert.ok('code' in error.cause && error.cause.code === 73);
      assert.match(error.message, /"lastStates":\[\]/);
      return true;
    },
  );
  console.log('kernel and process-table settlement controls: ok');
} finally {
  process.kill = realKill;
  Object.defineProperty(performance, 'now', { value: realNow });
  await rm(root, { recursive: true, force: true });
}
