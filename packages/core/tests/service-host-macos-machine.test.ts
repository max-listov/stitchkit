/** A service of the machine, under an account of its own: a Mac made of files. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildMacosApp,
  installMacosApp,
  type MacosServiceOptions,
  macosServiceAppPath,
} from '../src/entrypoints/service-host/macos';
import { createServiceOn } from '../src/service-host/macos/service';
import { fakeLaunchd, fakeMac, TEAM } from './support/fake-mac';

const LABEL = 'com.example.vault';
const ACCOUNT = '_vault';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(uid = process.getuid?.()) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-machine-')));
  roots.push(root);
  // The user of this test stands in for root: the files it makes belong to it.
  const rootUid = process.getuid?.() ?? 0;
  const home = join(root, 'var', 'vault');
  const program = join(root, 'usr', 'local', 'bin', 'vault');
  mkdirSync(dirname(program), { recursive: true });
  for (const at of [join(root, 'usr'), join(root, 'usr/local'), dirname(program)])
    chmodSync(at, 0o755);
  writeFileSync(program, 'one');
  chmodSync(program, 0o755);
  const mac = fakeMac();
  const launchd = fakeLaunchd();
  const known = { home };
  const commands: string[][] = [];
  const runner = {
    async runCommand(executable: string, args: readonly string[]) {
      commands.push([executable, ...args]);
      if (executable !== '/usr/bin/id') return mac.runner.runCommand(executable, args);
      const stdout = `${args[1]}:*:350:350::0:0::${known.home}:/usr/bin/false\n`;
      return { stdout, stderr: '', exitCode: 0 };
    },
  };
  const service = (options: Partial<MacosServiceOptions> = {}) =>
    createServiceOn(
      { root, uid, rootUid },
      {
        label: LABEL,
        runAs: ACCOUNT,
        homeDirectory: home,
        program: { path: program, args: ['serve'] },
        logPath: join(home, 'vault.log'),
        ready: async () => 'current',
        adapter: launchd.adapter,
        runner,
        ...options,
      },
    );
  const plistPath = join(root, 'Library', 'LaunchDaemons', `${LABEL}.plist`);
  return {
    root,
    home,
    program,
    launchd,
    mac,
    runner,
    known,
    commands,
    service,
    plistPath,
  };
}

describe('a service of the machine', () => {
  test('starts with the Mac under its account, from a definition only root writes', async () => {
    const { service, plistPath, launchd, program, home } = setup();
    expect(await service().install()).toMatchObject({ action: 'installed', plistPath });
    const plist = readFileSync(plistPath, 'utf8').replace(/\s+/g, '');
    expect(plist).toContain(`<key>UserName</key><string>${ACCOUNT}</string>`);
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    expect(plist).toContain(`<key>HOME</key><string>${home}</string>`);
    expect(statSync(plistPath).mode & 0o777).toBe(0o644);
    expect(launchd.state.job).toMatchObject({ program, path: plistPath });
    expect((await service().status()).running).toBe(true);
    expect(await service().uninstall()).toBe(true);
    expect(existsSync(plistPath)).toBe(false);
  });

  test('is changed by root alone, and read by everybody', async () => {
    const { service, launchd } = setup(-1);
    const refused = { code: 'ROOT_REQUIRED' };
    const { install, restart, stop, uninstall, status } = service();
    for (const call of [install, restart, stop, uninstall])
      await expect(call()).rejects.toMatchObject(refused);
    expect(launchd.state.bootstraps).toBe(0);
    expect(await status()).toMatchObject({ installed: false, running: false });
  });

  test('does not start a program that somebody else can replace', async () => {
    const { service, program, root, launchd } = setup();
    const refusal = (at: string) => `${at} can be changed by somebody else than root`;
    chmodSync(program, 0o775);
    await expect(service().install()).rejects.toThrow(refusal(program));
    chmodSync(program, 0o755);
    chmodSync(dirname(program), 0o777);
    await expect(service().install()).rejects.toThrow(refusal(dirname(program)));
    // Its files are safe there when the directory is one like /tmp.
    chmodSync(dirname(program), 0o1777);
    await service().install();
    expect(launchd.state.bootstraps).toBe(1);
    await service().uninstall();
    // A link is as safe as the place it leads to.
    const open = join(root, 'open');
    mkdirSync(open);
    chmodSync(open, 0o777);
    writeFileSync(join(open, 'vault'), 'two', { mode: 0o755 });
    const link = join(root, 'usr', 'vault');
    symlinkSync(join(open, 'vault'), link);
    await expect(service({ program: { path: link } }).install()).rejects.toThrow(
      refusal(open),
    );
  });

  test('has its app where only root writes, and the installer gives it to root', async () => {
    const { service, root, mac, runner, commands, launchd } = setup();
    const { appPath } = await buildMacosApp({
      outputDirectory: join(root, 'build'),
      name: 'Vault Service',
      bundleIdentifier: LABEL,
      version: '1.0.0',
      program: { kind: 'file', path: join(root, 'usr/local/bin/vault') },
      presence: 'background',
      runner: mac.runner,
    });
    const place = join(root, 'Library/PrivilegedHelperTools/Vault Service.app');
    const install = (bundlePath: string) =>
      installMacosApp({
        source: appPath,
        bundlePath,
        bundleIdentifier: LABEL,
        teamIdentifier: TEAM,
        running: 'leave',
        owner: 'root',
        runner,
        adapter: mac.swap,
      });
    const vault = service({
      bundle: { name: 'Vault', identifier: LABEL, teamIdentifier: TEAM, install },
      program: { executable: 'VaultService' },
    });
    await vault.install();
    expect(launchd.state.job?.program).toBe(join(place, 'Contents/MacOS/VaultService'));
    const given = commands.filter(([command]) => /ch(own|mod)$/.test(command ?? ''));
    expect(given.map((command) => command.slice(0, 3))).toEqual([
      ['/usr/sbin/chown', '-Rh', 'root:wheel'],
      ['/bin/chmod', '-R', 'go-w'],
    ]);
    expect(macosServiceAppPath({ name: 'Vault', machine: true })).toBe(
      '/Library/PrivilegedHelperTools/Vault Service.app',
    );
  });

  test('needs an account with the home it is given, and not root', async () => {
    const { service, known } = setup();
    known.home = '/var/empty';
    await expect(service().install()).rejects.toMatchObject({ code: 'FOREIGN_HOME' });
    const invalid = { code: 'INVALID_CONFIG' };
    expect(() => service({ runAs: 'root' })).toThrow(expect.objectContaining(invalid));
    expect(() => service({ runAs: '-x' })).toThrow(expect.objectContaining(invalid));
    expect(() => service({ homeDirectory: undefined })).toThrow('needs homeDirectory');
  });
});
