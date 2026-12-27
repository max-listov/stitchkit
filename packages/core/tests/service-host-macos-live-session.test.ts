/** An app that is worked on, with a compiler made of text and this test as the running app. */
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
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type MacosCommandRunner,
  type MacosLiveEvent,
  type RunMacosAppLiveOptions,
  runMacosAppLive,
} from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';

const roots: string[] = [];
const sessions: { stop: AbortController; running: Promise<void> }[] = [];
afterEach(async () => {
  for (const { stop, running } of sessions.splice(0)) {
    stop.abort();
    await running.catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Waits for what comes over the socket after the event. */
async function until(what: () => boolean): Promise<void> {
  while (!what()) await Bun.sleep(5);
}

/** Answers about files that hold nothing but `func name() { … }` and lines of `let`. */
function parsed(text: string): string {
  const items = [...text.matchAll(/func (\w+)\(\) (\{[^}]*\})/g)].map((found) => {
    const start = found.index;
    const end = start + found[0].length - 1;
    const range = { start: end + 1 - (found[2]?.length ?? 0), end };
    return {
      _kind: 'func_decl',
      range: { start, end },
      name: { base_name: { name: found[1] } },
      body: { _kind: 'brace_stmt', range },
    };
  });
  return JSON.stringify({ _kind: 'source_file', items });
}

const OrderSchema = z.object({
  state: z.unknown().optional(),
  load: z.string().optional(),
  problem: z.string().nullable().optional(),
  leave: z.boolean().optional(),
});
type Order = z.infer<typeof OrderSchema>;

function setup(options: Partial<RunMacosAppLiveOptions> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-live-test-')));
  roots.push(root);
  const directory = join(root, 'App');
  mkdirSync(directory);
  const write = (name: string, text: string) =>
    writeFileSync(join(directory, name), text);
  write('StitchLiveReload.swift', 'let runtime = 1\n');
  write('Home.swift', 'let shape = 1\nfunc body() { one }\n');
  write('Other.swift', 'func foot() { one }\n');

  const mac = createTestMac();
  const compiled: { program: string[]; replacement: string[] } = {
    program: [],
    replacement: [],
  };
  const opened: string[][] = [];
  const orders: Order[] = [];
  const app: {
    refuses: boolean;
    windows: number;
    /** How often the person was told that all of the app is compiled. */
    largeBuilds: number;
    quit?: () => void;
  } = {
    refuses: false,
    windows: 1,
    largeBuilds: 0,
  };
  /** The app calls back over the socket it was given. */
  function start(args: readonly string[]): void {
    opened.push([...args]);
    const path = args.find((arg) => arg.startsWith('STITCH_LIVE_SOCKET='))?.split('=')[1];
    const socket = connect(path ?? '');
    const say = (value: unknown) => socket.write(`${JSON.stringify(value)}\n`);
    // Above every number a system gives out.
    say({ pid: 9_100_000 + opened.length });
    app.quit = () => socket.end();
    let rest = '';
    socket.setEncoding('utf8').on('data', (part) => {
      rest += part;
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        const order = OrderSchema.parse(JSON.parse(line));
        orders.push(order);
        if (order.load) say({ loaded: !app.refuses, reason: 'no such symbol' });
        if (order.leave) {
          say({ state: { place: opened.length }, windows: app.windows });
          socket.end();
        }
      }
    });
  }
  const runner: MacosCommandRunner = {
    async runCommand(executable, args) {
      const said = { exitCode: 0, stdout: '', stderr: '' };
      if (executable.endsWith('/open')) {
        start(args);
        return said;
      }
      if (args[0] !== 'swiftc') return mac.runner.runCommand(executable, args);
      const files = args.filter((arg) => arg.endsWith('.swift'));
      const texts = files.map((path) => readFileSync(path, 'utf8'));
      if (args.includes('-dump-parse'))
        return {
          ...said,
          stdout: texts[0]?.includes('UNREAD') ? '{"items":[' : parsed(texts.join('')),
        };
      const wrong = files.find((_, index) => texts[index]?.includes('WRONG'));
      if (wrong) return { ...said, exitCode: 1, stderr: `${wrong}:2:3: error: WRONG` };
      const isReplacement = args.includes('-emit-library');
      compiled[isReplacement ? 'replacement' : 'program'].push(texts.join('\n'));
      writeFileSync(args[args.indexOf('-o') + 1] ?? '', 'compiled');
      return said;
    },
  };

  const events: MacosLiveEvent[] = [];
  let heard = Promise.withResolvers<MacosLiveEvent>();
  const stop = new AbortController();
  const running = runMacosAppLive({
    workDirectory: join(root, 'live.noindex'),
    app: () => ({
      name: 'Home Dev',
      bundleIdentifier: 'com.example.home.dev',
      version: '1.0.0',
      presence: 'menu-bar',
      program: {
        kind: 'swift',
        sources: readdirSync(directory)
          .sort()
          .map((name) => join(directory, name)),
        generated: { 'Gen.swift': 'let generated = 1\n' },
      },
    }),
    runner,
    signal: stop.signal,
    onEvent(event) {
      if (event.kind === 'building') {
        app.largeBuilds += 1;
        return;
      }
      events.push(event);
      heard.resolve(event);
    },
    ...options,
  });
  sessions.push({ stop, running });
  const next = async () => {
    const event = await heard.promise;
    heard = Promise.withResolvers();
    return event;
  };
  const edit = (name: string, text: string) => {
    write(name, text);
    return next();
  };
  return {
    ...{ root, directory, write, compiled, opened, orders, app },
    running,
    stop,
    next,
    edit,
  };
}

test('new bodies go into the running app, also of several files at once', async () => {
  const { next, write, edit, compiled, opened, orders, root } = setup();
  expect(await next()).toMatchObject({ kind: 'started' });
  expect(opened[0]?.slice(0, 2)).toEqual([
    '-n',
    join(root, 'live.noindex/app/Home Dev.app'),
  ]);
  write('Other.swift', 'func foot() { two }\n');
  expect(await edit('Home.swift', 'let shape = 1\nfunc body() { two }\n')).toMatchObject({
    kind: 'replaced',
    functions: ['body()', 'foot()'],
  });
  expect(compiled.program).toHaveLength(1);
  expect(compiled.replacement[0]).toContain('@_private(sourceFile: "Home.swift")');
  expect(orders.map(({ load }) => load).filter(Boolean)).toHaveLength(1);
});

test('another shape starts the app again where it was, without taking the keyboard', async () => {
  const { next, edit, opened, orders, app } = setup({ args: ['--demo'] });
  await next();
  const reason = 'Home.swift: something outside a function body changed';
  expect(await edit('Home.swift', 'let shape = 2\nfunc body() { one }\n')).toMatchObject({
    kind: 'started',
    reason,
  });
  expect(opened[1]).toContain('-g');
  expect(opened[1]?.slice(-2)).toEqual(['--args', '--demo']);
  const given = () => orders.filter((order) => 'state' in order);
  await until(() => given().length === 2);
  expect(given().map(({ state }) => state)).toEqual([null, { place: 1 }]);
  expect(await edit('New.swift', 'let more = 1\n')).toMatchObject({
    kind: 'started',
    reason: 'the list of files changed',
  });
  // Only the first build compiles all of it.
  expect(app.largeBuilds).toBe(1);
});

test('an app that stood in the menu bar only comes back without a window', async () => {
  const { next, edit, opened, app } = setup();
  await next();
  app.windows = 0;
  await edit('Home.swift', 'let shape = 2\n');
  expect(opened[1]?.slice(-2)).toEqual(['--args', '--menu-only']);
});

test('a build that fails leaves the app alone and tells it about the file of the person', async () => {
  const { next, edit, opened, orders, compiled, directory } = setup();
  await next();
  const failed = await edit('Home.swift', 'let shape = 1\nfunc body() { WRONG }\n');
  expect(failed).toMatchObject({
    kind: 'failed',
    message: expect.stringContaining(`${join(directory, 'Home.swift')}:2:3: error`),
  });
  expect(opened).toHaveLength(1);
  await until(() => orders.some(({ problem }) => problem?.includes('error: WRONG')));
  // The library after a failure must not have the name of one the app already has.
  await edit('Home.swift', 'let shape = 1\nfunc body() { two }\n');
  await edit('Home.swift', 'let shape = 1\nfunc body() { WRONG }\n');
  await edit('Home.swift', 'let shape = 1\nfunc body() { six }\n');
  await until(() => orders.at(-1)?.problem === null);
  const libraries = orders.flatMap(({ load }) => load ?? []);
  expect(new Set(libraries).size).toBe(2);
  for (const library of libraries) expect(existsSync(library)).toBe(true);
  expect(compiled.program).toHaveLength(1);
});

test('what the running app does not take is started anew', async () => {
  const { next, edit, app } = setup();
  await next();
  app.refuses = true;
  expect(await edit('Home.swift', 'let shape = 1\nfunc body() { two }\n')).toMatchObject({
    kind: 'started',
    reason: 'the running app refused it: no such symbol',
  });
});

test('a file whose answer cannot be read starts the app again and says which it is', async () => {
  const { next, edit } = setup();
  await next();
  const unread = 'let odd = 1 // UNREAD\nfunc foot() { one }\n';
  expect((await edit('Other.swift', unread)).kind).toBe('started');
  expect(await edit('Other.swift', unread.replace('one', 'two'))).toMatchObject({
    kind: 'started',
    reason: 'Other.swift: the answer of the Swift compiler about it cannot be read',
  });
});

test('ends when the person quits the app, and with its signal', async () => {
  const quitting = setup({ environment: { HOME_DEMO: '1' } });
  await quitting.next();
  expect(quitting.opened[0]).toContain('HOME_DEMO=1');
  quitting.app.quit?.();
  await quitting.running;
  const stopped = setup();
  await stopped.next();
  stopped.stop.abort();
  await stopped.running;
  expect(stopped.orders.at(-1)?.leave).toBe(true);
});

test('refuses what cannot work', async () => {
  const refused = { code: 'INVALID_CONFIG' };
  await expect(setup({ workDirectory: 'live' }).running).rejects.toMatchObject(refused);
  const { root, directory } = setup();
  const failed: MacosLiveEvent[] = [];
  const stop = new AbortController();
  const run = runMacosAppLive({
    workDirectory: join(root, 'other.noindex'),
    signal: stop.signal,
    runner: createTestMac().runner,
    onEvent: (event) => failed.push(event),
    app: () => ({
      name: 'Home Dev',
      bundleIdentifier: 'com.example.home.dev',
      version: '1.0.0',
      presence: 'menu-bar',
      program: { kind: 'swift', sources: [join(directory, 'Home.swift')] },
    }),
  });
  await expect(run).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
    message: expect.stringContaining('macosLiveSources()'),
  });
});
