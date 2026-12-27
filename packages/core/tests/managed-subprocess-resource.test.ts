import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  type ApplicationResourceFailure,
  createActivityProjection,
  createApplication,
  defineManagedResource,
} from '../src/entrypoints/application';
import {
  MANAGED_SUBPROCESS_ACTIVITY_STAGES,
  ManagedSubprocessError,
  type ManagedSubprocessHandle,
  type ManagedSubprocessSnapshot,
  managedSubprocessResource,
  NativeCommandError,
} from '../src/entrypoints/process';
import { runManagedResourceConformance } from '../src/entrypoints/testing';
import { shaped } from './support/narrow';
import { reapAfterEachTest, trackPidFile, trackProcess } from './support/process-reaper';
import { processAlive } from './support/process-state';
import { observe, until } from './support/until';

const ownerFixture = fileURLToPath(
  new URL('./fixtures/managed-subprocess-owner.ts', import.meta.url),
);

let root: string;
reapAfterEachTest();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stitchkit-managed-subprocess-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function readPidFile(path: string): Promise<number | undefined> {
  try {
    const value = Number(await readFile(path, 'utf8'));
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function connectUnix(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(socketPath);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.once('end', () => resolve(data));
    socket.once('error', reject);
  });
}

function makeDirectContext(
  applicationId: string,
  signal: AbortSignal,
  deadlineAt?: number,
) {
  return {
    applicationId,
    signal,
    ...(deadlineAt !== undefined && { deadlineAt }),
    admission: {
      acquire: () => null,
      acquireWhenAccepting: () => Promise.reject(new Error('unused')),
    },
    now: () => performance.now(),
    reportHealth: () => undefined,
    use: () => {
      throw new Error('unused');
    },
  };
}

