/** The app of a service: its own place, the move to it, and one app for several services. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildMacosApp,
  createMacosService,
  installMacosApp,
  type MacosServiceOptions,
  macosServiceAppPath,
} from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';
import { TEAM } from './support/named-service';

const ID = 'com.example.home.service';
const LABEL = 'com.example.home';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A home directory with a signed app of the service that is not installed yet. */
async function setup(mac = createTestMac()) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'sk-move-')));
  roots.push(home);
  const signature = { identifier: ID, team: TEAM, runtime: true };
  const written = join(home, 'service');
  writeFileSync(written, 'one');
  const build = (identifier = ID, name = 'Home Service', from = mac) =>
    buildMacosApp({
      outputDirectory: join(home, 'build', identifier),
      name,
      executableName: 'home-service',
      bundleIdentifier: identifier,
      version: '1.0.0',
      program: { kind: 'file', path: written },
      presence: 'background',
      runner: from.runner,
    });
  const { appPath } = await build();
  const placedAt = macosServiceAppPath({ name: 'Home', homeDirectory: home });
  const answer: { ready: 'current' | 'never' } = { ready: 'current' };
  const service = (options: Partial<MacosServiceOptions> = {}) =>
    createMacosService({
      label: LABEL,
      bundle: {
        name: 'Home',
        identifier: ID,
        teamIdentifier: TEAM,
        install: (bundlePath) =>
          installMacosApp({
            source: appPath,
            bundlePath,
            bundleIdentifier: ID,
            teamIdentifier: TEAM,
            running: 'leave',
            runner: mac.runner,
            adapter: mac.swap,
          }),
      },
      program: { executable: 'home-service', args: ['serve'] },
      logPath: join(home, 'home.log'),
      ready: () =>
        answer.ready === 'current'
          ? Promise.resolve('current')
          : mac.job?.program.startsWith(placedAt)
            ? new Promise(() => undefined)
            : Promise.resolve('outdated'),
      readyTimeoutMs: 30,
      homeDirectory: home,
      adapter: mac.launchd,
      runner: mac.runner,
      ...options,
    });
  const plistPath = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);

  /** Leaves a service behind that an earlier release installed. */
  async function installedBefore(program: string, mode = 0o644) {
    mkdirSync(dirname(plistPath), { recursive: true });
    const text = `<plist><dict><key>Label</key><string>${LABEL}</string><key>ProgramArguments</key>\n<array>\n<string>${program}</string><string>--config</string><string>/x</string></array></dict></plist>`;
    writeFileSync(plistPath, text);
    chmodSync(plistPath, mode);
    await mac.load(plistPath);
    return text;
  }
  const program = (app: string) => join(app, 'Contents', 'MacOS', 'home-service');
  return {
    signature,
    ...{ mac, home, written, build, appPath, placedAt, answer, service },
    ...{ plistPath, installedBefore, program },
  };
}

describe('the app of a service', () => {
  test('stands out of the list of apps, and macOS is told about it each time', async () => {
    const { service, placedAt, home, mac, program } = await setup();
    expect(placedAt).toBe(join(home, '.local', 'libexec', 'Home Service.app'));
    const created = service();
    expect((await created.install()).movePending).toBe(false);
    expect(mac.job?.program).toBe(program(placedAt));
    const known = { path: placedAt, installed: true, registered: true, copies: [] };
    expect(await created.app()).toEqual(known);
    mac.registered.clear();
    expect((await created.app()).registered).toBe(false);
    expect((await created.install()).action).toBe('unchanged');
    expect(await created.app()).toEqual(known);
    expect(existsSync(join(home, 'Applications'))).toBe(false);
  });

  test('removing takes it away only when it is asked to', async () => {
    const { service, placedAt } = await setup();
    const created = service();
    await created.install();
    await created.uninstall();
    expect(existsSync(placedAt)).toBe(true);
    await created.install();
    await created.uninstall({ app: 'remove' });
    expect(existsSync(placedAt)).toBe(false);
  });

  test('is shared by two services, updated for both and removed with the last one', async () => {
    const { service, placedAt, mac, program } = await setup();
    const hub = service();
    await hub.install();
    const publisher = service({ label: 'com.example.publisher' });
    await publisher.install();

    expect((await hub.install()).action).toBe('unchanged');

    // The other one brought a new build; this process no longer matches its file.
    const { pid } = await hub.status();
    mac.processes.set(pid ?? 0, { command: program(placedAt) });
    expect((await hub.install()).action).toBe('updated');
    expect(mac.starts.length).toBe(3);

    await publisher.uninstall({ app: 'remove' });
    expect(existsSync(placedAt)).toBe(true);
    expect((await hub.status()).running).toBe(true);
    mac.processes.clear();
    await hub.uninstall({ app: 'remove' });
    expect(existsSync(placedAt)).toBe(false);
  });
});

