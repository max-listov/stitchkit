/**
 * A watched read: one read per question, however many are asking.
 *
 * The counter is the load-bearing assertion here, so it is exercised in both
 * directions — a counter that can only ever reach one would make "two browsers,
 * one read" true of a hub that never reads at all.
 */

import { describe, expect, spyOn, test } from 'bun:test';
import { z } from 'zod';
import {
  createWatchHub,
  type WatchSubscriber,
  watchKey,
} from '../src/application/watch-hub';
import {
  valueFingerprint,
  valueFingerprintFromCanonical,
} from '../src/application/watch-hub-source';
import { createRealtimeClient } from '../src/browser/socket-io';
import { AppError } from '../src/contract/errors';
import { defineContract } from '../src/entrypoints/contract';
import * as canonicalJson from '../src/internal/canonical-json';
import { argumentsDigest } from '../src/internal/stable-digest';
import { createWatchClient, watchTransport } from '../src/live/watch-client';
import {
  WATCH_CLOSE,
  WATCH_OPEN,
  WATCH_STATE,
  WATCH_VALUE,
  type WatchKey,
  type WatchStateFrame,
  type WatchValueFrame,
  watchContract,
} from '../src/live/watch-contract';
import * as watchDelta from '../src/live/watch-delta';
import { applyWatchDelta } from '../src/live/watch-delta';
import { until } from './session-delivery-fixture';
import { shaped } from './support/narrow';

const notes = { service: 'notes', action: 'list' } as const;
const folders = { service: 'notes', action: 'folders' } as const;

/**
 * A subscriber that records what it was told, and what that leaves it holding.
 *
 * Two records rather than one, because the frames and the value are now
 * different questions: `values` is what crossed the wire — which is where the
 * size assertions live — and `seen` is the answer a component would have
 * received, rebuilt the way the real client rebuilds it. A test that only kept
 * frames could not tell a correct difference from a wrong one.
 */
function recorder(): WatchSubscriber & {
  values: WatchValueFrame[];
  seen: unknown[];
  states: WatchStateFrame[];
} {
  const values: WatchValueFrame[] = [];
  const seen: unknown[] = [];
  const states: WatchStateFrame[] = [];
  let held: unknown;
  return {
    values,
    seen,
    states,
    value: (frame) => {
      values.push(frame);
      if (frame.kind === 'full') held = frame.value;
      else if (frame.kind === 'delta') held = applyWatchDelta(held, frame.delta);
      seen.push(held);
    },
    state: (frame) => {
      states.push(frame);
    },
  };
}

/** Topic subscriptions, as an event bus would provide them. */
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

/** Waits for the hub's read loop to settle rather than guessing a sleep length. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
  await Bun.sleep(2);
}

/**
 * A whole-value frame as the hub builds one.
 *
 * The fingerprint is computed rather than written, because a literal one would
 * be a second implementation of the identity the two ends have to agree on —
 * and a test that hard-codes it goes green on a client that stopped checking.
 */
function fullFrame(key: WatchKey, revision: number, value: unknown) {
  return {
    kind: 'full' as const,
    key,
    revision,
    fingerprint: argumentsDigest({ value }),
    value,
  };
}

describe('one read per question', () => {
  test('two subscribers to the same question cause one read', async () => {
    let reads = 0;
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ notes: ++reads }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const key = watchKey(notes, { folder: 'a' });

    const first = recorder();
    const second = recorder();
    hub.attach(first).open(key, { folder: 'a' });
    hub.attach(second).open(key, { folder: 'a' });
    await settle();

    expect(hub.readCount()).toBe(1);
    expect(first.seen.at(-1)).toEqual({ notes: 1 });
    expect(second.seen.at(-1)).toEqual({ notes: 1 });
  });

  test('two different questions cause two reads', async () => {
    // The negative control for the counter. Without it, a hub that never read
    // would pass the test above.
    let reads = 0;
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ n: ++reads }),
      watchable: () => true,
      invalidatedBy: () => [],
      subscribe: bus.subscribe,
    });
    const watcher = hub.attach(recorder());
    watcher.open(watchKey(notes, { folder: 'a' }), { folder: 'a' });
    watcher.open(watchKey(notes, { folder: 'b' }), { folder: 'b' });
    await settle();
    expect(hub.readCount()).toBe(2);
  });

  test('the same arguments in a different order are the same question', async () => {
    const first = watchKey(notes, { a: 1, b: 2 });
    const second = watchKey(notes, { b: 2, a: 1 });
    expect(second.digest).toBe(first.digest);
    // …and different arguments are not.
    expect(watchKey(notes, { a: 2, b: 1 }).digest).not.toBe(first.digest);
  });
});

