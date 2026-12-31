import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ExclusiveLockError } from '../src/entrypoints/files';
import {
  createDefaultSystemdHostAdapter,
  createProductPause,
  createSystemdService,
  ProductPauseError,
  type ProductPausePart,
  type SystemdHostAdapter,
  type SystemdServiceOptions,
  servicePart,
} from '../src/entrypoints/service-host';
import {
  createMacosService,
  MacosAppError,
  macosAppPart,
} from '../src/entrypoints/service-host/macos';
import { probeWorkBoundary } from '../src/entrypoints/service-host/work';
import { createTestMac } from '../src/entrypoints/testing/macos';
import { createTestSystemd } from '../src/entrypoints/testing/systemd';
import { instanceOf } from './support/narrow';
import { trackTestService } from './support/test-services';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Test systemd host with one switchable service build. */
function systemdComputer() {
  const home = tempDir('sk-pause-systemd-');
  const path = join(home, 'bin', 'demo');
  const built = join(home, 'built');
  mkdirSync(dirname(path), { recursive: true });
  const systemd = createTestSystemd();
  const silent = new Set<string>();
  const service = createSystemdService({
    name: 'demo',
    scope: 'user',
    homeDirectory: home,
    adapter: systemd.adapter,
    program: {
      path,
      args: ['serve'],
      async install() {
        const next = readFileSync(built, 'utf8');
        if (existsSync(path) && readFileSync(path, 'utf8') === next) {
          return { state: 'current' };
        }
        copyFileSync(built, `${path}.next`);
        renameSync(`${path}.next`, path);
        return { state: 'updated' };
      },
    },
    unit: { description: 'Demo service' },
    readyTimeoutMs: 250,
    async ready() {
      const { program = '', pid = null } = systemd.unit ?? {};
      if (pid === null || silent.has(readFileSync(program, 'utf8'))) {
        throw new Error('service not answering');
      }
      return 'current';
    },
  });
  const build = (word: string) => writeFileSync(built, word);
  build('one');
  return { home, path, systemd, silent, service, build };
}

function fakePart(initialActive: boolean): {
  part: ProductPausePart;
  state: { active: boolean; stops: number; starts: number };
} {
  const state = { active: initialActive, stops: 0, starts: 0 };
  return {
    state,
    part: {
      async isActive() {
        return state.active;
      },
      async stop() {
        state.stops += 1;
        state.active = false;
      },
      async start() {
        state.starts += 1;
        state.active = true;
      },
    },
  };
}

