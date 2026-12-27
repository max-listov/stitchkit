import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '../src/browser/api-error';
import { AppError } from '../src/contract/errors';
import { createTestMac } from '../src/entrypoints/testing/macos';
import type { MacosCommandRunner } from '../src/service-host/macos/runner';
import { findMacosWindowItem } from '../src/service-host/macos/show/named-item';
import { askMacosWindow } from '../src/service-host/macos/show/open-app';
import {
  createMacosWindowAsks,
  type MacosWindowAsk,
  type MacosWindowTold,
} from '../src/service-host/macos/show/window-asks';
import { instanceOf } from './support/narrow';

interface Place {
  screen: string;
  item: string | null;
}
const lamp: Place = { screen: 'devices', item: 'lamp' };
const describePlace = ({ screen, item }: Place) =>
  [screen, item].filter(Boolean).join(': ');

async function refused(work: Promise<unknown>): Promise<AppError> {
  const caught = await work.then(
    () => null,
    (error: unknown) => error,
  );
  return instanceOf(caught, AppError);
}

function windowOf(options: { answerMs?: number; startHint?: string } = {}) {
  const asks = createMacosWindowAsks<Place>({ describe: describePlace, ...options });
  const end = new AbortController();
  /** An app that answers each ask. */
  const open = (
    answer: (ask: MacosWindowAsk<Place>) => Partial<MacosWindowTold<Place>>,
  ) => {
    const heard: MacosWindowAsk<Place>[] = [];
    const done = (async () => {
      for await (const ask of asks.listen(end.signal)) {
        heard.push(ask);
        asks.tell({
          request: ask.request,
          stands: 'behind',
          place: ask.place,
          busy: false,
          ...answer(ask),
        });
      }
    })();
    return { heard, done };
  };
  return { asks, open, close: () => end.abort() };
}

describe('createMacosWindowAsks', () => {
  test('answers what the window shows after it was asked', async () => {
    const { asks, open, close } = windowOf();
    const app = open(() => ({ stands: 'front' }));
    expect(await asks.show(lamp, { front: true })).toEqual({
      stands: 'front',
      place: lamp,
    });
    expect(app.heard).toEqual([
      { request: expect.any(String), place: lamp, front: true },
    ]);
    close();
    await app.done;
  });

  test('a look without an app finds a closed window, and a place needs the app', async () => {
    const { asks } = windowOf({ startHint: 'Start it: home app install' });
    expect(await asks.show(null)).toEqual({ stands: 'closed', place: null });
    for (const work of [asks.show(lamp), asks.show(null, { front: true })]) {
      const error = await refused(work);
      expect([error.code, error.status, error.hint]).toEqual([
        'APP_NOT_OPEN',
        503,
        'Start it: home app install',
      ]);
    }
  });

  test('a window that shows something else is a refusal in the words of the product', async () => {
    const { asks, open, close } = windowOf();
    open(({ request }) => ({ request, place: { screen: 'home', item: null } }));
    const error = await refused(asks.show(lamp));
    expect([error.code, error.status]).toEqual(['WINDOW_ELSEWHERE', 409]);
    expect(error.message).toBe('The window did not open it. It shows home.');
    close();
  });

  test('a sheet that a person fills in stays', async () => {
    const { asks, open, close } = windowOf();
    open(() => ({ busy: true, place: null }));
    expect((await refused(asks.show(lamp))).code).toBe('WINDOW_BUSY');
    close();
  });

  test('an app that does not answer is given up, and its late answer hurts nobody', async () => {
    const { asks, open, close } = windowOf({ answerMs: 20 });
    const app = open(() => ({ request: 'another' }));
    const error = await refused(asks.show(lamp));
    expect([error.code, error.status]).toEqual(['APP_SILENT', 504]);
    const [ask] = app.heard;
    asks.tell({ request: ask?.request ?? '', stands: 'front', place: lamp, busy: false });
    close();
  });

  test('a wait that no timer can keep is refused at once', () => {
    for (const answerMs of [0, 1.5, Number.NaN, 2 ** 31])
      expect(() => windowOf({ answerMs })).toThrow('createMacosWindowAsks answerMs');
  });

  test('an app that stopped listening is gone', async () => {
    const { asks, open, close } = windowOf();
    const app = open(() => ({}));
    await asks.show(lamp);
    close();
    await app.done;
    expect((await refused(asks.show(lamp))).code).toBe('APP_NOT_OPEN');
  });
});