describe('what causes a re-read', () => {
  test('a declared topic re-reads; another topic does not', async () => {
    let reads = 0;
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ n: ++reads }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    hub.attach(recorder()).open(watchKey(notes, {}), {});
    await settle();
    expect(hub.readCount()).toBe(1);

    bus.announce('folders.changed');
    await settle();
    expect(hub.readCount()).toBe(1);

    bus.announce('notes.changed');
    await settle();
    expect(hub.readCount()).toBe(2);
  });

  test('a topic may be narrowed to the arguments, and then one change wakes one watcher', async () => {
    // Reported by a consuming project watching twenty conversations: an event for
    // one address re-read all twenty, because the topics were derived from the
    // operation alone. Nineteen published nothing — and paid for the read anyway.
    let reads = 0;
    const bus = topics();
    const hub = createWatchHub({
      read: async ({ args }) => ({
        address: shaped(args, z.looseObject({ address: z.string() })).address,
      }),
      watchable: () => true,
      invalidatedBy: (_operation, args) => [
        `chat.transcript:${shaped(args, z.looseObject({ address: z.string() })).address}`,
      ],
      subscribe: bus.subscribe,
    });
    const watcher = hub.attach(recorder());
    const chat = { service: 'chat', action: 'transcript' } as const;
    watcher.open(watchKey(chat, { address: 'A' }), { address: 'A' });
    watcher.open(watchKey(chat, { address: 'B' }), { address: 'B' });
    await settle();
    reads = hub.readCount();
    expect(reads).toBe(2);

    bus.announce('chat.transcript:A');
    await settle();
    // One, not two. Before the fix this was two, and at twenty addresses twenty.
    expect(hub.readCount()).toBe(reads + 1);

    // And the negative control the count needs: the other address still works.
    bus.announce('chat.transcript:B');
    await settle();
    expect(hub.readCount()).toBe(reads + 2);
  });

  test('only a changed answer is published', async () => {
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ same: true }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const subscriber = recorder();
    hub.attach(subscriber).open(watchKey(notes, {}), {});
    await settle();
    bus.announce('notes.changed');
    await settle();
    expect(hub.readCount()).toBe(2);
    expect(subscriber.values).toHaveLength(1);
  });

  test('an invalidation during a read causes exactly one more, and the later answer wins', async () => {
    // The race a hub without single-flight loses: two overlapping reads finish
    // in either order, and the slow one carries the older world. Published in
    // that order it leaves the OLD value standing as current, state `live`,
    // value plausible, nothing to alert anyone.
    const gates: (() => void)[] = [];
    const answers = ['first', 'second', 'third'];
    const bus = topics();
    let started = 0;
    const hub = createWatchHub({
      read: async () => {
        const index = started++;
        await new Promise<void>((resolve) => gates.push(resolve));
        return answers[index];
      },
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const subscriber = recorder();
    hub.attach(subscriber).open(watchKey(notes, {}), {});
    await settle();
    expect(started).toBe(1);

    // Two invalidations while the first read is still running.
    bus.announce('notes.changed');
    bus.announce('notes.changed');
    await settle();
    expect(started).toBe(1);

    gates[0]?.();
    await settle();
    // Exactly one more read, not two: the dirty bit coalesces.
    expect(started).toBe(2);
    gates[1]?.();
    await settle();

    expect(subscriber.seen).toEqual(['first', 'second']);
    expect(hub.readCount()).toBe(2);
  });
});

describe('a failed read says what failed, in words', () => {
  test('the failure carries its code and message, and a later success clears it', async () => {
    let attempt = 0;
    const bus = topics();
    const hub = createWatchHub({
      read: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new AppError('SERVICE_UNAVAILABLE', {
            message: 'the notes store is restarting',
            status: 503,
          });
        }
        if (attempt === 2) {
          throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:5432'), {
            code: 'ECONNREFUSED',
          });
        }
        return { ok: true };
      },
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
      backoff: { minDelayMs: 1, maxDelayMs: 2, jitter: 0 },
    });
    const subscriber = recorder();
    hub.attach(subscriber).open(watchKey(notes, {}), {});
    await settle();

    const failures = subscriber.states.filter((state) => state.phase === 'unavailable');
    expect(failures[0]).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'the notes store is restarting',
    });
    // A driver's code and message are not the browser's to read.
    await until(
      () =>
        subscriber.states.filter((state) => state.phase === 'unavailable').length === 2,
    );
    const internal = subscriber.states.filter(
      (state) => state.phase === 'unavailable',
    )[1];
    expect(internal).toEqual({
      key: watchKey(notes, {}),
      phase: 'unavailable',
      reason: 'source-error',
      message: 'The watched read failed',
    });
    expect(JSON.stringify(subscriber.states)).not.toContain('10.0.0.7');

    // The retry is the hub's own; nothing outside had to ask for it.
    await until(() => subscriber.states.at(-1)?.phase === 'live');
    expect(subscriber.states.at(-1)?.phase).toBe('live');
    expect(subscriber.seen.at(-1)).toEqual({ ok: true });
  });
});

describe('what the hub refuses, and how', () => {
  test('an operation that is not watchable is refused by name', async () => {
    const hub = createWatchHub({
      read: async () => null,
      watchable: (operation) => operation.action !== 'folders',
      invalidatedBy: () => [],
      subscribe: () => () => undefined,
    });
    const watcher = hub.attach(recorder());
    const refusal = watcher.open(watchKey(folders, {}), {});
    expect(refusal.accepted).toBe(false);
    expect(refusal.reason).toContain('notes.folders is not watchable');
    expect(hub.readCount()).toBe(0);
  });

  test('a connection past its limit is refused, and the refusal says the number', async () => {
    const hub = createWatchHub({
      read: async () => null,
      watchable: () => true,
      invalidatedBy: () => [],
      subscribe: () => () => undefined,
      maxWatchesPerSubscriber: 1,
    });
    const watcher = hub.attach(recorder());
    expect(watcher.open(watchKey(notes, { n: 1 }), { n: 1 }).accepted).toBe(true);
    const refusal = watcher.open(watchKey(notes, { n: 2 }), { n: 2 });
    expect(refusal.accepted).toBe(false);
    expect(refusal.reason).toContain('limit 1');
  });

  test('WatchAdmissionScope.maxWatches overrides maxWatchesPerSubscriber per connection while preserving default and refusal wording', async () => {
    const hub = createWatchHub({
      read: async ({ args }) => args,
      watchable: () => true,
      invalidatedBy: () => [],
      subscribe: () => () => undefined,
      maxWatchesPerSubscriber: 2,
    });
    const scopeSignal = new AbortController().signal;

    // Invalid per-connection maxWatches fails closed before occupying a subscriber slot.
    expect(() =>
      hub.attach(recorder(), { key: 'user:bad', signal: scopeSignal, maxWatches: 0 }),
    ).toThrow(TypeError);
    expect(() =>
      hub.attach(recorder(), { key: 'user:bad', signal: scopeSignal, maxWatches: -1 }),
    ).toThrow(TypeError);
    expect(() =>
      hub.attach(recorder(), { key: 'user:bad', signal: scopeSignal, maxWatches: 1.5 }),
    ).toThrow(TypeError);

    // Two connections with different per-connection overrides, plus one without override (default 2).
    const relay = hub.attach(recorder(), {
      key: 'user:1',
      signal: scopeSignal,
      maxWatches: 3,
    });
    const narrow = hub.attach(recorder(), {
      key: 'user:1',
      signal: scopeSignal,
      maxWatches: 1,
    });
    const fallback = hub.attach(recorder(), { key: 'user:1', signal: scopeSignal });

    // Narrow connection caps at 1; re-opening its own route does not consume quota; close frees it.
    const k1 = watchKey(notes, { n: 1 });
    const k2 = watchKey(notes, { n: 2 });
    const k3 = watchKey(notes, { n: 3 });
    const k4 = watchKey(notes, { n: 4 });
    expect(narrow.open(k1, { n: 1 })).toEqual({ accepted: true });
    expect(narrow.open(k1, { n: 1 })).toEqual({ accepted: true });
    expect(narrow.open(k2, { n: 2 })).toEqual({
      accepted: false,
      reason: 'this connection is already watching 1 reads (limit 1)',
    });
    narrow.close(k1);
    expect(narrow.open(k2, { n: 2 })).toEqual({ accepted: true });

    // Relay connection allows up to 3 reads and refuses the 4th with limit 3.
    expect(relay.open(k1, { n: 1 })).toEqual({ accepted: true });
    expect(relay.open(k2, { n: 2 })).toEqual({ accepted: true });
    expect(relay.open(k3, { n: 3 })).toEqual({ accepted: true });
    expect(relay.open(k4, { n: 4 })).toEqual({
      accepted: false,
      reason: 'this connection is already watching 3 reads (limit 3)',
    });

    // Connection without scope.maxWatches keeps hub-level maxWatchesPerSubscriber (2).
    expect(fallback.open(k1, { n: 1 })).toEqual({ accepted: true });
    expect(fallback.open(k2, { n: 2 })).toEqual({ accepted: true });
    expect(fallback.open(k3, { n: 3 })).toEqual({
      accepted: false,
      reason: 'this connection is already watching 2 reads (limit 2)',
    });

    relay.detach();
    narrow.detach();
    fallback.detach();
    hub.close();
  });
});

