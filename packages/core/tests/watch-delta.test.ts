/**
 * Differences on a watched read: the saving, the reassembly, and the refusals.
 *
 * The property test is the load-bearing one. Examples prove the cases somebody
 * thought of, and the cases that break a diff are the ones nobody thinks of —
 * an array that shifted by one, a key whose value became `null`, an element that
 * moved from the end to the middle. It was falsified before it was trusted: with
 * the array copy off by one element it fails within the first few hundred pairs.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import {
  createWatchHub,
  type WatchSubscriber,
  watchKey,
} from '../src/application/watch-hub';
import * as canonicalJson from '../src/internal/canonical-json';
import { serializeCanonicalJson } from '../src/internal/canonical-json';
import { argumentsDigest } from '../src/internal/stable-digest';
import type { WatchStateFrame, WatchValueFrame } from '../src/live/watch-contract';
import { applyWatchDelta, watchDeltaWins, watchDiff } from '../src/live/watch-delta';

const notes = { service: 'notes', action: 'list' } as const;

function recorder(): WatchSubscriber & {
  values: WatchValueFrame[];
  held: () => unknown;
} {
  const values: WatchValueFrame[] = [];
  let held: unknown;
  return {
    values,
    held: () => held,
    value: (frame) => {
      values.push(frame);
      if (frame.kind === 'full') held = frame.value;
      else if (frame.kind === 'delta') held = applyWatchDelta(held, frame.delta);
    },
    state: (_frame: WatchStateFrame) => undefined,
  };
}

function topics() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    subscribe(topic: string, listener: () => void) {
      const set = listeners.get(topic) ?? new Set();
      listeners.set(topic, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    announce(topic: string) {
      for (const listener of listeners.get(topic) ?? []) listener();
    },
  };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  await Bun.sleep(2);
}

const sig = (value: unknown) => serializeCanonicalJson(value);

/** A list answer of roughly the size the hub was measured on: ~75 KB. */
function bigList(stamp: string): { items: { id: string; body: string; seen: string }[] } {
  return {
    items: Array.from({ length: 300 }, (_, index) => ({
      id: `note-${index}`,
      body: 'x'.repeat(200),
      seen: index === 7 ? stamp : '2026-09-15T00:00:00.000Z',
    })),
  };
}