describe('findMacosWindowItem', () => {
  const items = [
    { id: 'a1', name: 'Lamp' },
    { id: 'a2', name: 'Desk lamp', aliases: ['Office'] },
    { id: 'a3', name: 'Fan' },
  ];

  test('takes the ID, the whole name, another name, and then a part of one', () => {
    const named = ['a2', ' lamp ', 'office', 'desk', 'FAN'];
    expect(named.map((name) => findMacosWindowItem(items, name).id)).toEqual([
      'a2',
      'a1',
      'a2',
      'a2',
      'a3',
    ]);
  });

  test('without a name it is the only one, and several are asked about', () => {
    expect(findMacosWindowItem(items.slice(0, 1), undefined).id).toBe('a1');
  });

  test('says what there is when the name fits nothing or several', () => {
    const refusal = (named: string | undefined, among = items) => {
      try {
        return findMacosWindowItem(among, named).id;
      } catch (error) {
        const { code, hint } = instanceOf(error, AppError);
        return [code, hint];
      }
    };
    expect(refusal(undefined)).toEqual([
      'ITEM_NEEDED',
      'There is: Lamp (a1), Desk lamp (a2), Fan (a3)',
    ]);
    expect(refusal(undefined, [])).toEqual([
      'ITEM_NEEDED',
      'There is nothing to open yet.',
    ]);
    expect(refusal('door')).toEqual([
      'ITEM_NOT_FOUND',
      'There is: Lamp (a1), Desk lamp (a2), Fan (a3)',
    ]);
    expect(refusal('a')).toEqual([
      'ITEM_NOT_CLEAR',
      'There is: Lamp (a1), Desk lamp (a2), Fan (a3)',
    ]);
    expect(refusal(' ')).toEqual(refusal('door'));
    expect(refusal('door', [])).toEqual([
      'ITEM_NOT_FOUND',
      'There is nothing to open yet.',
    ]);
    const many = Array.from({ length: 23 }, (_, at) => ({
      id: `b${at}`,
      name: `Board ${at}`,
    }));
    expect(refusal('door', many)).toEqual([
      'ITEM_NOT_FOUND',
      expect.stringMatching(/Board 19 \(b19\), and 3 more$/),
    ]);
  });
});

describe('askMacosWindow', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** What stands at the place of the app. */
  function place(options: { installed?: boolean; runs?: boolean; opens?: boolean } = {}) {
    const { installed = true, runs = false, opens = true } = options;
    const root = mkdtempSync(join(tmpdir(), 'sk-show-'));
    roots.push(root);
    const bundlePath = join(root, 'Home.app');
    const program = join(bundlePath, 'Contents', 'MacOS', 'Home');
    if (installed) {
      mkdirSync(join(bundlePath, 'Contents'), { recursive: true });
      const keys = {
        CFBundleIdentifier: 'com.example.home',
        CFBundleExecutable: 'Home',
        CFBundleShortVersionString: '1.0.0',
      };
      const entries = Object.entries(keys).map(
        ([key, value]) => `<key>${key}</key><string>${value}</string>`,
      );
      writeFileSync(
        join(bundlePath, 'Contents', 'Info.plist'),
        `<plist version="1.0"><dict>${entries.join('')}</dict></plist>`,
      );
    }
    const mac = createTestMac();
    if (runs) mac.processes.set(700, { command: program });
    const started: string[][] = [];
    const runner: MacosCommandRunner = {
      async runCommand(executable, args, given) {
        if (executable !== '/usr/bin/open')
          return mac.runner.runCommand(executable, args, given);
        started.push([...args]);
        return opens
          ? { exitCode: 0, stdout: '', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'LSOpenURLs failed' };
      },
    };
    const app = { bundlePath, bundleIdentifier: 'com.example.home', runner };
    return { app, bundlePath, started };
  }
  /** The service refuses until the app listens. */
  function asked(after: number) {
    let count = 0;
    return async () => {
      count += 1;
      if (count <= after) throw new ApiError('APP_NOT_OPEN', { status: 503 });
      return `shown after ${count}`;
    };
  }

  test('an app that listens is only asked', async () => {
    const { app, started } = place();
    expect(await askMacosWindow({ ask: asked(0), app })).toBe('shown after 1');
    expect(started).toEqual([]);
  });

  test('a closed app is started behind, without its window, and asked again', async () => {
    const { app, started, bundlePath } = place();
    expect(await askMacosWindow({ ask: asked(2), app })).toBe('shown after 3');
    expect(started).toEqual([['-g', bundlePath, '--args', '--menu-only']]);
    await askMacosWindow({ ask: asked(1), app, quietArgs: ['--quiet'] });
    expect(started[1]).toEqual(['-g', bundlePath, '--args', '--quiet']);
  });

  test('an app that runs is waited for and never started', async () => {
    const { app, started } = place({ runs: true });
    expect(await askMacosWindow({ ask: asked(1), app })).toBe('shown after 2');
    const updateHint = 'Update it: home app install';
    const error = await refused(
      askMacosWindow({ ask: asked(Infinity), app, startMs: 10, updateHint }),
    );
    expect([error.code, error.message, error.hint]).toEqual([
      'APP_SILENT',
      'The app runs and does not listen to this command.',
      updateHint,
    ]);
    expect(started).toEqual([]);
  });

  test('a wait that no timer can keep is refused before anybody is asked', async () => {
    const { app } = place();
    const ask = async () => {
      throw new Error('asked');
    };
    await expect(askMacosWindow({ ask, app, startMs: Number.NaN })).rejects.toThrow(
      'askMacosWindow startMs',
    );
  });

  test('without an app the refusal of the service stands', async () => {
    const { app, started } = place({ installed: false });
    await expect(askMacosWindow({ ask: asked(9), app })).rejects.toBeInstanceOf(ApiError);
    expect(started).toEqual([]);
  });

  test('any other refusal is the answer', async () => {
    const { app, started } = place();
    const ask = async () => {
      throw new AppError('WINDOW_BUSY');
    };
    expect((await refused(askMacosWindow({ ask, app }))).code).toBe('WINDOW_BUSY');
    expect(started).toEqual([]);
  });

  test('macOS that does not start the app says why', async () => {
    const { app } = place({ opens: false });
    const error = await refused(askMacosWindow({ ask: asked(9), app }));
    expect(error.code).toBe('APP_NOT_STARTED');
    expect(error.message).toContain('LSOpenURLs failed');
  });
});
