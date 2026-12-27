/** The names of the processes of a service: links to one program beside its app. */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  type BuildMacosAppOptions,
  createMacosService,
  installMacosApp,
  type MacosServiceOptions,
} from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';
import { ID, LABEL, namedService, removeServices, TEAM } from './support/named-service';

afterEach(removeServices);

describe('the app around a service with names', () => {
  test('holds the launcher alone, under the name of the product', async () => {
    const { build } = await namedService();
    const { executablePath } = await build();
    expect(basename(executablePath)).toBe('home-launcher');
    expect(readdirSync(dirname(executablePath))).toEqual(['home-launcher']);
    const refused: Partial<BuildMacosAppOptions>[] = [
      {
        program: {
          kind: 'launcher',
          product: 'Home',
          commands: [['serve']],
          programIdentifiers: [`${ID}.program`],
        },
      },
      { executableName: 'other' },
    ];
    for (const options of refused)
      await expect(build(options)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  });
});

describe('the processes of a service', () => {
  test('are links to the one program, started by the launcher', async () => {
    const { service, inApp, names, started, programs, plistPath } = await namedService();
    const { action } = await service().install();
    expect(action).toBe('installed');
    expect(names()).toEqual(['home-guard:one', 'home-service:one', 'home-watcher:one']);
    const { ino } = statSync(join(programs, 'home-service'));
    for (const name of readdirSync(programs))
      expect(statSync(join(programs, name)).ino).toBe(ino);
    expect(started()).toEqual([
      inApp('home-launcher'),
      join(programs, 'home-service'),
      'serve',
    ]);
    const plist = readFileSync(plistPath, 'utf8').replace(/>\s+</g, '><');
    expect(plist).toContain(
      `<key>STITCHKIT_SERVICE_PROGRAMS</key><string>${join(programs, 'home')}</string>`,
    );
    // A compiled program looks for packages in the home directory when it starts there.
    expect(plist).toContain('<key>WorkingDirectory</key><string>/</string>');
    expect((await service().install()).action).toBe('unchanged');
  });

  test('follow a new build, and names nobody uses any more go away', async () => {
    const { service, release, names, mac } = await namedService();
    await service().install();
    release('two');
    const next = service({ processes: { product: 'home', helpers: ['camera'] } });
    expect((await next.install()).action).toBe('updated');
    expect(names()).toEqual(['home-camera:two', 'home-guard:two', 'home-service:two']);
    expect(mac.starts.length).toBe(2);
  });

  test('of a program with a place of its own follow it after install and after restart', async () => {
    const all = await namedService();
    const { home, service, names, started, programs, mac } = all;
    const path = join(home, '.local', 'bin', 'home');
    mkdirSync(dirname(path), { recursive: true });
    const replace = (content: string) => {
      writeFileSync(`${path}.new`, content, { mode: 0o755 });
      all.signProgram(`${path}.new`);
      renameSync(`${path}.new`, path);
    };
    replace('one');
    const outside = service({ program: { path, args: ['serve'] } });
    await outside.install();
    expect(started()[1]).toBe(join(programs, 'home-service'));
    expect((await outside.install()).action).toBe('unchanged');
    replace('two');
    expect((await outside.install()).action).toBe('updated');
    expect(names()).toContain('home-service:two');
    expect(await outside.isCurrent()).toBe(true);
    replace('three');
    // The service runs on under the names of the earlier program.
    expect(await outside.isCurrent()).toBe(false);
    await outside.restart();
    expect(await outside.isCurrent()).toBe(true);
    expect(names()).toContain('home-watcher:three');
    expect(mac.starts.length).toBe(3);
  });

  test('of two services in one app have directories of their own', async () => {
    const { home, service, programs, names } = await namedService();
    await service().install();
    const journal = service({
      label: `${LABEL}.journal`,
      processes: { product: 'home', role: 'journal' },
      adapter: createTestMac().launchd,
    });
    await journal.install();
    const other = join(home, '.local', 'libexec', `${LABEL}.journal.programs`);
    expect(readdirSync(other).sort()).toEqual(['home-guard', 'home-journal']);
    await journal.uninstall();
    expect(existsSync(other)).toBe(false);
    expect(names()).toHaveLength(3);
    await service().uninstall({ app: 'remove' });
    expect(existsSync(programs)).toBe(false);
  });

  test('are refused when macOS would cut the name or something else is meant', async () => {
    const { service } = await namedService();
    const named = (processes: MacosServiceOptions['processes']) => () =>
      service({ processes });
    const refused = expect.objectContaining({ code: 'INVALID_CONFIG' });
    expect(named({ product: 'home', helpers: ['a'.repeat(27)] })).toThrow(refused);
    named({ product: 'home', helpers: ['a'.repeat(26)] })();
    expect(named({ product: 'Home' })).toThrow(refused);
    expect(named({ product: 'home', helpers: ['../x'] })).toThrow(refused);
    expect(named({ product: 'home', helpers: ['launcher'] })).toThrow(refused);
    expect(() => service({ environment: { NODE_PATH: '/x' } })).toThrow(refused);
    expect(() =>
      createMacosService({
        label: LABEL,
        processes: { product: 'home' },
        program: { path: '/opt/home' },
        logPath: '/tmp/home.log',
        ready: async () => 'current',
      }),
    ).toThrow(refused);
  });
});

describe('the program of a service', () => {
  test('is never one inside an app, whose rights it would have', async () => {
    const { home, service, build, written, mac } = await namedService();
    expect(() => service({ program: { executable: 'home-service' } })).toThrow(
      'outside the app',
    );
    const { executablePath } = await build({
      outputDirectory: join(home, 'person'),
      program: { kind: 'file', path: written },
      executableName: 'Home',
    });
    const link = join(home, 'home');
    symlinkSync(executablePath, link);
    for (const path of [executablePath, link])
      await expect(
        service({ program: { path, args: ['serve'] } }).install(),
      ).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
        message: expect.stringContaining('inside an app'),
      });
    expect(mac.starts.length).toBe(0);
  });

  test('changes nothing when it is signed as something else or by somebody else', async () => {
    const { service, release, names, mac, programs } = await namedService();
    await service().install();
    release('two', { identifier: ID });
    await expect(service().install()).rejects.toThrow('Identifier mismatch');
    release('two', { team: 'Z9Y8X7W6V5' });
    await expect(service().install()).rejects.toThrow('TeamIdentifier mismatch');
    expect(names()).toEqual(['home-guard:one', 'home-service:one', 'home-watcher:one']);
    expect(statSync(join(programs, 'home-service')).mode & 0o777).toBe(0o755);
    expect(mac.starts.length).toBe(1);
  });

  test('is installed at a place of the service only when it has names', async () => {
    const { service } = await namedService();
    expect(() => service({ processes: undefined })).toThrow('processes');
  });
});

