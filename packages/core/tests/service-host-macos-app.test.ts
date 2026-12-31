/** Building, installing and running a signed app, on a Mac made of files (`stitchkit/testing/macos`). */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineContract } from '../src/entrypoints/contract';
import { liveFeedStream } from '../src/entrypoints/live';
import { generateSwiftSDK } from '../src/entrypoints/server';
import {
  type BuildMacosAppOptions,
  buildMacosApp,
  buildSwiftProgram,
  createMacosService,
  type InstallMacosAppOptions,
  inspectMacosApp,
  installMacosApp,
  type MacosCommandRunner,
  type MacosServiceOptions,
  macosServiceAppPath,
  readMacosSignature,
  renderBundleInfoPlist,
  uninstallMacosApp,
  verifyPeerApp,
} from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';
import { verifyPeerWith } from '../src/service-host/macos/peer-app';
import { TEAM } from './support/named-service';

const BUNDLE = 'com.example.home';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'sk-app-'));
  roots.push(root);
  return root;
}

function setup(mac = createTestMac()) {
  const root = scratch();
  const source = join(root, 'Main.swift');
  writeFileSync(source, 'print("one")');
  const build = (options: Partial<BuildMacosAppOptions> = {}) =>
    buildMacosApp({
      outputDirectory: join(root, 'build.noindex'),
      name: 'Home',
      bundleIdentifier: BUNDLE,
      version: '1.2.0',
      program: { kind: 'swift', sources: [source], architectures: ['arm64'] },
      presence: 'menu-bar',
      runner: mac.runner,
      ...options,
    });
  const bundlePath = join(root, 'Applications', 'Home.app');
  const install = (from: string, options: Partial<InstallMacosAppOptions> = {}) =>
    installMacosApp({
      source: from,
      bundlePath,
      bundleIdentifier: BUNDLE,
      teamIdentifier: TEAM,
      runner: mac.runner,
      adapter: mac.swap,
      ...options,
    });
  return { mac, root, source, build, install, bundlePath };
}

const plistOf = (app: string) =>
  readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8');

describe('Info.plist', () => {
  test('takes lists and dictionaries, not only single values', () => {
    const plist = renderBundleInfoPlist({
      bundleIdentifier: BUNDLE,
      bundleName: 'Home',
      executableName: 'Home',
      specDigest: '0'.repeat(64),
      extraEntries: {
        NSBonjourServices: ['_hap._tcp', '_matter._tcp'],
        NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      },
    });
    expect(plist.replace(/\s+/g, '')).toContain(
      '<key>NSBonjourServices</key><array><string>_hap._tcp</string><string>_matter._tcp</string></array>',
    );
    expect(plist.replace(/\s+/g, '')).toContain(
      '<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>',
    );
  });
});

