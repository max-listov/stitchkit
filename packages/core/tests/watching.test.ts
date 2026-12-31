import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  createWatching,
  type OpenWatch,
  type WatchedChange,
} from '../src/entrypoints/files';
import { watchFileWith } from '../src/files/watch-file';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

const DEAF_MS = 15;

/** The watches of a Mac: when one is opened or closed, nobody hears anything for a moment. */
function mac() {
  let deafUntil = 0;
  let opened = 0;
  const disturb = () => {
    deafUntil = performance.now() + DEAF_MS;
  };
  const openWatch: OpenWatch = (path, options, changed) => {
    opened += 1;
    disturb();
    const watcher = watch(path, options, (event, name) => {
      if (performance.now() >= deafUntil) changed(event, name);
    });
    watcher.once('close', disturb);
    return watcher;
  };
  return {
    watching: createWatching({ openWatch, isOneStream: true }),
    opened: () => opened,
  };
}

function directory(): string {
  const root = mkdtempSync(join(tmpdir(), 'sk-watching-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const replace = (path: string, text: string) => {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
};

describe('watching', () => {
  test('a file that changes all the time leaves the watches beside it alone', async () => {
    const root = directory();
    const { watching, opened } = mac();
    mkdirSync(join(root, 'mine'));
    mkdirSync(join(root, 'other'));
    const file = join(root, 'mine', 'config.json');
    writeFileSync(file, '0');
    let read = '';
    cleanups.push(
      watchFileWith(
        watching,
        file,
        () => {
          read = readFileSync(file, 'utf8');
        },
        { settleMs: 5 },
      ),
    );
    const heard = new Set<string>();
    const neighbour = watching.open(join(root, 'other'), (_event, name) => {
      if (name !== null) heard.add(name);
    });
    cleanups.push(() => neighbour.close());
    await watching.heard();
    const before = opened();
    for (let at = 1; at <= 100; at += 1) {
      replace(file, `${at}`);
      await Bun.sleep(3);
      writeFileSync(join(root, 'other', `${at}`), '');
      await Bun.sleep(3);
    }
    await Bun.sleep(30);
    expect(heard.size).toBe(100);
    expect(read).toBe('100');
    expect(opened()).toBe(before);
  });

  test('what was written while another watch was opened or closed is found by a look', async () => {
    const root = directory();
    const { watching } = mac();
    const file = join(root, 'config.json');
    writeFileSync(file, '0');
    let read = '';
    let calls = 0;
    cleanups.push(
      watchFileWith(
        watching,
        file,
        () => {
          calls += 1;
          read = readFileSync(file, 'utf8');
        },
        { settleMs: 5 },
      ),
    );
    await Bun.sleep(400);
    const before = calls;
    mkdirSync(join(root, 'other'));
    const other = watching.open(join(root, 'other'), () => undefined);
    writeFileSync(file, 'opened');
    await Bun.sleep(10);
    expect(calls).toBe(before);
    const until = performance.now() + 7_000;
    while (read !== 'opened' && performance.now() < until) await Bun.sleep(20);
    expect(read).toBe('opened');
    other.close();
  }, 10_000);

  test('onMissed is told once for many, with the first moment, and at most every everyMs', async () => {
    const root = directory();
    const { watching } = mac();
    const told: { since: number; at: number }[] = [];
    const stop = watching.onMissed((since) => told.push({ since, at: Date.now() }), {
      everyMs: 600,
    });
    const began = Date.now();
    for (let at = 0; at < 5; at += 1) watching.open(root, () => undefined).close();
    await Bun.sleep(450);
    expect(told).toHaveLength(1);
    expect(told[0]?.since).toBeWithin(began, began + 50);
    watching.open(root, () => undefined).close();
    await Bun.sleep(400);
    expect(told).toHaveLength(1);
    await Bun.sleep(350);
    expect(told).toHaveLength(2);
    expect((told[1]?.at ?? 0) - (told[0]?.at ?? 0)).toBeGreaterThanOrEqual(590);
    watching.open(root, () => undefined).close();
    stop();
    await Bun.sleep(700);
    expect(told).toHaveLength(2);
    expect(() => watching.onMissed(() => undefined, { everyMs: 2 ** 31 })).toThrow(
      'everyMs',
    );
  });

  test('onMissed is told while watches come and go without a pause, and once when that is over', async () => {
    const root = directory();
    for (const [everyMs, atLeast] of [
      [400, 3],
      // Less than the time in which nobody hears: it looks at that pace and never in a circle.
      [0, 4],
    ] as const) {
      const { watching } = mac();
      const told: number[] = [];
      const since: number[] = [];
      cleanups.push(
        watching.onMissed(
          (began) => {
            told.push(performance.now());
            since.push(began);
          },
          { everyMs },
        ),
      );
      const start = performance.now();
      while (performance.now() - start < 1_500) {
        watching.open(root, () => undefined).close();
        await Bun.sleep(25);
      }
      const during = told.length;
      const over = performance.now();
      expect(during).toBeWithin(atLeast, 6);
      expect((told[0] ?? 0) - start).toBeLessThan(600);
      await Bun.sleep(800);
      // The one that was due anyway may still come, and then the one that finds what was written last.
      expect(told.length - during).toBeWithin(1, 3);
      expect(told.at(-1)).toBeGreaterThanOrEqual(over + 250);
      const all = told.length;
      await Bun.sleep(600);
      expect(told).toHaveLength(all);
      expect(since).toEqual([...since].sort((one, other) => one - other));
    }
  }, 10_000);

  test('a directory that was replaced is heard by all who listen to it', async () => {
    const path = join(directory(), 'replaced');
    mkdirSync(path);
    const { watching } = mac();
    const first: (string | null)[] = [];
    const second: (string | null)[] = [];
    const one = watching.open(path, (_event, name) => first.push(name));
    cleanups.push(() => one.close());
    await Bun.sleep(30);
    rmSync(path, { recursive: true });
    mkdirSync(path);
    await Bun.sleep(30);
    first.length = 0;
    const two = watching.open(path, (_event, name) => second.push(name));
    await watching.heard();
    // It may have missed something, and is told so.
    expect(first).toEqual([null]);
    writeFileSync(join(path, 'one'), '');
    await Bun.sleep(50);
    expect(first).toContain('one');
    expect(second).toContain('one');
    two.close();
    await watching.heard();
    writeFileSync(join(path, 'two'), '');
    await Bun.sleep(50);
    expect(first).toContain('two');
    expect(second).not.toContain('two');
  });

  test('whoever looks right after an event looks once more, for Bun leaves out an equal one', async () => {
    const path = join(directory(), 'inbox');
    mkdirSync(path);
    const told: WatchedChange[] = [];
    const watches = createWatching({
      isOneStream: false,
      openWatch: (_path, _options, changed) => {
        told.push(changed);
        return { close: () => undefined, on: () => undefined, once: () => undefined };
      },
    });
    const found: boolean[] = [];
    const looked = () => found.push(existsSync(path));
    cleanups.push(watchFileWith(watches, path, looked, { settleMs: 1 }));
    await Bun.sleep(300);
    found.length = 0;
    rmSync(path, { recursive: true });
    for (const tell of [...told]) tell('rename', 'inbox');
    while (found.length === 0) await Bun.sleep(1);
    // Made again, and nobody tells of it.
    mkdirSync(path);
    await Bun.sleep(100);
    expect(found[0]).toBe(false);
    expect(found.at(-1)).toBe(true);
  });

  test('where watches do not disturb each other nobody is told and nobody waits', async () => {
    const root = directory();
    const quiet = createWatching({ isOneStream: false });
    let told = 0;
    cleanups.push(
      quiet.onMissed(
        () => {
          told += 1;
        },
        { everyMs: 0 },
      ),
    );
    const heard = Promise.withResolvers<string | null>();
    mkdirSync(join(root, 'below'));
    const watcher = quiet.open(root, (_event, name) => heard.resolve(name), {
      recursive: true,
      persistent: false,
    });
    const at = performance.now();
    await quiet.heard();
    expect(performance.now() - at).toBeLessThan(50);
    writeFileSync(join(root, 'below', 'file'), '');
    expect(await heard.promise).toContain('below');
    watcher.close();
    watcher.close();
    await Bun.sleep(350);
    expect(told).toBe(0);
  });

  test('persistent: false lets the process end', () => {
    for (const [persistent, code] of [
      [false, 0],
      [true, 7],
    ] as const) {
      const script = `import { watching } from '${join(import.meta.dir, '../src/entrypoints/files')}';
        watching.open('${tmpdir()}', () => undefined, { persistent: ${persistent} });
        setTimeout(() => process.exit(7), 600).unref();`;
      expect(Bun.spawnSync([process.execPath, '-e', script]).exitCode).toBe(code);
    }
  });

  test('no other source file opens a watch by itself', () => {
    const source = join(import.meta.dir, '../src');
    const own = readdirSync(source, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .filter((name) =>
        /import \{[^}]*\bwatch\b[^}]*\} from 'node:fs'/.test(
          readFileSync(join(source, name), 'utf8'),
        ),
      )
      .map((name) => relative('.', name));
    expect(own).toEqual(['files/watching.ts']);
  });
});
