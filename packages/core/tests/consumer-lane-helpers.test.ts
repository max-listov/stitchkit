import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatTscFailure,
  parseConsumerLaneArgs,
  resolveConsumerLaneConcurrency,
  runBoundedPool,
  verifyContainedFilesFixture,
  verifyFixtureTypechecks,
} from '../scripts/consumer-lane/fixture-checks.mjs';
import { packCoreTarball } from '../scripts/consumer-lane/run.mjs';

describe('consumer-lane formatTscFailure', () => {
  test('passes compiler diagnostics through on a numeric non-zero exit without signal', () => {
    const diagnostics =
      "src/app.ts(4,10): error TS2322: Type 'number' is not assignable to type 'string'.\n";
    expect(
      formatTscFailure(
        { code: 2, signal: null, stdout: diagnostics, stderr: '' },
        '/tmp/fixture',
      ),
    ).toBe(diagnostics);
  });

  test('reports a loud failure on an empty numeric exit, SIGKILL, ENOENT, and maxBuffer overflow', () => {
    const emptyExit = formatTscFailure(
      { code: 1, signal: null, stdout: '', stderr: '   \n' },
      '/tmp/fixture-empty',
    );
    expect(emptyExit).toContain('[consumer-lane] tsc exited with code 1 without output');
    expect(emptyExit).toContain(
      'a typecheck that did not happen is not a passing typecheck',
    );

    const killed = formatTscFailure(
      { code: null, signal: 'SIGKILL', stdout: 'partial output', stderr: '' },
      '/tmp/fixture-oom',
    );
    expect(killed).toContain('[consumer-lane] tsc killed by SIGKILL in /tmp/fixture-oom');
    expect(killed).toContain(
      'a typecheck that did not happen is not a passing typecheck',
    );

    const missingBinary = formatTscFailure(
      { code: 'ENOENT', signal: null, message: 'spawn bunx ENOENT' },
      '/tmp/fixture-enoent',
    );
    expect(missingBinary).toContain('[consumer-lane] tsc did not run (ENOENT)');
    expect(missingBinary).toContain(
      'a typecheck that did not happen is not a passing typecheck',
    );

    const overflow = formatTscFailure(
      {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        signal: null,
        stdout: 'truncated diagnostic output',
      },
      '/tmp/fixture-buf',
    );
    expect(overflow).toContain(
      '[consumer-lane] tsc did not run (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)',
    );
    expect(overflow).toContain(
      'a typecheck that did not happen is not a passing typecheck',
    );
  });
});

describe('consumer-lane parseConsumerLaneArgs', () => {
  test('parses default mode, single modes, and --native-owners-only with --repeat=<N>', () => {
    expect(parseConsumerLaneArgs([])).toEqual({
      containedFilesOnly: false,
      nativeUIDOnly: false,
      nativeOwnersOnly: false,
      peerFloorOnly: false,
      repeat: 1,
    });
    expect(parseConsumerLaneArgs(['--native-owners-only', '--repeat=3'])).toEqual({
      containedFilesOnly: false,
      nativeUIDOnly: false,
      nativeOwnersOnly: true,
      peerFloorOnly: false,
      repeat: 3,
    });
    expect(parseConsumerLaneArgs(['--repeat=2', '--native-owners-only'])).toEqual({
      containedFilesOnly: false,
      nativeUIDOnly: false,
      nativeOwnersOnly: true,
      peerFloorOnly: false,
      repeat: 2,
    });
    expect(parseConsumerLaneArgs(['--contained-files-only'])).toEqual({
      containedFilesOnly: true,
      nativeUIDOnly: false,
      nativeOwnersOnly: false,
      peerFloorOnly: false,
      repeat: 1,
    });
  });

  test('rejects invalid, duplicate, or out-of-mode --repeat values and invalid mode combinations', () => {
    for (const invalid of [
      ['--native-owners-only', '--repeat=0'],
      ['--native-owners-only', '--repeat=-1'],
      ['--native-owners-only', '--repeat=abc'],
      ['--native-owners-only', '--repeat=1.5'],
      ['--native-owners-only', '--repeat=99999999999999999999'],
      ['--native-owners-only', '--repeat='],
    ]) {
      expect(() => parseConsumerLaneArgs(invalid)).toThrow(
        /Invalid consumer-lane --repeat value/,
      );
    }

    expect(() =>
      parseConsumerLaneArgs(['--native-owners-only', '--repeat=2', '--repeat=3']),
    ).toThrow(/Duplicate consumer-lane --repeat option/);

    for (const unsupported of [
      ['--repeat=2'],
      ['--contained-files-only', '--repeat=2'],
      ['--native-uid-only', '--repeat=2'],
      ['--peer-floor-only', '--repeat=2'],
    ]) {
      expect(() => parseConsumerLaneArgs(unsupported)).toThrow(
        '--repeat is only supported with --native-owners-only',
      );
    }

    expect(() =>
      parseConsumerLaneArgs(['--contained-files-only', '--native-owners-only']),
    ).toThrow('Select one consumer-lane mode');
    expect(() => parseConsumerLaneArgs(['--unknown'])).toThrow(
      'Unknown consumer-lane option: --unknown',
    );
  });
});