describe('createProductPause and servicePart', () => {
  test('service running, app not running: pause stops only service and resume starts only service', async () => {
    const { home, service } = systemdComputer();
    await service.install();
    const app = fakePart(false);
    const file = join(home, 'state', 'paused.json');
    const pause = createProductPause({
      file,
      parts: { service: servicePart(service), app: app.part },
    });

    expect((await service.status()).stopped).toBe(false);
    const paused = await pause.pause();
    expect(paused).toEqual({ stopped: ['service'], recorded: ['service'] });
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await service.status()).running).toBe(false);
    expect((await service.status()).stopped).toBe(true);
    expect(app.state.stops).toBe(0);

    const resumed = await pause.resume();
    expect(resumed).toEqual({ resumed: true, started: ['service'] });
    expect(existsSync(file)).toBe(false);
    expect((await service.status()).running).toBe(true);
    expect((await service.status()).stopped).toBe(false);
    expect(app.state.starts).toBe(0);
    expect(app.state.active).toBe(false);
  });

  test('owner stopped service before update: pause records nothing and resume keeps it stopped', async () => {
    const { home, service } = systemdComputer();
    await service.install();
    await service.stop();
    expect(await service.status()).toMatchObject({
      installed: true,
      running: false,
      stopped: true,
    });

    const file = join(home, 'state', 'paused.json');
    const pause = createProductPause({
      file,
      parts: { service: servicePart(service) },
    });

    expect(await pause.pause()).toEqual({ stopped: [], recorded: [] });
    expect(existsSync(file)).toBe(false);
    expect(await pause.resume()).toEqual({ resumed: false, started: [] });
    expect(await service.status()).toMatchObject({
      installed: true,
      running: false,
      stopped: true,
    });
  });

  test('record is written before stop: failure after write or between two parts still lets resume restore everything', async () => {
    const dir = tempDir('sk-pause-crash-');
    const file = join(dir, 'paused.json');

    // Crash between record write and first stop.
    let serviceRunning = true;
    let appRunning = true;
    let sawRecordBeforeStop = false;
    let failOnStop: 'service' | 'app' | null = 'service';

    const pause = createProductPause({
      file,
      parts: {
        service: {
          isActive: async () => serviceRunning,
          stop: async () => {
            sawRecordBeforeStop = existsSync(file);
            if (failOnStop === 'service') throw new Error('killed before service stop');
            serviceRunning = false;
          },
          start: async () => {
            serviceRunning = true;
          },
        },
        app: {
          isActive: async () => appRunning,
          stop: async () => {
            if (failOnStop === 'app') throw new Error('killed before app stop');
            appRunning = false;
          },
          start: async () => {
            appRunning = true;
          },
        },
      },
    });

    let err1: unknown;
    try {
      await pause.pause();
    } catch (error) {
      err1 = error;
    }
    expect(sawRecordBeforeStop).toBe(true);
    const stopErr1 = instanceOf(err1, ProductPauseError);
    expect(stopErr1.code).toBe('STOP_FAILED');
    expect(stopErr1.part).toBe('service');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      schemaVersion: 1,
      parts: ['service', 'app'],
    });

    // Crash between first stop (service stopped) and second stop (app failed).
    failOnStop = 'app';
    let err2: unknown;
    try {
      await pause.pause();
    } catch (error) {
      err2 = error;
    }
    const stopErr2 = instanceOf(err2, ProductPauseError);
    expect(stopErr2.code).toBe('STOP_FAILED');
    expect(stopErr2.part).toBe('app');
    expect(serviceRunning).toBe(false);
    expect(appRunning).toBe(true);

    // Resume brings both back and clears the record.
    const resumed = await pause.resume();
    expect(resumed).toEqual({ resumed: true, started: ['service', 'app'] });
    expect(serviceRunning).toBe(true);
    expect(appRunning).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  test('calling pause again keeps existing record and merges any newly active part', async () => {
    const dir = tempDir('sk-pause-repeat-');
    const file = join(dir, 'paused.json');
    const svc = fakePart(true);
    const app = fakePart(false);
    const pause = createProductPause({
      file,
      parts: { service: svc.part, app: app.part },
    });

    expect(await pause.pause()).toEqual({ stopped: ['service'], recorded: ['service'] });
    // Second pause when everything is already stopped keeps ['service'].
    expect(await pause.pause()).toEqual({ stopped: [], recorded: ['service'] });
    expect(JSON.parse(readFileSync(file, 'utf8')).parts).toEqual(['service']);

    // App started in the meantime: third pause adds 'app' without dropping 'service'.
    app.state.active = true;
    expect(await pause.pause()).toEqual({
      stopped: ['app'],
      recorded: ['service', 'app'],
    });
    expect(JSON.parse(readFileSync(file, 'utf8')).parts).toEqual(['service', 'app']);

    expect(await pause.resume()).toEqual({
      resumed: true,
      started: ['service', 'app'],
    });
    expect(svc.state.active).toBe(true);
    expect(app.state.active).toBe(true);
  });

  test('resume starts the standing version and keeps record on disk when it fails to answer', async () => {
    const { home, path, service, silent } = systemdComputer();
    await service.install();
    const file = join(home, 'state', 'paused.json');
    const pause = createProductPause({
      file,
      parts: { service: servicePart(service) },
    });

    await pause.pause();
    expect((await service.status()).running).toBe(false);

    // Replace standing program on disk with a silent build (simulating previous/broken version).
    silent.add('broken');
    writeFileSync(path, 'broken');

    let caught: unknown;
    try {
      await pause.resume();
    } catch (error) {
      caught = error;
    }
    const startErr = instanceOf(caught, ProductPauseError);
    expect(startErr.code).toBe('START_FAILED');
    expect(startErr.part).toBe('service');
    expect(existsSync(file)).toBe(true);

    // Restore a healthy standing build: retry resume succeeds and removes record.
    writeFileSync(path, 'restored-one');
    const retried = await pause.resume();
    expect(retried).toEqual({ resumed: true, started: ['service'] });
    expect(existsSync(file)).toBe(false);
    expect((await service.status()).running).toBe(true);
  });

  test('corrupt record, unknown part, concurrent lock, and invalid config fail loudly', async () => {
    const dir = tempDir('sk-pause-errors-');
    const file = join(dir, 'paused.json');
    const svc = fakePart(true);

    // Invalid configs.
    expect(() =>
      createProductPause({ file: 'relative/paused.json', parts: { service: svc.part } }),
    ).toThrow(ProductPauseError);
    expect(() =>
      createProductPause({
        file,
        lockPath: 'relative.lock',
        parts: { service: svc.part },
      }),
    ).toThrow(ProductPauseError);

    const pause = createProductPause({ file, parts: { service: svc.part } });

    // Corrupt record file is refused with path.
    writeFileSync(file, '{not-json');
    await expect(pause.resume()).rejects.toThrow(file);
    await expect(pause.pause()).rejects.toThrow(ProductPauseError);

    // Unknown part in record is refused by name.
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, parts: ['service', 'ghost'] }),
    );
    let unknownErr: unknown;
    try {
      await pause.resume();
    } catch (error) {
      unknownErr = error;
    }
    const parsedUnknown = instanceOf(unknownErr, ProductPauseError);
    expect(parsedUnknown.code).toBe('UNKNOWN_PART');
    expect(parsedUnknown.message).toContain('ghost');
    rmSync(file);

    // Concurrent pause/resume do not overlap; lockTimeoutMs: 0 fails immediately while held.
    let releaseFirst!: () => void;
    let firstPausePromise!: Promise<unknown>;
    const firstEntered = new Promise<void>((resolve) => {
      const held = createProductPause({
        file,
        lockPath: join(dir, 'custom.lock'),
        lockTimeoutMs: 0,
        parts: {
          service: {
            isActive: async () => {
              resolve();
              await new Promise<void>((done) => {
                releaseFirst = done;
              });
              return true;
            },
            stop: async () => undefined,
            start: async () => undefined,
          },
        },
      });
      firstPausePromise = held.pause();
    });
    await firstEntered;

    const contender = createProductPause({
      file,
      lockPath: join(dir, 'custom.lock'),
      lockTimeoutMs: 0,
      parts: { service: svc.part },
    });
    await expect(contender.resume()).rejects.toThrow(ExclusiveLockError);
    releaseFirst();
    await firstPausePromise;
  });

  test('createMacosService status.stopped and macosAppPart work with createProductPause', async () => {
    const mac = createTestMac();
    const home = tempDir('sk-pause-mac-');
    const programPath = join(home, 'bin', 'mac-demo');
    mkdirSync(dirname(programPath), { recursive: true });
    writeFileSync(programPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const macService = createMacosService({
      label: 'com.example.mac-demo',
      program: { path: programPath, args: ['serve'] },
      logPath: join(home, 'logs', 'mac-demo.log'),
      homeDirectory: home,
      adapter: mac.launchd,
      runner: mac.runner,
      readyTimeoutMs: 250,
      ready: async () => 'current',
    });

    await macService.install();
    expect(await macService.status()).toMatchObject({
      installed: true,
      running: true,
      stopped: false,
    });

    const file = join(home, 'state', 'paused.json');
    const pause = createProductPause({
      file,
      parts: { service: servicePart(macService) },
    });

    expect(await pause.pause()).toEqual({ stopped: ['service'], recorded: ['service'] });
    expect(await macService.status()).toMatchObject({
      installed: true,
      running: false,
      stopped: true,
    });

    expect(await pause.resume()).toEqual({ resumed: true, started: ['service'] });
    expect(await macService.status()).toMatchObject({
      installed: true,
      running: true,
      stopped: false,
    });

    // Owner-stopped macOS service stays stopped across pause + resume.
    await macService.stop();
    expect(await macService.status()).toMatchObject({
      installed: true,
      running: false,
      stopped: true,
    });
    expect(await pause.pause()).toEqual({ stopped: [], recorded: [] });
    expect(await pause.resume()).toEqual({ resumed: false, started: [] });
    expect((await macService.status()).stopped).toBe(true);

    // macosAppPart: inspects running pids, quits via shared quit path, restarts quietly via startMacosAppQuietly.
    const appDir = tempDir('sk-pause-macapp-');
    const bundlePath = join(appDir, 'Demo.app');
    mkdirSync(join(bundlePath, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(bundlePath, 'Contents', 'Info.plist'), 'plist');
    let runningPids: number[] = [];
    const openedArgs: string[][] = [];
    let openFails = false;
    const runner = {
      async runCommand(executable: string, args: readonly string[]) {
        if (executable.endsWith('plutil')) {
          if (args.includes('CFBundleIdentifier')) {
            return { exitCode: 0, stdout: 'com.example.demo\n', stderr: '' };
          }
          if (args.includes('CFBundleExecutable')) {
            return { exitCode: 0, stdout: 'Demo\n', stderr: '' };
          }
          if (args.includes('CFBundleShortVersionString')) {
            return { exitCode: 0, stdout: '1.0.0\n', stderr: '' };
          }
        }
        if (executable.endsWith('ps')) {
          const execPath = join(bundlePath, 'Contents', 'MacOS', 'Demo');
          return {
            exitCode: 0,
            stdout: runningPids.map((pid) => `${pid} ${execPath}`).join('\n'),
            stderr: '',
          };
        }
        if (executable.endsWith('open')) {
          openedArgs.push([...args]);
          if (openFails) return { exitCode: 1, stdout: '', stderr: 'Launch failed' };
          runningPids = [424242];
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };

    const appPart = macosAppPart({
      bundlePath,
      bundleIdentifier: 'com.example.demo',
      quitTimeoutMs: 500,
      quietArgs: ['--menu-only', '--silent'],
      runner,
    });

    expect(await appPart.isActive()).toBe(false);
    await appPart.start();
    expect(openedArgs[0]).toEqual([
      '-g',
      bundlePath,
      '--args',
      '--menu-only',
      '--silent',
    ]);
    expect(await appPart.isActive()).toBe(true);

    // Failed quiet launch throws MacosAppError.
    runningPids = [];
    openFails = true;
    await expect(appPart.start()).rejects.toThrow(MacosAppError);
  });
});

// Real systemd verification on Linux (skipped when no systemd manager is available).
const managers = await Promise.all(
  (['user', 'system'] as const).map(async (manager) => {
    const placement = { kind: 'transient-scope', manager, slice: 'app.slice' } as const;
    return (await probeWorkBoundary(placement)).state === 'available' ? [manager] : [];
  }),
);
const [realScope] = managers.flat();

const realAdapter = createDefaultSystemdHostAdapter();
const systemdAdapter: SystemdHostAdapter = {
  ...realAdapter,
  runCommand: async (executable, args, options) =>
    executable.endsWith('loginctl')
      ? { exitCode: 1, stdout: '', stderr: 'not asked' }
      : realAdapter.runCommand(executable, args, options),
};

describe.skipIf(realScope === undefined)('createProductPause on real systemd', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterAll(async () => {
    await Promise.all(cleanups.map((fn) => fn()));
  });

  test('pauses, keeps record across repeat pause, resumes standing build, and respects owner-stopped service on real systemd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sk-real-pause-'));
    const at = (name: string) => join(root, name);
    const serviceName = `stitchkit-test-${process.pid}-pause`;
    if (realScope) trackTestService(serviceName, realScope);
    writeFileSync(
      at('program'),
      '#!/bin/sh\necho "$WORD $$" > "$1"\nsleep 600 & wait\n',
      { mode: 0o755 },
    );
    const said = () =>
      existsSync(at('said')) ? readFileSync(at('said'), 'utf8').trim() : '';
    const makeService = (word: string, extra: Partial<SystemdServiceOptions> = {}) =>
      createSystemdService({
        name: serviceName,
        scope: realScope,
        adapter: systemdAdapter,
        readyTimeoutMs: 2_000,
        unit: { description: 'StitchKit real pause test', environment: { WORD: word } },
        program: { path: at('program'), args: [at('said')] },
        async ready(_signal, { owns }) {
          const [answer, by] = said().split(' ');
          return answer === word && (await owns(Number(by))) ? 'current' : 'outdated';
        },
        ...extra,
      });

    cleanups.push(async () => {
      await makeService('one').uninstall();
      rmSync(root, { recursive: true, force: true });
    });

    const svc = makeService('one');
    await svc.install();
    expect(await svc.status()).toMatchObject({
      installed: true,
      running: true,
      stopped: false,
    });

    const file = at('paused.json');
    const pause = createProductPause({
      file,
      parts: { service: servicePart(svc) },
    });

    expect(await pause.pause()).toEqual({ stopped: ['service'], recorded: ['service'] });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await svc.status()).toMatchObject({
      installed: true,
      running: false,
      stopped: true,
    });

    // Repeat pause when already stopped preserves the record.
    expect(await pause.pause()).toEqual({ stopped: [], recorded: ['service'] });
    expect(existsSync(file)).toBe(true);

    // Resume brings the real systemd service back and deletes the record.
    expect(await pause.resume()).toEqual({ resumed: true, started: ['service'] });
    expect(existsSync(file)).toBe(false);
    expect(await svc.status()).toMatchObject({
      installed: true,
      running: true,
      stopped: false,
    });

    // Owner stops the service directly: pause records nothing and resume leaves it stopped.
    await svc.stop();
    expect(await svc.status()).toMatchObject({
      installed: true,
      running: false,
      stopped: true,
    });
    expect(await pause.pause()).toEqual({ stopped: [], recorded: [] });
    expect(existsSync(file)).toBe(false);
    expect(await pause.resume()).toEqual({ resumed: false, started: [] });
    expect(await svc.status()).toMatchObject({
      installed: true,
      running: false,
      stopped: true,
    });
  }, 40_000);
});
