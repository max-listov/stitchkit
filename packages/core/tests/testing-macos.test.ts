/** The Mac a product tests its own service on: what it answers, and what it catches. */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectLaunchdJob, renderLaunchdPlist } from '../src/entrypoints/service-host';
import {
  buildMacosApp,
  createMacosService,
  installMacosApp,
  installMacosProgram,
  verifySignedBundle,
} from '../src/entrypoints/service-host/macos';
import { createTestMac, type TestMac } from '../src/entrypoints/testing/macos';
import { parsePlist } from '../src/testing/macos/plist';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-test-mac-')));
  roots.push(root);
  return root;
}

const APP = 'com.example.notes.service';
const PROGRAM = `${APP}.program`;

/** A product as it writes its own test: its app, its program, its service. */
async function product(mac: TestMac) {
  const home = scratch();
  const built = join(home, 'built');
  const release = (content: string) => {
    writeFileSync(built, content, { mode: 0o755 });
    mac.sign(built, { identifier: PROGRAM });
  };
  release('one');
  const { appPath } = await buildMacosApp({
    outputDirectory: join(home, 'build'),
    ...{ name: 'Notes Service', bundleIdentifier: APP, version: '1.0.0' },
    program: {
      ...{ kind: 'launcher', product: 'notes', commands: [['serve']] },
      programIdentifiers: [PROGRAM],
    },
    presence: 'background',
    runner: mac.runner,
  });
  const answers = { ready: () => true };
  const service = createMacosService({
    label: 'com.example.notes',
    bundle: {
      ...{ name: 'Notes', identifier: APP, teamIdentifier: mac.team },
      install: (bundlePath) =>
        installMacosApp({
          ...{ source: appPath, bundlePath, bundleIdentifier: APP, running: 'leave' },
          ...{ teamIdentifier: mac.team, runner: mac.runner, adapter: mac.swap },
        }),
    },
    processes: { product: 'notes', helpers: [] },
    program: {
      args: ['serve'],
      install: (path) =>
        installMacosProgram({
          ...{ source: built, path, identifier: PROGRAM },
          ...{ teamIdentifier: mac.team, runner: mac.runner },
        }),
    },
    logPath: join(home, 'notes.log'),
    ready: async (signal) => {
      if (answers.ready()) return 'current';
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    },
    readyTimeoutMs: 30,
    homeDirectory: home,
    adapter: mac.launchd,
    runner: mac.runner,
  });
  return { home, appPath, release, answers, service };
}