describe('consumer-lane runBoundedPool', () => {
  test('enforces the concurrency bound and preserves item order in results', async () => {
    let active = 0;
    let peak = 0;
    const items = [10, 20, 30, 40, 50, 60];

    const results = await runBoundedPool(items, 2, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, item === 10 ? 25 : 5));
      active -= 1;
      return item * 2;
    });

    expect(peak).toBe(2);
    expect(results).toEqual([20, 40, 60, 80, 100, 120]);
  });

  test('stops dispatching new work on error and awaits all in-flight workers before rejecting', async () => {
    const started: number[] = [];
    let siblingSettled = false;
    let releaseSibling: (() => void) | undefined;
    const siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    const boom = new Error('worker failed');

    const poolPromise = runBoundedPool([0, 1, 2, 3], 2, async (item) => {
      started.push(item);
      if (item === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw boom;
      }
      if (item === 1) {
        await siblingGate;
        siblingSettled = true;
      }
      return item;
    });

    let rejected = false;
    const settled = poolPromise.catch((error) => {
      rejected = true;
      return error;
    });

    await new Promise((resolve) => setTimeout(resolve, 35));
    // Item 0 already threw, but pool MUST NOT reject while sibling item 1 is still in flight.
    expect(rejected).toBe(false);
    expect(started).toEqual([0, 1]);

    releaseSibling?.();
    const caught = await settled;
    expect(siblingSettled).toBe(true);
    expect(caught).toBe(boom);
    // Items 2 and 3 were never started after item 0 failed.
    expect(started).toEqual([0, 1]);
  });
});