describe('a subscriber that arrives late, and one that leaves', () => {
  test('a late subscriber is given the known answer before any read happens', async () => {
    let reads = 0;
    const hub = createWatchHub({
      read: async () => ({ n: ++reads }),
      watchable: () => true,
      invalidatedBy: () => [],
      subscribe: () => () => undefined,
    });
    const key = watchKey(notes, {});
    hub.attach(recorder()).open(key, {});
    await settle();

    const late = recorder();
    hub.attach(late).open(key, {});
    // Synchronously, with no await between opening and reading the record.
    expect(late.values).toHaveLength(1);
    expect(late.seen[0]).toEqual({ n: 1 });
    expect(hub.readCount()).toBe(1);
  });

  test('the last subscriber leaving releases the key', async () => {
    const hub = createWatchHub({
      read: async () => 1,
      watchable: () => true,
      invalidatedBy: () => [],
      subscribe: () => () => undefined,
    });
    const key = watchKey(notes, {});
    const first = hub.attach(recorder());
    const second = hub.attach(recorder());
    first.open(key, {});
    second.open(key, {});
    await settle();
    expect(hub.size()).toBe(1);

    first.detach();
    expect(hub.size()).toBe(1);
    second.detach();
    await settle();
    expect(hub.size()).toBe(0);
  });
});