describe('a service that had no names', () => {
  /** The service as an earlier release left it: its program is the main one of the same app. */
  async function before() {
    const all = await namedService();
    const { appPath } = await all.build({
      outputDirectory: join(all.home, 'old'),
      executableName: 'HomeService',
      program: { kind: 'file', path: all.written },
    });
    await installMacosApp({
      source: appPath,
      bundlePath: all.placedAt,
      bundleIdentifier: ID,
      teamIdentifier: TEAM,
      runner: all.mac.runner,
      adapter: all.mac.swap,
    });
    const old = all.inApp('HomeService');
    mkdirSync(dirname(all.plistPath), { recursive: true });
    const text = `<plist><dict><key>Label</key><string>${LABEL}</string><key>ProgramArguments</key><array><string>${old}</string></array></dict></plist>`;
    writeFileSync(all.plistPath, text);
    await all.mac.launchd.runCommand('/bin/launchctl', [
      ...['bootstrap', 'gui/1', all.plistPath],
    ]);
    const libexec = () => readdirSync(dirname(all.placedAt)).sort();
    return { ...all, old, text, libexec };
  }

  test('gets them in the same place', async () => {
    const { service, inApp, mac, libexec, programs, placedAt } = await before();
    expect((await service().status()).movePending).toBe(true);
    const moved = await service().install();
    expect(moved).toMatchObject({ action: 'updated', movePending: false });
    expect(mac.job?.program).toBe(inApp('home-launcher'));
    expect(existsSync(inApp('HomeService'))).toBe(false);
    expect(libexec()).toEqual([basename(placedAt), basename(programs)]);
  });

  test('runs as before when it does not start with them', async () => {
    const all = await before();
    all.answer.ready = false;
    await expect(all.service().install()).rejects.toMatchObject({
      code: 'NOT_READY',
      message: expect.stringContaining('in its place again'),
    });
    expect(all.mac.job?.program).toBe(all.old);
    expect(readFileSync(all.plistPath, 'utf8')).toBe(all.text);
    expect(existsSync(all.old)).toBe(true);
    expect(all.libexec()).toEqual([basename(all.placedAt)]);
  });

  test('stays at the new place when its earlier program was gone already', async () => {
    const all = await before();
    // The installer of the product replaced the app itself, before it called.
    const { appPath } = await all.build({ outputDirectory: join(all.home, 'next') });
    await installMacosApp({
      ...{ source: appPath, bundlePath: all.placedAt, bundleIdentifier: ID },
      ...{ teamIdentifier: TEAM, runner: all.mac.runner, adapter: all.mac.swap },
      running: 'leave',
    });
    expect(existsSync(all.old)).toBe(false);
    all.answer.ready = false;
    await expect(all.service().install()).rejects.toMatchObject({
      code: 'NOT_READY',
      message: expect.stringMatching(/was gone already.*home\.log/),
    });
    expect(all.mac.job?.program).toBe(all.inApp('home-launcher'));
    expect(all.started()[0]).toBe(all.inApp('home-launcher'));
    expect(all.names()).toHaveLength(3);
    all.answer.ready = true;
    const status = await all.service().install();
    expect(status).toMatchObject({ running: true, movePending: false });
  });

  test('keeps its app when the new one cannot be started at all', async () => {
    const all = await before();
    await all.replaceApp({
      program: {
        kind: 'launcher',
        commands: [['serve']],
        programIdentifiers: [`${ID}.program`],
      },
    });
    await expect(all.service().install()).rejects.toMatchObject({
      code: 'NOT_INSTALLED',
    });
    expect(existsSync(all.old)).toBe(true);
    expect(all.mac.starts.length).toBe(1);
    expect(all.libexec()).toEqual([basename(all.placedAt)]);
  });
});
