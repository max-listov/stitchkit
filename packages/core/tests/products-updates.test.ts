/** How an installed program keeps itself up to date: when it looks, waits, installs and gives up. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProductUpdateRecordSchema } from '../src/entrypoints/products';
import {
  createProductUpdates,
  type ProductUpdateEvent,
  type ProductUpdatesOptions,
  productUpdateRecordFile,
  type WaitingProductUpdate,
} from '../src/entrypoints/products/install';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-25T10:00:00.000Z');

let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sk-updates-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface State {
  now: number;
  installed: string | null;
  latest: { version: string; builtAt?: string } | Error;
  /** Why the installer ends without the new version. */
  fails: Error | null;
}
/** An installation of version 1.0.0 whose clock and releases the test moves. */
function installation(options: Partial<ProductUpdatesOptions> = {}) {
  const record = productUpdateRecordFile(join(root, 'update.json'));
  const state: State = {
    ...{ now: START, installed: '1.0.0', latest: { version: '1.0.0' }, fails: null },
  };
  const looks: number[] = [];
  const installs: string[] = [];
  const events: ProductUpdateEvent[] = [];
  const updates = createProductUpdates({
    record,
    installed: () => state.installed,
    async latest() {
      looks.push(state.now - START);
      if (state.latest instanceof Error) throw state.latest;
      return state.latest;
    },
    async install(version) {
      installs.push(version);
      if (state.fails) throw state.fails;
    },
    onEvent: (event) => events.push(event),
    now: () => state.now,
    ...options,
  });
  return {
    ...{ record, state, looks, installs, events, updates },
    async after(ms: number) {
      state.now += ms;
      await updates.run();
      return installs.length;
    },
  };
}

