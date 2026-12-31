import { afterEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createWatching, type WatchedChange, watchFile } from '../src/entrypoints/files';
import { watchFileWith } from '../src/files/watch-file';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

/** The look that follows each start is over after this time. */
const QUIET_MS = 330;

function watched(name = 'config.json', settleMs = 10) {
  const root = mkdtempSync(join(tmpdir(), 'sk-watch-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, name);
  let calls = 0;
  let wake: (() => void) | undefined;
  const start = (options: Parameters<typeof watchFile>[2] = {}) => {
    const stop = watchFile(
      path,
      () => {
        calls += 1;
        wake?.();
      },
      { settleMs, ...options },
    );
    cleanups.push(stop);
    return stop;
  };
  const text = () => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  };
  /** Resolves when a call finds this in the file. */
  const reads = async (wanted: string | undefined) => {
    for (;;) {
      const next = new Promise<void>((resolve) => {
        wake = resolve;
      });
      await next;
      if (text() === wanted) return;
    }
  };
  return { root, path, start, reads, calls: () => calls };
}

const replace = (path: string, text: string) => {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
};

describe('watchFile', () => {
  test('tells of a file that is made, written, replaced and removed', async () => {
    const it = watched();
    it.start();
    for (const [change, wanted] of [
      [() => writeFileSync(it.path, 'made'), 'made'],
      [() => writeFileSync(it.path, 'written'), 'written'],
      [() => appendFileSync(it.path, '!'), 'written!'],
      [() => replace(it.path, 'replaced'), 'replaced'],
      // The watchers were set anew after each change, and hear the next one too.
      [() => replace(it.path, 'again'), 'again'],
      [() => rmSync(it.path), undefined],
      [() => writeFileSync(it.path, 'back'), 'back'],
    ] as const) {
      const heard = it.reads(wanted);
      change();
      await heard;
    }
  });

  test('is silent while nothing happens, and for its neighbours', async () => {
    const it = watched();
    writeFileSync(it.path, 'one');
    it.start();
    await Bun.sleep(QUIET_MS);
    const before = it.calls();
    // One look after the start, and no other.
    expect(before).toBe(1);
    for (let at = 0; at < 20; at += 1) writeFileSync(join(it.root, 'neighbour'), `${at}`);
    await Bun.sleep(QUIET_MS);
    expect(it.calls()).toBe(before);
  });

  test('a burst is read once, and one that does not end is read too', async () => {
    const it = watched('config.json', 60);
    writeFileSync(it.path, '');
    it.start();
    await Bun.sleep(QUIET_MS);
    const before = it.calls();
    const heard = it.reads('xxxxx');
    for (let at = 0; at < 5; at += 1) appendFileSync(it.path, 'x');
    await heard;
    expect(it.calls()).toBe(before + 1);
    const writing = setInterval(() => appendFileSync(it.path, 'y'), 5);
    cleanups.push(() => clearInterval(writing));
    await Bun.sleep(250);
    expect(it.calls()).toBeGreaterThan(before + 2);
  });

  test('follows a directory that is not there yet, goes, and comes back', async () => {
    const it = watched('one/two/config.json');
    it.start();
    for (const text of ['first', 'second']) {
      const heard = it.reads(text);
      mkdirSync(dirname(it.path), { recursive: true });
      writeFileSync(it.path, text);
      await heard;
      const gone = it.reads(undefined);
      rmSync(join(it.root, 'one'), { recursive: true });
      await gone;
    }
  });

  test('hears that its directory was replaced as a whole where that directory does not say so', async () => {
    const it = watched('release/config.json');
    const release = dirname(it.path);
    mkdirSync(release);
    writeFileSync(it.path, 'old');
    // A Mac tells who listens to a directory nothing of that directory itself.
    const watches = createWatching({
      openWatch: (path, options, changed) =>
        watch(path, options, (event, name) => {
          if (name !== basename(path)) changed(event, name);
        }),
    });
    const seen: string[] = [];
    const look = () => seen.push(readFileSync(it.path, 'utf8'));
    cleanups.push(watchFileWith(watches, it.path, look, { settleMs: 10 }));
    await Bun.sleep(QUIET_MS);
    for (const text of ['new', 'newest']) {
      const next = join(it.root, 'next');
      mkdirSync(next);
      writeFileSync(join(next, 'config.json'), text);
      renameSync(release, join(it.root, `before-${text}`));
      renameSync(next, release);
      await Bun.sleep(QUIET_MS);
      expect(seen.at(-1)).toBe(text);
      writeFileSync(it.path, `${text}, written`);
      await Bun.sleep(QUIET_MS);
      expect(seen.at(-1)).toBe(`${text}, written`);
    }
  });

  test('does not hear of itself where a directory is told of for what is made in it', async () => {
    const it = watched('inbox/state.json');
    const inbox = dirname(it.path);
    mkdirSync(inbox);
    writeFileSync(it.path, 'one');
    // A Mac says the name of the directory for each entry that comes and goes in it, to who listens
    // to it and to who listens to the one above.
    const above = new Set<WatchedChange>();
    const watches = createWatching({
      openWatch: (path, options, changed) => {
        if (path !== inbox) above.add(changed);
        const own = watch(path, options, (event, name) => {
          changed(event, name);
          if (path === inbox)
            for (const tell of [changed, ...above]) tell('rename', 'inbox');
        });
        own.once('close', () => above.delete(changed));
        return own;
      },
    });
    const calls = { file: 0, entries: 0 };
    // Whoever reads the entries holds a lock beside them meanwhile.
    const lock = (what: keyof typeof calls) => () => {
      calls[what] += 1;
      const path = join(inbox, `.lock-${what}`);
      writeFileSync(path, '');
      rmSync(path);
    };
    const isEntry = (name: string) => name.endsWith('.json');
    const settle = { settleMs: 1 };
    cleanups.push(
      watchFileWith(watches, it.path, lock('file'), settle),
      watchFileWith(watches, inbox, lock('entries'), settle, isEntry),
    );
    lock('file')();
    lock('entries')();
    await Bun.sleep(QUIET_MS);
    const { file, entries } = calls;
    lock('file')();
    await Bun.sleep(QUIET_MS);
    expect(calls).toEqual({ file: file + 1, entries });
    // Another directory in its place is still heard, and what is written there too.
    renameSync(inbox, join(it.root, 'before'));
    mkdirSync(inbox);
    await Bun.sleep(QUIET_MS);
    expect(calls.file).toBeGreaterThan(file + 1);
    expect(calls.entries).toBeGreaterThan(entries);
    const before = { ...calls };
    writeFileSync(it.path, 'two');
    await Bun.sleep(QUIET_MS);
    expect(calls.file).toBeGreaterThan(before.file);
    expect(calls.entries).toBeGreaterThan(before.entries);
  });

  test('follows a link, its target and a link among the directories', async () => {
    const it = watched('live/config.json');
    for (const version of ['v1', 'v2']) {
      mkdirSync(join(it.root, version));
      writeFileSync(join(it.root, version, 'real.json'), version);
      symlinkSync('real.json', join(it.root, version, 'config.json'));
    }
    symlinkSync('v1', join(it.root, 'live'));
    it.start();
    const rewritten = it.reads('v1 rewritten');
    writeFileSync(join(it.root, 'v1', 'real.json'), 'v1 rewritten');
    await rewritten;
    // The way a mounted configuration is changed: all of it at once.
    const swapped = it.reads('v2');
    symlinkSync('v2', join(it.root, 'live.new'));
    renameSync(join(it.root, 'live.new'), join(it.root, 'live'));
    await swapped;
    const after = it.reads('v2 rewritten');
    writeFileSync(join(it.root, 'v2', 'real.json'), 'v2 rewritten');
    await after;
  });

  test('says once that it cannot watch, and nothing after it was stopped', async () => {
    const errors: unknown[] = [];
    const stop = watchFile(`/${'x'.repeat(300)}`, () => undefined, {
      onError: (error) => errors.push(error),
    });
    expect(String(errors)).toContain('ENAMETOOLONG');
    expect(errors).toHaveLength(1);
    stop();
    const it = watched();
    const end = it.start();
    writeFileSync(it.path, 'late');
    end();
    await Bun.sleep(QUIET_MS);
    expect(it.calls()).toBe(0);
  });

  test('keepAlive: false lets the process end', async () => {
    const script = (keepAlive: boolean) =>
      `import { watchFile } from '${join(import.meta.dir, '../src/entrypoints/files')}';
       watchFile('/tmp/sk-nobody.json', () => undefined, { keepAlive: ${keepAlive} });
       ${keepAlive ? 'setTimeout(() => process.exit(7), 600).unref();' : ''}`;
    for (const [keepAlive, code] of [
      [false, 0],
      [true, 7],
    ] as const)
      expect(Bun.spawnSync(['bun', '-e', script(keepAlive)]).exitCode).toBe(code);
  });
});