describe('a difference carries the news, not the answer', () => {
  test('a prepended window sends delta, serves fresh subscribers and resumes an older baseline', async () => {
    const bus = topics();
    let value = Array.from({ length: 100 }, (_, i) => ({
      id: `entry-${i}`,
      payload: String(i).repeat(400),
    }));
    const original = value;
    const hub = createWatchHub({
      read: async () => value,
      watchable: () => true,
      invalidatedBy: () => ['notes'],
      subscribe: bus.subscribe,
      deltaMemoryBytes: 2_097_152,
      holdMs: 5_000,
    });
    try {
      const key = watchKey(notes, {});
      const subscriber = recorder();
      hub.attach(subscriber).open(key, {});
      await settle();
      const initial = subscriber.values.at(-1);
      if (initial?.kind !== 'full') throw new Error('expected initial full frame');

      value = [{ id: 'new', payload: 'new'.repeat(400) }, ...value.slice(0, -1)];
      bus.announce('notes');
      await settle();
      expect(subscriber.values.map((frame) => frame.kind)).toEqual(['full', 'delta']);
      expect(subscriber.held()).toEqual(value);
      expect(JSON.stringify(subscriber.values.at(-1)).length).toBeLessThan(
        JSON.stringify(value).length * 0.05,
      );

      const fresh = recorder();
      hub.attach(fresh).open(key, {});
      await settle();
      expect(fresh.values.at(-1)?.kind).toBe('full');
      expect(fresh.held()).toEqual(value);

      const resumed = recorder();
      // The reconnecting client still holds the original full answer.
      resumed.value(initial);
      hub.attach(resumed).open(
        key,
        {},
        {
          revision: initial.revision,
          fingerprint: initial.fingerprint,
        },
      );
      await settle();
      const catchup = resumed.values.at(-1);
      if (catchup?.kind !== 'delta') throw new Error('expected catch-up delta');
      expect(applyWatchDelta(original, catchup.delta)).toEqual(value);
      expect(resumed.held()).toEqual(value);

      value = [{ id: 'replacement', payload: 'short' }];
      bus.announce('notes');
      await settle();
      expect(subscriber.values.at(-1)?.kind).toBe('full');
      expect(subscriber.held()).toEqual(value);
    } finally {
      hub.close();
    }
  });

  test('a 75 KB answer with one field changed crosses as a frame under 1 KB', async () => {
    const bus = topics();
    let stamp = '2026-09-15T01:00:00.000Z';
    const hub = createWatchHub({
      read: async () => bigList(stamp),
      watchable: () => true,
      invalidatedBy: () => ['notes'],
      subscribe: bus.subscribe,
    });
    const subscriber = recorder();
    const watcher = hub.attach(subscriber);
    watcher.open(watchKey(notes, {}), {});
    await settle();

    const first = subscriber.values.at(-1);
    expect(first?.kind).toBe('full');
    // The denominator, asserted rather than assumed: a saving measured against
    // an answer that turned out to be small would prove nothing.
    expect(JSON.stringify(bigList(stamp)).length).toBeGreaterThan(70_000);

    stamp = '2026-09-15T01:00:15.000Z';
    bus.announce('notes');
    await settle();

    const second = subscriber.values.at(-1);
    expect(second?.kind).toBe('delta');
    expect(JSON.stringify(second).length).toBeLessThan(1024);
    expect(sig(subscriber.held())).toBe(sig(bigList(stamp)));
    hub.close();
  });

  test('a subscriber returning with the current answer is told nothing changed', async () => {
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ notes: [1, 2, 3] }),
      watchable: () => true,
      invalidatedBy: () => ['notes'],
      subscribe: bus.subscribe,
      // Resuming needs the key to still be there. `holdMs` is what keeps it
      // through a reconnection, and a hub that drops a key the instant its last
      // subscriber leaves has nothing to resume against — asserted below.
      holdMs: 5_000,
    });
    const key = watchKey(notes, {});
    const first = recorder();
    const firstWatcher = hub.attach(first);
    firstWatcher.open(key, {});
    await settle();
    const held = first.values.at(-1);
    expect(held?.kind).toBe('full');
    firstWatcher.detach();

    // The same page, back on a new socket, offering what it still holds.
    const again = recorder();
    const againWatcher = hub.attach(again);
    againWatcher.open(
      key,
      {},
      {
        revision: held?.revision ?? 0,
        fingerprint: held?.fingerprint ?? '',
      },
    );
    await settle();
    expect(again.values.at(-1)?.kind).toBe('unchanged');
    expect(again.values.every((frame) => frame.kind !== 'full')).toBe(true);
    againWatcher.detach();
    hub.close();
  });

  test('a key dropped before the subscriber returns cannot resume, and says so with a value', async () => {
    // The limit, stated as a test so it is not discovered in production: with no
    // hold window and no other subscriber, the last `detach` releases the source
    // and the hub forgets the answer, the revision and the identity with it. A
    // reconnecting page then pays the whole value once. An application that
    // wants reconnections to be cheap sets `holdMs` past its reconnect delay.
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ notes: [1, 2, 3] }),
      watchable: () => true,
      invalidatedBy: () => ['notes'],
      subscribe: bus.subscribe,
    });
    const key = watchKey(notes, {});
    const first = recorder();
    const firstWatcher = hub.attach(first);
    firstWatcher.open(key, {});
    await settle();
    const held = first.values.at(-1);
    firstWatcher.detach();
    expect(hub.size()).toBe(0);

    const again = recorder();
    const againWatcher = hub.attach(again);
    againWatcher.open(
      key,
      {},
      {
        revision: held?.revision ?? 0,
        fingerprint: held?.fingerprint ?? '',
      },
    );
    await settle();
    expect(again.values.at(-1)?.kind).toBe('full');
    againWatcher.detach();
    hub.close();
  });

  test('a fingerprint that matches nothing is answered with the whole value', async () => {
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ notes: [1] }),
      watchable: () => true,
      invalidatedBy: () => ['notes'],
      subscribe: bus.subscribe,
    });
    const subscriber = recorder();
    const watcher = hub.attach(subscriber);
    // A value from a previous life of this key: a plausible revision, an
    // identity the hub has never held.
    watcher.open(watchKey(notes, {}), {}, { revision: 1, fingerprint: 'f'.repeat(32) });
    await settle();
    expect(subscriber.values.at(-1)?.kind).toBe('full');
    hub.close();
  });

  test('a hub told to keep no history sends values, never differences', async () => {
    const bus = topics();
    let stamp = 'a';
    const hub = createWatchHub({
      read: async () => bigList(stamp),
      watchable: () => true,
      invalidatedBy: () => ['notes'],
      subscribe: bus.subscribe,
      deltaMemoryBytes: 0,
    });
    const subscriber = recorder();
    hub.attach(subscriber).open(watchKey(notes, {}), {});
    await settle();
    stamp = 'b';
    bus.announce('notes');
    await settle();
    expect(subscriber.values.map((frame) => frame.kind)).toEqual(['full', 'full']);
    hub.close();
  });
});