describe('the hub options that change what it does', () => {
  test('holdMs keeps a key alive after its last subscriber, and it is reused', async () => {
    let reads = 0;
    const hub = createWatchHub({
      read: async () => ({ n: ++reads }),
      watchable: () => true,
      invalidatedBy: () => [],
      subscribe: () => () => undefined,
      holdMs: 1_000,
    });
    const key = watchKey(notes, {});
    const first = hub.attach(recorder());
    first.open(key, {});
    await settle();
    first.detach();
    await settle();
    // Still held: the window has not passed.
    expect(hub.size()).toBe(1);

    const late = recorder();
    hub.attach(late).open(key, {});
    expect(hub.readCount()).toBe(1);
    expect(late.seen[0]).toEqual({ n: 1 });
  });

  test('a supplied comparator decides what counts as a change', async () => {
    const bus = topics();
    let n = 0;
    const subscriber = recorder();
    const hub = createWatchHub({
      read: async () => ({ n: ++n, at: 'ignored' }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
      // Only `at` is compared, and it never changes — so nothing is ever
      // republished even though the value does change.
      same: (previous, next) =>
        shaped(previous, z.looseObject({ at: z.string() })).at ===
        shaped(next, z.looseObject({ at: z.string() })).at,
    });
    hub.attach(subscriber).open(watchKey(notes, {}), {});
    await settle();
    bus.announce('notes.changed');
    await settle();
    expect(hub.readCount()).toBe(2);
    expect(subscriber.values).toHaveLength(1);
  });

  test('a supplied logger hears about a failed read', async () => {
    const warnings: string[] = [];
    const hub = createWatchHub({
      read: async () => {
        throw new Error('nope');
      },
      watchable: () => true,
      invalidatedBy: () => [],
      subscribe: () => () => undefined,
      backoff: { minDelayMs: 5_000, maxDelayMs: 5_000, jitter: 0 },
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: (message: string) => void warnings.push(message),
        error: () => undefined,
      },
    });
    hub.attach(recorder()).open(watchKey(notes, {}), {});
    await settle();
    expect(warnings[0]).toContain('watched read failed');
    hub.close();
  });

  test('reuses canonical signature and skips canonical serialization on Object.is and custom same', async () => {
    const spy = spyOn(canonicalJson, 'serializeCanonicalJson');
    const bus = topics();
    const shared = {
      nested: Array.from({ length: 20 }, (_, index) => ({ index, ok: true })),
    };
    const initial: Record<string, unknown> = { a: shared, b: 1 };
    let current: Record<string, unknown> = initial;
    const subscriber = recorder();
    const hub = createWatchHub({
      read: async () => current,
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const customBus = topics();
    let customCurrent: { rev: number; payload: string } = { rev: 1, payload: 'first' };
    const customSubscriber = recorder();
    const customHub = createWatchHub({
      read: async () => customCurrent,
      watchable: () => true,
      invalidatedBy: () => ['custom.changed'],
      subscribe: customBus.subscribe,
      same: (previous, next) =>
        shaped(previous, z.looseObject({ rev: z.number() })).rev ===
        shaped(next, z.looseObject({ rev: z.number() })).rev,
    });
    const forceBus = topics();
    const sameRef = { stable: true };
    let forceCalls = 0;
    const forceSubscriber = recorder();
    const forceHub = createWatchHub({
      read: async () => sameRef,
      watchable: () => true,
      invalidatedBy: () => ['force.changed'],
      subscribe: forceBus.subscribe,
      same: () => {
        forceCalls += 1;
        return false;
      },
    });
    try {
      const key = watchKey(notes, {});
      spy.mockClear();
      hub.attach(subscriber).open(key, {});
      await settle();
      expect(spy.mock.calls.length).toBe(1);
      expect(subscriber.values[0]?.fingerprint).toBe(argumentsDigest({ value: initial }));

      // Same object reference skips canonical serialization entirely.
      spy.mockClear();
      bus.announce('notes.changed');
      await settle();
      expect(spy.mock.calls.length).toBe(0);
      expect(subscriber.values).toHaveLength(1);

      // New reference with different key order serializes once and suppresses publish.
      current = { b: 1, a: shared };
      spy.mockClear();
      bus.announce('notes.changed');
      await settle();
      expect(spy.mock.calls.length).toBe(1);
      expect(subscriber.values).toHaveLength(1);

      // Changed value serializes once and reuses that signature for wire fingerprint.
      current = { a: shared, b: 2 };
      spy.mockClear();
      bus.announce('notes.changed');
      await settle();
      expect(spy.mock.calls.length).toBe(1);
      expect(subscriber.values).toHaveLength(2);
      expect(subscriber.values[1]?.fingerprint).toBe(argumentsDigest({ value: current }));
      expect(subscriber.seen.at(-1)).toEqual(current);

      // Custom `same`: 1 serialization on publish (for wire fingerprint), 0 on unchanged reads.
      const customKey = watchKey(notes, { mode: 'custom' });
      spy.mockClear();
      customHub.attach(customSubscriber).open(customKey, { mode: 'custom' });
      await settle();
      expect(spy.mock.calls.length).toBe(1);
      expect(customSubscriber.values[0]?.fingerprint).toBe(
        argumentsDigest({ value: customCurrent }),
      );

      customCurrent = { rev: 1, payload: 'ignored-change' };
      spy.mockClear();
      customBus.announce('custom.changed');
      await settle();
      expect(spy.mock.calls.length).toBe(0);
      expect(customSubscriber.values).toHaveLength(1);

      // Late subscriber still receives cached value synchronously via `hasValue` with 0 re-reads.
      const lateCustom = recorder();
      const readsBeforeLate = customHub.readCount();
      customHub.attach(lateCustom).open(customKey, { mode: 'custom' });
      expect(lateCustom.seen).toEqual([{ rev: 1, payload: 'first' }]);
      await settle();
      expect(customHub.readCount()).toBe(readsBeforeLate);

      // Changed under custom `same`: 1 serialization for wire fingerprint only.
      customCurrent = { rev: 2, payload: 'second' };
      spy.mockClear();
      customBus.announce('custom.changed');
      await settle();
      expect(spy.mock.calls.length).toBe(1);
      expect(customSubscriber.values).toHaveLength(2);
      expect(customSubscriber.values[1]?.fingerprint).toBe(
        argumentsDigest({ value: customCurrent }),
      );

      // Custom `same` is never bypassed by `Object.is`.
      const forceKey = watchKey(notes, { mode: 'force' });
      forceHub.attach(forceSubscriber).open(forceKey, { mode: 'force' });
      await settle();
      expect(forceCalls).toBe(0);
      forceBus.announce('force.changed');
      await settle();
      expect(forceCalls).toBe(1);
      expect(forceSubscriber.values).toHaveLength(2);
    } finally {
      spy.mockRestore();
      hub.close();
      customHub.close();
      forceHub.close();
    }
  });

  test('recovers to live state on Object.is and custom same unchanged reads after a failure', async () => {
    const spy = spyOn(canonicalJson, 'serializeCanonicalJson');
    const bus = topics();
    const stable = { ok: true };
    let failNext = false;
    const defaultSubscriber = recorder();
    const defaultHub = createWatchHub({
      read: async () => {
        if (failNext) throw new Error('transient');
        return stable;
      },
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
      backoff: { minDelayMs: 10, maxDelayMs: 10, jitter: 0 },
    });
    const customBus = topics();
    let failCustom = false;
    const customSubscriber = recorder();
    const customHub = createWatchHub({
      read: async () => {
        if (failCustom) throw new Error('transient');
        return stable;
      },
      watchable: () => true,
      invalidatedBy: () => ['custom.changed'],
      subscribe: customBus.subscribe,
      backoff: { minDelayMs: 10, maxDelayMs: 10, jitter: 0 },
      same: () => true,
    });
    try {
      defaultHub.attach(defaultSubscriber).open(watchKey(notes, {}), {});
      await until(() => defaultSubscriber.states.at(-1)?.phase === 'live');
      expect(defaultSubscriber.states.at(-1)?.phase).toBe('live');

      failNext = true;
      bus.announce('notes.changed');
      await until(() => defaultSubscriber.states.at(-1)?.phase === 'unavailable');

      failNext = false;
      spy.mockClear();
      await until(() => defaultSubscriber.states.at(-1)?.phase === 'live');
      expect(spy.mock.calls.length).toBe(0);
      expect(defaultSubscriber.values).toHaveLength(1);

      customHub.attach(customSubscriber).open(watchKey(notes, { mode: 'custom' }), {
        mode: 'custom',
      });
      await until(() => customSubscriber.states.at(-1)?.phase === 'live');
      expect(customSubscriber.states.at(-1)?.phase).toBe('live');

      failCustom = true;
      customBus.announce('custom.changed');
      await until(() => customSubscriber.states.at(-1)?.phase === 'unavailable');

      failCustom = false;
      spy.mockClear();
      await until(() => customSubscriber.states.at(-1)?.phase === 'live');
      expect(spy.mock.calls.length).toBe(0);
      expect(customSubscriber.values).toHaveLength(1);
    } finally {
      spy.mockRestore();
      defaultHub.close();
      customHub.close();
    }
  });

  test('handles undefined, string "undefined", and first-read serialization errors cleanly', async () => {
    const nullProto: Record<string, unknown> = Object.create(null);
    nullProto.a = 1;
    const edgeValues: unknown[] = [
      undefined,
      'undefined',
      null,
      -0,
      0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      () => 1,
      Symbol('s'),
      new Date(1),
      { b: 2, a: 1, drop: undefined },
      [undefined, null, 'undefined'],
      nullProto,
    ];
    for (const candidate of edgeValues) {
      const canonical = canonicalJson.serializeCanonicalJson(candidate);
      expect(valueFingerprintFromCanonical(canonical)).toBe(
        argumentsDigest({ value: candidate }),
      );
      expect(valueFingerprint(candidate)).toBe(argumentsDigest({ value: candidate }));
    }

    const spy = spyOn(canonicalJson, 'serializeCanonicalJson');
    const bus = topics();
    let current: unknown;
    const subscriber = recorder();
    const hub = createWatchHub({
      read: async () => current,
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const brokenHub = createWatchHub({
      read: async () => ({ bad: 1n }),
      watchable: () => true,
      invalidatedBy: () => [],
      subscribe: () => () => undefined,
      backoff: { minDelayMs: 5_000, maxDelayMs: 5_000, jitter: 0 },
    });
    try {
      const key = watchKey(notes, {});
      hub.attach(subscriber).open(key, {});
      await settle();
      expect(subscriber.values).toHaveLength(1);
      expect(subscriber.values[0]?.fingerprint).toBe(
        argumentsDigest({ value: undefined }),
      );

      spy.mockClear();
      bus.announce('notes.changed');
      await settle();
      expect(spy.mock.calls.length).toBe(0);
      expect(subscriber.values).toHaveLength(1);

      // Late subscriber receives the cached `undefined` answer without a re-read.
      const late = recorder();
      const readsBeforeLate = hub.readCount();
      hub.attach(late).open(key, {});
      expect(late.values).toHaveLength(1);
      expect(late.seen).toEqual([undefined]);
      await settle();
      expect(hub.readCount()).toBe(readsBeforeLate);

      // Transition from `undefined` to string `'undefined'` must publish with distinct fingerprint.
      current = 'undefined';
      bus.announce('notes.changed');
      await settle();
      expect(subscriber.values).toHaveLength(2);
      expect(subscriber.values[1]?.fingerprint).toBe(
        argumentsDigest({ value: 'undefined' }),
      );
      expect(subscriber.values[1]?.fingerprint).not.toBe(
        subscriber.values[0]?.fingerprint,
      );

      // A serialization failure on the first read must not mark `hasValue = true`.
      const brokenKey = watchKey(notes, { mode: 'broken' });
      const firstBroken = recorder();
      brokenHub.attach(firstBroken).open(brokenKey, { mode: 'broken' });
      await settle();
      expect(firstBroken.values).toHaveLength(0);
      expect(firstBroken.states.at(-1)?.phase).toBe('unavailable');

      const lateBroken = recorder();
      brokenHub.attach(lateBroken).open(brokenKey, { mode: 'broken' });
      expect(lateBroken.values).toHaveLength(0);
      expect(lateBroken.states.at(-1)?.phase).toBe('unavailable');
    } finally {
      spy.mockRestore();
      hub.close();
      brokenHub.close();
    }
  });

  test('shares one diff per held revision across multiple subscribers on publish', async () => {
    const diffSpy = spyOn(watchDelta, 'watchDiff');
    const bus = topics();
    let stamp = '2026-12-04T00:00:00.000Z';
    const makeValue = () => ({
      items: Array.from({ length: 120 }, (_, index) => ({
        id: `item-${index}`,
        body: 'x'.repeat(120),
        stamp: index === 3 ? stamp : 'fixed',
      })),
    });
    const hub = createWatchHub({
      read: async () => makeValue(),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    try {
      const key = watchKey(notes, {});
      const subscribers = Array.from({ length: 5 }, () => recorder());
      for (const subscriber of subscribers) hub.attach(subscriber).open(key, {});
      await settle();

      diffSpy.mockClear();
      stamp = '2026-12-04T00:00:15.000Z';
      bus.announce('notes.changed');
      await settle();

      expect(diffSpy.mock.calls.length).toBe(1);
      const expected = makeValue();
      for (const subscriber of subscribers) {
        expect(subscriber.values.at(-1)?.kind).toBe('delta');
        expect(subscriber.seen.at(-1)).toEqual(expected);
      }
    } finally {
      diffSpy.mockRestore();
      hub.close();
    }
  });
});

describe('the client shares one subscription', () => {
  const contract = defineContract(
    { prefix: 'notes' },
    {
      list: {
        method: 'GET',
        path: '/',
        desc: 'List',
        output: z.object({ n: z.number() }),
      },
    },
  );

  /** The key the client sent on its `open` — asserted present rather than chained past. */
  function sentKey(sent: { event: string; payload: unknown }[]): WatchKey {
    const open = sent.find((frame) => frame.event === WATCH_OPEN);
    if (!open) throw new Error('the client never opened a watch');
    return shaped(open.payload, z.looseObject({ key: z.custom<WatchKey>() })).key;
  }

  function fakeTransport(options: { connected?: boolean } = {}) {
    const handlers = new Map<string, (payload: never) => void>();
    const connectionListeners = new Set<(connected: boolean, reason?: string) => void>();
    const sent: { event: string; payload: unknown; options?: { timeoutMs: number } }[] =
      [];
    let connected = options.connected ?? true;
    return {
      sent,
      deliver(event: string, payload: unknown) {
        // @ts-expect-error not what the type asks for: the test hands over exactly this
        handlers.get(event)?.(payload);
      },
      /** What a socket does when a server restarts, and what it does after. */
      setConnected(next: boolean, reason?: string) {
        connected = next;
        for (const listener of [...connectionListeners]) listener(next, reason);
      },
      transport: {
        on(event: string, handler: (payload: never) => void) {
          handlers.set(event, handler);
          return () => handlers.delete(event);
        },
        emit(event: string, payload: unknown) {
          sent.push({ event, payload });
        },
        async request(event: string, payload: unknown, options: { timeoutMs: number }) {
          if (!connected) {
            throw Object.assign(new Error('socket is not connected'), {
              code: 'REALTIME_DISCONNECTED',
            });
          }
          sent.push({ event, payload, options });
          return { accepted: true };
        },
        onConnectionChange(listener: (connected: boolean, reason?: string) => void) {
          connectionListeners.add(listener);
          return () => connectionListeners.delete(listener);
        },
      },
    };
  }

  test('a bound realtime client reaches the watch client through the adapter', () => {
    // The guide said "pass a bound realtime client" and the types refused it —
    // an instruction that reads as supported and fails at the call site. Pinned
    // here because it is a fact about two generic signatures TypeScript will not
    // relate, and nothing in a runtime test would notice it coming back.
    const realtime = createRealtimeClient(watchContract, { url: 'http://example.test' });
    const watch = createWatchClient(contract, { transport: watchTransport(realtime) });
    expect(typeof watch.list).toBe('function');
  });

  test('two subscribers open one watch, and the last one closes it', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });

    const handle = watch.list({ folder: 'a' });
    const firstSeen: unknown[] = [];
    const secondSeen: unknown[] = [];
    const dropFirst = handle.subscribe({ value: (v) => firstSeen.push(v) });
    const dropSecond = handle.subscribe({ value: (v) => secondSeen.push(v) });
    await settle();

    expect(fake.sent.filter((frame) => frame.event === WATCH_OPEN)).toHaveLength(1);

    const key = sentKey(fake.sent);
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, { n: 7 }));
    expect(firstSeen).toEqual([{ n: 7 }]);
    expect(secondSeen).toEqual([{ n: 7 }]);

    dropFirst();
    expect(fake.sent.filter((frame) => frame.event === WATCH_CLOSE)).toHaveLength(0);
    dropSecond();
    expect(fake.sent.filter((frame) => frame.event === WATCH_CLOSE)).toHaveLength(1);
  });

  test('openTimeoutMs is the deadline the open acknowledgement is asked for', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, {
      transport: fake.transport,
      openTimeoutMs: 1_234,
    });
    watch.list({}).subscribe({ value: () => undefined });
    await settle();
    expect(fake.sent[0]?.options).toEqual({ timeoutMs: 1_234 });
  });

  test('a frame no newer than the one held is dropped', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    const seen: unknown[] = [];
    watch.list({}).subscribe({ value: (v) => seen.push(v) });
    await settle();
    const key = sentKey(fake.sent);

    fake.deliver(WATCH_VALUE, fullFrame(key, 2, 'newer'));
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, 'older'));
    expect(seen).toEqual(['newer']);
  });

  test('a re-subscribe inside the hold window paints from memory, synchronously', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, {
      transport: fake.transport,
      holdMs: 1_000,
    });
    const drop = watch.list({}).subscribe({ value: () => undefined });
    await settle();
    const key = sentKey(fake.sent);
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, { n: 3 }));
    drop();

    const seen: unknown[] = [];
    // No await between subscribing and asserting: the value must already be there.
    watch.list({}).subscribe({ value: (v) => seen.push(v) });
    expect(seen).toEqual([{ n: 3 }]);
  });

  test('a refusal reaches the subscriber in the words the server used', async () => {
    const handlers = new Map<string, (payload: never) => void>();
    const refused: Array<{ key: unknown; reason: string }> = [];
    const watch = createWatchClient(contract, {
      transport: {
        on(event: string, handler: (payload: never) => void) {
          handlers.set(event, handler);
          return () => handlers.delete(event);
        },
        emit: () => undefined,
        async request() {
          return { accepted: false, reason: 'notes.list is not watchable' };
        },
        onConnectionChange: () => () => undefined,
      },
      onRefused: (key, reason) => {
        refused.push({ key, reason });
      },
    });
    const states: WatchStateFrame[] = [];
    watch.list({}).subscribe({ value: () => undefined, state: (s) => states.push(s) });
    await settle();
    expect(states.at(-1)?.phase).toBe('unavailable');
    expect(states.at(-1)?.message).toBe('notes.list is not watchable');
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toBe('notes.list is not watchable');
  });

  test('regression: accepted false resets opened so next connected retries without a prior disconnect, while already-opened keys ignore duplicate connected', async () => {
    const handlers = new Map<string, (payload: never) => void>();
    const connListeners = new Set<(connected: boolean, reason?: string) => void>();
    let down = true;
    let openCalls = 0;

    const watch = createWatchClient(contract, {
      transport: {
        on(event: string, handler: (payload: never) => void) {
          handlers.set(event, handler);
          return () => handlers.delete(event);
        },
        emit: () => undefined,
        async request(_event, payload) {
          openCalls += 1;
          if (down) return { accepted: false, reason: 'upstream unavailable' };
          queueMicrotask(() => {
            const value = { recovered: true };
            // @ts-expect-error not what the type asks for: the test hands over exactly this
            handlers.get(WATCH_VALUE)?.({
              kind: 'full',
              key: payload.key,
              revision: 1,
              fingerprint: argumentsDigest({ value }),
              value,
            });
            // @ts-expect-error not what the type asks for: the test hands over exactly this
            handlers.get(WATCH_STATE)?.({
              key: payload.key,
              phase: 'live',
            });
          });
          return { accepted: true };
        },
        onConnectionChange(listener) {
          connListeners.add(listener);
          return () => connListeners.delete(listener);
        },
      },
    });

    const values: unknown[] = [];
    const states: WatchStateFrame[] = [];
    watch.list({}).subscribe({
      value: (v) => values.push(v),
      state: (s) => states.push(s),
    });
    await settle();
    expect(openCalls).toBe(1);
    expect(states.at(-1)).toMatchObject({
      phase: 'unavailable',
      message: 'upstream unavailable',
    });

    // Without any prior connected: false, a connected: true retries because accepted: false cleared entry.opened.
    down = false;
    for (const listener of connListeners) listener(true);
    await settle();
    expect(openCalls).toBe(2);
    expect(values).toEqual([{ recovered: true }]);
    expect(states.at(-1)?.phase).toBe('live');

    // A duplicate connected: true while already opened must NOT clobber live into opening or re-open.
    const stateCount = states.length;
    for (const listener of connListeners) listener(true);
    await settle();
    expect(openCalls).toBe(2);
    expect(states.length).toBe(stateCount);
    expect(states.at(-1)?.phase).toBe('live');
  });

  test('a drop tells the subscriber, and the next connection re-opens the key', async () => {
    // Measured on a live application restarting its server: every question
    // stayed "open" on the client, the hub remembered none of them, and the face
    // froze without a word. The client holds the keys and the listeners, so it
    // is the only thing that can recover.
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    const states: WatchStateFrame[] = [];
    const seen: unknown[] = [];
    watch
      .list({})
      .subscribe({ value: (v) => seen.push(v), state: (s) => states.push(s) });
    await settle();
    expect(fake.sent.filter((frame) => frame.event === WATCH_OPEN)).toHaveLength(1);

    fake.setConnected(false, 'transport close');
    expect(states.at(-1)?.phase).toBe('unavailable');
    expect(states.at(-1)?.reason).toBe('source-unavailable');

    fake.setConnected(true);
    await settle();
    // The same key, opened again — not a new question, and not silence.
    const opens = fake.sent.filter((frame) => frame.event === WATCH_OPEN);
    expect(opens).toHaveLength(2);
    expect(opens[1]?.payload).toEqual(opens[0]?.payload);

    const key = sentKey(fake.sent);
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, { n: 5 }));
    expect(seen).toEqual([{ n: 5 }]);
  });

  test('opening over a broken socket is a state, never an unhandled rejection', async () => {
    // The reported symptom was an unhandled rejection in the console and nothing
    // at all for the subscriber — the one outcome that says least.
    const rejections: unknown[] = [];
    const onRejection = (error: unknown) => rejections.push(error);
    process.on('unhandledRejection', onRejection);
    try {
      const fake = fakeTransport({ connected: false });
      const watch = createWatchClient(contract, { transport: fake.transport });
      const states: WatchStateFrame[] = [];
      watch.list({}).subscribe({ value: () => undefined, state: (s) => states.push(s) });
      await settle();
      await Bun.sleep(10);

      // Narrowed to *this* rejection on purpose. A bare toEqual([]) would also fail
      // on a stray promise from any other test in the process — a red that has
      // nothing to do with the thing under test teaches people to ignore red.
      expect(
        rejections.map(String).filter((text) => text.includes('socket is not connected')),
      ).toEqual([]);
      expect(states.at(-1)?.phase).toBe('unavailable');
      expect(states.at(-1)?.code).toBe('REALTIME_DISCONNECTED');
      expect(states.at(-1)?.message).toBe('socket is not connected');
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  test('a failed open is retried by the next connection', async () => {
    const fake = fakeTransport({ connected: false });
    const watch = createWatchClient(contract, { transport: fake.transport });
    watch.list({}).subscribe({ value: () => undefined });
    await settle();
    expect(fake.sent.filter((frame) => frame.event === WATCH_OPEN)).toHaveLength(0);

    fake.setConnected(true);
    await settle();
    expect(fake.sent.filter((frame) => frame.event === WATCH_OPEN)).toHaveLength(1);
  });

  test('two handles on one question open it once', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    watch.list({ folder: 'a' }).subscribe({ value: () => undefined });
    await settle();
    watch.list({ folder: 'a' }).subscribe({ value: () => undefined });
    await settle();
    expect(fake.sent.filter((frame) => frame.event === WATCH_OPEN)).toHaveLength(1);
  });

  test('a reconnection offers what the client still holds', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    watch.list({}).subscribe({ value: () => undefined });
    await settle();
    const key = sentKey(fake.sent);
    const frame = fullFrame(key, 4, { n: 1 });
    fake.deliver(WATCH_VALUE, frame);

    fake.setConnected(false, 'transport close');
    fake.setConnected(true);
    await settle();

    const opens = fake.sent.filter((sent) => sent.event === WATCH_OPEN);
    expect(opens).toHaveLength(2);
    // The revision and the identity the server itself gave for this value — not
    // one recomputed here, so a disagreement between the two ends surfaces as a
    // difference that will not apply instead of being papered over.
    const resumed = shaped(
      opens.at(1)?.payload,
      z.looseObject({ have: z.unknown().optional() }).optional(),
    );
    expect(resumed?.have).toEqual({ revision: 4, fingerprint: frame.fingerprint });
  });

  test('after the API restarts, the first full value of the new hub is taken whatever its revision', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    const seen: unknown[] = [];
    watch.list({}).subscribe({ value: (v) => seen.push(v) });
    await settle();
    const key = sentKey(fake.sent);
    // Hub A counted this key to 3.
    fake.deliver(WATCH_VALUE, fullFrame(key, 3, { n: 3 }));

    // The API restarts; hub B starts counting at 1 and sees other content.
    fake.setConnected(false, 'transport close');
    fake.setConnected(true);
    await settle();
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, { n: 5 }));
    fake.deliver(WATCH_VALUE, fullFrame(key, 2, { n: 6 }));
    // Within hub B's life the counter orders frames again.
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, { n: 5 }));
    expect(seen).toEqual([{ n: 3 }, { n: 5 }, { n: 6 }]);
  });

  test('a difference is folded, and the listener sees the whole answer', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    const seen: unknown[] = [];
    watch.list({}).subscribe({ value: (value) => seen.push(value) });
    await settle();
    const key = sentKey(fake.sent);
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, { items: [1, 2, 3], at: 'a' }));
    const next = { items: [1, 2, 3], at: 'b' };
    fake.deliver(WATCH_VALUE, {
      kind: 'delta',
      key,
      revision: 2,
      base: 1,
      fingerprint: argumentsDigest({ value: next }),
      delta: { t: 'obj', set: { at: { t: 'set', v: 'b' } } },
    });
    expect(seen).toEqual([{ items: [1, 2, 3], at: 'a' }, next]);
  });

  test('a difference that will not apply resynchronises that key, in the open', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    const states: WatchStateFrame[] = [];
    const seen: unknown[] = [];
    watch
      .list({})
      .subscribe({ value: (value) => seen.push(value), state: (s) => states.push(s) });
    await settle();
    const key = sentKey(fake.sent);
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, { items: [1, 2, 3] }));

    // A difference against a revision this client never held.
    fake.deliver(WATCH_VALUE, {
      kind: 'delta',
      key,
      revision: 9,
      base: 8,
      fingerprint: 'f'.repeat(32),
      delta: { t: 'obj', set: { items: { t: 'set', v: [] } } },
    });
    await settle();

    expect(states.at(-1)?.phase).toBe('resync-required');
    // Said, then repaired: the key is closed and opened again, offering nothing.
    expect(fake.sent.filter((sent) => sent.event === WATCH_CLOSE)).toHaveLength(1);
    const opens = fake.sent.filter((sent) => sent.event === WATCH_OPEN);
    expect(opens).toHaveLength(2);
    const reopened = shaped(
      opens.at(1)?.payload,
      z.looseObject({ have: z.unknown().optional() }).optional(),
    );
    expect(reopened).toBeDefined();
    expect(reopened?.have).toBeUndefined();
    // And nothing plausible-but-wrong reached the listener.
    expect(seen).toEqual([{ items: [1, 2, 3] }]);
  });

  test('a rebuilt value that disagrees with the fingerprint is refused', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    const states: WatchStateFrame[] = [];
    const seen: unknown[] = [];
    watch
      .list({})
      .subscribe({ value: (value) => seen.push(value), state: (s) => states.push(s) });
    await settle();
    const key = sentKey(fake.sent);
    fake.deliver(WATCH_VALUE, fullFrame(key, 1, { at: 'a' }));
    // A difference that applies cleanly — and lands somewhere the server says it
    // is not. Without the fingerprint check this is the silent wrong answer.
    fake.deliver(WATCH_VALUE, {
      kind: 'delta',
      key,
      revision: 2,
      base: 1,
      fingerprint: argumentsDigest({ value: { at: 'c' } }),
      delta: { t: 'obj', set: { at: { t: 'set', v: 'b' } } },
    });
    await settle();
    expect(states.at(-1)?.phase).toBe('resync-required');
    expect(seen).toEqual([{ at: 'a' }]);
  });

  test('the state channel reaches the subscriber', async () => {
    const fake = fakeTransport();
    const watch = createWatchClient(contract, { transport: fake.transport });
    const states: WatchStateFrame[] = [];
    watch.list({}).subscribe({ value: () => undefined, state: (s) => states.push(s) });
    await settle();
    const key = sentKey(fake.sent);
    fake.deliver(WATCH_STATE, {
      key,
      phase: 'unavailable',
      reason: 'source-error',
      code: 'X',
    });
    expect(states.at(-1)?.code).toBe('X');
  });
});