describe('buildMacosApp', () => {
  test('compiles sources and generated files into a signed app', async () => {
    const { build, mac, source } = setup();
    const built = await build({
      program: {
        kind: 'swift',
        sources: [source],
        generated: { 'API.swift': 'enum API {}' },
        architectures: ['arm64'],
        flags: ['-warnings-as-errors'],
      },
      infoPlist: { NSBonjourServices: ['_hap._tcp'] },
    });
    expect(built.signature).toMatchObject({ identifier: BUNDLE, teamIdentifier: TEAM });
    expect(built.signature.bundlePath).toBe(built.appPath);
    expect(readFileSync(built.executablePath, 'utf8')).toBe(
      'arm64-apple-macosx14.0:print("one")enum API {}',
    );
    expect(statSync(built.executablePath).mode & 0o111).toBe(0o111);
    const plist = plistOf(built.appPath);
    expect(plist).toContain('<string>1.2.0</string>');
    expect(plist).toContain('_hap._tcp');
    expect(plist).toMatch(/<key>LSUIElement<\/key>\s*<true\/>/);
    expect(plist).toMatch(/<key>LSBackgroundOnly<\/key>\s*<false\/>/);
    const compile = mac.calls.find((call) => call[1] === 'swiftc') ?? [];
    expect(compile).toContain('-O');
    expect(compile).toContain('-warnings-as-errors');
  });

  test('takes what generateSwiftSDK answers as it is', async () => {
    const { build } = setup();
    const contract = defineContract(
      { prefix: 'home' },
      {
        state: {
          method: 'GET',
          path: '/state',
          desc: 'State',
          output: z.object({ on: z.boolean() }),
        },
        watch: {
          method: 'GET',
          path: '/watch',
          desc: 'Watch',
          stream: liveFeedStream({
            state: z.object({ on: z.boolean() }),
            change: z.object({ on: z.boolean() }),
          }),
        },
      },
    );
    const generated = generateSwiftSDK({
      services: { home: { contract } },
      unixSocket: true,
      ownerCheck: true,
    });
    // The names Swift gives to a part of a type.
    expect(Object.keys(generated).some((name) => name.includes('+'))).toBe(true);
    const built = await build({
      program: { kind: 'swift', sources: [], generated, architectures: ['arm64'] },
    });
    const program = readFileSync(built.executablePath, 'utf8');
    for (const text of Object.values(generated)) expect(program).toContain(text);
  });

  test('a program that is no app is compiled from the same sources with flags of its own', async () => {
    const { mac, source, root } = setup();
    const outputPath = join(root, 'tools', 'HomeSnapshots');
    const program = {
      outputPath,
      sources: [source],
      generated: { 'API+Home.swift': 'enum API {}' },
      flags: ['-D', 'CHECKS'],
      configuration: 'debug',
      architectures: ['arm64'],
      minimumSystemVersion: '15.0',
      runner: mac.runner,
    } as const;
    await buildSwiftProgram(program);
    expect(readFileSync(outputPath, 'utf8')).toBe(
      'arm64-apple-macosx15.0:print("one")enum API {}',
    );
    const compile = mac.calls.find((call) => call[1] === 'swiftc') ?? [];
    expect(compile.join(' ')).toContain('-module-name HomeSnapshots -Onone -D CHECKS');
    expect(compile).toContain('-parse-as-library');
    // Such a file is the program itself, and Swift refuses its statements in a library.
    await buildSwiftProgram({
      ...program,
      outputPath: join(root, 'tools', 'HomeScript'),
      sources: [],
      generated: { 'main.swift': 'print("two")' },
    });
    const script = mac.calls.findLast((call) => call[1] === 'swiftc');
    expect(script).not.toContain('-parse-as-library');
    rmSync(join(root, 'tools', 'HomeScript'));
    expect(mac.calls.some((call) => call.includes('--sign'))).toBe(false);
    writeFileSync(source, 'SYNTAX ERROR');
    await expect(buildSwiftProgram(program)).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
    });
    expect(readFileSync(outputPath, 'utf8')).toContain('print("one")');
    expect(readdirSync(join(root, 'tools')).sort()).toEqual([
      '.swift-cache',
      'HomeSnapshots',
    ]);
    for (const wrong of [
      { ...program, outputPath: 'tools/Home' },
      { ...program, outputPath: join(root, 'home-snapshots') },
      { ...program, sources: [], generated: {} },
      { ...program, minimumSystemVersion: 'Sonoma' },
    ])
      await expect(buildSwiftProgram(wrong)).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
      });
  });

  test('two architectures give one universal program, debug compiles without optimising', async () => {
    const { build, mac, source } = setup();
    await build({
      program: {
        kind: 'swift',
        sources: [source],
        architectures: ['arm64', 'x86_64'],
        configuration: 'debug',
      },
      minimumSystemVersion: '15.0',
    });
    const targets = mac.calls.flatMap((call) =>
      call.filter((arg) => arg.includes('apple-macosx')),
    );
    expect(targets).toEqual(['arm64-apple-macosx15.0', 'x86_64-apple-macosx15.0']);
    expect(mac.calls.filter((call) => call[1] === 'lipo')).toHaveLength(1);
    expect(mac.calls.filter((call) => call.includes('-Onone'))).toHaveLength(2);
  });

  test('a program that is already built gets an app of its own, with helpers and resources', async () => {
    const { build, mac, root } = setup();
    const service = join(root, 'home-service');
    const cli = join(root, 'home-cli');
    writeFileSync(service, 'service');
    writeFileSync(cli, 'cli');
    const built = await build({
      name: 'Home Service',
      executableName: 'home-service',
      program: { kind: 'file', path: service },
      helpers: { 'home-cli': { path: cli } },
      // The second is how Apple names a picture of double density.
      resources: { 'cli.txt': cli, 'MenuBar@2x.png': cli },
      presence: 'background',
    });
    expect(
      built.executablePath.endsWith('Home Service.app/Contents/MacOS/home-service'),
    ).toBe(true);
    expect(readFileSync(built.executablePath, 'utf8')).toBe('service');
    for (const name of ['cli.txt', 'MenuBar@2x.png'])
      expect(existsSync(join(built.appPath, 'Contents', 'Resources', name))).toBe(true);
    expect(plistOf(built.appPath)).toMatch(/<key>LSBackgroundOnly<\/key>\s*<true\/>/);
    const signed = mac.calls
      .filter((call) => call.includes('--sign'))
      .map((call) => call.at(-1)?.split('/').at(-1));
    expect(signed).toEqual(['home-cli', 'Home Service.app']);
  });

  test('a command with the name of the app stands in a directory of its own', async () => {
    const { build, mac, root } = setup();
    const cli = join(root, 'cli');
    writeFileSync(cli, 'cli');
    const named = {
      name: 'Example',
      program: { kind: 'file', path: cli },
    } satisfies Partial<BuildMacosAppOptions>;
    const taken = 'helper example has the name of the main program';
    await expect(
      build({ ...named, helpers: { example: { path: cli } } }),
    ).rejects.toThrow(taken);
    const built = await build({
      ...named,
      helpers: { example: { path: cli, directory: 'Helpers' } },
    });
    const helper = join(built.appPath, 'Contents', 'Helpers', 'example');
    expect(readFileSync(helper, 'utf8')).toBe('cli');
    expect(statSync(helper).mode & 0o777).toBe(0o755);
    const signed = mac.calls
      .filter((call) => call.includes('--sign'))
      .map((call) => call.at(-1)?.split('Example.app').at(-1));
    expect(signed).toEqual(['/Contents/Helpers/example', '']);
    // Two of them are one file there as well.
    const twice = { path: cli, directory: 'Helpers' } as const;
    await expect(
      build({ ...named, helpers: { tool: twice, Tool: twice } }),
    ).rejects.toThrow('helper Tool has the name of the helper tool');
  });

  test('an icon is drawn for the app and signed with it', async () => {
    const { build } = setup();
    const sizes: number[] = [];
    const drawing = build({
      icon: {
        kind: 'svg',
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>',
      },
      rasterizeSvg: async (_svg, size) => {
        sizes.push(size);
        throw new Error('this Mac has no pictures');
      },
    });
    await expect(drawing).rejects.toThrow('this Mac has no pictures');
    expect(sizes).toHaveLength(1);
  });

  test('signing takes the identity, the team, the entitlements and the timestamp it is given', async () => {
    const { build, mac, root } = setup();
    const entitlementsPath = join(root, 'app.entitlements');
    writeFileSync(
      entitlementsPath,
      '<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>',
    );
    await build({
      signing: { entitlementsPath, timestamp: false, teamIdentifier: TEAM },
    });
    const sign = mac.calls.find((call) => call.includes('--sign')) ?? [];
    expect(sign).toContain('--timestamp=none');
    expect(sign).toContain('--entitlements');
    await expect(
      build({ signing: { teamIdentifier: 'Z9Y8X7W6V5', timestamp: false } }),
    ).rejects.toThrow();
    const identity = '0'.repeat(40);
    await build({ signing: { identity, timestamp: true } });
    const last = mac.calls.filter((call) => call.includes('--sign')).at(-1) ?? [];
    expect(last).toContain('--timestamp');
    expect(last).toContain(identity);
  });

  test('an app that opens a group of the keychain carries the profile that allows it', async () => {
    const { build, root } = setup();
    const entitlementsPath = join(root, 'app.entitlements');
    const provisioningProfilePath = join(root, 'home.provisionprofile');
    writeFileSync(provisioningProfilePath, 'a profile of Apple');
    const claims = (more = '') =>
      writeFileSync(
        entitlementsPath,
        `<plist version="1.0"><dict><key>keychain-access-groups</key><array><string>${TEAM}.com.example.phones</string></array>${more}</dict></plist>`,
      );
    claims();
    const signing = { entitlementsPath, timestamp: false, teamIdentifier: TEAM };
    await expect(build({ signing })).rejects.toThrow(
      'keychain-access-groups needs signing.provisioningProfilePath',
    );
    const { appPath } = await build({ signing: { ...signing, provisioningProfilePath } });
    expect(
      readFileSync(join(appPath, 'Contents', 'embedded.provisionprofile'), 'utf8'),
    ).toBe('a profile of Apple');
    await expect(
      build({
        signing: { ...signing, provisioningProfilePath: 'home.provisionprofile' },
      }),
    ).rejects.toThrow('must be an absolute path');
    // Each of them lets another program run its code in the app.
    for (const key of [
      'com.apple.security.get-task-allow',
      'com.apple.security.cs.disable-library-validation',
    ]) {
      claims(`<key>${key}</key><true/>`);
      await expect(
        build({ signing: { ...signing, provisioningProfilePath } }),
      ).rejects.toThrow(`does not go together with ${key}`);
    }
    // One that is written down as off opens nothing.
    claims('<key>com.apple.security.get-task-allow</key><false/>');
    await build({ signing: { ...signing, provisioningProfilePath } });
  });

  test('a build that fails leaves the previous app and no rubbish', async () => {
    const { build, source, root } = setup();
    const first = await build();
    writeFileSync(source, 'SYNTAX ERROR');
    await expect(build()).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    expect(readFileSync(first.executablePath, 'utf8')).toContain('print("one")');
    expect(readdirSync(join(root, 'build.noindex'))).toEqual(['Home.app']);
  });

  test('an app has a name in the language of its reader, and a program macOS can name', async () => {
    const { build } = setup();
    for (const name of ['Übersicht', 'カフェ', 'Cafe\u0301 2']) {
      const { appPath, executablePath } = await build({ name });
      expect(appPath).toEndWith(`/${name}.app`);
      expect(executablePath).toEndWith(`/${name}.app/Contents/MacOS/home`);
      expect(readFileSync(join(appPath, 'Contents/Info.plist'), 'utf8')).toContain(
        `<string>${name}</string>`,
      );
    }
    const named = await build({ name: 'カフェ', executableName: 'Cafe' });
    expect(named.executablePath).toEndWith('/Contents/MacOS/Cafe');
    for (const name of [
      '',
      ' カフェ',
      'カフェ ',
      'カ/フ',
      'カ:フ',
      '.カフェ',
      'カ\u202eフ',
    ])
      await expect(build({ name })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  });

  test('a name that leaves the app and a place that is no build place are refused', async () => {
    const { build, source } = setup();
    const refused = { code: 'INVALID_CONFIG' };
    await expect(build({ name: '../Home' })).rejects.toMatchObject(refused);
    for (const name of ['../x', 'a/b', '..', '', 'a\nb'])
      await expect(build({ resources: { [name]: source } })).rejects.toMatchObject(
        refused,
      );
    await expect(build({ helpers: { HOME: { path: source } } })).rejects.toMatchObject(
      refused,
    );
    await expect(build({ outputDirectory: '/Applications' })).rejects.toMatchObject(
      refused,
    );
    await expect(
      build({ program: { kind: 'swift', sources: [] } }),
    ).rejects.toMatchObject(refused);
    for (const name of ['../API+Home.swift', '+Home.swift', 'API+Home.txt']) {
      const program = { kind: 'swift' as const, sources: [], generated: { [name]: '' } };
      await expect(build({ program })).rejects.toMatchObject(refused);
    }
  });
});