describe('rebuilding is exact', () => {
  test('apply(previous, diff(previous, next)) is next, over random pairs', () => {
    const random = (depth = 0): unknown => {
      const pick = Math.floor(Math.random() * (depth > 2 ? 5 : 8));
      if (pick === 0) return Math.floor(Math.random() * 10);
      if (pick === 1) return Math.random() < 0.5;
      if (pick === 2) return null;
      if (pick === 3) return ['a', 'b', 'c', 'd'][Math.floor(Math.random() * 4)];
      if (pick === 4) return `t${Math.floor(Math.random() * 1000)}`;
      if (pick === 5) {
        return Array.from({ length: Math.floor(Math.random() * 6) }, () =>
          random(depth + 1),
        );
      }
      const object: Record<string, unknown> = {};
      for (const key of ['x', 'y', 'z', 'w'].slice(0, Math.floor(Math.random() * 5))) {
        if (Math.random() < 0.8) object[key] = random(depth + 1);
      }
      return object;
    };

    let differed = 0;
    for (let round = 0; round < 3000; round += 1) {
      const previous = random();
      // Half the pairs are a copy, so "no difference" is exercised as often as a
      // difference: a diff that never returned `undefined` would still pass a
      // test built only from unequal pairs.
      const next = Math.random() < 0.5 ? random() : JSON.parse(JSON.stringify(previous));
      const delta = watchDiff(previous, next);
      if (delta === undefined) {
        expect(sig(previous)).toBe(sig(next));
        continue;
      }
      differed += 1;
      expect(sig(applyWatchDelta(previous, delta))).toBe(sig(next));
    }
    expect(differed).toBeGreaterThan(500);
  });

  test('an array that slid by one element costs one op, not a rewrite', () => {
    const previous = Array.from({ length: 50 }, (_, index) => ({ id: index }));
    const next = [...previous.slice(1), { id: 50 }];
    const delta = watchDiff(previous, next);
    if (delta === undefined)
      throw new Error('two different arrays produced no difference');
    expect(delta).toEqual({
      t: 'arr',
      ops: [
        { o: 'copy', from: 1, count: 49 },
        { o: 'put', v: { id: 50 } },
      ],
    });
    expect(applyWatchDelta(previous, delta)).toEqual(next);
  });

  test('a wholesale replacement loses the size comparison and is not sent', () => {
    const previous = Array.from({ length: 30 }, (_, index) => ({ id: index }));
    const next = Array.from({ length: 30 }, (_, index) => ({ other: `${index}` }));
    const delta = watchDiff(previous, next);
    if (delta === undefined)
      throw new Error('two different arrays produced no difference');
    expect(watchDeltaWins(delta, next)).toBe(false);
  });

  test('a difference applied to the wrong base throws rather than inventing an answer', () => {
    const delta = watchDiff([1, 2, 3], [2, 3, 4]);
    if (delta === undefined)
      throw new Error('two different arrays produced no difference');
    expect(() => applyWatchDelta([1], delta)).toThrow();
  });

  test('the fingerprint is the value, whatever order its keys arrive in', () => {
    expect(argumentsDigest({ value: { a: 1, b: 2 } })).toBe(
      argumentsDigest({ value: { b: 2, a: 1 } }),
    );
  });

  test('skips canonical serialization on Object.is subtrees and preserves canonical parity', () => {
    const spy = spyOn(canonicalJson, 'serializeCanonicalJson');
    try {
      const requireDelta = (delta: ReturnType<typeof watchDiff>) => {
        if (delta === undefined) throw new Error('expected a difference');
        return delta;
      };

      // Shared object subtree + changed primitive: O(1) Object.is skip (0 property reads, 0 serializations).
      let guardedReads = 0;
      const guardedShared = {
        get deep() {
          guardedReads += 1;
          return [1, 2, 3];
        },
      };
      spy.mockClear();
      expect(watchDiff(guardedShared, guardedShared)).toBeUndefined();
      expect(guardedReads).toBe(0);
      const objDelta = requireDelta(
        watchDiff(
          { shared: guardedShared, count: 1 },
          { shared: guardedShared, count: 2 },
        ),
      );
      expect(guardedReads).toBe(0);
      expect(spy.mock.calls.length).toBe(0);
      expect(objDelta).toEqual({ t: 'obj', set: { count: { t: 'set', v: 2 } } });
      expect(applyWatchDelta({ shared: guardedShared, count: 1 }, objDelta)).toEqual({
        shared: guardedShared,
        count: 2,
      });

      // Key-order equivalence returns undefined with 0 canonical serializations.
      spy.mockClear();
      expect(
        watchDiff({ a: 1, b: { y: 2, x: 1 } }, { b: { x: 1, y: 2 }, a: 1 }),
      ).toBeUndefined();
      expect(spy.mock.calls.length).toBe(0);

      // Primitives, special numbers, Dates, and omitted object properties keep canonical parity.
      expect(watchDiff(-0, +0)).toBeUndefined();
      expect(watchDiff(Number.NaN, null)).toBeUndefined();
      expect(watchDiff(Number.POSITIVE_INFINITY, Number.NaN)).toBeUndefined();
      expect(watchDiff(undefined, Symbol('s'))).toBeUndefined();
      expect(watchDiff(new Date(1), new Date(2))).toBeUndefined();
      expect(watchDiff(new Date(1), {})).toBeUndefined();
      expect(watchDiff({ a: 1, x: undefined }, { a: 1 })).toBeUndefined();
      expect(watchDiff({ a: 1 }, { a: 1, x: undefined })).toBeUndefined();
      expect(watchDiff({ a: 1, x: 5 }, { a: 1, x: undefined })).toEqual({
        t: 'obj',
        drop: ['x'],
      });
      expect(watchDiff({ a: 1, x: undefined }, { a: 1, x: 5 })).toEqual({
        t: 'obj',
        set: { x: { t: 'set', v: 5 } },
      });

      // Prototype-safe own keys and non-enumerable properties match Object.keys / canonical JSON.
      const prevNullProto: Record<string, unknown> = Object.create(null);
      Object.defineProperty(prevNullProto, '__proto__', {
        value: 1,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      const nextNullProto: Record<string, unknown> = Object.create(null);
      Object.defineProperty(nextNullProto, '__proto__', {
        value: 2,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      const protoDelta = requireDelta(watchDiff(prevNullProto, nextNullProto));
      expect(protoDelta.t).toBe('obj');
      expect(sig(applyWatchDelta(prevNullProto, protoDelta))).toBe(sig(nextNullProto));

      const nonEnumPrev: Record<string, unknown> = { a: 1 };
      Object.defineProperty(nonEnumPrev, 'hidden', { value: 1, enumerable: false });
      expect(watchDiff(nonEnumPrev, { a: 1, hidden: 1 })).toEqual({
        t: 'obj',
        set: { hidden: { t: 'set', v: 1 } },
      });
      expect(watchDiff({ a: 1, hidden: 1 }, nonEnumPrev)).toEqual({
        t: 'obj',
        drop: ['hidden'],
      });

      // Array element canonical parity: omitted elements match null, key-order-equal middle returns undefined.
      expect(watchDiff([undefined], [null])).toBeUndefined();
      expect(watchDiff([() => 1], [null])).toBeUndefined();
      expect(watchDiff([Symbol('x')], [null])).toBeUndefined();
      expect(watchDiff(new Array(1), [null])).toBeUndefined();
      expect(watchDiff([{ a: 1, b: 2 }], [{ b: 2, a: 1 }])).toBeUndefined();

      // Array prefix/suffix fast-path: pure append and pure delete use 0 canonical serializations.
      const items = Array.from({ length: 80 }, (_, index) => ({ id: index }));
      spy.mockClear();
      const appended = requireDelta(watchDiff(items, [...items, { id: 80 }]));
      expect(spy.mock.calls.length).toBe(0);
      expect(appended).toEqual({
        t: 'arr',
        ops: [
          { o: 'copy', from: 0, count: 80 },
          { o: 'put', v: { id: 80 } },
        ],
      });
      expect(applyWatchDelta(items, appended)).toEqual([...items, { id: 80 }]);

      spy.mockClear();
      const deleted = requireDelta(watchDiff([1, 2, 1], [1, 1]));
      expect(spy.mock.calls.length).toBe(0);
      expect(deleted).toEqual({
        t: 'arr',
        ops: [
          { o: 'copy', from: 0, count: 1 },
          { o: 'copy', from: 2, count: 1 },
        ],
      });
      expect(applyWatchDelta([1, 2, 1], deleted)).toEqual([1, 1]);

      // Updating one middle element in an 80-item array serializes only the 2 middle elements.
      const middleUpdated = items.map((entry, index) =>
        index === 40 ? { id: 40, changed: true } : entry,
      );
      spy.mockClear();
      const midDelta = requireDelta(watchDiff(items, middleUpdated));
      expect(spy.mock.calls.length).toBe(2);
      expect(midDelta).toEqual({
        t: 'arr',
        ops: [
          { o: 'copy', from: 0, count: 40 },
          {
            o: 'patch',
            from: 40,
            d: { t: 'obj', set: { changed: { t: 'set', v: true } } },
          },
          { o: 'copy', from: 41, count: 39 },
        ],
      });
      expect(applyWatchDelta(items, midDelta)).toEqual(middleUpdated);

      // Adjacent prefix+middle and middle+suffix copy runs merge cleanly and never overlap.
      const swappedPrefixNeighbor = [
        items[0],
        { id: 1 },
        items[2],
        { id: 999 },
        items[3],
      ];
      const mergedDelta = requireDelta(
        watchDiff(items.slice(0, 4), swappedPrefixNeighbor),
      );
      expect(mergedDelta).toEqual({
        t: 'arr',
        ops: [
          { o: 'copy', from: 0, count: 3 },
          { o: 'put', v: { id: 999 } },
          { o: 'copy', from: 3, count: 1 },
        ],
      });
      expect(applyWatchDelta(items.slice(0, 4), mergedDelta)).toEqual(
        swappedPrefixNeighbor,
      );

      const swappedSuffixNeighbor = [
        items[0],
        { id: 999 },
        { id: 1 },
        { id: 2 },
        items[3],
      ];
      const suffixMergedDelta = requireDelta(
        watchDiff(items.slice(0, 4), swappedSuffixNeighbor),
      );
      expect(suffixMergedDelta).toEqual({
        t: 'arr',
        ops: [
          { o: 'copy', from: 0, count: 1 },
          { o: 'put', v: { id: 999 } },
          { o: 'copy', from: 1, count: 3 },
        ],
      });
      expect(applyWatchDelta(items.slice(0, 4), suffixMergedDelta)).toEqual(
        swappedSuffixNeighbor,
      );

      // Shared object and array subtrees across middle-slice elements are traversed once per diff via WeakMap.
      let objectSubtreeReads = 0;
      const sharedElem = {
        get tag() {
          objectSubtreeReads += 1;
          return 'same';
        },
      };
      let arraySubtreeReads = 0;
      const sharedList: unknown[] = [];
      Object.defineProperty(sharedList, 0, {
        enumerable: true,
        get() {
          arraySubtreeReads += 1;
          return 'entry';
        },
      });
      const sharedPrev = [
        { wrap: sharedElem, list: sharedList, id: 1 },
        { wrap: sharedElem, list: sharedList, id: 2 },
      ];
      const sharedNext = [
        { wrap: sharedElem, list: sharedList, id: 2 },
        { wrap: sharedElem, list: sharedList, id: 3 },
      ];
      const sharedDelta = requireDelta(watchDiff(sharedPrev, sharedNext));
      expect(objectSubtreeReads).toBe(1);
      expect(arraySubtreeReads).toBe(1);
      expect(applyWatchDelta(sharedPrev, sharedDelta)).toEqual(sharedNext);

      // Non-WeakMap second arguments (e.g. an Array.map index) are safely ignored.
      expect(Reflect.apply(serializeCanonicalJson, undefined, [{ b: 2, a: 1 }, 0])).toBe(
        '{"a":1,"b":2}',
      );

      // Cyclic object still throws RangeError when a per-call cache is supplied.
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(() => serializeCanonicalJson(cyclic, new WeakMap())).toThrow(RangeError);
    } finally {
      spy.mockRestore();
    }
  });
});