describe('closing the hub is said, not done in silence', () => {
  test('every subscriber is told the source is gone', async () => {
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ n: 1 }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const key = watchKey(notes, { folder: 'a' });
    const first = recorder();
    const second = recorder();
    hub.attach(first).open(key, { folder: 'a' });
    hub.attach(second).open(key, { folder: 'a' });
    await settle();
    expect(first.states.at(-1)?.phase).toBe('live');

    hub.close();

    // Both, and with the reason a client already knows how to act on. Until
    // this existed the hub dropped its sources without a word, so a page that
    // was watching sat at `live` on a value nothing would ever update again —
    // the exact state ADR 0153 argues against. It survived only because the hub
    // used to close when the process did; a subtree restart closes it while the
    // connections are still up.
    for (const subscriber of [first, second]) {
      expect(subscriber.states.at(-1)?.phase).toBe('unavailable');
      expect(subscriber.states.at(-1)?.reason).toBe('source-unavailable');
    }
  });

  test('one subscriber throwing does not silence the rest', async () => {
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ n: 1 }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const key = watchKey(notes, { folder: 'a' });
    const angry: WatchSubscriber = {
      value: () => {
        // This case is about the state frame.
      },
      state: () => {
        throw new Error('subscriber exploded');
      },
    };
    const calm = recorder();
    hub.attach(angry).open(key, { folder: 'a' });
    hub.attach(calm).open(key, { folder: 'a' });
    await settle();

    expect(() => hub.close()).not.toThrow();
    // The one after the thrower still hears it. Unisolated, the loop aborted on
    // the first throw and every later subscriber was left believing its value
    // was current — and its `unsubscribes` never ran.
    expect(calm.states.at(-1)?.phase).toBe('unavailable');
  });
});