describe('installMacosApp', () => {
  test('installs, leaves the same build alone and updates to another', async () => {
    const { build, install, bundlePath, source } = setup();
    const { appPath } = await build();
    expect((await install(appPath)).state).toBe('installed');
    expect((await install(appPath)).state).toBe('current');
    expect((await install(appPath, { force: true })).state).toBe('updated');
    writeFileSync(source, 'print("two")');
    await build();
    expect((await install(appPath)).state).toBe('updated');
    expect(readFileSync(join(bundlePath, 'Contents', 'MacOS', 'Home'), 'utf8')).toContain(
      'two',
    );
  });

  test('takes an archive with one app', async () => {
    const { build, install, root, bundlePath } = setup();
    const { appPath } = await build();
    const archive = join(root, 'Home.zip');
    writeFileSync(archive, '');
    mkdirSync(`${archive}.contents`);
    cpSync(appPath, join(`${archive}.contents`, 'Home.app'), { recursive: true });
    await install(archive);
    expect(existsSync(bundlePath)).toBe(true);
  });

  test('a build of another developer changes nothing', async () => {
    const own = setup();
    const { appPath } = await own.build();
    await own.install(appPath);
    const foreign = setup(createTestMac({ team: 'Z9Y8X7W6V5' }));
    const other = await foreign.build();
    own.mac.processes.set(process.pid, {
      command: join(own.bundlePath, 'Contents/MacOS/Home'),
    });
    await expect(own.install(other.appPath)).rejects.toMatchObject({
      code: 'VERIFICATION_FAILED',
    });
    // The running app was not asked to quit: this process is still here.
    expect((await own.install(appPath)).state).toBe('current');
  });

  test('another product at the same place is refused by every call', async () => {
    const { build, install, bundlePath, mac } = setup();
    const { appPath } = await build({ bundleIdentifier: 'com.example.other' });
    cpSync(appPath, bundlePath, { recursive: true });
    const mine = await build();
    const place = { bundlePath, bundleIdentifier: BUNDLE, runner: mac.runner };
    const foreign = { code: 'FOREIGN_OWNER', owner: 'com.example.other' };
    await expect(install(mine.appPath)).rejects.toMatchObject(foreign);
    await expect(inspectMacosApp(place)).rejects.toMatchObject(foreign);
    await expect(uninstallMacosApp(place)).rejects.toMatchObject(foreign);
    expect(existsSync(bundlePath)).toBe(true);
  });

  test('is taken from the developer who signed this program when nobody names one', async () => {
    const { build, install, mac } = setup();
    const { appPath } = await build();
    const own = { command: '/x/home', signature: { identifier: 'x', runtime: true } };
    const signedBy = (team: string) =>
      mac.processes.set(process.pid, {
        ...own,
        signature: { ...own.signature, team },
      });
    const asOwn = () => install(appPath, { teamIdentifier: undefined });
    await expect(asOwn()).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('no signature of a developer'),
    });
    // What codesign says of a program that was signed only for this Mac.
    signedBy('not set');
    expect(await readMacosSignature(undefined, mac.runner)).toEqual({
      identifier: 'x',
      teamIdentifier: null,
    });
    await expect(asOwn()).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    signedBy('Z9Y8X7W6V5');
    await expect(asOwn()).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
    signedBy(TEAM);
    expect((await asOwn()).state).toBe('installed');
  });

  test('says when there is nothing to install', async () => {
    const { install, root } = setup();
    for (const name of ['None.app', 'None.app.zip'])
      await expect(install(join(root, name))).rejects.toMatchObject({
        code: 'SOURCE_MISSING',
      });
  });

  test('the running app quits before the update, unless it is left to launchd', async () => {
    const { build, install, bundlePath, mac, source } = setup();
    const { appPath } = await build();
    await install(appPath);
    const child = Bun.spawn(['/bin/sleep', '60']);
    mac.processes.set(child.pid, { command: join(bundlePath, 'Contents/MacOS/Home') });
    void child.exited.then(() => mac.processes.delete(child.pid));
    writeFileSync(source, 'print("two")');
    await build();
    await install(appPath, { running: 'leave' });
    expect(child.exitCode).toBeNull();
    writeFileSync(source, 'print("three")');
    await build();
    await install(appPath, { open: true });
    expect(child.signalCode).toBe('SIGTERM');
    expect(mac.calls).toContainEqual(['/usr/bin/open', bundlePath]);
  });

  test('the running app is closed when the new one is copied and checked, and opened before the tidying', async () => {
    const { build, install, bundlePath, mac, source } = setup();
    const { appPath } = await build();
    await install(appPath);
    const child = Bun.spawn(['/bin/sleep', '60']);
    mac.processes.set(child.pid, { command: join(bundlePath, 'Contents/MacOS/Home') });
    void child.exited.then(() => {
      mac.processes.delete(child.pid);
      mac.calls.push(['closed']);
    });
    writeFileSync(source, 'print("two")');
    await build();
    mac.calls.length = 0;
    await install(appPath, { open: true });
    const steps = mac.calls.map(([command = '', ...args]) =>
      [command.split('/').at(-1), args.includes('-u') ? 'forget' : ''].join(' ').trim(),
    );
    const closed = steps.indexOf('closed');
    const opened = steps.indexOf('open');
    expect(steps.lastIndexOf('ditto')).toBeLessThan(closed);
    // The folder that was checked is the one in place, so nothing is read again while the screen is empty.
    expect(steps.slice(0, closed)).toContain('codesign');
    expect(steps.slice(closed)).not.toContain('codesign');
    expect(steps.slice(closed)).not.toContain('plutil');
    expect(steps.slice(closed)).not.toContain('ps');
    expect(opened).toBeGreaterThan(closed);
    expect(steps.slice(opened)).toContain('lsregister forget');
  });

  test('when the new app cannot take the place, the previous one is there and open again', async () => {
    const { build, install, bundlePath, mac, source } = setup();
    const { appPath } = await build();
    await install(appPath);
    const child = Bun.spawn(['/bin/sleep', '60']);
    mac.processes.set(child.pid, { command: join(bundlePath, 'Contents/MacOS/Home') });
    void child.exited.then(() => mac.processes.delete(child.pid));
    writeFileSync(source, 'print("two")');
    await build();
    mac.calls.length = 0;
    const adapter = {
      swapDirectories: () => Promise.reject(new Error('the disk is full')),
    };
    await expect(install(appPath, { open: true, adapter })).rejects.toMatchObject({
      code: 'SWAP_FAILED',
    });
    expect(child.signalCode).toBe('SIGTERM');
    expect(mac.calls).toContainEqual(['/usr/bin/open', bundlePath]);
    expect(readFileSync(join(bundlePath, 'Contents', 'MacOS', 'Home'), 'utf8')).toContain(
      'one',
    );
  });

  test('another folder in place is checked again, and the previous app comes back open', async () => {
    const { build, install, bundlePath, mac, source } = setup();
    const { appPath } = await build();
    await install(appPath);
    const child = Bun.spawn(['/bin/sleep', '60']);
    mac.processes.set(child.pid, { command: join(bundlePath, 'Contents/MacOS/Home') });
    void child.exited.then(() => mac.processes.delete(child.pid));
    writeFileSync(source, 'print("two")');
    await build();
    mac.calls.length = 0;
    let isOther = false;
    const adapter = {
      async swapDirectories(from: string, to: string) {
        await mac.swap.swapDirectories(from, to);
        isOther = !isOther;
        if (!isOther) return;
        const other = `${to}.other`;
        cpSync(to, other, { recursive: true });
        rmSync(to, { recursive: true });
        renameSync(other, to);
      },
    };
    const runner: MacosCommandRunner = {
      ...mac.runner,
      runCommand: (command, args, options) =>
        isOther && command.endsWith('/codesign') && args.includes(bundlePath)
          ? Promise.resolve({
              exitCode: 1,
              stdout: '',
              stderr: 'a sealed resource is missing',
            })
          : mac.runner.runCommand(command, args, options),
    };
    await expect(install(appPath, { open: true, runner, adapter })).rejects.toMatchObject(
      { code: 'VERIFICATION_FAILED', rolledBack: true },
    );
    expect(child.signalCode).toBe('SIGTERM');
    expect(mac.calls).toContainEqual(['/usr/bin/open', bundlePath]);
    expect(readFileSync(join(bundlePath, 'Contents', 'MacOS', 'Home'), 'utf8')).toContain(
      'one',
    );
  });

  test('a copy that does not verify leaves the running app alone', async () => {
    const { build, install, bundlePath, mac, source } = setup();
    const { appPath } = await build();
    await install(appPath);
    const child = Bun.spawn(['/bin/sleep', '60']);
    mac.processes.set(child.pid, { command: join(bundlePath, 'Contents/MacOS/Home') });
    writeFileSync(source, 'print("two")');
    await build();
    const runner: MacosCommandRunner = {
      ...mac.runner,
      runCommand: (command, args, options) =>
        command.endsWith('/codesign') && args.some((arg) => arg.includes('candidate-'))
          ? Promise.resolve({
              exitCode: 1,
              stdout: '',
              stderr: 'a sealed resource is missing',
            })
          : mac.runner.runCommand(command, args, options),
    };
    await expect(install(appPath, { open: true, runner })).rejects.toThrow(
      'sealed resource',
    );
    expect(child.exitCode).toBeNull();
    child.kill();
    await child.exited;
  });

  test('an update leaves an app without a window where it stood, when it is told how', async () => {
    const { build, install, bundlePath, mac, source } = setup();
    const { appPath } = await build();
    const quietArgs = ['--menu-only'];
    const opened = () => mac.calls.filter(([command]) => command === '/usr/bin/open');
    const asPerson = ['/usr/bin/open', bundlePath];
    const quietly = ['/usr/bin/open', '-g', bundlePath, '--args', '--menu-only'];
    await install(appPath, { open: true, quietArgs });
    expect(opened()).toEqual([asPerson]);

    /** Updates the app while processes of these types run its program. */
    const update = async (
      types: (string | undefined)[],
      options: Partial<InstallMacosAppOptions>,
    ) => {
      const children = types.map((type) => {
        const child = Bun.spawn(['/bin/sleep', '60']);
        const command = join(bundlePath, 'Contents/MacOS/Home');
        mac.processes.set(child.pid, { command, ...(type && { type }) });
        void child.exited.then(() => mac.processes.delete(child.pid));
        return child;
      });
      writeFileSync(source, `print("${crypto.randomUUID()}")`);
      await build();
      mac.calls.length = 0;
      await install(appPath, { open: true, ...options });
      for (const child of children) {
        child.kill();
        await child.exited;
      }
      return opened();
    };
    expect(await update(['UIElement'], { quietArgs })).toEqual([quietly]);
    // The service of the app runs the same program and has no type.
    expect(await update([undefined, 'UIElement'], { quietArgs })).toEqual([quietly]);
    expect(await update([undefined], { quietArgs })).toEqual([asPerson]);
    expect(await update(['Foreground'], { quietArgs })).toEqual([asPerson]);
    expect(await update([], { quietArgs })).toEqual([asPerson]);
    expect(await update(['UIElement'], {})).toEqual([asPerson]);
    expect(await update(['UIElement'], { quietArgs, open: false })).toEqual([]);
    expect(await update(['UIElement'], { quietArgs, running: 'leave' })).toEqual([]);

    // With a window behind the app the person works in, it stays there.
    const behindArgs = ['--behind'];
    const behind = ['/usr/bin/open', '-g', bundlePath];
    mac.front = 1;
    expect(await update(['Foreground'], { behindArgs })).toEqual([
      [...behind, '--args', '--behind'],
    ]);
    expect(await update(['Foreground'], {})).toEqual([behind]);
    // Told to stay behind, it does so also when nothing of it ran; only what was in front comes back there.
    const stays = { behindArgs, open: 'behind' } as const;
    const quietBehind = [...behind, '--args', '--behind'];
    expect(await update([], stays)).toEqual([quietBehind]);
    expect(await update(['UIElement'], stays)).toEqual([quietBehind]);
    expect(await update(['UIElement'], { ...stays, quietArgs })).toEqual([quietly]);
    expect(await update([], { ...stays, running: 'leave' })).toEqual([quietBehind]);
    mac.front = null;
    expect(await update(['Foreground'], stays)).toEqual([asPerson]);
    mac.calls.length = 0;
    expect((await install(appPath, stays)).state).toBe('current');
    expect(opened()).toEqual([quietBehind]);

    mac.processes.set(1, {
      command: join(bundlePath, 'Contents/MacOS/Home'),
      type: 'UIElement',
    });
    mac.calls.length = 0;
    expect((await install(appPath, { open: true, quietArgs })).state).toBe('current');
    expect(opened()).toEqual([]);
  });

  test('an app that does not quit is not replaced', async () => {
    const { build, install, bundlePath, mac, source } = setup();
    const { appPath } = await build();
    await install(appPath);
    const command = join(bundlePath, 'Contents/MacOS/Home');
    const stays = () =>
      Bun.spawn(['/bin/sh', '-c', 'trap "" TERM; echo up; while :; do sleep 1; done'], {
        stdout: 'pipe',
      });
    const child = stays();
    await child.stdout.getReader().read();
    mac.processes.set(child.pid, { command });
    writeFileSync(source, 'print("two")');
    await build();
    const one = () => readFileSync(join(bundlePath, 'Contents', 'MacOS', 'Home'), 'utf8');
    try {
      await expect(install(appPath, { quitTimeoutMs: 50 })).rejects.toMatchObject({
        code: 'STILL_RUNNING',
      });
      expect(one()).toContain('one');
    } finally {
      child.kill('SIGKILL');
      await child.exited;
    }
  });

  test('a copy of the app that starts while it quits is waited for', async () => {
    const { build, install, bundlePath, mac, source } = setup();
    const { appPath } = await build();
    await install(appPath);
    const command = join(bundlePath, 'Contents/MacOS/Home');
    const second = Bun.spawn(['/bin/sleep', '60']);
    // It takes a moment to end, and the other one has started by then.
    const first = Bun.spawn(
      [
        '/bin/sh',
        '-c',
        'trap "sleep 0.3; exit" TERM; echo up; while :; do sleep 0.05; done',
      ],
      { stdout: 'pipe' },
    );
    await first.stdout.getReader().read();
    mac.processes.set(first.pid, { command });
    let looks = 0;
    const runner: MacosCommandRunner = {
      ...mac.runner,
      runCommand: (program, args, options) => {
        if (program === '/bin/ps' && ++looks === 2)
          mac.processes.set(second.pid, { command });
        return mac.runner.runCommand(program, args, options);
      },
    };
    writeFileSync(source, 'print("two")');
    await build();
    try {
      await expect(
        install(appPath, { quitTimeoutMs: 900, runner }),
      ).rejects.toMatchObject({
        code: 'STILL_RUNNING',
      });
      expect(first.exitCode).toBe(0);
    } finally {
      second.kill();
      await Promise.all([first.exited, second.exited]);
    }
  });

  test('status and removal', async () => {
    const { build, install, bundlePath, mac } = setup();
    const place = { bundlePath, bundleIdentifier: BUNDLE, runner: mac.runner };
    expect(await inspectMacosApp(place)).toMatchObject({
      installed: false,
      version: null,
    });
    await install((await build()).appPath);
    expect(await inspectMacosApp(place)).toMatchObject({
      installed: true,
      version: '1.2.0',
      pids: [],
    });
    expect(await uninstallMacosApp(place)).toBe(true);
    expect(await uninstallMacosApp(place)).toBe(false);
    expect(existsSync(bundlePath)).toBe(false);
  });

  test('a trial in another home does not find the app of the person', async () => {
    const { source } = setup();
    // The home of this process is the one of `person`; for any other account it is a trial.
    const homes: Record<string, string> = {
      person: homedir(),
      root: '/var/another',
    };
    let account = 'root';
    let commands: string[] = [];
    const place = {
      bundlePath: '/Applications/Home.app',
      bundleIdentifier: BUNDLE,
      runner: {
        async runCommand(executable: string, args: readonly string[]) {
          commands.push(executable);
          const name = args[1] ?? account;
          const stdout = `${name}:********:501:20::0:0:A Person:${homes[name]}:/bin/zsh\n`;
          return { stdout, stderr: '', exitCode: 0 };
        },
      },
    };
    const install = (bundlePath: string) =>
      installMacosApp({ ...place, bundlePath, source, teamIdentifier: TEAM });
    const before = process.env.SUDO_USER;
    try {
      delete process.env.SUDO_USER;
      for (const path of [place.bundlePath, '/Applications/../Applications/Home.app'])
        await expect(install(path)).rejects.toMatchObject({ code: 'FOREIGN_HOME' });
      expect(await inspectMacosApp(place)).toMatchObject({ installed: false, pids: [] });
      expect(await uninstallMacosApp(place)).toBe(false);
      // Nothing but the account was asked for: the app was not read and not told to quit.
      expect(new Set(commands)).toEqual(new Set(['/usr/bin/id']));
      // Someone else who called `sudo` changes nothing, and an app in the home of the trial is its own.
      process.env.SUDO_USER = 'root';
      await expect(install(place.bundlePath)).rejects.toMatchObject({
        code: 'FOREIGN_HOME',
      });
      commands = [];
      await inspectMacosApp({ ...place, bundlePath: join(scratch(), 'Home.app') });
      expect(commands).toEqual([]);

      // Root that the person called, and the person: the app is reached, and refused for its source.
      const reached = { name: 'MacosCodesignError' };
      process.env.SUDO_USER = 'person';
      await expect(install(place.bundlePath)).rejects.toMatchObject(reached);
      delete process.env.SUDO_USER;
      account = 'person';
      await expect(install(place.bundlePath)).rejects.toMatchObject(reached);
    } finally {
      if (before === undefined) delete process.env.SUDO_USER;
      else process.env.SUDO_USER = before;
    }
  });
});