describe('managedSubprocessResource', () => {
  test('eagerly validates options, refuses supervisor-owned command keys, and brands ManagedSubprocessError across chunks', async () => {
    // Supervisor-owned command keys refused eagerly by name.
    for (const key of [
      'ownerLoss',
      'group',
      'descendants',
      'stdio',
      'signal',
      'timeoutMs',
    ] as const) {
      let caught: unknown;
      try {
        managedSubprocessResource({
          id: 'bad-cmd',
          command: {
            executable: process.execPath,
            [key]: key === 'timeoutMs' ? 1000 : 'x',
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught instanceof Error ? caught.message : '').toContain(
        'managedSubprocessResource owns command option',
      );
      expect(caught instanceof Error ? caught.message : '').toContain(key);
    }

    // Missing declared stage on ActivityProjection refused eagerly at construction.
    const wrongProjection = createActivityProjection({
      id: 'wrong-stages',
      stages: ['only-one'] as const,
    });
    expect(() =>
      managedSubprocessResource({
        id: 'missing-stages',
        command: { executable: process.execPath },
        // @ts-expect-error testing runtime refusal of missing default stages
        activity: wrongProjection,
      }),
    ).toThrow('missing declared stage');

    // Object form without required `stages` and unknown top-level config keys are refused eagerly.
    expect(() =>
      managedSubprocessResource({
        id: 'missing-stages-obj',
        command: { executable: process.execPath },
        // @ts-expect-error testing runtime refusal of missing stages property
        activity: { projection: wrongProjection },
      }),
    ).toThrow();
    expect(() =>
      managedSubprocessResource({
        id: 'unknown-top-level',
        command: { executable: process.execPath },
        // @ts-expect-error testing strict top-level option refusal
        unknownTopLevelFlag: true,
      }),
    ).toThrow('Unknown managedSubprocessResource option "unknownTopLevelFlag"');

    // Cross-chunk brand positive + negative control.
    const err = new ManagedSubprocessError('CRASH_LOOP_OPEN', 'boom');
    expect(ManagedSubprocessError.is(err)).toBe(true);
    expect(err instanceof ManagedSubprocessError).toBe(true);
    expect(err.code).toBe('CRASH_LOOP_OPEN');
    const fake = Object.create(ManagedSubprocessError.prototype);
    expect(ManagedSubprocessError.is(fake)).toBe(false);
    expect(fake instanceof ManagedSubprocessError).toBe(false);

    // Double start without close refuses with ALREADY_STARTED; command factory failure throws COMMAND_FAILED.
    const failActivity = createActivityProjection({
      id: 'cmd-fail',
      stages: MANAGED_SUBPROCESS_ACTIVITY_STAGES,
    });
    const badFactory = managedSubprocessResource({
      id: 'cmd-fail',
      command: () => {
        throw new Error('factory boom');
      },
      activity: failActivity,
    });
    const failApp = createApplication({ id: 'cmd-fail-app', resources: [badFactory] });
    await expect(failApp.start()).rejects.toMatchObject({
      name: 'ManagedSubprocessError',
      code: 'COMMAND_FAILED',
    });
    expect(failActivity.getSnapshot().totals).toMatchObject({
      active: 0,
      queued: 0,
      failed: 1,
    });

    // Double-start direct guard.
    const live = managedSubprocessResource({
      id: 'double-start',
      command: {
        executable: process.execPath,
        args: ['-e', 'setInterval(() => {}, 60000)'],
      },
    });
    const controller = new AbortController();
    const ctx = makeDirectContext('double', controller.signal);
    const started = await live.start(ctx);
    await started.ready;
    await expect(live.start(ctx)).rejects.toMatchObject({
      name: 'ManagedSubprocessError',
      code: 'ALREADY_STARTED',
    });
    await live.close?.(ctx);
  });

  test('mounts in createApplication, gates downstream dependsOn and activate() strictly after Unix-socket readiness, and honours envPolicy/cwd/args', async () => {
    const socketPath = join(root, 'sidecar.sock');
    const order: string[] = [];
    const seenStates: string[] = [];
    const prevSecret = process.env.STITCHKIT_TEST_AMBIENT_SECRET;
    process.env.STITCHKIT_TEST_AMBIENT_SECRET = 'do-not-leak';

    const serverScript = `
      const net = require('node:net');
      const sock = process.argv[1];
      const delayMs = Number(process.argv[2]);
      setTimeout(() => {
        const srv = net.createServer((c) => {
          c.end(JSON.stringify({
            cwd: process.cwd(),
            declared: process.env.DECLARED_TOKEN ?? null,
            ambient: process.env.STITCHKIT_TEST_AMBIENT_SECRET ?? null,
          }));
        });
        srv.listen(sock);
      }, delayMs);
    `;

    try {
      const worker = managedSubprocessResource({
        id: 'unix-worker',
        command: {
          executable: process.execPath,
          args: ['-e', serverScript, socketPath, '100'],
          cwd: root,
          env: { DECLARED_TOKEN: 'ok-token' },
          envPolicy: 'declared-only',
        },
        readiness: {
          timeoutMs: 5_000,
          intervalMs: 25,
          probeTimeoutMs: 500,
          probe: async () => {
            const reply = await connectUnix(socketPath);
            return reply.includes('ok-token');
          },
        },
        onStateChange: (snap) => {
          seenStates.push(snap.state);
        },
      });

      let observedHandle: ManagedSubprocessHandle | undefined;
      let observedPayload = '';
      const downstream = defineManagedResource({
        id: 'api-layer',
        dependsOn: [worker],
        async start(context) {
          observedHandle = context.use(worker);
          order.push(`downstream:start:${observedHandle.getSnapshot().state}`);
          observedPayload = await connectUnix(socketPath);
        },
        activate() {
          order.push(`downstream:activate:${observedHandle?.getSnapshot().state}`);
        },
      });

      const app = createApplication({
        id: 'unix-sidecar-app',
        resources: [downstream, worker],
      });

      const snapshot = await app.start();
      expect(snapshot.ready).toBe(true);
      expect(snapshot.health).toBe('healthy');
      expect(order).toEqual(['downstream:start:running', 'downstream:activate:running']);
      expect(seenStates).toContain('starting');
      expect(seenStates).toContain('running');

      const parsed = shaped(
        JSON.parse(observedPayload),
        z.looseObject({
          cwd: z.string(),
          declared: z.string().nullable(),
          ambient: z.string().nullable(),
        }),
      );
      expect(parsed.declared).toBe('ok-token');
      expect(parsed.ambient).toBeNull();
      expect(parsed.cwd.endsWith(root.split('/').at(-1) ?? '')).toBe(true);

      const handleSnap = observedHandle?.getSnapshot();
      expect(handleSnap?.state).toBe('running');
      expect(handleSnap?.pid).toBeGreaterThan(0);
      expect(handleSnap?.readyAt).not.toBeNull();

      const stopResult = await app.shutdown();
      expect(stopResult.outcome).toBe('clean');
      expect(observedHandle?.getSnapshot().state).toBe('stopped');
    } finally {
      if (prevSecret === undefined) delete process.env.STITCHKIT_TEST_AMBIENT_SECRET;
      else process.env.STITCHKIT_TEST_AMBIENT_SECRET = prevSecret;
    }
  });

  test('fails startup cleanly on early exit, missing executable, readiness timeout/probeTimeoutMs, hung command() or shutdown during readiness', async () => {
    // 1. Early exit before readiness -> STARTUP_EXITED
    const earlyFail = managedSubprocessResource({
      id: 'early-exit',
      command: { executable: process.execPath, args: ['-e', 'process.exit(7)'] },
      readiness: {
        timeoutMs: 5_000,
        intervalMs: 25,
        probe: () => false,
      },
    });
    const earlyApp = createApplication({ id: 'early-app', resources: [earlyFail] });
    await expect(earlyApp.start()).rejects.toMatchObject({
      name: 'ManagedSubprocessError',
      code: 'STARTUP_EXITED',
    });

    // 1b. Missing executable deterministically rejects with STARTUP_EXITED wrapping COMMAND_UNAVAILABLE
    const missingBin = managedSubprocessResource({
      id: 'missing-bin',
      command: { executable: '/nonexistent/stitchkit-missing-subprocess-bin' },
    });
    const missingApp = createApplication({
      id: 'missing-bin-app',
      resources: [missingBin],
    });
    let missingErr: unknown;
    try {
      await missingApp.start();
    } catch (error) {
      missingErr = error;
    }
    expect(ManagedSubprocessError.is(missingErr)).toBe(true);
    expect(ManagedSubprocessError.is(missingErr) && missingErr.code).toBe(
      'STARTUP_EXITED',
    );
    expect(
      missingErr instanceof Error &&
        missingErr.cause instanceof NativeCommandError &&
        missingErr.cause.code,
    ).toBe('COMMAND_UNAVAILABLE');

    // 2. Readiness timeout preserves last probe error as cause
    const timeoutWorker = managedSubprocessResource({
      id: 'timeout-worker',
      command: {
        executable: process.execPath,
        args: ['-e', 'setInterval(() => {}, 60000)'],
      },
      readiness: {
        // The process has to start within it too, on a machine that is busy, or no probe runs.
        timeoutMs: 1_500,
        intervalMs: 25,
        probeTimeoutMs: 40,
        probe: () => {
          throw new Error('socket not listening yet');
        },
      },
    });
    const timeoutApp = createApplication({
      id: 'timeout-app',
      resources: [timeoutWorker],
    });
    let timeoutErr: unknown;
    try {
      await timeoutApp.start();
    } catch (error) {
      timeoutErr = error;
    }
    expect(ManagedSubprocessError.is(timeoutErr)).toBe(true);
    expect(ManagedSubprocessError.is(timeoutErr) && timeoutErr.code).toBe(
      'READINESS_TIMEOUT',
    );
    expect(
      timeoutErr instanceof Error &&
        timeoutErr.cause instanceof Error &&
        timeoutErr.cause.message,
    ).toBe('socket not listening yet');

    // 3. probeTimeoutMs cuts a hung first probe within a larger timeoutMs so the second probe succeeds
    let probeCalls = 0;
    let firstProbeAborted = false;
    const probeTimeoutWorker = managedSubprocessResource({
      id: 'probe-timeout-worker',
      command: {
        executable: process.execPath,
        args: ['-e', 'setInterval(() => {}, 60000)'],
      },
      readiness: {
        timeoutMs: 4_000,
        intervalMs: 20,
        probeTimeoutMs: 60,
        probe: ({ signal }) => {
          probeCalls += 1;
          if (probeCalls === 1) {
            signal.addEventListener(
              'abort',
              () => {
                firstProbeAborted = true;
              },
              { once: true },
            );
            return new Promise<boolean>(() => undefined);
          }
          return true;
        },
      },
    });
    const probeTimeoutApp = createApplication({
      id: 'probe-timeout-app',
      resources: [probeTimeoutWorker],
    });
    const probeT0 = performance.now();
    await probeTimeoutApp.start();
    expect(probeCalls).toBeGreaterThanOrEqual(2);
    expect(firstProbeAborted).toBe(true);
    expect(performance.now() - probeT0).toBeLessThan(2_000);
    await probeTimeoutApp.shutdown();

    // 4. Shutdown interrupting a hung readiness probe settles quickly and transitions snapshot to stopped / pid: null
    const hungStates: ManagedSubprocessSnapshot[] = [];
    const hungWorker = managedSubprocessResource({
      id: 'hung-probe',
      command: {
        executable: process.execPath,
        args: ['-e', 'setInterval(() => {}, 60000)'],
      },
      readiness: {
        timeoutMs: 15_000,
        intervalMs: 50,
        probeTimeoutMs: 10_000,
        probe: () => new Promise<boolean>(() => undefined),
      },
      onStateChange: (snap) => {
        hungStates.push(snap);
      },
    });
    const hungApp = createApplication({ id: 'hung-app', resources: [hungWorker] });
    const startPromise = hungApp.start().catch(() => undefined);
    await until(
      () => hungStates.some((s) => s.state === 'starting' && s.pid !== null),
      'hung worker leader started',
      3_000,
    );
    const t0 = performance.now();
    const res = await hungApp.shutdown({ gracePeriodMs: 2_000, forceTimeoutMs: 1_000 });
    await startPromise;
    expect(res.outcome).toBe('clean');
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(hungStates.at(-1)).toMatchObject({ state: 'stopped', pid: null });

    // 5. Shutdown interrupting a hung command() factory aborts cleanly without hanging
    const hungCmdStates: ManagedSubprocessSnapshot[] = [];
    let factorySignalAborted = false;
    const hungCmdWorker = managedSubprocessResource({
      id: 'hung-cmd',
      command: (context) => {
        context.signal.addEventListener(
          'abort',
          () => {
            factorySignalAborted = true;
          },
          { once: true },
        );
        return new Promise(() => undefined);
      },
      onStateChange: (snap) => {
        hungCmdStates.push(snap);
      },
    });
    const hungCmdApp = createApplication({
      id: 'hung-cmd-app',
      resources: [hungCmdWorker],
    });
    const cmdStart = hungCmdApp.start().catch(() => undefined);
    await until(
      () => hungCmdStates.some((s) => s.state === 'starting'),
      'hung command factory entered starting',
      3_000,
    );
    const cmdT0 = performance.now();
    const cmdRes = await hungCmdApp.shutdown({
      gracePeriodMs: 2_000,
      forceTimeoutMs: 1_000,
    });
    await cmdStart;
    expect(cmdRes.outcome).toBe('clean');
    expect(factorySignalAborted).toBe(true);
    expect(performance.now() - cmdT0).toBeLessThan(1_500);
    expect(hungCmdStates.at(-1)).toMatchObject({ state: 'stopped', pid: null });
  });

  test('restarts on crash with exponential backoff, resets after stableAfterMs, opens crash-loop breaker (window & consecutiveFailures), and recovers via application.restart', async () => {
    const countFile = join(root, 'launches.txt');
    const modeFile = join(root, 'mode.txt');
    await writeFile(countFile, '');
    await writeFile(modeFile, 'crash-once');

    const activity = createActivityProjection({
      id: 'worker-activity',
      stages: ['boot', 'live', 'recover'] as const,
    });

    const crashScript = `
      const fs = require('node:fs');
      const [countPath, modePath] = process.argv.slice(1);
      fs.appendFileSync(countPath, '1\\n');
      const mode = fs.readFileSync(modePath, 'utf8').trim();
      const lines = fs.readFileSync(countPath, 'utf8').trim().split('\\n').length;
      if (mode === 'crash-once' && lines === 1) {
        setTimeout(() => process.exit(42), 60);
      } else if (mode === 'always-crash') {
        setTimeout(() => process.exit(3), 40);
      }
      setInterval(() => {}, 60000);
    `;

    const failures: ApplicationResourceFailure[] = [];
    const snapshots: ManagedSubprocessSnapshot[] = [];
    const seenErrors: unknown[] = [];

    const worker = managedSubprocessResource({
      id: 'restarting-worker',
      required: false,
      command: () => ({
        executable: process.execPath,
        args: ['-e', crashScript, countFile, modeFile],
      }),
      backoff: { minDelayMs: 40, maxDelayMs: 160, jitter: 0 },
      crashLoop: { maxRestarts: 2, windowMs: 10_000, stableAfterMs: 120 },
      activity: {
        projection: activity,
        stages: { starting: 'boot', running: 'live', restarting: 'recover' },
      },
      onError: (error) => {
        seenErrors.push(error);
      },
    });

    let handle: ManagedSubprocessHandle | undefined;
    const reader = defineManagedResource({
      id: 'reader',
      dependsOn: [worker],
      required: false,
      start(context) {
        handle = context.use(worker);
        handle.subscribe((s) => {
          snapshots.push(s);
          if (s.restarts === 1 && s.state === 'restarting') {
            throw new Error('observer throw isolated');
          }
        });
      },
    });

    const app = createApplication({
      id: 'backoff-app',
      resources: [worker, reader],
      onResourceFailure: (failure) => {
        failures.push(failure);
      },
    });

    await app.start();

    // First crash -> restarting (degraded) -> running (healthy) -> stableAfterMs resets consecutiveFailures to 0!
    await until(
      () =>
        handle?.getSnapshot().restarts === 1 &&
        handle.getSnapshot().state === 'running' &&
        handle.getSnapshot().consecutiveFailures === 0,
      'worker crash recovery and stability reset',
      5_000,
    );
    expect(handle?.getSnapshot().lastExit?.exitCode).toBe(42);
    expect(
      seenErrors.some(
        (e) => e instanceof Error && e.message === 'observer throw isolated',
      ),
    ).toBe(true);
    expect(snapshots.some((s) => s.state === 'restarting')).toBe(true);
    expect(
      app.getSnapshot().resources.find((r) => r.id === 'restarting-worker')?.health,
    ).toBe('healthy');
    expect(activity.getSnapshot().stages.find((s) => s.id === 'live')?.active).toBe(1);

    // Switch to always-crash and trigger crash loop breaker opening!
    await writeFile(modeFile, 'always-crash');
    const livePid = handle?.getSnapshot().pid;
    if (livePid) process.kill(-livePid, 'SIGKILL');

    await until(
      () =>
        handle?.getSnapshot().breakerOpen === true &&
        handle.getSnapshot().state === 'failed',
      'crash loop breaker opening',
      5_000,
    );
    expect(
      app.getSnapshot().resources.find((r) => r.id === 'restarting-worker'),
    ).toMatchObject({
      state: 'failed',
      health: 'unhealthy',
    });
    expect(
      failures.some(
        (f) =>
          f.phase === 'completion' &&
          ManagedSubprocessError.is(f.error) &&
          f.error.code === 'CRASH_LOOP_OPEN',
      ),
    ).toBe(true);
    expect(activity.getSnapshot().totals).toMatchObject({
      active: 0,
      queued: 0,
      failed: 1,
    });

    // Recover via application.restart({ resourceId }) after fixing the binary!
    await writeFile(modeFile, 'stay-up');
    const restarted = await app.restart({ resourceId: 'restarting-worker' });
    expect(restarted.outcome).toBe('restarted');
    expect(handle?.getSnapshot()).toMatchObject({
      generation: 2,
      state: 'running',
      breakerOpen: false,
      restarts: 0,
    });
    expect(activity.getSnapshot().stages.find((s) => s.id === 'live')?.active).toBe(1);

    await app.shutdown();
    expect(activity.getSnapshot().totals).toMatchObject({
      active: 0,
      queued: 0,
      completed: 1,
    });
  });

  test('consecutiveFailures opens crash-loop breaker even when respawn readiness timeouts outlast windowMs', async () => {
    const markerFile = join(root, 'first-ready');
    const script = `
      const fs = require('node:fs');
      const p = process.argv[1];
      if (!fs.existsSync(p)) {
        fs.writeFileSync(p, '1');
        setTimeout(() => process.exit(9), 40);
      }
      setInterval(() => {}, 60000);
    `;
    const worker = managedSubprocessResource({
      id: 'readiness-loop',
      required: false,
      command: { executable: process.execPath, args: ['-e', script, markerFile] },
      readiness: {
        // Room for the process itself to start on a busy machine.
        timeoutMs: 600,
        intervalMs: 20,
        probeTimeoutMs: 40,
        probe: async ({ attempt }) => attempt === 1 && (await fileExists(markerFile)),
      },
      backoff: { minDelayMs: 10, maxDelayMs: 20, jitter: 0 },
      // windowMs (50ms) is SHORTER than readiness.timeoutMs (600ms): sliding window alone would NEVER trip!
      crashLoop: { maxRestarts: 2, windowMs: 50, stableAfterMs: 5_000 },
    });

    let handle: ManagedSubprocessHandle | undefined;
    const holder = defineManagedResource({
      id: 'holder',
      dependsOn: [worker],
      required: false,
      start(context) {
        handle = context.use(worker);
      },
    });
    const app = createApplication({ id: 'consec-app', resources: [worker, holder] });
    await app.start();
    await until(
      () =>
        handle?.getSnapshot().breakerOpen === true &&
        handle.getSnapshot().state === 'failed',
      'consecutiveFailures breaker opening despite short windowMs',
      20_000,
    );
    expect(handle?.getSnapshot().consecutiveFailures).toBe(3);
    await app.shutdown();
  }, 30_000);

  test('drains >2 MiB concurrently on both stdout and stderr without stalling (with onOutput, without onOutput, and when onOutput throws)', async () => {
    const doneMarker = join(root, 'flood-done');
    const floodScript = `
      const fs = require('node:fs');
      const chunkOut = Buffer.alloc(64 * 1024, 0xfe); // non-UTF8 bytes too
      const chunkErr = Buffer.alloc(64 * 1024, 0xff);
      async function writeAll(stream, chunk, count) {
        for (let i = 0; i < count; i++) {
          if (!stream.write(chunk)) {
            await new Promise((r) => stream.once('drain', r));
          }
        }
      }
      Promise.all([
        writeAll(process.stdout, chunkOut, 40), // 2.5 MiB stdout
        writeAll(process.stderr, chunkErr, 40), // 2.5 MiB stderr
      ]).then(() => {
        fs.writeFileSync(process.argv[1], 'done');
        setInterval(() => {}, 60000);
      });
    `;

    // 1. With onOutput (throwing once to prove error isolation keeps draining)
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let threwOnce = false;
    const errors: unknown[] = [];
    const withSink = managedSubprocessResource({
      id: 'flood-sink',
      command: { executable: process.execPath, args: ['-e', floodScript, doneMarker] },
      readiness: {
        timeoutMs: 10_000,
        intervalMs: 25,
        probe: () => fileExists(doneMarker),
      },
      onOutput: ({ stream, bytes }) => {
        if (stream === 'stdout') stdoutBytes += bytes.byteLength;
        else stderrBytes += bytes.byteLength;
        if (!threwOnce) {
          threwOnce = true;
          throw new Error('sink hiccup');
        }
      },
      onError: (err) => errors.push(err),
    });
    const app1 = createApplication({ id: 'flood-app-1', resources: [withSink] });
    await app1.start();
    await until(
      () => stdoutBytes >= 2_500_000 && stderrBytes >= 2_500_000,
      'full 2.5 MiB stdout and stderr receipt',
      5_000,
    );
    expect(stdoutBytes).toBe(40 * 64 * 1024);
    expect(stderrBytes).toBe(40 * 64 * 1024);
    expect(errors.length).toBe(1);
    await app1.shutdown();

    // 2. Without onOutput (immediate cancel drops >2.5 MiB on both channels in O(1))
    const doneMarker2 = join(root, 'flood-done-2');
    const withoutSink = managedSubprocessResource({
      id: 'flood-drop',
      command: { executable: process.execPath, args: ['-e', floodScript, doneMarker2] },
      readiness: {
        timeoutMs: 10_000,
        intervalMs: 25,
        probe: () => fileExists(doneMarker2),
      },
    });
    const app2 = createApplication({ id: 'flood-app-2', resources: [withoutSink] });
    await app2.start();
    expect(await fileExists(doneMarker2)).toBe(true);
    await app2.shutdown();
  });

  test('keeps sidecar alive during stopAdmission/dependant drain, honours custom stop signal/target, and clamps close(context) to deadlineAt', async () => {
    const socketPath = join(root, 'drain.sock');
    const signalLog = join(root, 'signal.txt');
    const sidecarScript = `
      const fs = require('node:fs');
      const net = require('node:net');
      const [sock, sigPath, ignoreTerm] = process.argv.slice(1);
      process.on('SIGINT', () => {
        fs.writeFileSync(sigPath, 'SIGINT');
        process.exit(0);
      });
      if (ignoreTerm === 'ignore') {
        process.on('SIGTERM', () => {});
      }
      const srv = net.createServer((c) => c.end('alive'));
      srv.listen(sock);
    `;

    // 1. Dependant uses live sidecar during its own drain(); custom SIGINT shuts down cleanly.
    const sidecar = managedSubprocessResource({
      id: 'drain-sidecar',
      command: {
        executable: process.execPath,
        args: ['-e', sidecarScript, socketPath, signalLog, 'no'],
      },
      readiness: {
        timeoutMs: 5_000,
        intervalMs: 20,
        probe: async () => (await connectUnix(socketPath)) === 'alive',
      },
      stop: { target: 'leader', signal: 'SIGINT', graceMs: 2_000 },
      drainTimeoutMs: 1_500,
      cleanupTimeoutMs: 2_000,
    });

    let drainedReply = '';
    const dependant = defineManagedResource({
      id: 'http-front',
      dependsOn: [sidecar],
      start: () => undefined,
      async drain() {
        drainedReply = await connectUnix(socketPath);
      },
    });
    const app = createApplication({ id: 'drain-app', resources: [sidecar, dependant] });
    await app.start();
    const result = await app.shutdown();
    expect(result.outcome).toBe('clean');
    expect(drainedReply).toBe('alive');
    expect(await readFile(signalLog, 'utf8')).toBe('SIGINT');

    // 2. Child ignoring SIGTERM with stop.graceMs = 10_000 is clamped to shutdown gracePeriodMs = 250ms.
    const stubbornSock = join(root, 'stubborn.sock');
    const stubborn = managedSubprocessResource({
      id: 'stubborn-sidecar',
      command: {
        executable: process.execPath,
        args: ['-e', sidecarScript, stubbornSock, join(root, 'unused'), 'ignore'],
      },
      readiness: {
        timeoutMs: 5_000,
        intervalMs: 20,
        probe: async () => (await connectUnix(stubbornSock)) === 'alive',
      },
      stop: { target: 'group', signal: 'SIGTERM', graceMs: 10_000 },
    });
    const app2 = createApplication({ id: 'stubborn-app', resources: [stubborn] });
    await app2.start();
    const t0 = performance.now();
    const res2 = await app2.shutdown({ gracePeriodMs: 250, forceTimeoutMs: 2_000 });
    expect(res2.cleanupComplete).toBe(true);
    expect(performance.now() - t0).toBeLessThan(2_500);
  });

  test('SIGKILL of the parent process terminates the child and grandchild group with zero orphans while leaving unrelated neighbors alive', async () => {
    const targetPidFile = join(root, 'target.pid');
    const grandchildPidFile = join(root, 'grandchild.pid');
    trackPidFile(targetPidFile);
    trackPidFile(grandchildPidFile);

    // Unrelated detached neighbor process (negative control).
    const neighbor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      detached: true,
      stdio: 'ignore',
    });
    trackProcess(neighbor.pid);
    if (neighbor.pid === undefined) throw new Error('neighbor started without pid');

    const owner = spawn(process.execPath, [ownerFixture, root], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    trackProcess(owner.pid);
    if (owner.pid === undefined) throw new Error('owner started without pid');

    let ownerErr = '';
    owner.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      ownerErr += chunk;
    });

    await until(
      async () => {
        if (owner.exitCode !== null) {
          throw new Error(`owner exited early (${owner.exitCode}): ${ownerErr}`);
        }
        return fileExists(join(root, 'owner-ready'));
      },
      'owner application start with managedSubprocessResource',
      10_000,
    );

    const targetPid = await observe(() => readPidFile(targetPidFile), 'target pid');
    const grandchildPid = await observe(
      () => readPidFile(grandchildPidFile),
      'grandchild pid',
    );
    expect(processAlive(targetPid)).toBe(true);
    expect(processAlive(grandchildPid)).toBe(true);
    expect(processAlive(neighbor.pid)).toBe(true);

    // Abruptly SIGKILL the parent application process — no JS cleanup can run!
    const ownerPid = owner.pid;
    process.kill(ownerPid, 'SIGKILL');
    await until(() => !processAlive(ownerPid), 'owner SIGKILL death', 5_000);
    await until(
      () => !processAlive(targetPid) && !processAlive(grandchildPid),
      'ownerLoss guard kills target and grandchild without orphans',
      5_000,
    );
    // Negative control: unrelated neighbor process was NOT touched!
    expect(processAlive(neighbor.pid)).toBe(true);
    process.kill(neighbor.pid, 'SIGKILL');
  });

  test('passes applicable runManagedResourceConformance kernel scenarios', async () => {
    await runManagedResourceConformance({
      scenarios: ['clean-shutdown', 'partial-start-rollback', 'readiness-rejection'],
      watchdogTimeoutMs: 5_000,
      createFixture: ({ controls }) => {
        const resource = managedSubprocessResource({
          id: 'conformance-sidecar',
          command: async () => {
            await controls.startup;
            return {
              executable: process.execPath,
              args: ['-e', 'setInterval(() => {}, 60000)'],
            };
          },
          readiness: {
            timeoutMs: 4_000,
            intervalMs: 25,
            probeTimeoutMs: 3_500,
            probe: async () => {
              await controls.readiness;
              return true;
            },
          },
          stop: { graceMs: 1_000 },
        });
        return { resource, dispose: () => undefined };
      },
    });
  });

  test('forwards dependsOn, supports envPolicy ambient, default ActivityProjection stages, and maxRestarts: 0 immediate breaker', async () => {
    const order: string[] = [];
    const envOut = join(root, 'ambient-env.txt');
    const prevEnv = process.env.STITCHKIT_AMBIENT_PASS_CHECK;
    process.env.STITCHKIT_AMBIENT_PASS_CHECK = 'ambient-visible';
    const defaultActivity = createActivityProjection({
      id: 'default-stages-worker',
      stages: MANAGED_SUBPROCESS_ACTIVITY_STAGES,
    });

    try {
      const upstream = defineManagedResource({
        id: 'config-seed',
        start() {
          order.push('upstream');
          return { value: { envOut } };
        },
      });
      const worker = managedSubprocessResource({
        id: 'ambient-worker',
        dependsOn: [upstream],
        required: false,
        command: (context) => {
          const seed = context.use(upstream);
          order.push('worker');
          return {
            executable: process.execPath,
            args: [
              '-e',
              `const fs = require('node:fs'); fs.writeFileSync(process.argv[1] + '.tmp', process.env.STITCHKIT_AMBIENT_PASS_CHECK ?? ''); fs.renameSync(process.argv[1] + '.tmp', process.argv[1]); setTimeout(() => process.exit(2), 120);`,
              seed.envOut,
            ],
            envPolicy: 'ambient',
          };
        },
        crashLoop: { maxRestarts: 0, windowMs: 10_000, stableAfterMs: 1_000 },
        activity: defaultActivity,
      });

      let handle: ManagedSubprocessHandle | undefined;
      const observer = defineManagedResource({
        id: 'observer',
        dependsOn: [worker],
        required: false,
        start(context) {
          handle = context.use(worker);
        },
      });

      const app = createApplication({
        id: 'ambient-zero-restart',
        resources: [worker, upstream, observer],
      });
      await app.start();
      expect(order).toEqual(['upstream', 'worker']);

      await until(() => fileExists(envOut), 'ambient env written', 3_000);
      expect(await readFile(envOut, 'utf8')).toBe('ambient-visible');

      // maxRestarts: 0 opens breaker immediately on the first unexpected exit without respawning.
      await until(
        () =>
          handle?.getSnapshot().breakerOpen === true &&
          handle.getSnapshot().state === 'failed',
        'zero-restart breaker open',
        3_000,
      );
      expect(handle?.getSnapshot().restarts).toBe(0);
      expect(defaultActivity.getSnapshot().totals).toMatchObject({
        active: 0,
        queued: 0,
        failed: 1,
      });
      await app.shutdown();
    } finally {
      if (prevEnv === undefined) delete process.env.STITCHKIT_AMBIENT_PASS_CHECK;
      else process.env.STITCHKIT_AMBIENT_PASS_CHECK = prevEnv;
    }
  });

  test('enforces exponential backoff growth, treats unexpected exitCode 0 as crash, counts respawn command() errors toward breaker, and preserves lastExit.at on close', async () => {
    let factoryCalls = 0;
    const restartStartAt: number[] = [];
    const respawnFactoryAt: number[] = [];
    const observedExitCodes: Array<number | null> = [];
    const seenErrors: unknown[] = [];

    const worker = managedSubprocessResource({
      id: 'backoff-discrim',
      required: false,
      command: () => {
        factoryCalls += 1;
        if (factoryCalls > 1) respawnFactoryAt.push(performance.now());
        if (factoryCalls === 1) {
          // Unexpected exitCode: 0 while running MUST still trigger restart supervision.
          return {
            executable: process.execPath,
            args: ['-e', 'setTimeout(() => process.exit(0), 25)'],
          };
        }
        if (factoryCalls === 2) {
          return {
            executable: process.execPath,
            args: ['-e', 'setTimeout(() => process.exit(5), 25)'],
          };
        }
        throw new Error('respawn command failed');
      },
      backoff: { minDelayMs: 120, maxDelayMs: 600, jitter: 0 },
      crashLoop: { maxRestarts: 2, windowMs: 10_000, stableAfterMs: 5_000 },
      onStateChange: (snap) => {
        if (snap.state === 'restarting' && snap.pid === null) {
          restartStartAt.push(performance.now());
          observedExitCodes.push(snap.lastExit?.exitCode ?? null);
        }
      },
      onError: (err) => {
        seenErrors.push(err);
      },
    });

    let handle: ManagedSubprocessHandle | undefined;
    const reader = defineManagedResource({
      id: 'backoff-reader',
      dependsOn: [worker],
      required: false,
      start(context) {
        handle = context.use(worker);
      },
    });
    const app = createApplication({
      id: 'backoff-discrim-app',
      resources: [worker, reader],
    });
    await app.start();

    await until(
      () =>
        handle?.getSnapshot().breakerOpen === true &&
        handle.getSnapshot().state === 'failed',
      'exponential backoff and respawn command error breaker',
      5_000,
    );

    expect(observedExitCodes).toEqual([0, 5]);
    expect(restartStartAt.length).toBe(2);
    expect(respawnFactoryAt.length).toBe(2);
    const delay1 = (respawnFactoryAt[0] ?? 0) - (restartStartAt[0] ?? 0);
    const delay2 = (respawnFactoryAt[1] ?? 0) - (restartStartAt[1] ?? 0);
    expect(delay1).toBeGreaterThanOrEqual(95);
    expect(delay2).toBeGreaterThanOrEqual(200);
    expect(delay2).toBeGreaterThan(delay1 + 60);
    expect(
      seenErrors.some(
        (e) => e instanceof Error && e.message === 'respawn command failed',
      ),
    ).toBe(true);

    const beforeShutdown = handle?.getSnapshot();
    expect(beforeShutdown).toMatchObject({
      restarts: 2,
      consecutiveFailures: 3,
      breakerOpen: true,
      pid: null,
    });
    expect(beforeShutdown?.lastExit?.exitCode).toBe(5);
    const exitAtBeforeShutdown = beforeShutdown?.lastExit?.at;
    expect(exitAtBeforeShutdown).toBeTruthy();

    await new Promise((resolve) => setTimeout(resolve, 25));
    await app.shutdown();
    expect(handle?.getSnapshot().lastExit?.at).toBe(exitAtBeforeShutdown);
  });

  test('crashLoop.windowMs opens breaker after stableAfterMs resets consecutiveFailures and expires older crashes outside the window', async () => {
    // Part A: sliding window trips even when stableAfterMs keeps consecutiveFailures at 1.
    const windowTripWorker = managedSubprocessResource({
      id: 'window-trip',
      required: false,
      command: {
        executable: process.execPath,
        args: ['-e', 'setTimeout(() => process.exit(2), 110)'],
      },
      backoff: { minDelayMs: 10, maxDelayMs: 20, jitter: 0 },
      crashLoop: { maxRestarts: 2, windowMs: 2_500, stableAfterMs: 50 },
    });
    let tripHandle: ManagedSubprocessHandle | undefined;
    const tripReader = defineManagedResource({
      id: 'trip-reader',
      dependsOn: [windowTripWorker],
      required: false,
      start(context) {
        tripHandle = context.use(windowTripWorker);
      },
    });
    const tripApp = createApplication({
      id: 'window-trip-app',
      resources: [windowTripWorker, tripReader],
    });
    await tripApp.start();
    await until(
      () =>
        tripHandle?.getSnapshot().breakerOpen === true &&
        tripHandle.getSnapshot().state === 'failed',
      'sliding window breaker trip with consecutiveFailures reset',
      5_000,
    );
    expect(tripHandle?.getSnapshot()).toMatchObject({
      restarts: 2,
      consecutiveFailures: 1,
      breakerOpen: true,
    });
    await tripApp.shutdown();

    // Part B: crashes spaced farther apart than windowMs age out and never trip the breaker.
    const launchFile = join(root, 'expiry-launches.txt');
    await writeFile(launchFile, '');
    const expiryScript = `
      const fs = require('node:fs');
      fs.appendFileSync(process.argv[1], '1\\n');
      const count = fs.readFileSync(process.argv[1], 'utf8').trim().split('\\n').length;
      if (count <= 2) {
        setTimeout(() => process.exit(4), 160);
      }
      setInterval(() => {}, 60000);
    `;
    const expiryWorker = managedSubprocessResource({
      id: 'window-expiry',
      required: false,
      command: { executable: process.execPath, args: ['-e', expiryScript, launchFile] },
      backoff: { minDelayMs: 10, maxDelayMs: 10, jitter: 0 },
      crashLoop: { maxRestarts: 1, windowMs: 100, stableAfterMs: 50 },
    });
    let expiryHandle: ManagedSubprocessHandle | undefined;
    const expiryReader = defineManagedResource({
      id: 'expiry-reader',
      dependsOn: [expiryWorker],
      required: false,
      start(context) {
        expiryHandle = context.use(expiryWorker);
      },
    });
    const expiryApp = createApplication({
      id: 'window-expiry-app',
      resources: [expiryWorker, expiryReader],
    });
    await expiryApp.start();
    await until(
      () =>
        expiryHandle?.getSnapshot().restarts === 2 &&
        expiryHandle.getSnapshot().state === 'running',
      'older crash aged out of windowMs allowing second restart',
      5_000,
    );
    expect(expiryHandle?.getSnapshot().breakerOpen).toBe(false);
    await expiryApp.shutdown();
  });

  test('honours unclamped stop.graceMs, distinguishes stop.target leader vs group, clamps direct close(deadlineAt), supports standalone force(), and shuts down when onOutput hangs', async () => {
    // Case A: unclamped stop.graceMs lets a child delaying 260ms on SIGTERM exit cleanly with code 0.
    const gracefulReady = join(root, 'graceful-ready');
    const gracefulMarker = join(root, 'graceful-exit.txt');
    const gracefulScript = `
      const fs = require('node:fs');
      const [readyPath, markerPath] = process.argv.slice(1);
      process.on('SIGTERM', () => {
        setTimeout(() => {
          fs.writeFileSync(markerPath, 'clean-grace');
          process.exit(0);
        }, 260);
      });
      fs.writeFileSync(readyPath, 'ok');
      setInterval(() => {}, 60000);
    `;
    const gracefulWorker = managedSubprocessResource({
      id: 'grace-worker',
      command: {
        executable: process.execPath,
        args: ['-e', gracefulScript, gracefulReady, gracefulMarker],
      },
      readiness: {
        timeoutMs: 5_000,
        intervalMs: 20,
        probe: () => fileExists(gracefulReady),
      },
      stop: { target: 'leader', signal: 'SIGTERM', graceMs: 1_500 },
    });
    let gracefulHandle: ManagedSubprocessHandle | undefined;
    const gracefulReader = defineManagedResource({
      id: 'grace-reader',
      dependsOn: [gracefulWorker],
      start(context) {
        gracefulHandle = context.use(gracefulWorker);
      },
    });
    const gracefulApp = createApplication({
      id: 'grace-app',
      resources: [gracefulWorker, gracefulReader],
    });
    await gracefulApp.start();
    const gracefulStop = await gracefulApp.shutdown();
    expect(gracefulStop.outcome).toBe('clean');
    expect(await readFile(gracefulMarker, 'utf8')).toBe('clean-grace');
    expect(gracefulHandle?.getSnapshot().lastExit?.exitCode).toBe(0);

    // Case B: stop.target 'leader' vs 'group' discrimination on a same-group child+grandchild.
    const runTargetProbe = async (target: 'leader' | 'group'): Promise<string> => {
      const tag = `target-${target}`;
      const readyFile = join(root, `${tag}-ready`);
      const grandchildPidFile = join(root, `${tag}-gc.pid`);
      const grandchildTermFile = join(root, `${tag}-gc-term`);
      const verdictFile = join(root, `${tag}-verdict`);
      trackPidFile(grandchildPidFile);
      const script = `
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        const [readyPath, gcPidPath, gcTermPath, verdictPath] = process.argv.slice(1);
        process.on('SIGTERM', () => {
          setTimeout(() => {
            fs.writeFileSync(verdictPath, fs.existsSync(gcTermPath) ? 'gc-signalled' : 'leader-only');
            process.exit(0);
          }, 150);
        });
        const gc = spawn(process.execPath, ['-e',
          "const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(process.argv[1], 'gc-sigterm'); process.exit(0); }); fs.writeFileSync(process.argv[2], 'ok'); setInterval(() => {}, 60000);",
          gcTermPath,
          readyPath
        ], { detached: false, stdio: 'ignore' });
        fs.writeFileSync(gcPidPath, String(gc.pid));
        setInterval(() => {}, 60000);
      `;
      const worker = managedSubprocessResource({
        id: tag,
        command: {
          executable: process.execPath,
          args: [
            '-e',
            script,
            readyFile,
            grandchildPidFile,
            grandchildTermFile,
            verdictFile,
          ],
        },
        readiness: {
          timeoutMs: 5_000,
          intervalMs: 20,
          probe: () => fileExists(readyFile),
        },
        stop: { target, signal: 'SIGTERM', graceMs: 1_500 },
      });
      const app = createApplication({ id: `${tag}-app`, resources: [worker] });
      await app.start();
      await app.shutdown();
      return readFile(verdictFile, 'utf8');
    };
    expect(await runTargetProbe('leader')).toBe('leader-only');
    expect(await runTargetProbe('group')).toBe('gc-signalled');

    // Case C: direct resource.close(context) clamps stop.graceMs: 10_000 to context.deadlineAt WITHOUT force().
    const clampReady = join(root, 'clamp-ready');
    const clampWorker = managedSubprocessResource({
      id: 'direct-clamp',
      command: {
        executable: process.execPath,
        args: [
          '-e',
          "const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(process.argv[1], 'ok'); setInterval(() => {}, 60000);",
          clampReady,
        ],
      },
      readiness: {
        timeoutMs: 5_000,
        intervalMs: 20,
        probe: () => fileExists(clampReady),
      },
      stop: { target: 'leader', signal: 'SIGTERM', graceMs: 10_000 },
    });
    const clampCtrl = new AbortController();
    const clampCtx = makeDirectContext('direct-clamp', clampCtrl.signal);
    const clampStarted = await clampWorker.start(clampCtx);
    await clampStarted.ready;
    const clampT0 = performance.now();
    await clampWorker.close?.(
      makeDirectContext('direct-clamp', clampCtrl.signal, clampCtx.now() + 200),
    );
    expect(performance.now() - clampT0).toBeLessThan(1_500);
    expect(clampStarted.value.getSnapshot()).toMatchObject({
      state: 'stopped',
      pid: null,
    });

    // Case D: standalone resource.force(context) immediately SIGKILLs and settles ActivityProjection.
    const forceReady = join(root, 'force-ready');
    const forceActivity = createActivityProjection({
      id: 'standalone-force-act',
      stages: MANAGED_SUBPROCESS_ACTIVITY_STAGES,
    });
    const forceWorker = managedSubprocessResource({
      id: 'standalone-force',
      command: {
        executable: process.execPath,
        args: [
          '-e',
          "const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(process.argv[1], 'ok'); setInterval(() => {}, 60000);",
          forceReady,
        ],
      },
      readiness: {
        timeoutMs: 5_000,
        intervalMs: 20,
        probe: () => fileExists(forceReady),
      },
      stop: { target: 'leader', signal: 'SIGTERM', graceMs: 10_000 },
      activity: forceActivity,
    });
    const forceCtrl = new AbortController();
    const forceCtx = makeDirectContext('standalone-force', forceCtrl.signal);
    const forceStarted = await forceWorker.start(forceCtx);
    await forceStarted.ready;
    const forceT0 = performance.now();
    await forceWorker.force?.(forceCtx);
    expect(performance.now() - forceT0).toBeLessThan(1_200);
    expect(forceStarted.value.getSnapshot()).toMatchObject({
      state: 'stopped',
      pid: null,
    });
    expect(forceActivity.getSnapshot().totals).toMatchObject({
      active: 0,
      queued: 0,
      completed: 1,
    });

    // Case E: hung onOutput observer never stalls shutdown.
    let sawOutput = false;
    const hungOutputWorker = managedSubprocessResource({
      id: 'hung-output',
      command: {
        executable: process.execPath,
        args: ['-e', "process.stdout.write('hello\\n'); setInterval(() => {}, 60000);"],
      },
      onOutput: () => {
        sawOutput = true;
        return new Promise(() => undefined);
      },
    });
    const hungOutApp = createApplication({
      id: 'hung-out-app',
      resources: [hungOutputWorker],
    });
    await hungOutApp.start();
    await until(() => sawOutput, 'hung onOutput received chunk', 3_000);
    const hungOutT0 = performance.now();
    const hungOutRes = await hungOutApp.shutdown({
      gracePeriodMs: 1_500,
      forceTimeoutMs: 1_000,
    });
    expect(hungOutRes.outcome).toBe('clean');
    expect(performance.now() - hungOutT0).toBeLessThan(1_500);
  });

  test('bounds held pipes with drainTimeoutMs preserving onLeaderSettled exitCode and propagates COMMAND_CLEANUP past cleanupTimeoutMs', async () => {
    // Case A: detached setsid grandchild holds stdout open after leader exits 17 -> drainTimeoutMs bounds wait and preserves exitCode 17.
    const drainHolderPidFile = join(root, 'drain-holder.pid');
    const drainReadyFile = join(root, 'drain-ready');
    trackPidFile(drainHolderPidFile);
    const drainScript = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const [pidPath, readyPath] = process.argv.slice(1);
      const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
        detached: true,
        stdio: ['ignore', 1, 'ignore'],
      });
      holder.unref();
      fs.writeFileSync(pidPath, String(holder.pid));
      fs.writeFileSync(readyPath, 'ok');
      setTimeout(() => process.exit(17), 60);
    `;
    const drainWorker = managedSubprocessResource({
      id: 'drain-bound-worker',
      required: false,
      command: {
        executable: process.execPath,
        args: ['-e', drainScript, drainHolderPidFile, drainReadyFile],
      },
      readiness: {
        timeoutMs: 5_000,
        intervalMs: 20,
        probe: () => fileExists(drainReadyFile),
      },
      drainTimeoutMs: 120,
      crashLoop: { maxRestarts: 0, windowMs: 10_000, stableAfterMs: 1_000 },
    });
    let drainHandle: ManagedSubprocessHandle | undefined;
    const drainReader = defineManagedResource({
      id: 'drain-reader',
      dependsOn: [drainWorker],
      required: false,
      start(context) {
        drainHandle = context.use(drainWorker);
      },
    });
    const drainApp = createApplication({
      id: 'drain-bound-app',
      resources: [drainWorker, drainReader],
    });
    try {
      await drainApp.start();
      const drainT0 = performance.now();
      await until(
        () =>
          drainHandle?.getSnapshot().breakerOpen === true &&
          drainHandle.getSnapshot().state === 'failed',
        'drainTimeoutMs bounded held pipe and opened breaker',
        2_000,
      );
      expect(performance.now() - drainT0).toBeLessThan(1_200);
      expect(drainHandle?.getSnapshot().lastExit?.exitCode).toBe(17);
      await drainApp.shutdown();
    } finally {
      const holderPid = await readPidFile(drainHolderPidFile);
      if (holderPid && processAlive(holderPid)) process.kill(holderPid, 'SIGKILL');
    }

    // Case B: live COMMAND_CLEANUP inside createApplication.shutdown() fails both close() and force(), reporting cleanupComplete: false and lifecycle: 'failed'.
    const cleanupHolderPidFile = join(root, 'cleanup-holder.pid');
    const cleanupReadyFile = join(root, 'cleanup-ready');
    const cleanupExitFile = join(root, 'cleanup-exit');
    trackPidFile(cleanupHolderPidFile);
    const cleanupScript = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const [pidPath, readyPath, exitPath] = process.argv.slice(1);
      const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
        detached: true,
        stdio: ['ignore', 1, 'ignore'],
      });
      holder.unref();
      fs.writeFileSync(pidPath, String(holder.pid));
      fs.writeFileSync(readyPath, 'ok');
      setInterval(() => fs.existsSync(exitPath) && process.exit(19), 5);
    `;
    const cleanupActivity = createActivityProjection({
      id: 'cleanup-fail-act',
      stages: MANAGED_SUBPROCESS_ACTIVITY_STAGES,
    });
    const cleanupWorker = managedSubprocessResource({
      id: 'cleanup-bound-worker',
      command: {
        executable: process.execPath,
        args: [
          '-e',
          cleanupScript,
          cleanupHolderPidFile,
          cleanupReadyFile,
          cleanupExitFile,
        ],
      },
      readiness: {
        timeoutMs: 5_000,
        intervalMs: 20,
        probe: () => fileExists(cleanupReadyFile),
      },
      drainTimeoutMs: 120,
      cleanupTimeoutMs: 150,
      activity: cleanupActivity,
    });
    let cleanupHandle: ManagedSubprocessHandle | undefined;
    const cleanupFailures: ApplicationResourceFailure[] = [];
    const slowDep = defineManagedResource({
      id: 'cleanup-slow-dep',
      dependsOn: [cleanupWorker],
      start(context) {
        cleanupHandle = context.use(cleanupWorker);
      },
      async drain() {
        // The leader leaves only now, so shutdown has begun. The two limits of its cleanup (120 and
        // 150 ms) run on this event loop from its exit, so they are over before this wait is.
        const pid = cleanupHandle?.getSnapshot().pid;
        if (!pid) throw new Error('The worker has no process');
        await writeFile(cleanupExitFile, 'now');
        await until(() => !processAlive(pid), 'the exit of the leader');
        await new Promise((resolve) => setTimeout(resolve, 400));
      },
    });
    const cleanupApp = createApplication({
      id: 'cleanup-bound-app',
      resources: [cleanupWorker, slowDep],
      onResourceFailure: (failure) => {
        cleanupFailures.push(failure);
      },
    });
    try {
      await cleanupApp.start();
      const shutdown = await cleanupApp.shutdown();
      expect(shutdown.outcome).toBe('forced');
      expect(shutdown.cleanupComplete).toBe(false);
      expect(
        shutdown.resources.find((r) => r.id === 'cleanup-bound-worker'),
      ).toMatchObject({
        state: 'force-failed',
        failures: ['close', 'force'],
      });
      expect(cleanupApp.getSnapshot().lifecycle).toBe('failed');
      expect(
        cleanupFailures
          .filter(
            (f) =>
              f.resourceId === 'cleanup-bound-worker' &&
              f.error instanceof NativeCommandError &&
              f.error.code === 'COMMAND_CLEANUP',
          )
          .map((f) => f.phase),
      ).toEqual(['close', 'force']);
      expect(cleanupHandle?.getSnapshot()).toMatchObject({ state: 'failed', pid: null });
      expect(cleanupHandle?.getSnapshot().lastExit?.exitCode).toBe(19);
      expect(cleanupActivity.getSnapshot().totals).toMatchObject({
        active: 0,
        queued: 0,
        failed: 1,
      });
    } finally {
      const holderPid = await readPidFile(cleanupHolderPidFile);
      if (holderPid && processAlive(holderPid)) process.kill(holderPid, 'SIGKILL');
    }

    // Case C: cleanupTimeoutMs: 120 deterministically bounds refused stop cleanup (vs default 2_000ms) in an isolated subprocess.
    const processEntry = fileURLToPath(
      new URL('../src/entrypoints/process.ts', import.meta.url),
    );
    const appEntry = fileURLToPath(
      new URL('../src/entrypoints/application.ts', import.meta.url),
    );
    const probeScript = `
      const { createActivityProjection } = await import(${JSON.stringify(appEntry)});
      const { managedSubprocessResource, ManagedSubprocessError, MANAGED_SUBPROCESS_ACTIVITY_STAGES, NativeCommandError } = await import(${JSON.stringify(processEntry)});
      const activity = createActivityProjection({ id: 'iso-cleanup', stages: MANAGED_SUBPROCESS_ACTIVITY_STAGES });
      const worker = managedSubprocessResource({
        id: 'iso-cleanup-worker',
        command: { executable: process.execPath, args: ['-e', 'setInterval(() => {}, 60000)'] },
        stop: { target: 'leader', signal: 'SIGTERM', graceMs: 100 },
        cleanupTimeoutMs: 120,
        activity,
      });
      const ctrl = new AbortController();
      const ctx = {
        applicationId: 'iso',
        signal: ctrl.signal,
        admission: { acquire: () => null, acquireWhenAccepting: () => Promise.reject(new Error('unused')) },
        now: () => performance.now(),
        reportHealth: () => undefined,
        use: () => { throw new Error('unused'); },
      };
      const started = await worker.start(ctx);
      await started.ready;
      const leaderPid = started.value.getSnapshot().pid;
      const origKill = process.kill.bind(process);
      process.kill = (pid, sig) => {
        if (Math.abs(pid) === leaderPid) {
          const e = Object.assign(new Error('EPERM simulated'), { code: 'EPERM' });
          throw e;
        }
        return origKill(pid, sig);
      };
      const t0 = performance.now();
      let code = null;
      let restartCode = null;
      try {
        await worker.close(ctx);
      } catch (err) {
        code = err instanceof NativeCommandError ? err.code : String(err);
      }
      try {
        await worker.start(ctx);
      } catch (err) {
        restartCode = err instanceof ManagedSubprocessError ? err.code : String(err);
      } finally {
        process.kill = origKill;
        try { origKill(-leaderPid, 'SIGKILL'); } catch {}
      }
      const elapsed = Math.round(performance.now() - t0);
      const snap = started.value.getSnapshot();
      console.log(JSON.stringify({ code, restartCode, elapsed, state: snap.state, pid: snap.pid, failed: activity.getSnapshot().totals.failed }));
    `;
    const isolated = spawn(process.execPath, ['-e', probeScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    trackProcess(isolated.pid);
    let isoOut = '';
    let isoErr = '';
    isolated.stdout.setEncoding('utf8').on('data', (c: string) => {
      isoOut += c;
    });
    isolated.stderr.setEncoding('utf8').on('data', (c: string) => {
      isoErr += c;
    });
    const exitCode = await new Promise<number | null>((resolve) => {
      isolated.once('close', (code) => resolve(code));
    });
    expect(exitCode, `isolated cleanupTimeoutMs probe stderr: ${isoErr}`).toBe(0);
    const parsedIso = shaped(
      JSON.parse(isoOut.trim()),
      z.looseObject({
        code: z.string().nullable(),
        restartCode: z.string().nullable(),
        elapsed: z.number(),
        state: z.string(),
        pid: z.number().nullable(),
        failed: z.number(),
      }),
    );
    expect(parsedIso.code).toBe('COMMAND_CLEANUP');
    expect(parsedIso.restartCode).toBe('ALREADY_STARTED');
    expect(parsedIso.elapsed).toBeGreaterThanOrEqual(80);
    expect(parsedIso.elapsed).toBeLessThan(1_000);
    expect(parsedIso.state).toBe('failed');
    expect(parsedIso.pid).toBeNull();
    expect(parsedIso.failed).toBe(1);
  });
});
