/** An app with widgets of its own, on a Mac made of files (`stitchkit/testing/macos`). */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BuildMacosAppOptions,
  buildMacosApp,
  keepMacosAppLive,
  type MacosAppExtension,
  type MacosCommandRunner,
  type MacosInstalledLiveEvent,
} from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';

const APP = 'com.example.home';
const POINT = 'com.apple.widgetkit-extension';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-extension-')));
  roots.push(root);
  const file = (name: string, text: string) => {
    writeFileSync(join(root, name), text);
    return join(root, name);
  };
  const mac = createTestMac();
  const source = file('Main.swift', 'app');
  const widget = file('Widgets.swift', 'widgets');
  const widgets = (options: Partial<MacosAppExtension> = {}): MacosAppExtension => ({
    point: POINT,
    program: { kind: 'swift', sources: [widget] },
    ...options,
  });
  const app = {
    ...{ name: 'Home', bundleIdentifier: APP, version: '1.2.0' },
    presence: 'window',
    program: { kind: 'swift', sources: [source] },
  } as const;
  const build = (options: Partial<BuildMacosAppOptions> = {}) =>
    buildMacosApp({
      ...{ ...app, outputDirectory: join(root, 'build.noindex'), runner: mac.runner },
      extensions: { HomeWidgets: widgets() },
      ...options,
    });
  /** What a bundle says it is signed as, and with which rights. */
  const signatureOf = async (path: string) => {
    const read = (...args: string[]) => mac.runner.runCommand('/usr/bin/codesign', args);
    const { stderr } = await read('-dvvv', path);
    const { stdout } = await read('-d', '--entitlements', '-', '--xml', path);
    return { identifier: /^Identifier=(.*)$/m.exec(stderr)?.[1], entitlements: stdout };
  };
  const plugin = (appPath: string, name = 'HomeWidgets') =>
    join(appPath, 'Contents', 'PlugIns', `${name}.appex`);
  return {
    ...{ root, mac, file, source, widget, widgets, app, build, plugin, signatureOf },
  };
}

const textOf = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const plistOf = (bundle: string) =>
  textOf(join(bundle, 'Contents', 'Info.plist')).replace(/\s+/g, '');