describe('a service from an earlier place', () => {
  /** The same app where earlier releases put it. */
  async function inApplications(name = 'Home Service.app') {
    const all = await setup();
    const old = join(all.home, 'Applications', name);
    cpSync(all.appPath, old, { recursive: true });
    all.mac.registered.set(old, ID);
    return { ...all, old, text: await all.installedBefore(all.program(old)) };
  }

  test('moves, and its old app is gone', async () => {
    const { service, old, placedAt, program, mac } = await inApplications();
    const created = service();
    expect(await created.status()).toMatchObject({ running: true, movePending: true });
    expect(await created.install()).toMatchObject({
      action: 'updated',
      movePending: false,
    });
    expect(mac.job?.program).toBe(program(placedAt));
    expect(existsSync(old)).toBe(false);
    expect([...mac.registered.keys()]).toEqual([placedAt]);
    expect((await created.install()).action).toBe('unchanged');
  });

  test('stays as it was when the new one does not answer', async () => {
    const all = await inApplications();
    const { service, answer, old, placedAt, mac, plistPath, program, text } = all;
    answer.ready = 'never';
    await expect(service().install()).rejects.toMatchObject({
      code: 'NOT_READY',
      message: expect.stringContaining('The earlier service is in its place again.'),
    });
    expect(readFileSync(plistPath, 'utf8')).toBe(text);
    expect(statSync(plistPath).mode & 0o777).toBe(0o644);
    expect(mac.job?.program).toBe(program(old));
    expect(existsSync(old)).toBe(true);
    expect(existsSync(placedAt)).toBe(false);
    answer.ready = 'current';
    expect((await service().install()).movePending).toBe(false);
  });

  test('stays as it was when launchd only schedules the new one and never starts it', async () => {
    const all = await inApplications();
    const { service, mac, old, placedAt, plistPath, program, text } = all;
    // `state = spawn scheduled`: the job is loaded, and there is no process.
    mac.started = () => {
      if (mac.job?.program === program(placedAt)) mac.job.pid = null;
    };
    await expect(service().install()).rejects.toMatchObject({
      code: 'NOT_READY',
      message: expect.stringContaining('did not start with a live PID'),
    });
    expect(mac.job).toMatchObject({ program: program(old) });
    expect(mac.job?.pid).toBeGreaterThan(0);
    expect(readFileSync(plistPath, 'utf8')).toBe(text);
    expect(existsSync(old)).toBe(true);
    expect(existsSync(placedAt)).toBe(false);
  });

  test('that was stopped is not started by a move that fails', async () => {
    const { service, answer, mac, plistPath, text } = await inApplications();
    mac.jobs.clear();
    answer.ready = 'never';
    await expect(service().install()).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(mac.job).toBeUndefined();
    expect(readFileSync(plistPath, 'utf8')).toBe(text);
  });

  test('is stopped, started and removed where it is', async () => {
    const { service, mac, old, program, plistPath } = await inApplications();
    expect(await service().stop()).toMatchObject({ running: false, movePending: true });
    expect(await service().restart()).toMatchObject({ running: true, movePending: true });
    expect(mac.job?.program).toBe(program(old));
    expect(await service().uninstall({ app: 'remove' })).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(plistPath)).toBe(false);
  });

  test('leaves no app behind when an earlier move was cut off, whatever its name', async () => {
    const { service, installedBefore, program, placedAt, old, home } =
      await inApplications('home.app');
    await service().install();
    const beside = join(home, 'Applications', 'Home Service.app');
    cpSync(placedAt, beside, { recursive: true });
    cpSync(placedAt, old, { recursive: true });
    expect((await service().install()).action).toBe('unchanged');
    expect(existsSync(beside)).toBe(false);
    // Only macOS still knows this name, and it was told to forget it.
    expect(existsSync(old)).toBe(true);
    await installedBefore(program(old));
    await service().install();
    expect(existsSync(old)).toBe(false);
  });

  test('that is the app of the person is named, and the app stays', async () => {
    const { build, home, service, installedBefore, program, mac, placedAt } =
      await setup();
    const interactive = join(home, 'Applications', 'Home.app');
    cpSync((await build('com.example.home.app', 'Home')).appPath, interactive, {
      recursive: true,
    });
    await installedBefore(program(interactive));
    const foreign = { code: 'FOREIGN_OWNER', owner: program(interactive) };
    await expect(service().install()).rejects.toMatchObject(foreign);
    const moved = service({ movedFrom: [program(interactive)] });
    expect((await moved.install()).movePending).toBe(false);
    expect(mac.job?.program).toBe(program(placedAt));
    expect(existsSync(interactive)).toBe(true);
  });

  test('that is an interpreter is taken over when its developer is named', async () => {
    const { home, service, installedBefore, mac, placedAt, program } = await setup();
    const bun = join(home, '.bun', 'bin', 'bun');
    mkdirSync(dirname(bun), { recursive: true });
    writeFileSync(bun, 'bun');
    const team = 'Z9Y8X7W6V5';
    mac.sign(bun, { identifier: 'bun', team });
    await installedBefore(bun);
    const foreign = { code: 'FOREIGN_OWNER', owner: bun };
    const refused = [bun, { path: bun, teamIdentifier: 'A9B8C7D6E5' }];
    for (const from of refused)
      await expect(service({ movedFrom: [from] }).install()).rejects.toMatchObject(
        foreign,
      );
    const moved = service({ movedFrom: [{ path: bun, teamIdentifier: team }] });
    expect(await moved.status()).toMatchObject({ running: true, movePending: true });
    expect((await moved.install()).movePending).toBe(false);
    expect(mac.job?.program).toBe(program(placedAt));
    expect(existsSync(bun)).toBe(true);
  });

  test('of another developer is refused, also when it is named or has the same identifier', async () => {
    const { build, home, service, installedBefore, program, mac } = await setup();
    const theirs = join(home, 'Applications', 'Home Service.app');
    const stranger = createTestMac({ team: 'Z9Y8X7W6V5' });
    cpSync((await build(ID, 'Theirs', stranger)).appPath, theirs, { recursive: true });
    await installedBefore(program(theirs));
    for (const options of [{}, { movedFrom: [program(theirs)] }])
      await expect(service(options).install()).rejects.toMatchObject({
        code: 'FOREIGN_OWNER',
      });
    expect(mac.job?.program).toBe(program(theirs));
    expect(existsSync(theirs)).toBe(true);
  });
});