describe('a subscriber failure is contained, and not hidden where it matters', () => {
  test('every source is announced even when a subscriber detaches on hearing it', async () => {
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ n: 1 }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const heard: string[] = [];
    const watcher = hub.attach({
      value: () => {
        // This case is about the state frames.
      },
      state: (frame) => {
        heard.push(`${frame.key.action}:${frame.phase}`);
        // The natural client reaction, and the one that used to break teardown:
        // hearing `unavailable`, let go of everything. `detach` drops ALL of this
        // subscriber's keys at once, so re-entering the hub while it iterated its
        // own map deleted the source the loop had not reached yet — and that one
        // was never announced at all. Dropping a single key does not reproduce
        // it: the entry it deletes is the one already visited.
        if (frame.phase === 'unavailable') watcher.detach();
      },
    });
    watcher.open(watchKey(notes, { folder: 'a' }), { folder: 'a' });
    watcher.open(watchKey({ service: 'notes', action: 'count' }, {}), {});
    await settle();

    hub.close();

    expect(heard.filter((line) => line.endsWith(':unavailable'))).toHaveLength(2);
  });

  test('a subscriber that throws on its first frame is refused, not retained', async () => {
    const bus = topics();
    const hub = createWatchHub({
      read: async () => ({ n: 1 }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const key = watchKey(notes, { folder: 'a' });
    hub.attach(recorder()).open(key, { folder: 'a' });
    await settle();

    const result = hub
      .attach({
        value: () => {
          throw new Error('replay exploded');
        },
        state: () => {
          // Never reached: the value frame throws first.
        },
      })
      .open(key, { folder: 'a' });

    // Swallowed, it was added to the source and told nothing — it would see
    // revision N+1 onward and never the value it opened for, with no error
    // anywhere. `open` has a refusal channel; a broadcast does not, which is why
    // only this path reports.
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('replay exploded');
    hub.close();
  });

  test('one subscriber throwing does not stop a value broadcast to the rest', async () => {
    const bus = topics();
    let value = 1;
    const hub = createWatchHub({
      read: async () => ({ n: value }),
      watchable: () => true,
      invalidatedBy: () => ['notes.changed'],
      subscribe: bus.subscribe,
    });
    const key = watchKey(notes, { folder: 'a' });
    const calm = recorder();
    hub
      .attach({
        value: () => {
          throw new Error('broadcast exploded');
        },
        state: () => {
          // Only the value path is under test here.
        },
      })
      .open(key, { folder: 'a' });
    hub.attach(calm).open(key, { folder: 'a' });
    await settle();
    const before = calm.values.length;

    value = 2;
    bus.announce('notes.changed');
    await settle();

    // The broadcast reaches the subscribers after the thrower. This is the
    // isolation the earlier teardown test did not actually exercise: that one
    // passed on a version where only state announcements were isolated.
    expect(calm.values.length).toBeGreaterThan(before);
    hub.close();
  });
});