describe('buildMacosApp with an extension', () => {
  test('compiles it as an extension, describes it and signs it before the app', async () => {
    const { build, mac, plugin, widget, signatureOf } = setup();
    const { appPath } = await build({
      program: { kind: 'swift', sources: [widget], architectures: ['arm64', 'x86_64'] },
    });
    const program = join(plugin(appPath), 'Contents', 'MacOS', 'HomeWidgets');
    expect(textOf(program)).toContain('widgets');
    expect(statSync(program).mode & 0o777).toBe(0o755);
    const compiled = mac.calls.filter(
      (call) => call[1] === 'swiftc' && call.includes('HomeWidgets'),
    );
    // For the processors of the app, whatever Mac builds it.
    expect(compiled.map((call) => call[call.indexOf('-target') + 1])).toEqual([
      'arm64-apple-macosx14.0',
      'x86_64-apple-macosx14.0',
    ]);
    for (const call of compiled)
      expect(call.join(' ')).toContain(
        '-application-extension -Xlinker -e -Xlinker _NSExtensionMain',
      );
    const own = mac.calls.filter(
      (call) => call[1] === 'swiftc' && !call.includes('HomeWidgets'),
    );
    expect(own.flat()).not.toContain('-application-extension');

    const plist = plistOf(plugin(appPath));
    for (const entry of [
      '<key>CFBundlePackageType</key><string>XPC!</string>',
      '<key>CFBundleIdentifier</key><string>com.example.home.HomeWidgets</string>',
      '<key>CFBundleShortVersionString</key><string>1.2.0</string>',
      '<key>CFBundleDisplayName</key><string>Home</string>',
      // Without it macOS does not list the extension, and nobody says why.
      '<key>CFBundleSupportedPlatforms</key><array><string>MacOSX</string></array>',
      `<key>NSExtensionPointIdentifier</key><string>${POINT}</string>`,
    ])
      expect(plist).toContain(entry);

    const signed = mac.calls.filter((call) => call.includes('--sign'));
    expect(signed.map((call) => call.at(-1)?.split('Home.app').at(-1))).toEqual([
      '/Contents/PlugIns/HomeWidgets.appex',
      '',
    ]);
    expect(signed[0]).toContain('runtime');
    // Without the sandbox macOS does not start it, and nobody says why.
    expect(await signatureOf(plugin(appPath))).toMatchObject({
      identifier: 'com.example.home.HomeWidgets',
      entitlements: expect.stringContaining('com.apple.security.app-sandbox'),
    });
  });

  test('takes a name, entries and entitlements of its own', async () => {
    const { build, file, plugin, widgets, signatureOf } = setup();
    const entitlementsPath = file(
      'Widgets.entitlements',
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>com.apple.security.app-sandbox</key><true/>
<key>com.apple.security.application-groups</key><array><string>TEAM.com.example.home</string></array>
</dict></plist>`,
    );
    const { appPath } = await build({
      extensions: {
        HomeWidgets: widgets({
          bundleIdentifier: 'com.example.home.widgets',
          displayName: 'Home at a glance',
          infoPlist: {
            NSExtension: { NSExtensionAttributes: { WKAppBundleIdentifier: APP } },
            NSHumanReadableCopyright: 'Example',
          },
          entitlementsPath,
        }),
      },
    });
    const plist = plistOf(plugin(appPath));
    expect(plist).toContain('Homeataglance');
    expect(plist).toContain('<key>WKAppBundleIdentifier</key>');
    expect(plist).toContain(`<string>${POINT}</string>`);
    expect(plist).toContain('<key>NSHumanReadableCopyright</key>');
    expect(await signatureOf(plugin(appPath))).toMatchObject({
      identifier: 'com.example.home.widgets',
      entitlements: expect.stringContaining('application-groups'),
    });
  });

  test('runs on every Mac in an app around a finished program', async () => {
    const { build, mac, file } = setup();
    await build({ program: { kind: 'file', path: file('built', 'built') } });
    const targets = mac.calls
      .filter((call) => call[1] === 'swiftc')
      .map((call) => call[call.indexOf('-target') + 1]?.split('-')[0]);
    expect(targets).toEqual(['arm64', 'x86_64']);
  });

  test('what macOS would pass over in silence is refused', async () => {
    const { build, file, widgets } = setup();
    const open = file(
      'Open.entitlements',
      '<?xml version="1.0"?><plist version="1.0"><dict/></plist>',
    );
    const refusals: [string, NonNullable<BuildMacosAppOptions['extensions']>][] = [
      ['has the name of the main program', { HOME: widgets() }],
      ['has the name of the extension A', { A: widgets(), a: widgets() }],
      ['is also the Swift module', { 'Home-Widgets': widgets() }],
      ['point is not an extension point', { A: widgets({ point: 'widgets, please' }) }],
      [
        `has to begin with ${APP}.`,
        { A: widgets({ bundleIdentifier: 'com.example.widgets' }) },
      ],
      [
        'another extension has the identifier',
        { A: widgets(), B: widgets({ bundleIdentifier: `${APP}.A` }) },
      ],
      [
        'CFBundlePackageType is written by buildMacosApp',
        { A: widgets({ infoPlist: { CFBundlePackageType: 'APPL' } }) },
      ],
      [
        'NSExtension has to be a dictionary',
        { A: widgets({ infoPlist: { NSExtension: 'widgets' } }) },
      ],
      [
        'only with com.apple.security.app-sandbox',
        { A: widgets({ entitlementsPath: open }) },
      ],
      ['must be an absolute path', { A: widgets({ entitlementsPath: 'Open' }) }],
      [
        'needs at least one source',
        { A: widgets({ program: { kind: 'swift', sources: [] } }) },
      ],
    ];
    for (const [message, extensions] of refusals)
      await expect(build({ extensions })).rejects.toThrow(message);
    // The app that was there stays when the extension does not compile.
    const { appPath } = await build();
    const before = textOf(join(appPath, 'Contents', 'MacOS', 'Home'));
    file('Main.swift', 'new');
    file('Widgets.swift', 'SYNTAX ERROR');
    await expect(build()).rejects.toThrow('expected expression');
    expect(textOf(join(appPath, 'Contents', 'MacOS', 'Home'))).toBe(before);
  });
});

describe('an extension with App Intents', () => {
  const INTENTS = 'import AppIntents\nstruct TurnWidget: AppIntent {}\n';
  const PROCESSOR = 'appintentsmetadataprocessor';
  const describedIn = (bundle: string) =>
    textOf(join(bundle, 'Contents/Resources/Metadata.appintents/extract.actionsdata'));
  const after = (call: readonly string[] | undefined, flag: string) =>
    call?.[call.indexOf(flag) + 1] ?? '';

  test('has them described before it is signed, once for all processors', async () => {
    const { build, mac, plugin, widgets, widget, file } = setup();
    const intents = file('Intents.swift', INTENTS);
    const lists: string[] = [];
    const runner: MacosCommandRunner = {
      async runCommand(executable, args, options) {
        if (args[0] === PROCESSOR) lists.push(textOf(after(args, '--source-file-list')));
        return mac.runner.runCommand(executable, args, options);
      },
    };
    const { appPath } = await build({
      program: { kind: 'swift', sources: [widget], architectures: ['arm64', 'x86_64'] },
      extensions: {
        HomeWidgets: widgets({ program: { kind: 'swift', sources: [widget, intents] } }),
      },
      runner,
    });
    expect(describedIn(plugin(appPath))).toContain('TurnWidget');
    const made = mac.calls.filter((call) => call[1] === PROCESSOR);
    expect(made).toHaveLength(1);
    const toolchain =
      '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain';
    expect(made[0]?.join(' ')).toContain(`--toolchain-dir ${toolchain} `);
    expect(after(made[0], '--module-name')).toBe('HomeWidgets');
    expect(after(made[0], '--xcode-version')).toBe('27C47');
    expect(after(made[0], '--target-triple')).toBe('arm64-apple-macosx14.0');
    // Found by the names the compiler was given.
    expect(lists).toEqual([`${widget}\n${intents}\n`]);
    const at = (found: (call: readonly string[]) => boolean) =>
      mac.calls.findIndex(found);
    expect(at((call) => call[1] === PROCESSOR)).toBeLessThan(
      at((call) => call.includes('--sign')),
    );
    // The program of the app is compiled as before.
    const own = mac.calls.filter(
      (call) => call[1] === 'swiftc' && !call.includes('HomeWidgets'),
    );
    expect(own.flat()).not.toContain('-emit-const-values');
  });

  test('is compiled file by file from the same settings each time', async () => {
    const { build, mac, plugin, widgets, widget, source, file } = setup();
    const intents = file('Intents.swift', INTENTS);
    const again = async () => {
      mac.calls.length = 0;
      const { appPath } = await build({
        program: { kind: 'swift', sources: [source], configuration: 'local' },
        extensions: {
          HomeWidgets: widgets({
            program: { kind: 'swift', sources: [widget, intents] },
          }),
        },
      });
      const call = mac.calls.find((one) => one.includes('-emit-const-values'));
      return { told: describedIn(plugin(appPath)), call };
    };
    const first = await again();
    expect(first.told).toContain('TurnWidget');
    file('Intents.swift', INTENTS.replace('TurnWidget', 'TurnPage'));
    const second = await again();
    expect(second.told).toContain('TurnPage');
    expect(second.told).not.toContain('TurnWidget');
    // Another setting would compile everything again.
    expect(second.call?.filter((arg) => !/^\d$/.test(arg))).toEqual(
      first.call?.filter((arg) => !/^\d$/.test(arg)) ?? [],
    );
    expect(after(second.call, '-const-gather-protocols-file')).toBe('-Xfrontend');
    expect(second.call?.find((arg) => arg.endsWith('/described.json'))).toContain(
      '.swift-cache/HomeWidgets-local-described-',
    );
  });

  test('needs Xcode only when it has one, and is refused without it', async () => {
    const { build, mac, file, plugin } = setup();
    let xcode: 'none' | 'chosen' | 'silent' = 'none';
    const runner: MacosCommandRunner = {
      async runCommand(executable, args, options) {
        const isChosen = xcode !== 'none' && options?.env?.DEVELOPER_DIR === '';
        if (args[0] === '--find' && !isChosen)
          return { exitCode: 72, stdout: '', stderr: 'xcrun: error: unable to find' };
        if (args[0] === PROCESSOR && xcode === 'silent')
          return { exitCode: 0, stdout: 'nothing to do', stderr: '' };
        return mac.runner.runCommand(executable, args, options);
      },
    };
    const widgetsOf = (text: string) => {
      file('Widgets.swift', text);
      return build({ runner });
    };
    const { appPath } = await widgetsOf('import WidgetKit // not import AppIntents');
    expect(mac.calls.flat()).not.toContain('-emit-const-values');
    // Imported for a button alone: there is no intent to describe.
    await widgetsOf('import AppIntents\nimport SwiftUI');
    expect(existsSync(join(plugin(appPath), 'Contents/Resources'))).toBe(false);
    for (const [state, message] of [
      ['none', 'extension HomeWidgets uses App Intents'],
      ['silent', 'wrote no description of them: nothing to do'],
    ] as const) {
      xcode = state;
      await expect(widgetsOf(INTENTS)).rejects.toMatchObject({
        ...{ code: 'COMMAND_FAILED', message: expect.stringContaining(message) },
      });
      expect(textOf(join(plugin(appPath), 'Contents/MacOS/HomeWidgets'))).toContain(
        'import SwiftUI',
      );
    }
    // The command line tools are chosen for the compiler, and Xcode is there.
    xcode = 'chosen';
    for (const line of [
      'import AppIntents',
      '@preconcurrency import struct AppIntents.X',
    ]) {
      await widgetsOf(INTENTS.replace('import AppIntents', line));
      expect(describedIn(plugin(appPath))).toContain('TurnWidget');
    }
  });
});

test('the live app keeps its extension, and an edit of it is a new build of the app', async () => {
  const { root, mac, file, source, widget, widgets, app, plugin } = setup();
  const bundlePath = join(root, 'Applications', 'Home.app');
  const folder = join(root, 'live.noindex', 'installed');
  const runner: MacosCommandRunner = {
    async runCommand(executable, args) {
      if (executable.endsWith('/plutil') && args[1] === 'StitchLiveFolder') {
        const isLive = textOf(args.at(-1) ?? '').includes(folder);
        return { exitCode: isLive ? 0 : 1, stdout: `${folder}\n`, stderr: '' };
      }
      return mac.runner.runCommand(executable, args);
    },
  };
  const events: MacosInstalledLiveEvent[] = [];
  let heard = Promise.withResolvers<void>();
  const stop = new AbortController();
  const live = keepMacosAppLive({
    app: () => ({ ...app, extensions: { HomeWidgets: widgets() } }),
    live: { host: [file('Host.swift', 'HOST')], app: [file('Live.swift', 'LIVE')] },
    ...{ bundlePath, workDirectory: join(root, 'live.noindex'), runner },
    ...{ adapter: mac.swap, signal: stop.signal },
    onEvent(event) {
      if (event.kind === 'building') return;
      events.push(event);
      heard.resolve();
    },
  });
  const edit = async (path: string, text: string) => {
    heard = Promise.withResolvers<void>();
    writeFileSync(path, text);
    await heard.promise;
    return events.at(-1);
  };
  const program = join(plugin(bundlePath), 'Contents', 'MacOS', 'HomeWidgets');
  try {
    await heard.promise;
    expect(events).toEqual([
      expect.objectContaining({ kind: 'started', reason: 'it takes edits from now on' }),
    ]);
    expect(textOf(program)).toContain('widgets');
    // An edit of the app alone leaves the bundle and the extension in it alone.
    const { ino } = statSync(bundlePath);
    expect(await edit(source, 'two')).toMatchObject({ kind: 'waiting' });
    expect(statSync(bundlePath).ino).toBe(ino);
    const described = join(
      plugin(bundlePath),
      'Contents/Resources/Metadata.appintents/extract.actionsdata',
    );
    expect(existsSync(described)).toBe(false);
    await edit(widget, 'import AppIntents\nstruct TurnWidget: AppIntent {}');
    expect(textOf(described)).toContain('TurnWidget');
    expect(await edit(widget, 'larger')).toMatchObject({
      kind: 'started',
      reason: 'a part that needs a new start changed',
    });
    expect(textOf(program)).toContain('larger');
    expect(readdirSync(join(bundlePath, 'Contents', 'PlugIns'))).toEqual([
      'HomeWidgets.appex',
    ]);
  } finally {
    stop.abort();
    await live;
  }
});