describe('a launcher for a program outside the app', () => {
  async function launched() {
    const all = await setup();
    const { appPath } = await buildMacosApp({
      outputDirectory: join(all.home, 'build', 'launcher'),
      name: 'Home Service',
      bundleIdentifier: ID,
      version: '1.0.0',
      program: {
        kind: 'launcher',
        commands: [['serve']],
        programIdentifiers: [`${ID}.program`],
        otherTeams: ['Z9Y8X7W6V5'],
      },
      presence: 'background',
      runner: all.mac.runner,
    });
    const program = join(all.home, '.local', 'bin', 'home');
    mkdirSync(dirname(program), { recursive: true });
    writeFileSync(program, 'one', { mode: 0o700 });
    const { mac } = all;
    const signature = { ...all.signature, identifier: `${ID}.program` };
    mac.sign(program, signature);
    const bundle = {
      name: 'Home',
      identifier: ID,
      teamIdentifier: async () => TEAM,
      install: (bundlePath: string) =>
        installMacosApp({
          source: appPath,
          bundlePath,
          bundleIdentifier: ID,
          teamIdentifier: TEAM,
          running: 'leave',
          runner: mac.runner,
          adapter: mac.swap,
        }),
    };
    const options = { bundle, program: { path: program, args: ['serve'] } };
    return { ...all, program, options, signature };
  }

  test('is built once for every Mac and gets the program from launchd', async () => {
    const { service, options, plistPath, placedAt, program, mac } = await launched();
    await service(options).install();
    const launcher = join(placedAt, 'Contents', 'MacOS', 'HomeService');
    expect(readFileSync(plistPath, 'utf8').replace(/\s+/g, '')).toContain(
      `<string>${launcher}</string><string>${program}</string><string>serve</string>`.replace(
        /\s+/g,
        '',
      ),
    );
    const compile = mac.calls.find(([command]) => command?.endsWith('clang')) ?? [];
    expect(compile.join(' ')).toContain('-arch arm64 -arch x86_64');
    expect(compile).toContain('-mmacosx-version-min=14.0');
    const source = readFileSync(launcher, 'utf8');
    expect(source).toContain('{ "Z9Y8X7W6V5", NULL }');
    expect(source).toContain(`k_programs[] = { "${ID}.program", NULL }`);
    expect(source).toContain('POSIX_SPAWN_START_SUSPENDED');
    expect(source).toContain('if (!is_command(&argv[2])) return 77;');
    expect(source).not.toContain(program);
  });

  test('is restarted when its program was replaced, although the app is the same', async () => {
    const { service, options, mac, program, signature } = await launched();
    const created = service(options);
    await created.install();
    const { pid } = await created.status();
    const child = { command: program, parent: pid ?? 0 };
    mac.processes.set(9_900_000, { ...child, signature });
    expect(await created.isCurrent()).toBe(true);
    expect((await created.install()).action).toBe('unchanged');
    mac.processes.set(9_900_000, child);
    expect(await created.isCurrent()).toBe(false);
    expect((await created.install()).action).toBe('updated');
    expect(mac.starts.length).toBe(2);
  });

  test('knows its own processes, for itself and for the question whether it is ready', async () => {
    const { service, options, mac } = await launched();
    const program = 9_900_000;
    const stranger = 9_900_001;
    const asked: boolean[] = [];
    const created = service({
      ...options,
      async ready(_signal, { owns }) {
        const pid = (await created.status()).pid ?? 0;
        mac.processes.set(program, { command: 'home', parent: pid });
        mac.processes.set(stranger, { command: 'home', parent: 1 });
        asked.push(await owns(pid), await owns(program), await owns(stranger));
        return 'current';
      },
    });
    expect(await created.owns(program)).toBe(false);
    expect(await created.isCurrent()).toBe(false);
    const { pid } = await created.install();
    expect(asked).toEqual([true, true, false]);
    expect(await created.owns(pid ?? 0)).toBe(true);
    expect(await created.owns(program)).toBe(true);
    expect(await created.owns(stranger)).toBe(false);
    await created.stop();
    expect(await created.owns(program)).toBe(false);
  });

  test('is not described with variables that run other code', async () => {
    const { service, options } = await launched();
    expect(() => service({ ...options, environment: { BUN_BE_BUN: '1' } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
    // Without the launcher nothing drops it, so nothing is promised.
    service({ environment: { BUN_CONFIG_NO_COLOR: '1' } });
  });

  test('without its program is refused before launchd hears of it', async () => {
    const { service, options, program, mac } = await launched();
    rmSync(program);
    await expect(service(options).install()).rejects.toMatchObject({
      code: 'NOT_INSTALLED',
      message: expect.stringContaining(program),
    });
    expect(mac.starts.length).toBe(0);
  });
});