describe('the updates of an installation', () => {
  test('install a newer release, and not the same or an older one', async () => {
    const { after, state, installs, events, record } = installation();
    expect(await after(0)).toBe(0);
    state.latest = { version: '0.9.9' };
    expect(await after(15 * MINUTE)).toBe(0);
    state.latest = { version: '1.0.1', builtAt: '2026-12-25T09:00:00Z' };
    expect(await after(15 * MINUTE)).toBe(1);
    expect(installs).toEqual(['1.0.1']);
    expect(events).toEqual([
      { type: 'found', version: '1.0.1' },
      { type: 'installing', version: '1.0.1', installed: '1.0.0' },
    ]);
    const now = '2026-12-25T10:30:00.000Z';
    expect(record.read()).toEqual({
      ...{ latest: '1.0.1', builtAt: '2026-12-25T09:00:00Z', problem: null },
      ...{ seenAt: now, checkedAt: now },
      attempt: { version: '1.0.1', at: now, problem: null },
    });
  });

  test('look every quarter of an hour or as often as the product says, also after a new start', async () => {
    const { after, looks } = installation();
    for (const wait of [0, MINUTE, 13 * MINUTE, MINUTE, MINUTE]) await after(wait);
    expect(looks).toEqual([0, 15 * MINUTE]);
    // Another process finds the record of the one before.
    const again = installation();
    again.state.now = START + 20 * MINUTE;
    await again.after(0);
    expect(again.looks).toEqual([]);

    const often = installation({ lookEveryMs: MINUTE });
    often.state.now = START + 20 * MINUTE;
    for (const wait of [0, MINUTE, MINUTE]) await often.after(wait);
    expect(often.looks).toEqual([20 * MINUTE, 21 * MINUTE, 22 * MINUTE]);
  });

  test('look at once when the product asks, and install nothing then', async () => {
    const { after, state, updates, looks, installs, record } = installation();
    await after(0);
    state.latest = { version: '2.0.0' };
    await updates.look();
    expect([looks.length, installs, record.read().latest]).toEqual([2, [], '2.0.0']);
    expect(await after(0)).toBe(1);
  });

  test('wait until nobody is disturbed, and say how long', async () => {
    const asked: WaitingProductUpdate[] = [];
    let isQuiet = false;
    const { after, state } = installation({
      async mayInstall(update) {
        asked.push(update);
        return isQuiet || update.waitedMs >= 24 * HOUR;
      },
    });
    expect(await after(0)).toBe(0);
    expect(asked).toEqual([]);
    state.latest = { version: '1.1.0' };
    expect(await after(HOUR)).toBe(0);
    expect(await after(HOUR)).toBe(0);
    expect(asked).toEqual([
      { version: '1.1.0', installed: '1.0.0', waitedMs: 0 },
      { version: '1.1.0', installed: '1.0.0', waitedMs: HOUR },
    ]);
    // The wait starts again with another version, and ends when the product says so.
    state.latest = { version: '1.1.1' };
    await after(HOUR);
    expect(asked.at(-1)?.waitedMs).toBe(0);
    expect(await after(24 * HOUR)).toBe(1);
    isQuiet = true;
    state.latest = { version: '1.2.0' };
    expect(await after(HOUR)).toBe(2);
  });

  test('do not try a version that did not install again at once, but a newer one', async () => {
    const { after, state, record, events } = installation();
    state.latest = { version: '1.1.0' };
    state.fails = new Error('no space\n  left');
    expect(await after(0)).toBe(1);
    expect(record.read().attempt).toMatchObject({ problem: 'no space left' });
    expect(events.at(-1)).toMatchObject({ type: 'failed', cause: state.fails });
    for (const wait of [MINUTE, HOUR, 4 * HOUR]) expect(await after(wait)).toBe(1);
    expect(await after(HOUR)).toBe(2);
    state.latest = { version: '1.1.1' };
    expect(await after(15 * MINUTE)).toBe(3);

    const soon = installation({ retryMs: MINUTE });
    soon.state.now = state.now;
    expect(await soon.after(0)).toBe(0);
    expect(await soon.after(MINUTE)).toBe(1);
  });

  test('remember an installation that ended this process', async () => {
    const first = installation({ install: () => Promise.withResolvers<void>().promise });
    first.state.latest = { version: '1.1.0' };
    void first.after(0);
    while (first.record.read().attempt === null) await Bun.sleep(1);
    // The version before came back, and does not start the same installation again and again.
    const second = installation();
    second.state.latest = { version: '1.1.0' };
    expect(await second.after(MINUTE)).toBe(0);
    expect(await second.after(6 * HOUR)).toBe(1);
  });

  test('restore a program whose file is gone, unless that failed a moment ago', async () => {
    const { after, state } = installation();
    state.latest = { version: '1.0.1' };
    expect(await after(0)).toBe(1);
    state.installed = '1.0.1';
    expect(await after(HOUR)).toBe(1);
    state.installed = null;
    state.fails = new Error('no network');
    expect(await after(0)).toBe(2);
    expect(await after(HOUR)).toBe(2);
  });

  test('keep what they knew when the newest release cannot be read, and say so once', async () => {
    const { after, state, record, events } = installation({ mayInstall: () => false });
    state.latest = { version: '1.1.0' };
    await after(0);
    state.latest = new Error('HTTP 503');
    for (const wait of [HOUR, HOUR]) await after(wait);
    expect(record.read()).toMatchObject({
      ...{ latest: '1.1.0', problem: 'HTTP 503' },
      ...{ seenAt: '2026-12-25T10:00:00.000Z', checkedAt: '2026-12-25T12:00:00.000Z' },
    });
    expect(events.map(({ type }) => type)).toEqual(['found', 'unreadable']);
    state.latest = { version: '1.1.0' };
    await after(HOUR);
    expect(record.read()).toMatchObject({
      problem: null,
      seenAt: '2026-12-25T10:00:00.000Z',
    });
    expect(events).toHaveLength(2);
  });

  test('a release without an exact version is a problem of the release', async () => {
    const { after, state, record } = installation();
    state.latest = { version: 'latest' };
    expect(await after(0)).toBe(0);
    expect(record.read()).toMatchObject({ latest: null });
    expect(record.read().problem).toBeString();
  });

  test('a clock that was set back does not stop the looks', async () => {
    const { after, looks } = installation();
    await after(0);
    await after(-48 * HOUR);
    expect(looks).toHaveLength(2);
  });

  test('two runs at once are one, and a stop is not a failure', async () => {
    const stop = new AbortController();
    const { state, updates, installs, record, events } = installation({
      async install(_, signal) {
        installs.push('one');
        stop.abort(new Error('the service stops'));
        signal?.throwIfAborted();
      },
    });
    state.latest = { version: '1.1.0' };
    const first = updates.run(stop.signal);
    expect(updates.run()).toBe(first);
    await expect(first).rejects.toThrow('the service stops');
    expect(installs).toEqual(['one']);
    expect(record.read().attempt).toMatchObject({ version: '1.1.0', problem: null });
    expect(events.some(({ type }) => type === 'failed')).toBe(false);
  });

  test('refuse a time that is none', () => {
    for (const wrong of [{ lookEveryMs: 0 }, { retryMs: Number.NaN }])
      expect(() => installation(wrong)).toThrow();
  });
});

describe('the record of an installation', () => {
  test('is private, and a damaged one is empty', () => {
    const path = join(root, 'update.json');
    const record = productUpdateRecordFile(path);
    expect(record.read()).toMatchObject({ latest: null, attempt: null });
    record.write({ latest: '1.2.3' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const stored: unknown = JSON.parse(readFileSync(path, 'utf8'));
    expect(ProductUpdateRecordSchema.parse(stored)).toEqual(record.read());
    writeFileSync(path, '{"latest":');
    expect(record.read()).toMatchObject({ latest: null });
  });

  test('that cannot be read is no empty one', () => {
    expect(() => productUpdateRecordFile(root).read()).toThrow('cannot be read');
  });
});
