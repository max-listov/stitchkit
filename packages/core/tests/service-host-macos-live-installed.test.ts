/** The installed app that takes every edit, with a compiler made of text and files as the running app. */
import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type KeepMacosAppLiveOptions,
  keepMacosAppLive,
  type MacosCommandRunner,
  type MacosInstalledLiveEvent,
} from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const roots: string[] = [];
const sessions: { stop: AbortController; running: Promise<void> }[] = [];
afterEach(async () => {
  for (const { stop, running } of sessions.splice(0)) {
    stop.abort();
    await running.catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const textOf = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-installed-')));
  roots.push(root);
  const sources = join(root, 'App');
  const kit = join(root, 'kit');
  for (const path of [sources, kit]) mkdirSync(path);
  const write = (name: string, text: string) => writeFileSync(join(sources, name), text);
  write('Home.swift', 'one');
  writeFileSync(join(kit, 'Host.swift'), 'HOST');
  writeFileSync(join(kit, 'LiveApp.swift'), 'WRAPPER');
  const mac = createTestMac();
  const bundlePath = join(root, 'Applications', 'Home.app');
  const program = join(bundlePath, 'Contents', 'MacOS', 'Home');
  const folder = join(root, 'live.noindex', 'installed');
  const next = () => textOf(join(folder, 'next'));
  const app: {
    answer: string | null;
    endsNext: boolean;
    flags: string[][];
    largeBuilds: number;
  } = {
    largeBuilds: 0,
    answer: 'ok',
    endsNext: false,
    flags: [],
  };
  let child: Bun.Subprocess | undefined;
  let tried = '';
  /** The app is a process of this test, because an update really asks it to end. */
  const start = () => {
    const made = Bun.spawn(['/bin/sleep', '60']);
    trackProcess(made.pid);
    child = made;
    // It begins with the build that stands there, and has nothing to say about that one.
    tried = next();
    mac.processes.set(made.pid, { command: program, type: 'Foreground' });
    void made.exited.then(() => mac.processes.delete(made.pid));
  };
  const end = async () => {
    child?.kill();
    await child?.exited;
  };
  const runner: MacosCommandRunner = {
    async runCommand(executable, args) {
      if (executable.endsWith('/plutil')) {
        const plist = textOf(args.at(-1) ?? '');
        const value = new RegExp(`<key>${args[1]}</key>\\s*<string>([^<]*)<`).exec(plist);
        if (args[1] === 'StitchLiveFolder')
          return { exitCode: value ? 0 : 1, stdout: `${value?.[1]}\n`, stderr: '' };
      }
      if (executable.endsWith('/open')) start();
      if (args[0] === 'swiftc' && args.includes('-emit-library'))
        app.flags.push([...args]);
      return mac.runner.runCommand(executable, args);
    },
  };
  /** The host in the running app sees a new build and answers. */
  const host = setInterval(() => {
    const library = next();
    if (mac.processes.size === 0 || library === tried) return;
    if (app.endsNext) {
      app.endsNext = false;
      void end();
    } else if (app.answer !== null) {
      tried = library;
      writeFileSync(join(folder, 'shown'), `${library}\n${app.answer}\n`);
    }
  }, 5);

  const events: MacosInstalledLiveEvent[] = [];
  const waiting: ((event: MacosInstalledLiveEvent) => void)[] = [];
  const stop = new AbortController();
  stop.signal.addEventListener('abort', () => clearInterval(host));
  const begin = (options: Partial<KeepMacosAppLiveOptions> = {}) => {
    const running = keepMacosAppLive({
      app: () => ({
        name: 'Home',
        bundleIdentifier: 'com.example.home',
        version: '1.0.0',
        presence: 'window',
        infoPlist: { NSMicrophoneUsageDescription: 'It listens.' },
        program: {
          kind: 'swift',
          sources: readdirSync(sources)
            .sort()
            .map((name) => join(sources, name)),
          flags: ['-D', 'OWN'],
        },
      }),
      live: { host: [join(kit, 'Host.swift')], app: [join(kit, 'LiveApp.swift')] },
      bundlePath,
      workDirectory: join(root, 'live.noindex'),
      behindArgs: ['--behind'],
      adapter: mac.swap,
      runner,
      signal: stop.signal,
      onEvent(event) {
        if (event.kind === 'building') {
          app.largeBuilds += 1;
          return;
        }
        const listener = waiting.shift();
        if (listener) listener(event);
        else events.push(event);
      },
      ...options,
    });
    sessions.push({ stop, running });
    return running;
  };
  const event = () =>
    new Promise<MacosInstalledLiveEvent>((resolve) => {
      const known = events.shift();
      if (known) resolve(known);
      else waiting.push(resolve);
    });
  const edit = (name: string, text: string) => {
    const heard = event();
    write(name, text);
    return heard;
  };
  const opened = () =>
    mac.calls
      .filter(([command]) => command === '/usr/bin/open')
      .map((command) => command.slice(1));
  return {
    ...{
      root,
      mac,
      bundlePath,
      folder,
      app,
      begin,
      event,
      edit,
      next,
      opened,
      start,
      end,
    },
  };
}

test('the app is replaced by its live form once, and then takes every edit where it runs', async () => {
  const { begin, event, edit, bundlePath, next, app, mac, opened, folder } = setup();
  begin();
  expect((await event()).kind).toBe('started');
  const contents = join(bundlePath, 'Contents');
  expect(textOf(join(contents, 'MacOS', 'Home'))).toContain('HOST');
  // Without the checkout the app still starts.
  const own = textOf(join(contents, 'Resources', 'StitchLiveApp.dylib'));
  expect(own).toContain('one');
  expect(own).toContain('WRAPPER');
  expect(textOf(join(contents, 'Info.plist'))).toContain(folder);
  expect(textOf(join(contents, 'Info.plist'))).toContain('It listens.');
  const signed = mac.calls.find((call) => call.at(-1) === next()) ?? [];
  expect(signed).toContain('runtime');

  const before = [...mac.processes.keys()];
  const first = next();
  expect((await edit('Home.swift', 'two')).kind).toBe('shown');
  // A new file is an edit like any other.
  expect((await edit('Row.swift', 'row')).kind).toBe('shown');
  expect(next()).not.toBe(first);
  expect(textOf(next())).toContain('tworowWRAPPER');
  expect([...mac.processes.keys()]).toEqual(before);
  expect(app.largeBuilds).toBe(1);
  // It did not run, and the person who edits works in another app.
  expect(opened()).toEqual([['-g', bundlePath, '--args', '--behind']]);
  for (const flags of app.flags)
    expect(flags.join(' ')).toContain('-D OWN -emit-library -D STITCH_LIVE_APP');
});

test('a build that fails or is refused leaves the app with the one before', async () => {
  const { begin, event, edit, next, app, mac } = setup();
  begin();
  await event();
  const standing = next();
  expect(await edit('Home.swift', 'SYNTAX ERROR')).toMatchObject({
    kind: 'failed',
    message: expect.stringContaining('expected expression'),
  });
  expect(next()).toBe(standing);
  app.answer = 'not signed by this developer';
  expect(await edit('Home.swift', 'three')).toEqual({
    kind: 'failed',
    message: 'The app keeps the build it has: not signed by this developer',
  });
  expect(mac.processes.size).toBe(1);
});

test('an app the person has closed stays closed, one that broke down is started again', async () => {
  const { begin, event, edit, app, opened, start, end } = setup();
  begin();
  await event();
  await end();
  expect(await edit('Home.swift', 'two')).toEqual({
    kind: 'waiting',
    reason: 'the app does not run; its next start has it',
  });
  expect(opened()).toHaveLength(1);
  start();
  app.endsNext = true;
  expect(await edit('Home.swift', 'three')).toMatchObject({
    kind: 'failed',
    message: expect.stringContaining('The app ended while it took the edit'),
  });
  expect(await edit('Home.swift', 'four')).toMatchObject({
    kind: 'started',
    reason: 'it had ended',
  });
  expect(opened()).toHaveLength(2);
});

test('an edit does not wait behind one the person keeps waiting', async () => {
  const { begin, event, edit, app } = setup();
  begin();
  await event();
  app.answer = null;
  const first = edit('Home.swift', 'two');
  await Bun.sleep(600);
  const second = edit('Home.swift', 'three');
  expect(await first).toEqual({
    kind: 'waiting',
    reason: 'a newer edit is on its way',
  });
  app.answer = 'ok';
  expect((await second).kind).toBe('shown');
});

test('it answers after one time, and another description of the app is another host', async () => {
  const { begin, opened, mac, bundlePath } = setup();
  const kinds: string[] = [];
  const once = (options: Partial<KeepMacosAppLiveOptions> = {}) =>
    begin({ once: true, onEvent: ({ kind }) => kinds.push(kind), ...options });
  await once();
  await once();
  expect(kinds).toEqual(['building', 'started', 'shown']);
  // The person works in another app now.
  mac.front = 1;
  rmSync(join(dirname(dirname(bundlePath)), 'live.noindex', 'host'));
  await once();
  expect(kinds).toEqual(['building', 'started', 'shown', 'started']);
  const behind = ['-g', bundlePath, '--args', '--behind'];
  expect(opened()).toEqual([behind, behind]);
  // An app that was in front comes back there.
  mac.front = null;
  rmSync(join(dirname(dirname(bundlePath)), 'live.noindex', 'host'));
  await once();
  expect(opened().at(-1)).toEqual([bundlePath]);
  await expect(once({ live: { host: [], app: [] } })).rejects.toThrow(
    'macosInstalledLiveSources()',
  );
});