describe('verifyPeerApp', () => {
  const app = { bundleIdentifier: BUNDLE, teamIdentifier: TEAM };
  const signed = { identifier: BUNDLE, team: TEAM, runtime: true };

  test('asks about the running process and accepts the app', async () => {
    const mac = createTestMac();
    mac.processes.set(700, { command: '/x', signature: signed });
    expect(
      await verifyPeerApp({ pid: 700 }, { ...app, runner: mac.runner }),
    ).toMatchObject({
      pid: 700,
      identifier: BUNDLE,
      teamIdentifier: TEAM,
    });
    expect(mac.calls.map((call) => call.at(-1))).toEqual(['700', '700']);
  });

  test.each([
    ['another developer', { ...signed, team: 'Z9Y8X7W6V5' }],
    ['another app of the same developer', { ...signed, identifier: 'com.example.other' }],
    [
      'no hardened runtime, so other code can be loaded into it',
      { ...signed, runtime: false },
    ],
    ['no signature', undefined],
  ])('refuses a process with %s', async (_case, signature) => {
    const mac = createTestMac();
    // It says it is the app: the same path, the same name.
    const command = '/Users/example-user/Applications/Home.app/Contents/MacOS/Home';
    mac.processes.set(700, { command, ...(signature && { signature }) });
    await expect(
      verifyPeerApp({ pid: 700 }, { ...app, runner: mac.runner }),
    ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
  });

  test('refuses a process that has started another program since it connected', async () => {
    const mac = createTestMac();
    mac.processes.set(700, { command: '/x', signature: signed });
    const peer = { pid: 700, pidVersion: 41 };
    const options = { ...app, runner: mac.runner };
    const asked: number[] = [];
    const versionOf = (version: number | undefined) => (pid: number) => {
      // codesign has looked at the process before.
      expect(mac.calls.at(-1)).toContain('--verify');
      asked.push(pid);
      return version;
    };
    expect((await verifyPeerWith(versionOf(41), peer, options)).pid).toBe(700);
    const refused = { code: 'VERIFICATION_FAILED' };
    for (const version of [42, undefined])
      await expect(
        verifyPeerWith(versionOf(version), peer, options),
      ).rejects.toMatchObject(refused);
    expect(asked).toEqual([700, 700, 700]);
    // Linux has no such number, and a bare process ID says nothing of it.
    await verifyPeerWith(versionOf(42), { ...peer, pidVersion: null }, options);
    expect(asked).toHaveLength(3);
  });

  test('gives codesign the time it is given', async () => {
    const mac = createTestMac();
    mac.processes.set(700, { command: '/x', signature: signed });
    const times: unknown[] = [];
    await verifyPeerApp(
      { pid: 700 },
      {
        ...app,
        timeoutMs: 1_234,
        runner: {
          runCommand(executable, args, options) {
            times.push(options?.timeoutMs);
            return mac.runner.runCommand(executable, args, options);
          },
        },
      },
    );
    expect(times).toEqual([1_234, 1_234]);
  });

  test('refuses a number that is no process', async () => {
    const { runner } = createTestMac();
    await expect(verifyPeerApp({ pid: 0 }, { ...app, runner })).rejects.toMatchObject({
      code: 'VERIFICATION_FAILED',
    });
  });
});

const HOME_APP = { name: 'Home', identifier: BUNDLE, teamIdentifier: TEAM };

describe('createMacosService', () => {
  function service(options: Partial<MacosServiceOptions> = {}) {
    const home = scratch();
    const mac = createTestMac();
    const homeDirectory = options.homeDirectory ?? home;
    const bundlePath = macosServiceAppPath({ name: 'Home', homeDirectory });
    const app = { state: 'installed' };
    let asked = 0;
    const answers: ('current' | 'outdated')[] = [];
    const pids: (number | null)[] = [];
    const created = createMacosService({
      label: BUNDLE,
      bundle: {
        ...HOME_APP,
        install: async (path) => {
          mkdirSync(join(path, 'Contents', 'MacOS'), { recursive: true });
          return { ...app };
        },
      },
      program: { executable: 'home-service', args: ['serve'] },
      environment: { HOME_STATE: '/state' },
      logPath: join(home, 'Library', 'Logs', 'home.log'),
      ready: async () => {
        asked += 1;
        pids.push((await created.status()).pid);
        return answers.shift() ?? 'current';
      },
      homeDirectory: home,
      adapter: mac.launchd,
      runner: { runCommand: async () => ({ stdout: '[]', stderr: '', exitCode: 0 }) },
      ...options,
    });
    return {
      home,
      mac,
      app,
      created,
      program: join(bundlePath, 'Contents', 'MacOS', 'home-service'),
      plistPath: join(home, 'Library', 'LaunchAgents', `${BUNDLE}.plist`),
      asked: () => asked,
      answers,
      pids,
    };
  }

  test('one call installs, one restarts, one removes', async () => {
    const { created, mac, app, program, plistPath, asked } = service();
    expect(await created.status()).toMatchObject({ installed: false, running: false });
    const installed = await created.install();
    expect(installed).toMatchObject({
      action: 'installed',
      installed: true,
      running: true,
    });
    expect(mac.job?.program).toBe(program);
    expect(statSync(plistPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(plistPath, 'utf8')).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);

    app.state = 'current';
    expect(await created.install()).toMatchObject({
      action: 'unchanged',
      pid: installed.pid,
    });
    expect(mac.starts.length).toBe(1);
    expect((await created.install({ force: true })).action).toBe('updated');
    const { pid } = await created.status();
    expect((await created.restart()).pid).not.toBe(pid);
    expect(asked()).toBe(4);

    expect(await created.uninstall()).toBe(true);
    expect(await created.uninstall()).toBe(false);
    expect(existsSync(plistPath)).toBe(false);
    await expect(created.restart()).rejects.toMatchObject({ code: 'NOT_INSTALLED' });
  });

  test('the definition holds the arguments, the environment, the directory and the stop time', async () => {
    const { created, plistPath } = service({
      environment: { HOME_STATE: '/state' },
      workingDirectory: '/work',
      exitTimeoutSeconds: 7,
      umask: '0077',
    });
    await created.install();
    const plist = readFileSync(plistPath, 'utf8').replace(/\s+/g, '');
    expect(plist).toContain('<string>serve</string>');
    expect(plist).toContain('<key>HOME_STATE</key><string>/state</string>');
    expect(plist).toContain('<key>WorkingDirectory</key><string>/work</string>');
    expect(plist).toContain('<key>ExitTimeOut</key><integer>7</integer>');
    // launchd reads the number as decimal.
    expect(plist).toContain('<key>Umask</key><integer>63</integer>');
  });

  test('the process type is in the definition only when it is given, and a new one restarts', async () => {
    const plain = service();
    await plain.created.install();
    expect(readFileSync(plain.plistPath, 'utf8')).not.toContain('ProcessType');
    plain.app.state = 'current';
    const interactive = service({
      homeDirectory: plain.home,
      adapter: plain.mac.launchd,
      bundle: {
        ...HOME_APP,
        install: async () => plain.app,
      },
      logPath: join(plain.home, 'Library', 'Logs', 'home.log'),
      processType: 'Interactive',
    });
    expect((await interactive.created.install()).action).toBe('updated');
    expect(readFileSync(plain.plistPath, 'utf8')).toMatch(
      /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/,
    );
    expect(plain.mac.starts.length).toBe(2);
  });

  test('a service that runs and does not answer is started again', async () => {
    let hangs = false;
    const { created, mac, app } = service({
      readyTimeoutMs: 30,
      ready: () => (hangs ? new Promise(() => undefined) : Promise.resolve('current')),
    });
    await created.install();
    app.state = 'current';
    hangs = true;
    // The new process answers; the old one never did.
    mac.started = () => {
      hangs = false;
    };
    expect(await created.install()).toMatchObject({ action: 'updated', running: true });
    expect(mac.starts.length).toBe(2);
    mac.started = undefined;
    hangs = true;
    await expect(created.install()).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(mac.starts.length).toBe(3);
  });

  test('two checkouts with one app path are told apart by the installation they name', async () => {
    const mine = service({ installation: '/work/one' });
    await mine.created.install();
    const beside = (installation?: string) =>
      service({
        homeDirectory: mine.home,
        adapter: mine.mac.launchd,
        bundle: {
          ...HOME_APP,
          install: async () => ({ state: 'current' }),
        },
        ...(installation !== undefined && { installation }),
      }).created;
    const foreign = {
      code: 'FOREIGN_OWNER',
      message: expect.stringContaining('/work/one'),
      owner: '/work/one',
    };
    for (const other of [beside('/work/two'), beside()]) {
      for (const call of [
        other.install,
        other.restart,
        other.stop,
        other.status,
        other.uninstall,
      ])
        await expect(call()).rejects.toMatchObject(foreign);
    }
    expect(mine.mac.starts.length).toBe(1);
    expect((await beside('/work/one').status()).running).toBe(true);
    // The other checkout was deleted, so it cannot remove its service itself.
    expect(await beside('/work/two').uninstall({ owner: 'any' })).toBe(true);
    expect(mine.mac.job).toBeUndefined();
    expect(existsSync(mine.plistPath)).toBe(false);
    expect((await beside('/work/two').install()).action).toBe('installed');

    // A definition from before the option names nobody.
    const old = service();
    await old.created.install();
    const adopting = service({
      homeDirectory: old.home,
      adapter: old.mac.launchd,
      bundle: {
        ...HOME_APP,
        install: async () => ({ state: 'current' }),
      },
      installation: '/work/one',
    });
    expect((await adopting.created.install()).action).toBe('updated');
    await expect(old.created.status()).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });
  });

  test('a process of another build is replaced, and asked until the new one answers', async () => {
    const { created, mac, app, answers, pids } = service();
    await created.install();
    app.state = 'current';
    expect((await created.install()).action).toBe('unchanged');
    // Nothing on the disk has changed, the code behind the launcher has.
    answers.push('outdated', 'outdated', 'current');
    const updated = await created.install();
    expect(updated.action).toBe('updated');
    expect(mac.starts.length).toBe(2);
    expect(answers).toEqual([]);
    expect(pids.at(-1)).toBe(updated.pid);
    expect(pids.at(0)).not.toBe(updated.pid);
  });

  test('another home directory never reaches the launchd of the account', async () => {
    const home = scratch();
    const commands: string[] = [];
    const created = createMacosService({
      label: BUNDLE,
      bundle: {
        ...HOME_APP,
        install: () => Promise.reject(new Error('nothing may be installed')),
      },
      program: { executable: 'home-service' },
      logPath: join(home, 'home.log'),
      ready: async () => 'current',
      homeDirectory: home,
      runner: {
        async runCommand(executable) {
          commands.push(executable);
          const stdout =
            'person:********:501:20::0:0:A Person:/Users/example-user:/bin/zsh\n';
          return { stdout, stderr: '', exitCode: 0 };
        },
      },
    });
    for (const call of [created.install, created.restart, created.stop])
      await expect(call()).rejects.toMatchObject({ code: 'FOREIGN_HOME' });
    // A question about it has an answer: there is none here.
    expect(await created.status()).toMatchObject({
      ...{ installed: false, running: false, pid: null, unfinished: false },
    });
    expect([await created.isCurrent(), await created.owns(process.pid)]).toEqual([
      false,
      false,
    ]);
    expect(await created.uninstall()).toBe(false);
    expect(new Set(commands)).toEqual(new Set(['/usr/bin/id']));
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(home, 'Library', 'LaunchAgents', `${BUNDLE}.plist`), '');
    for (const call of [created.uninstall, created.status])
      await expect(call()).rejects.toMatchObject({ code: 'FOREIGN_HOME' });
  });

  test('a stopped service stays installed until it is started again', async () => {
    const { created, mac, app, plistPath } = service();
    await expect(created.stop()).rejects.toMatchObject({ code: 'NOT_INSTALLED' });
    await created.install();
    app.state = 'current';
    const stopped = { installed: true, running: false, pid: null };
    expect(await created.stop()).toMatchObject(stopped);
    expect(mac.job).toBeUndefined();
    expect(existsSync(plistPath)).toBe(true);
    expect(await created.stop()).toMatchObject(stopped);
    expect(await created.restart()).toMatchObject({ installed: true, running: true });
    await created.stop();
    // Nothing is new, and the service still has to be started.
    expect(await created.install()).toMatchObject({ action: 'updated', running: true });
    await created.stop();
    expect(await created.uninstall()).toBe(true);
    expect(existsSync(plistPath)).toBe(false);
  });

  test('a new build restarts the service although its definition is the same', async () => {
    const { created, mac, app } = service();
    await created.install();
    app.state = 'updated';
    expect((await created.install()).action).toBe('updated');
    expect(mac.starts.length).toBe(2);
  });

  test('a service that does not answer fails with the place of its log', async () => {
    const { created } = service({
      ready: () => new Promise(() => undefined),
      readyTimeoutMs: 10,
    });
    await expect(created.install()).rejects.toMatchObject({
      code: 'NOT_READY',
      message: expect.stringContaining('home.log'),
    });
  });

  test('a service that refuses while it starts is asked again, and the last reason is told', async () => {
    let refusals = 2;
    const starting = service({
      ready: async () => {
        if (refusals-- > 0) throw new Error('connection refused');
        return 'current';
      },
    });
    expect((await starting.created.install()).action).toBe('installed');
    expect(starting.mac.starts.length).toBe(1);
    for (const [ready, reason] of [
      [
        () => Promise.reject(new Error('the database is locked')),
        'the database is locked',
      ],
      [async () => 'outdated' as const, 'an earlier build still answers'],
    ] as const) {
      const { created } = service({ ready, readyTimeoutMs: 250 });
      await expect(created.install()).rejects.toMatchObject({
        ...{ code: 'NOT_READY', message: expect.stringContaining(reason) },
      });
    }
  });

  test('the label of another installation is refused, loaded or waiting for the login', async () => {
    const mine = service();
    await mine.created.install();
    const other = service({
      homeDirectory: mine.home,
      adapter: mine.mac.launchd,
      bundle: { ...HOME_APP, name: 'Other', install: async () => ({ state: 'current' }) },
      runner: createTestMac().runner,
    });
    const foreign = {
      code: 'FOREIGN_OWNER',
      message: expect.stringContaining(mine.program),
      owner: mine.program,
    };
    await expect(other.created.install()).rejects.toMatchObject(foreign);
    await expect(other.created.stop()).rejects.toMatchObject(foreign);
    expect(mine.mac.job).toBeDefined();
    mine.mac.jobs.clear();
    await expect(other.created.uninstall()).rejects.toMatchObject(foreign);
    expect(existsSync(mine.plistPath)).toBe(true);
  });

  describe('of a program that is a file of its own', () => {
    function alone(
      options: Partial<MacosServiceOptions> = {},
      install?: () => Promise<{ state: string }>,
    ) {
      const program = join(scratch(), 'browser');
      writeFileSync(program, 'one', { mode: 0o700 });
      const place = { path: program, args: ['serve'], ...(install && { install }) };
      return { ...service({ bundle: undefined, program: place, ...options }), program };
    }

    test('is installed, updated, restarted and removed, and the file stays', async () => {
      const placed = { state: 'installed' };
      const { created, mac, plistPath, program } = alone({}, async () => placed);
      expect((await created.install()).action).toBe('installed');
      expect(mac.job?.program).toBe(program);
      const plist = readFileSync(plistPath, 'utf8').replace(/\s+/g, '');
      expect(plist).toContain(`<string>${program}</string><string>serve</string>`);
      expect(plist).not.toContain('AssociatedBundleIdentifiers');

      placed.state = 'current';
      expect((await created.install()).action).toBe('unchanged');
      placed.state = 'updated';
      expect((await created.install()).action).toBe('updated');
      const { pid } = await created.status();
      expect((await created.restart()).pid).not.toBe(pid);

      await expect(created.uninstall({ app: 'remove' })).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
      });
      expect((await created.status()).running).toBe(true);
      expect(await created.uninstall()).toBe(true);
      expect(existsSync(plistPath)).toBe(false);
      expect(existsSync(program)).toBe(true);
    });

    test('is restarted when `ready` finds the old build after an update from elsewhere', async () => {
      const { created, answers, mac } = alone();
      await created.install();
      expect((await created.install()).action).toBe('unchanged');
      answers.push('outdated', 'current');
      expect((await created.install()).action).toBe('updated');
      expect(mac.starts.length).toBe(2);
    });

    test('names an app that is not on this Mac, and an app of its own when it has one', async () => {
      const { created, plistPath } = alone({ associatedApp: 'com.example.menu' });
      await created.install();
      const named = (id: string) =>
        new RegExp(`AssociatedBundleIdentifiers</key>\\s*<array>\\s*<string>${id}<`);
      expect(readFileSync(plistPath, 'utf8')).toMatch(named('com.example.menu'));
      const inApp = service();
      await inApp.created.install();
      expect(readFileSync(inApp.plistPath, 'utf8')).toMatch(named(BUNDLE));
      const other = service({ associatedApp: 'com.example.menu' });
      await other.created.install();
      expect(readFileSync(other.plistPath, 'utf8')).toMatch(named('com.example.menu'));
    });

    test('does not replace the service of another program with the same label', async () => {
      const mine = alone();
      await mine.created.install();
      const other = alone({ homeDirectory: mine.home, adapter: mine.mac.launchd });
      const foreign = {
        code: 'FOREIGN_OWNER',
        message: expect.stringContaining(mine.program),
        owner: mine.program,
      };
      for (const call of [
        other.created.install,
        other.created.stop,
        other.created.uninstall,
      ])
        await expect(call()).rejects.toMatchObject(foreign);
      expect(mine.mac.starts.length).toBe(1);
      expect(mine.mac.job?.program).toBe(mine.program);
    });

    test('is refused before launchd hears of it when there is nothing to run', async () => {
      const { created, mac, program } = alone();
      rmSync(program);
      const missing = {
        code: 'NOT_INSTALLED',
        message: expect.stringContaining(program),
      };
      await expect(created.install()).rejects.toMatchObject(missing);
      writeFileSync(program, 'one', { mode: 0o600 });
      await expect(created.install()).rejects.toMatchObject(missing);
      expect(mac.starts.length).toBe(0);
    });

    test('is told apart from a program in an app when it is described', () => {
      const bundle = {
        ...HOME_APP,
        install: async () => ({ state: '' }),
      };
      for (const wrong of [
        { bundle: undefined, program: { path: '/bin/home' }, movedFrom: ['/a'] },
        { bundle, movedFrom: ['a'] },
        { bundle: { ...bundle, name: '../Home' } },
        { bundle: undefined, program: { executable: 'home' } },
        { bundle, program: { executable: '../home' } },
        { bundle: undefined, program: { path: 'bin/home' } },
      ])
        expect(() => service(wrong)).toThrow(
          expect.objectContaining({ code: 'INVALID_CONFIG' }),
        );
    });
  });
});