describe('a Mac for tests', () => {
  test('takes a service through its first installation, an update and a removal', async () => {
    const mac = createTestMac();
    const { service, release } = await product(mac);
    expect((await service.install()).action).toBe('installed');
    const first = mac.job?.pid ?? 0;
    expect(mac.job).toMatchObject({ label: 'com.example.notes' });
    expect(mac.job?.args.at(-1)).toBe('serve');
    // The process of the launcher has the signature of the app it stands in.
    expect(mac.processes.get(first)?.signature).toMatchObject({ identifier: APP });

    mac.calls.length = 0;
    expect((await service.install()).action).toBe('unchanged');
    expect(mac.changes).toEqual([]);

    release('two');
    expect((await service.install()).action).toBe('updated');
    expect(mac.starts).toHaveLength(2);
    expect(mac.changes).toEqual(['bootout', 'bootstrap']);
    expect(mac.processes.has(first)).toBe(false);

    await service.uninstall();
    expect([mac.job, mac.processes.size]).toEqual([undefined, 0]);
  });

  test('an update that does not answer leaves the build before it', async () => {
    const mac = createTestMac();
    const { service, release, answers } = await product(mac);
    await service.install();
    const program = mac.job?.args[0] ?? '';
    expect(readFileSync(program, 'utf8')).toBe('one');
    answers.ready = () => readFileSync(program, 'utf8') === 'one';
    release('two');
    await expect(service.install()).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(readFileSync(program, 'utf8')).toBe('one');
    expect(mac.job?.pid).toBeGreaterThan(0);
  });

  test('a program that ends at once is no process any more', async () => {
    const mac = createTestMac();
    const { service } = await product(mac);
    mac.started = (job) => {
      job.pid = null;
    };
    await expect(service.install()).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(mac.processes.size).toBe(0);
  });

  test('sees that a signed app or program was changed', async () => {
    const mac = createTestMac();
    const { appPath, service } = await product(mac);
    const { runner, team } = mac;
    const check = () =>
      verifySignedBundle({
        bundlePath: appPath,
        expectedBundleId: APP,
        expectedTeamId: team,
        runner,
      });
    expect(await check()).toMatchObject({ identifier: APP, teamIdentifier: team });
    writeFileSync(join(appPath, 'Contents', 'MacOS', 'stranger'), 'x');
    await expect(check()).rejects.toThrow('a sealed resource is missing or invalid');
    await expect(service.install()).rejects.toThrow();
    expect(mac.job).toBeUndefined();
  });

  test('finds a process unsigned once its app is another', async () => {
    const mac = createTestMac();
    const { service } = await product(mac);
    await service.install();
    const { pid, program = '' } = mac.job ?? {};
    const check = () =>
      mac.runner.runCommand('/usr/bin/codesign', ['--verify', String(pid)]);
    expect((await check()).exitCode).toBe(0);
    writeFileSync(program, 'another');
    expect((await check()).exitCode).toBe(1);
  });

  test('has the Developer ID it was given', async () => {
    const mac = createTestMac({ team: 'Z9Y8X7W6V5' });
    const { appPath } = await product(mac);
    const signed = await verifySignedBundle({
      ...{ bundlePath: appPath, expectedBundleId: APP, expectedTeamId: 'Z9Y8X7W6V5' },
      runner: mac.runner,
    });
    expect(signed.teamIdentifier).toBe('Z9Y8X7W6V5');
  });

  test('knows several jobs apart, and time costs nothing', async () => {
    const mac = createTestMac();
    const home = scratch();
    for (const label of ['com.example.one', 'com.example.two']) {
      const path = join(home, `${label}.plist`);
      writeFileSync(
        path,
        renderLaunchdPlist({ label, programArguments: ['/bin/sh', label] }),
      );
      await mac.load(path);
    }
    const target = { uid: 501, adapter: mac.launchd };
    const pidOf = async (label: string) =>
      (await inspectLaunchdJob({ label, ...target })).pid;
    expect(await pidOf('com.example.one')).not.toBe(await pidOf('com.example.two'));
    await mac.launchd.runCommand('/bin/launchctl', [
      'bootout',
      'gui/501/com.example.one',
    ]);
    expect([...mac.jobs.keys()]).toEqual(['com.example.two']);
    const before = await pidOf('com.example.two');
    await mac.launchd.runCommand('/bin/launchctl', [
      ...['kickstart', '-k', 'gui/501/com.example.two'],
    ]);
    expect(await pidOf('com.example.two')).toBeGreaterThan(before ?? 0);
    const started = performance.now();
    await mac.launchd.sleep(3_600_000);
    expect(mac.launchd.now()).toBe(3_600_000);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('lets a test answer first, and answers itself where the test does not', async () => {
    const mac = createTestMac();
    mac.answer = (tool, [first]) =>
      tool === 'xcrun' && first === 'notarytool'
        ? { exitCode: 0, stdout: '{"status":"Invalid"}', stderr: '' }
        : undefined;
    const run = (path: string, args: string[]) => mac.runner.runCommand(path, args);
    expect((await run('/usr/bin/xcrun', ['notarytool'])).stdout).toContain('Invalid');
    expect((await run('/usr/bin/security', ['find-identity'])).stdout).toContain(
      mac.team,
    );
    expect(mac.calls).toHaveLength(2);
  });

  test('touches nothing outside the files of the test', async () => {
    const mac = createTestMac();
    const home = scratch();
    mkdirSync(join(home, 'Notes.app'));
    await mac.runner.runCommand('/usr/bin/open', [join(home, 'Notes.app')]);
    expect(existsSync(join(home, 'Notes.app'))).toBe(true);
  });
});

describe('a property list of a test Mac', () => {
  const written = renderLaunchdPlist({
    label: 'com.example.notes',
    programArguments: ['/bin/sh', 'a & b', '<c>', ''],
    environmentVariables: { QUOTE: `"it's"` },
    keepAlive: true,
    exitTimeoutSec: 25,
  });

  test('is read as it was written', () => {
    expect(parsePlist(written)).toMatchObject({
      Label: 'com.example.notes',
      ProgramArguments: ['/bin/sh', 'a & b', '<c>', ''],
      EnvironmentVariables: { QUOTE: `"it's"` },
      KeepAlive: true,
      ExitTimeOut: 25,
    });
    expect(
      parsePlist('<plist><dict><key>a</key><array/><key>b</key><dict/></dict></plist>'),
    ).toEqual({ a: [], b: {} });
  });

  test.each([
    ['', 'ends too early'],
    ['<dict></dict>', 'no property list'],
    ['<plist><dict><string>x</string></dict></plist>', 'without a key'],
    ['<plist><dict><key>a</key></dict></plist>', 'alone'],
    ['<plist><thing>x</thing></plist>', 'unknown <thing>'],
  ])('is refused when it is broken: %s', (text, why) => {
    expect(() => parsePlist(text)).toThrow(why);
  });

  test.skipIf(process.platform !== 'darwin')('says what plutil says', () => {
    const { stdout } = spawnSync(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', '-'],
      { input: written, encoding: 'utf8' },
    );
    expect(parsePlist(written)).toEqual(JSON.parse(stdout));
  });
});