describe('consumer-lane verifyFixtureTypechecks and verifyContainedFilesFixture', () => {
  test('fails a non-isolated fixture when --skipLibCheck false crashes with SIGKILL or maxBuffer overflow', async () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };

    try {
      for (const crash of [
        formatTscFailure({ code: null, signal: 'SIGKILL', stdout: '' }, '/tmp/node'),
        formatTscFailure(
          {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            signal: null,
            stdout:
              "node_modules/stitchkit/dist/a.d.ts: error TS2307: Cannot find module 'socket.io'",
          },
          '/tmp/node',
        ),
      ]) {
        const result = await verifyFixtureTypechecks(
          {
            asyncStep: (_label, fn) => fn(),
            runTsc: async (_cwd, extraArgs) => (extraArgs.length === 0 ? '' : crash),
          },
          'node',
          '/tmp/node',
        );
        expect(result).toEqual({ failed: true, unresolved: [] });
      }

      // Positive control: a clean diagnostic unresolved optional peer still passes and reports it.
      const normal = await verifyFixtureTypechecks(
        {
          asyncStep: (_label, fn) => fn(),
          runTsc: async (_cwd, extraArgs) =>
            extraArgs.length === 0
              ? ''
              : "node_modules/stitchkit/dist/realtime.d.ts(1,1): error TS2307: Cannot find module 'socket.io'.\n",
        },
        'node',
        '/tmp/node',
      );
      expect(normal).toEqual({ failed: false, unresolved: ['socket.io'] });
      expect(errors.some((line) => line.includes('killed by SIGKILL'))).toBe(true);
      expect(
        errors.some((line) => line.includes('ERR_CHILD_PROCESS_STDIO_MAXBUFFER')),
      ).toBe(true);
    } finally {
      console.error = originalError;
    }
  });

  test('verifyContainedFilesFixture awaits the sibling runtime before rejecting on failure', async () => {
    let nodeSettled = false;
    let releaseNode: (() => void) | undefined;
    const nodeGate = new Promise<void>((resolve) => {
      releaseNode = resolve;
    });
    const boom = new Error('bun contained-files crashed');

    let rejected = false;
    const settled = verifyContainedFilesFixture(
      {
        asyncStep: (_label, fn) => fn(),
        runCommand: async (runtime) => {
          if (runtime === 'bun') {
            await new Promise((resolve) => setTimeout(resolve, 10));
            throw boom;
          }
          await nodeGate;
          nodeSettled = true;
          return 'packed contained files: ok';
        },
      },
      '/tmp/node',
    ).catch((error) => {
      rejected = true;
      return error;
    });

    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(rejected).toBe(false);

    releaseNode?.();
    const caught = await settled;
    expect(nodeSettled).toBe(true);
    expect(caught).toBe(boom);
  });
});

describe('consumer-lane resolveConsumerLaneConcurrency', () => {
  test('scales concurrency by floor(cpus / 2) clamped to [1, 4] for 3-4 vCPU CI and 8+ vCPU hosts', () => {
    expect(resolveConsumerLaneConcurrency(1)).toBe(1);
    expect(resolveConsumerLaneConcurrency(2)).toBe(1);
    expect(resolveConsumerLaneConcurrency(3)).toBe(1);
    expect(resolveConsumerLaneConcurrency(4)).toBe(2);
    expect(resolveConsumerLaneConcurrency(5)).toBe(2);
    expect(resolveConsumerLaneConcurrency(6)).toBe(3);
    expect(resolveConsumerLaneConcurrency(8)).toBe(4);
    expect(resolveConsumerLaneConcurrency(12)).toBe(4);
    expect(resolveConsumerLaneConcurrency(18)).toBe(4);
    expect(resolveConsumerLaneConcurrency(Number.NaN)).toBe(1);
    expect(resolveConsumerLaneConcurrency(4, '   ')).toBe(2);
  });

  test('honors valid explicit STITCHKIT_CONSUMER_LANE_CONCURRENCY overrides and rejects invalid values', () => {
    expect(resolveConsumerLaneConcurrency(4, '1')).toBe(1);
    expect(resolveConsumerLaneConcurrency(4, ' 3 ')).toBe(3);
    for (const invalid of ['0', '-2', '1.5', 'abc', 'NaN', 'Infinity']) {
      expect(() => resolveConsumerLaneConcurrency(4, invalid)).toThrow(RangeError);
    }
  });
});

describe('consumer-lane packCoreTarball', () => {
  test('a package that is not built is refused, and packed once it is', () => {
    const root = mkdtempSync(join(tmpdir(), 'sk-pack-unbuilt-'));
    try {
      const manifest = { name: 'unbuilt', version: '1.0.0', files: ['dist'] };
      writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
      const destination = join(root, 'out');
      mkdirSync(destination);
      const pack = () =>
        packCoreTarball({ pkgRoot: root, destination, buildIfMissing: false });
      expect(pack).toThrow('is not built');
      mkdirSync(join(root, 'dist'));
      writeFileSync(join(root, 'dist/index.js'), 'export {};\n');
      expect(existsSync(pack().tarball)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
