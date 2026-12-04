import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createWatchHub } from '../src/entrypoints/application';
import { defineContract } from '../src/entrypoints/contract';
import { createRealtimeClient } from '../src/entrypoints/index';
import {
  createWatchClient,
  createWatchFanout,
  WATCH_CLOSE,
  WATCH_OPEN,
  WATCH_STATE,
  WATCH_VALUE,
  type WatchAccepted,
  type WatchKey,
  type WatchOpenInput,
  type WatchStateFrame,
  type WatchValueFrame,
  watchContract,
  watchDiff,
  watchTransport,
} from '../src/entrypoints/live';
import {
  bindRealtimeServer,
  createLocalHostClients,
  createLocalHostGuard,
  createServer,
  createSocketIOServer,
} from '../src/entrypoints/server';
import { argumentsDigest } from '../src/internal/stable-digest';

function fp(value: unknown): string {
  return argumentsDigest({ value });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

describe('createWatchFanout', () => {
  test('two clients share one upstream open across different instances, receive full/unchanged + state, close & release close upstream once', async () => {
    const opens: WatchOpenInput[] = [];
    const closes: WatchKey[] = [];
    const values = new Map<string, WatchValueFrame[]>();
    const states = new Map<string, WatchStateFrame[]>();

    const pushVal = (client: string, frame: WatchValueFrame) => {
      const list = values.get(client) ?? [];
      list.push(frame);
      values.set(client, list);
    };
    const pushState = (client: string, frame: WatchStateFrame) => {
      const list = states.get(client) ?? [];
      list.push(frame);
      states.set(client, list);
    };

    const fanout = createWatchFanout<string>({
      upstream: {
        open: (input) => {
          opens.push(input);
          return { accepted: true };
        },
        close: (key) => {
          closes.push(key);
        },
      },
      deliver: { value: pushVal, state: pushState },
    });

    const keyA: WatchKey = {
      service: '/notes',
      action: 'list',
      digest: 'd1',
      instance: 'win-a',
    };
    const keyB: WatchKey = {
      service: '/notes',
      action: 'list',
      digest: 'd1',
      instance: 'win-b',
    };
    const keyC: WatchKey = {
      service: '/notes',
      action: 'list',
      digest: 'd1',
      instance: 'win-c',
    };

    // Client A opens with client-side `have`: host MUST NOT forward client `have` to empty upstream!
    const ackA = await fanout.open('cA', {
      key: keyA,
      args: { folder: 'inbox' },
      have: { revision: 9, fingerprint: 'stale-client-fp' },
    });
    expect(ackA).toEqual({ accepted: true });
    expect(opens.length).toBe(1);
    expect(opens[0]).toEqual({
      key: { service: '/notes', action: 'list', digest: 'd1' },
      args: { folder: 'inbox' },
    });

    const firstOpen = opens[0];
    if (!firstOpen) throw new Error('expected first upstream open');
    const v1 = { items: [{ id: 1, title: 'first' }] };
    fanout.value({
      kind: 'full',
      key: firstOpen.key,
      revision: 1,
      fingerprint: fp(v1),
      value: v1,
    });
    fanout.state({ key: firstOpen.key, phase: 'live' });

    // Client B opens same key with different instance -> NO second upstream.open, immediate full + live state!
    const ackB = await fanout.open('cB', { key: keyB, args: { folder: 'inbox' } });
    expect(ackB).toEqual({ accepted: true });
    expect(opens.length).toBe(1);
    expect(values.get('cB')).toEqual([
      { kind: 'full', key: keyB, revision: 1, fingerprint: fp(v1), value: v1 },
    ]);
    expect(states.get('cB')).toEqual([{ key: keyB, phase: 'live' }]);

    // Client C opens with matching `have` -> receives `unchanged` instead of `full`!
    const ackC = await fanout.open('cC', {
      key: keyC,
      args: { folder: 'inbox' },
      have: { revision: 1, fingerprint: fp(v1) },
    });
    expect(ackC).toEqual({ accepted: true });
    expect(opens.length).toBe(1);
    expect(values.get('cC')).toEqual([
      { kind: 'unchanged', key: keyC, revision: 1, fingerprint: fp(v1) },
    ]);

    // Partial close: cA closes -> upstream does NOT close; cB and cC still receive next delta!
    fanout.close('cA', keyA);
    expect(closes.length).toBe(0);
    const v2 = { items: [{ id: 1, title: 'second' }] };
    const delta = watchDiff(v1, v2);
    if (!delta) throw new Error('expected watchDiff delta');
    fanout.value({
      kind: 'delta',
      key: firstOpen.key,
      revision: 2,
      base: 1,
      fingerprint: fp(v2),
      delta,
    });
    expect(values.get('cA')?.length).toBe(1);
    expect(values.get('cB')?.at(-1)).toMatchObject({
      kind: 'delta',
      key: keyB,
      revision: 2,
      base: 1,
    });
    expect(values.get('cC')?.at(-1)).toMatchObject({
      kind: 'delta',
      key: keyC,
      revision: 2,
      base: 1,
    });

    // Negative control: before release(cB) & close(cC), upstream stays open.
    fanout.close('cC', keyC);
    expect(closes.length).toBe(0);
    expect(fanout.size()).toBe(1);

    // Last holder leaves via release(cB) -> upstream.close called EXACTLY ONCE.
    fanout.release('cB');
    expect(closes).toEqual([{ service: '/notes', action: 'list', digest: 'd1' }]);
    expect(fanout.size()).toBe(0);

    // Extra close/release is idempotent (no double close).
    fanout.release('cB');
    fanout.close('cB', keyB);
    expect(closes.length).toBe(1);
  });

  test('in-flight open coalesces concurrent holders, handles value-before-ack, and closes upstream if all holders leave before ack', async () => {
    let resolveOpen!: (ack: { accepted: boolean }) => void;
    let openCalls = 0;
    let closeCalls = 0;
    const received: Record<string, WatchValueFrame[]> = { c1: [], c2: [] };

    const fanout = createWatchFanout<string>({
      upstream: {
        open: () => {
          openCalls += 1;
          return new Promise((resolve) => {
            resolveOpen = resolve;
          });
        },
        close: () => {
          closeCalls += 1;
        },
      },
      deliver: {
        value: (client, frame) => {
          received[client]?.push(frame);
        },
        state: () => undefined,
      },
    });

    const key1: WatchKey = { service: '/s', action: 'a', digest: 'd1', instance: 'i1' };
    const key2: WatchKey = { service: '/s', action: 'a', digest: 'd1', instance: 'i2' };
    const shared: WatchKey = { service: '/s', action: 'a', digest: 'd1' };

    const p1 = fanout.open('c1', { key: key1, args: {} });
    // Value arrives BEFORE upstream.open ack resolves!
    const v1 = { n: 1 };
    fanout.value({ kind: 'full', key: shared, revision: 1, fingerprint: fp(v1), value: v1 });
    // c2 joins AFTER value arrived while open is still in flight.
    const p2 = fanout.open('c2', { key: key2, args: {} });
    expect(openCalls).toBe(1);

    resolveOpen({ accepted: true });
    expect(await Promise.all([p1, p2])).toEqual([{ accepted: true }, { accepted: true }]);
    // c2 MUST receive catch-up full frame even though value arrived before c2 joined!
    expect(received.c1?.length).toBe(1);
    expect(received.c2).toEqual([
      { kind: 'full', key: key2, revision: 1, fingerprint: fp(v1), value: v1 },
    ]);

    // Now test all holders leaving while in-flight -> must close upstream once on ack.
    const key3: WatchKey = { service: '/s', action: 'b', digest: 'd2' };
    const p3 = fanout.open('c1', { key: key3, args: {} });
    fanout.close('c1', key3);
    expect(closeCalls).toBe(0);
    resolveOpen({ accepted: true });
    await p3;
    expect(closeCalls).toBe(1);
    expect(fanout.size()).toBe(1); // only key1/key2 remains
  });

  test('delta with mismatched base or bad fingerprint preserves host copy, drops broken frame, ignores late deltas during resync, and recovers on full', async () => {
    const opens: WatchOpenInput[] = [];
    const closes: WatchKey[] = [];
    const deliveredA: WatchValueFrame[] = [];
    const deliveredB: WatchValueFrame[] = [];
    const deliveredStates: WatchStateFrame[] = [];

    const fanout = createWatchFanout<string>({
      upstream: {
        open: (input) => {
          opens.push(input);
          return { accepted: true };
        },
        close: (key) => {
          closes.push(key);
        },
      },
      deliver: {
        value: (client, frame) => {
          if (client === 'A') deliveredA.push(frame);
          else deliveredB.push(frame);
        },
        state: (_client, frame) => {
          deliveredStates.push(frame);
        },
      },
    });

    const key: WatchKey = { service: '/s', action: 'a', digest: 'd1' };
    await fanout.open('A', { key, args: {} });
    const v1 = { count: 1 };
    fanout.value({ kind: 'full', key, revision: 1, fingerprint: fp(v1), value: v1 });

    // Bad delta: base 99 != 1.
    fanout.value({
      kind: 'delta',
      key,
      revision: 100,
      base: 99,
      fingerprint: fp({ count: 100 }),
      delta: { t: 'set', v: { count: 100 } },
    });

    // Late delta arriving during resync MUST be ignored, and host copy MUST remain intact (v1)!
    fanout.value({
      kind: 'delta',
      key,
      revision: 2,
      base: 1,
      fingerprint: fp({ count: 2 }),
      delta: { t: 'set', v: { count: 2 } },
    });

    expect(deliveredA.length).toBe(1);
    expect(deliveredStates.some((s) => s.phase === 'resync-required')).toBe(true);
    expect(closes.length).toBe(1);
    expect(opens.length).toBe(2);
    expect(opens[1]?.have).toBeUndefined();

    // Client B joining BEFORE resync full arrives still sees intact v1 (not corrupted!).
    await fanout.open('B', { key, args: {} });
    expect(deliveredB).toEqual([
      { kind: 'full', key, revision: 1, fingerprint: fp(v1), value: v1 },
    ]);

    // Fresh full arrives from resync -> both A and B recover cleanly, AND locally synthesized
    // resync-required state is cleared so late joiner C does not see stale resync-required!
    const vFresh = { count: 42 };
    fanout.value({ kind: 'full', key, revision: 1, fingerprint: fp(vFresh), value: vFresh });
    expect(deliveredA.at(-1)).toMatchObject({ kind: 'full', value: vFresh, revision: 2 });
    expect(deliveredB.at(-1)).toMatchObject({ kind: 'full', value: vFresh, revision: 2 });

    const statesBeforeC = deliveredStates.length;
    await fanout.open('C', { key, args: {} });
    expect(deliveredStates.length).toBe(statesBeforeC);
  });

  test('forget() announces unavailable without closing dead upstream, reopen() offers host have, and capacity/error isolation hold', async () => {
    const opens: WatchOpenInput[] = [];
    const closes: WatchKey[] = [];
    const statesA: WatchStateFrame[] = [];
    const deliveryErrors: unknown[] = [];
    const upstreamErrors: unknown[] = [];
    let failClose = false;

    const fanout = createWatchFanout<string>({
      maxKeys: 1,
      maxHoldersPerKey: 2,
      upstream: {
        open: (input) => {
          opens.push(input);
          return { accepted: true };
        },
        close: (key) => {
          closes.push(key);
          if (failClose) throw new Error('upstream close exploded');
        },
      },
      deliver: {
        value: (client) => {
          if (client === 'bad') throw new Error('boom');
        },
        state: (client, frame) => {
          if (client === 'A') statesA.push(frame);
        },
      },
      onDeliveryError: (err) => deliveryErrors.push(err),
      onUpstreamError: (err) => upstreamErrors.push(err),
    });

    expect(() =>
      createWatchFanout({
        maxKeys: 0,
        upstream: { open: () => ({ accepted: true }), close: () => undefined },
        deliver: { value: () => undefined, state: () => undefined },
      }),
    ).toThrow(TypeError);

    const key1: WatchKey = { service: '/s', action: 'a', digest: 'd1' };
    const key2: WatchKey = { service: '/s', action: 'b', digest: 'd2' };
    await fanout.open('A', { key: key1, args: {} });
    expect(await fanout.open('A', { key: key2, args: {} })).toMatchObject({ accepted: false });

    const v1 = { ok: true };
    fanout.value({ kind: 'full', key: key1, revision: 5, fingerprint: fp(v1), value: v1 });

    // Throwing deliver on initial replay rolls back holder and returns accepted: false.
    expect(await fanout.open('bad', { key: key1, args: {} })).toMatchObject({
      accepted: false,
    });
    expect(deliveryErrors.length).toBe(1);

    // maxHoldersPerKey: 2 accepts 2nd holder ('B') and refuses 3rd holder ('C').
    expect(await fanout.open('B', { key: key1, args: {} })).toEqual({ accepted: true });
    expect(await fanout.open('C', { key: key1, args: {} })).toMatchObject({ accepted: false });
    fanout.close('B', key1);

    // forget() notifies A unavailable and detaches upstream without calling upstream.close.
    fanout.forget('cloud socket dropped');
    expect(closes.length).toBe(0);
    expect(statesA.at(-1)).toMatchObject({
      phase: 'unavailable',
      message: 'cloud socket dropped',
    });

    // reopen() re-opens held key offering host's `have`.
    await fanout.reopen();
    expect(opens.length).toBe(2);
    expect(opens[1]?.have).toEqual({ revision: 5, fingerprint: fp(v1) });

    // Closing the last holder while upstream.close throws routes the error to onUpstreamError without throwing.
    failClose = true;
    fanout.close('A', key1);
    expect(closes.length).toBe(1);
    expect(upstreamErrors.length).toBe(1);
    expect(fanout.size()).toBe(0);

    // After forget(), close() does NOT call upstream.close on a dead socket.
    failClose = false;
    await fanout.open('A', { key: key1, args: {} });
    fanout.forget();
    fanout.close('A', key1);
    expect(closes.length).toBe(1);
    expect(fanout.size()).toBe(0);
  });

  test('end-to-end: WatchHub -> createWatchFanout -> createLocalHostClients -> two createWatchClient survive cloud hub restart (revision reset 2 -> 1)', async () => {
    const notesContract = defineContract(
      { prefix: '/notes' },
      {
        list: {
          method: 'GET',
          path: '/',
          desc: 'List notes',
          output: z.object({ count: z.number() }),
        },
      },
    );

    let cloudCount = 10;
    let triggerCloudInvalidation: (() => void) | undefined;

    const makeHub = () =>
      createWatchHub({
        watchable: () => true,
        read: async () => ({ count: cloudCount }),
        invalidatedBy: () => ['notes'],
        subscribe: (_topic, onInvalidated) => {
          triggerCloudInvalidation = onInvalidated;
          return () => undefined;
        },
      });

    let hub = makeHub();
    let upstreamWatcher = hub.attach({
      value: (frame) => fanout.value(frame),
      state: (frame) => fanout.state(frame),
    });

    const guard = createLocalHostGuard({
      secret: '0123456789abcdef-watch-fanout-e2e',
      origins: ['tauri://localhost'],
    });
    let releaseClient = (_client: string): void => undefined;
    const setup = createLocalHostClients({
      guard,
      labelSchema: z.object({ win: z.string() }),
      onClientGone: (caller) => releaseClient(caller.client),
    });

    const socket = await createSocketIOServer({
      allowRequest: guard.allowRequest,
      handshake: setup.handshake,
      cors: setup.cors,
    });
    const realtime = bindRealtimeServer(watchContract, socket);
    const hostClients = setup.attach(realtime);

    const fanout = createWatchFanout<string>({
      upstream: {
        open: (input) => upstreamWatcher.open(input.key, input.args, input.have),
        close: (key) => upstreamWatcher.close(key),
      },
      deliver: {
        value: (client, frame) => hostClients.sendTo(client, WATCH_VALUE, frame),
        state: (client, frame) => hostClients.sendTo(client, WATCH_STATE, frame),
      },
    });
    releaseClient = (client) => fanout.release(client);

    hostClients.on(WATCH_OPEN, async (caller, input, ack) => {
      ack(await fanout.open(caller.client, input));
    });
    hostClients.on(WATCH_CLOSE, (caller, payload) => {
      fanout.close(caller.client, payload.key);
    });

    const server = createServer({
      hostname: '127.0.0.1',
      port: 0,
      services: [],
      socket,
      cors: setup.cors,
    });

    const url = `http://127.0.0.1:${server.port}`;
    const rtA = createRealtimeClient(watchContract, {
      url,
      auth: { secret: '0123456789abcdef-watch-fanout-e2e', label: { win: 'A' } },
      extraHeaders: { origin: 'tauri://localhost' },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });
    const rtB = createRealtimeClient(watchContract, {
      url,
      auth: { secret: '0123456789abcdef-watch-fanout-e2e', label: { win: 'B' } },
      extraHeaders: { origin: 'tauri://localhost' },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });

    const watchA = createWatchClient(notesContract, { transport: watchTransport(rtA) });
    const watchB = createWatchClient(notesContract, { transport: watchTransport(rtB) });
    const valsA: unknown[] = [];
    const valsB: unknown[] = [];

    try {
      rtA.connect();
      rtB.connect();
      await waitFor(() => (rtA.connected && rtB.connected ? true : undefined));

      const unsubA = watchA.list().subscribe({ value: (v) => valsA.push(v) });
      await waitFor(() => (valsA.length >= 1 ? true : undefined));
      expect(valsA.at(-1)).toEqual({ count: 10 });

      // Window B subscribes to the same watch -> gets { count: 10 } immediately from host cache!
      const unsubB = watchB.list().subscribe({ value: (v) => valsB.push(v) });
      await waitFor(() => (valsB.length >= 1 ? true : undefined));
      expect(valsB.at(-1)).toEqual({ count: 10 });

      // Bump to rev 2 on cloud hub so both windows hold revision 2.
      cloudCount = 20;
      triggerCloudInvalidation?.();
      await waitFor(() => (valsA.length >= 2 && valsB.length >= 2 ? true : undefined));
      expect(valsA.at(-1)).toEqual({ count: 20 });
      expect(valsB.at(-1)).toEqual({ count: 20 });

      // Simulate cloud hub restart (new hub starts fresh at revision 1!) while local window sockets STAY OPEN.
      upstreamWatcher.detach();
      hub.close();
      fanout.forget('cloud restarted');
      cloudCount = 99;
      hub = makeHub();
      upstreamWatcher = hub.attach({
        value: (frame) => fanout.value(frame),
        state: (frame) => fanout.state(frame),
      });
      await fanout.reopen();

      // Downstream monotonic revision translates cloud rev 1 -> rev 3 so NEITHER window drops it as stale!
      await waitFor(() =>
        valsA.some((v) => (v as { count: number }).count === 99) &&
        valsB.some((v) => (v as { count: number }).count === 99)
          ? true
          : undefined,
      );
      expect(valsA.at(-1)).toEqual({ count: 99 });
      expect(valsB.at(-1)).toEqual({ count: 99 });

      unsubA();
      unsubB();
      await waitFor(() => (fanout.size() === 0 ? true : undefined));
      expect(hub.size()).toBe(0);
    } finally {
      rtA.disconnect();
      rtB.disconnect();
      hostClients.detach();
      upstreamWatcher.detach();
      hub.close();
      await server.shutdown({ gracePeriodMs: 2_000 });
    }
  });

  test('regression: resync during inFlight does not wedge, re-entrant close during resync aborts reopen, unchanged clears unavailable, and forget races reopen safely', async () => {
    const key: WatchKey = { service: '/reg', action: 'item', digest: 'k1' };
    const opens: Array<{ input: WatchOpenInput; resolve: (ack: WatchAccepted) => void }> = [];
    const closes: WatchKey[] = [];
    const statesA: WatchStateFrame[] = [];
    const statesB: WatchStateFrame[] = [];
    let closeOnResync = false;

    const fanout = createWatchFanout<string>({
      upstream: {
        open: (input) =>
          new Promise<WatchAccepted>((resolve) => {
            opens.push({ input, resolve });
          }),
        close: (k) => {
          closes.push(k);
        },
      },
      deliver: {
        value: () => undefined,
        state: (client, frame) => {
          if (client === 'A') {
            statesA.push(frame);
            if (closeOnResync && frame.phase === 'resync-required') {
              fanout.close('A', key);
            }
          }
          if (client === 'B') statesB.push(frame);
        },
      },
    });

    // 1. triggerResync while an upstream open is STILL inFlight does not wedge and recovers cleanly.
    const openP = fanout.open('A', { key, args: {} });
    expect(opens).toHaveLength(1);
    // Corrupt delta arrives BEFORE the initial open ack resolves -> triggers resync mid-flight!
    fanout.value({
      kind: 'delta',
      key,
      base: 99,
      revision: 100,
      delta: { t: 'set', v: { x: 1 } },
      fingerprint: 'bad',
    });
    expect(closes).toHaveLength(1);
    expect(opens).toHaveLength(2);
    opens[1]?.resolve({ accepted: true });
    expect(await openP).toEqual({ accepted: true });
    // Resolve stale open #1 after resync already took over — must be ignored.
    opens[0]?.resolve({ accepted: true });

    const v1 = { x: 1 };
    fanout.value({ kind: 'full', key, revision: 1, fingerprint: fp(v1), value: v1 });

    // 2. forget() -> reopen() -> unchanged clears stale 'unavailable' so late joiner B sees no unavailable state.
    fanout.forget('drop');
    expect(statesA.at(-1)?.phase).toBe('unavailable');
    const reopenP = fanout.reopen();
    expect(opens).toHaveLength(3);
    opens[2]?.resolve({ accepted: true });
    await reopenP;
    fanout.value({ kind: 'unchanged', key, revision: 1, fingerprint: fp(v1) });
    const statesBBefore = statesB.length;
    expect(await fanout.open('B', { key, args: {} })).toEqual({ accepted: true });
    expect(statesB.length).toBe(statesBBefore);
    fanout.close('B', key);

    // 3. forget() racing an in-flight reopen() that rejects does not overwrite the newer epoch's state.
    fanout.forget('drop-1');
    const racingReopen = fanout.reopen();
    expect(opens).toHaveLength(4);
    fanout.forget('drop-2');
    const countAfterDrop2 = statesA.length;
    opens[3]?.resolve({ accepted: false, reason: 'stale-fail' });
    await racingReopen;
    expect(statesA.length).toBe(countAfterDrop2);

    // 4. Re-entrant close() inside deliver.state('resync-required') stops resync from reopening a closed key.
    const reopen2 = fanout.reopen();
    expect(opens).toHaveLength(5);
    opens[4]?.resolve({ accepted: true });
    await reopen2;
    const opensBeforeCloseResync = opens.length;
    closeOnResync = true;
    fanout.value({
      kind: 'delta',
      key,
      base: 77,
      revision: 78,
      delta: { t: 'set', v: { x: 2 } },
      fingerprint: 'bad',
    });
    expect(fanout.size()).toBe(0);
    expect(opens.length).toBe(opensBeforeCloseResync);
  });

  test('openTimeoutMs validates via assertTimerMs, frees empty maxKeys slots, announces unavailable to active holders, cleans timers on cancel/success, and closes late upstream accepts', async () => {
    const noopUpstream = { open: () => ({ accepted: true }), close: () => undefined };
    const noopDeliver = { value: () => undefined, state: () => undefined };
    expect(() =>
      createWatchFanout({ upstream: noopUpstream, deliver: noopDeliver, openTimeoutMs: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      createWatchFanout({ upstream: noopUpstream, deliver: noopDeliver, openTimeoutMs: -10 }),
    ).toThrow(RangeError);

    const key1: WatchKey = { service: '/t', action: 'one', digest: 'd1' };
    const key2: WatchKey = { service: '/t', action: 'two', digest: 'd2' };
    const opens: Array<{ input: WatchOpenInput; resolve: (ack: WatchAccepted) => void }> = [];
    const closes: WatchKey[] = [];
    const errors: Array<{ op: string; key: WatchKey; message: string }> = [];
    const statesA: WatchStateFrame[] = [];

    const fanout = createWatchFanout<string>({
      maxKeys: 1,
      openTimeoutMs: 40,
      upstream: {
        open: (input) =>
          new Promise<WatchAccepted>((resolve) => {
            opens.push({ input, resolve });
          }),
        close: (k) => {
          closes.push(k);
        },
      },
      deliver: {
        value: () => undefined,
        state: (client, frame) => {
          if (client === 'A') statesA.push(frame);
        },
      },
      onUpstreamError: (error, op, key) => {
        errors.push({
          op,
          key,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });

    // 1. Holder closes while upstream.open() hangs -> openTimeoutMs frees the maxKeys slot (size() === 0) and notifies onUpstreamError.
    const abandonedOpen = fanout.open('A', { key: key1, args: {} });
    expect(fanout.size()).toBe(1);
    fanout.close('A', key1);
    // Slot still occupied while inFlight, until timeout fires.
    expect(fanout.size()).toBe(1);
    const abandonedAck = await abandonedOpen;
    expect(abandonedAck.accepted).toBe(false);
    expect(abandonedAck.reason).toContain('timed out after 40ms');
    expect(fanout.size()).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.op).toBe('open');
    expect(statesA).toHaveLength(0);

    // Late upstream acceptance after timeout must be closed immediately instead of leaking upstream.
    opens[0]?.resolve({ accepted: true });
    await Bun.sleep(10);
    expect(closes).toHaveLength(1);

    // 2. Active holder stays connected while open hangs -> receives unavailable state, onUpstreamError, accepted: false, and slot frees.
    const activeOpen = fanout.open('A', { key: key2, args: {} });
    const activeAck = await activeOpen;
    expect(activeAck.accepted).toBe(false);
    expect(statesA).toHaveLength(1);
    expect(statesA[0]?.phase).toBe('unavailable');
    expect(statesA[0]?.message).toContain('timed out after 40ms');
    expect(fanout.size()).toBe(0);
    expect(errors).toHaveLength(2);

    // 3. Normal fast acceptance clears timer (no spurious error after openTimeoutMs); reopen() timeout announces unavailable while retaining holder.
    const fastOpen = fanout.open('A', { key: key1, args: {} });
    opens[2]?.resolve({ accepted: true });
    expect(await fastOpen).toEqual({ accepted: true });
    await Bun.sleep(60);
    expect(errors).toHaveLength(2);

    // forget() cancels in-flight timer cleanly without firing timeout later.
    fanout.forget('drop');
    const cancelledReopen = fanout.reopen();
    fanout.forget('drop-again');
    await cancelledReopen;
    await Bun.sleep(60);
    expect(errors).toHaveLength(2);

    // Hanging reopen() hits openTimeoutMs -> notifies onUpstreamError, announces unavailable once, keeps holder, clears inFlight.
    const statesBeforeTimeoutReopen = statesA.length;
    await fanout.reopen();
    expect(errors).toHaveLength(3);
    expect(statesA.length).toBe(statesBeforeTimeoutReopen + 1);
    expect(statesA.at(-1)?.phase).toBe('unavailable');
    expect(fanout.size()).toBe(1);
    fanout.close('A', key1);
    expect(fanout.size()).toBe(0);
  });
});
