/**
 * The room under every loss the other examples describe, on a real Socket.IO connection.
 *
 * One list, two callers: the test suite runs it against the source, and the packed consumer lane
 * against the installed package — with the client of the candidate and with the client of the
 * previous release. Each scenario asserts what BOTH participants see, then that they can go on.
 */
import { strict as assert } from 'node:assert';
import { createClientUpdate } from './client-update';
import { type RequestRecord, settleRequest } from './request-outcome';
import type { RoomFrame } from './room-contract';
import type { RoomServerOptions } from './room-server';
import {
  act,
  agree,
  continueTogether,
  type Measurements,
  memoryStore,
  placeOf,
  ready,
  type ScenarioContext,
  type Seated,
  STEP_MS,
  staged,
  until,
} from './room-stage';

export interface RoomScenario {
  readonly id: string;
  readonly expected: string;
  run(context: ScenarioContext): Promise<Measurements>;
}

const ATTEMPT = 'a'.repeat(32);

const generations: RoomScenario = {
  id: 'contract-generations',
  expected:
    'an empty room hides the new value, a used one does not; the number ends it first',
  run: async (context) => {
    const join = { invitation: 'guest-invitation', attempt: ATTEMPT };
    const rows: Record<string, string> = {};
    for (const [name, items] of [
      ['empty', []],
      ['legacy-item', [['ball', { x: 1, face: 'up' }]]],
      ['new-value', [['ball', { x: 1, face: 'side' }]]],
    ] as const) {
      await staged(context, { defects: { anyProtocol: true } }, async (room) => {
        for (const [id, item] of items) room.store.items.set(id, item);
        const previous = room.connectPrevious();
        await until(() => previous.connected, 'the previous client to connect');
        const before = await settleRequest('room:join', () =>
          previous.request('room:join', join, { timeoutMs: STEP_MS }),
        );
        rows[`previous/${name}`] = before.category;
        const current = room.connect();
        await until(() => current.connected, 'the current client to connect');
        const now = await settleRequest('room:join', () =>
          current.request('room:join', join, { timeoutMs: STEP_MS }),
        );
        rows[`current/${name}`] = now.category;
        return {};
      });
    }
    assert.deepEqual(rows, {
      'previous/empty': 'accepted',
      'current/empty': 'accepted',
      'previous/legacy-item': 'accepted',
      'current/legacy-item': 'accepted',
      'previous/new-value': 'incompatible',
      'current/new-value': 'accepted',
    });
    return rows;
  },
};

const agreement: RoomScenario = {
  id: 'protocol-agreement',
  expected:
    'an outdated client stops once with an action and leaves the invitation unspent',
  run: (context) =>
    staged(context, {}, async (room) => {
      room.store.items.set('ball', { x: 1, face: 'side' });
      const joins: RequestRecord[] = [];
      const stops: Record<string, unknown> = {};
      for (const [name, protocol] of [
        ['missing', 'unsupported'],
        ['older', 1],
        ['newer', 3],
      ] as const) {
        const { entry, client } = room.participant('guest-invitation', {
          protocol,
          maxRequests: 2,
          record: (record) => joins.push(record),
        });
        const state = await entry.start();
        assert.equal(state.phase, 'stopped');
        stops[name] = state.phase === 'stopped' && state.stop;
        client.disconnect();
      }
      // Generation 1 closed its list of reasons, so it cannot read the new one. It still ends.
      const previous = room.connectPrevious();
      await until(() => previous.connected, 'the previous client to connect');
      const join = { invitation: 'guest-invitation', attempt: ATTEMPT };
      const old = await settleRequest('room:join', () =>
        previous.request('room:join', join, { timeoutMs: STEP_MS }),
      );
      const denied = await room
        .participant('host-invitation', { invitation: 'unknown' })
        .entry.start();
      assert.deepEqual(
        {
          ...stops,
          previous: old.category,
          denied: denied.phase === 'stopped' && denied.stop,
        },
        {
          missing: {
            step: 'admission',
            reason: 'protocol-missing',
            action: 'update-client',
          },
          older: {
            step: 'admission',
            reason: 'client-outdated',
            action: 'update-client',
          },
          newer: { step: 'admission', reason: 'server-outdated', action: 'retry' },
          previous: 'incompatible',
          denied: {
            step: 'admission',
            reason: 'invitation-invalid',
            action: 'ask-for-invitation',
          },
        },
      );
      // One request each for the two that must update; the newer client may ask twice.
      assert.equal(joins.length, 4);
      assert.equal(room.store.invitations.get('guest-invitation')?.state, 'open');
      await room.pair();
      return { stops, joins: joins.length };
    }),
};

const lostAcknowledgement: RoomScenario = {
  id: 'lost-acknowledgement',
  expected: 'one attempt is one seat, and only the recognised request is sent again',
  run: (context) => {
    let cut: 'room:join' | 'room:act' | 'room:say' | undefined;
    const server: Partial<RoomServerOptions> = {
      beforeReply: (event, raw) => {
        if (event !== cut) return;
        cut = undefined;
        raw.conn.close();
      },
    };
    return staged(context, server, async (room) => {
      const records: RequestRecord[] = [];
      const host = room.participant('host-invitation');
      await ready(host.entry);
      const attempts = memoryStore();
      cut = 'room:join';
      const guest = room.participant('guest-invitation', {
        attempts,
        record: (record) => records.push(record),
      });
      await ready(guest.entry);
      assert.deepEqual(
        records.map(({ category }) => category),
        ['disconnected', 'accepted'],
      );
      assert.equal(room.store.seats.size, 2);
      await agree(host.entry, guest.entry);

      // A copied link has no attempt of its own to show.
      const copy = room.participant('guest-invitation');
      const copied = await copy.entry.start();
      assert.equal(copied.phase === 'stopped' && copied.stop.reason, 'invitation-used');

      // An action carries an id, so the application may ask again; the room moves once.
      cut = 'room:act';
      assert.equal((await act(host, 'kick', 5)).category, 'disconnected');
      await until(() => host.entry.getState().phase === 'ready', 'the host to return');
      assert.equal((await act(host, 'kick', 5)).category, 'accepted');
      await agree(host.entry, guest.entry, { position: 1, turn: 'guest' });

      // A message carries none, so its fate is reported as unknown and nobody sends it again.
      cut = 'room:say';
      const said = await settleRequest('room:say', () =>
        guest.client.request('room:say', 'hello', { timeoutMs: STEP_MS }),
      );
      assert.equal(said.category, 'disconnected');
      await until(() => guest.entry.getState().phase === 'ready', 'the guest to return');
      assert.deepEqual(room.store.said, ['hello']);
      await continueTogether(host, guest, 1);
      const secret = attempts.read();
      assert.ok(secret && !JSON.stringify(records).includes(secret));
      return { joins: records, seats: room.store.seats.size };
    });
  },
};

const apiRestart: RoomScenario = {
  id: 'api-restart',
  expected: 'both return to their place in a new server process without entering anew',
  run: (context) =>
    staged(context, {}, async (room) => {
      let loads = 0;
      const loadAssets = async (): Promise<void> => {
        loads += 1;
      };
      const { host, guest } = await room.pair({ loadAssets }, { loadAssets });
      await continueTogether(host, guest, 0);
      const started = performance.now();
      await room.restart();
      // Until a page notices the loss it still shows the old view, and two old views agree too.
      await until(() => {
        const { host: first, guest: second } = room.seats().presence();
        return first === 'here' && second === 'here';
      }, 'both seats to be taken in the new process');
      await agree(host.entry, guest.entry, { position: 2 });
      const returnedMs = Math.round(performance.now() - started);
      await continueTogether(host, guest, 2);
      assert.equal(loads, 2);
      return { returnedMs, loads };
    }),
};

const clientUpdate: RoomScenario = {
  id: 'client-update',
  expected: 'each page saves once, moves once and returns to its role and position',
  run: (context) =>
    staged(context, {}, async (room) => {
      let served = 'build-1';
      const stores = { host: memoryStore(), guest: memoryStore() };
      const { host, guest } = await room.pair(
        { attempts: stores.host },
        { attempts: stores.guest },
      );
      await continueTogether(host, guest, 0);
      const started = performance.now();
      const log: string[] = [];
      const move = async (role: 'host' | 'guest', page: Seated): Promise<Seated> => {
        const navigated = Promise.withResolvers<string>();
        const update = createClientUpdate({
          loadedBuild: 'build-1',
          memory: memoryStore(),
          confirmations: 2,
          maxProbes: 10,
          intervalMs: 5,
          probe: async () => served,
          save: async () => {
            log.push(`${role}:save`);
          },
          navigate: (target) => {
            log.push(`${role}:navigate`);
            navigated.resolve(target);
          },
        });
        served = 'build-2';
        // A reconnect, a hot-reload message and a timer at once.
        await Promise.all([update.check(), update.check(), update.check()]);
        assert.equal(await navigated.promise, 'build-2');
        page.entry.cancel();
        page.client.disconnect();
        const next = room.participant(`${role}-invitation`, { attempts: stores[role] });
        await ready(next.entry);
        return next;
      };
      const [nextHost, nextGuest] = await Promise.all([
        move('host', host),
        move('guest', guest),
      ]);
      await agree(nextHost.entry, nextGuest.entry, { position: 2 });
      const returnedMs = Math.round(performance.now() - started);
      assert.deepEqual(log.toSorted(), [
        'guest:navigate',
        'guest:save',
        'host:navigate',
        'host:save',
      ]);
      const state = nextHost.entry.getState();
      assert.equal(state.phase === 'ready' && state.view.role, 'host');
      await continueTogether(nextHost, nextGuest, 2);
      return { returnedMs, log };
    }),
};

/** Two items, a jump with its start and its end, and an action between the frames. */
async function perform(host: Seated): Promise<void> {
  for (let x = 1; x <= 40; x += 1) {
    host.client.emit('room:move', { id: 'runner', item: { x } });
    host.client.emit('room:move', { id: 'cart', item: { x: -x } });
    if (x === 20) assert.equal((await act(host, 'jump', 7)).category, 'accepted');
    if (x % 5 === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const slowParticipant: RoomScenario = {
  id: 'slow-participant',
  expected: 'a slow reader skips coordinates, never the action, and delays nobody else',
  run: async (context) => {
    const measure = (delayMs: number) =>
      staged(context, { limits: { creditBytes: 256 } }, async (room) => {
        const seen: RoomFrame[] = [];
        const times = { host: 0, guest: 0 };
        const { host, guest } = await room.pair(
          {
            work: async () => {
              times.host = performance.now();
            },
          },
          {
            work: async (frame) => {
              seen.push(frame);
              if (delayMs > 0)
                await new Promise((resolve) => setTimeout(resolve, delayMs));
              times.guest = performance.now();
            },
          },
        );
        await perform(host);
        const requested = performance.now();
        const reply = await settleRequest('room:say', () =>
          host.client.request('room:say', 'still here', { timeoutMs: STEP_MS }),
        );
        assert.equal(reply.category, 'accepted');
        const ackMs = performance.now() - requested;
        const expected = {
          items: {
            runner: { x: 40 },
            cart: { x: -40 },
            ball: { x: 7, face: 'side' as const },
          },
        };
        await agree(host.entry, guest.entry, expected);
        const stats = room.stats();
        // What the action was taken on arrives before the action, never after it.
        const acted = seen.findIndex((frame) => frame.kind === 'acted');
        assert.equal(seen.filter((frame) => frame.kind === 'acted').length, 1);
        const before = seen.slice(0, acted).findLast((frame) => frame.kind === 'moved');
        assert.deepEqual(before?.kind === 'moved' && before.items.runner, { x: 20 });
        const { host: hostFeed, guest: guestFeed } = {
          host: stats.get('host'),
          guest: stats.get('guest'),
        };
        assert.ok(hostFeed && guestFeed);
        assert.equal(hostFeed.refused + guestFeed.refused, 0);
        assert.ok(guestFeed.maxQueuedItems <= 32);
        await host.entry.leave();
        await guest.entry.leave();
        await until(() => room.stats().size === 0, 'the queues to be released');
        return {
          ackMs,
          // How far behind the last move each participant's last applied frame was.
          hostLagMs: times.host - requested,
          guestLagMs: times.guest - requested,
          hostFrames: hostFeed.sent,
          guestFrames: guestFeed.sent,
          guestMerged: guestFeed.merged,
          guestRefused: guestFeed.refused,
          guestMaxQueuedItems: guestFeed.maxQueuedItems,
          guestMaxQueuedBytes: guestFeed.maxQueuedBytes,
        };
      });
    const baseline = await measure(0);
    const delayed = await measure(15);
    const number = (from: Measurements, key: string): number => Number(from[key]);
    // Limits fixed beforehand: the fast participant may lose a scheduler's worth, not a queue.
    assert.ok(number(delayed, 'hostLagMs') < number(baseline, 'hostLagMs') + 100);
    assert.ok(number(delayed, 'ackMs') < number(baseline, 'ackMs') + 100);
    assert.ok(number(delayed, 'guestMerged') > 0);
    assert.ok(number(delayed, 'guestFrames') < number(delayed, 'hostFrames'));
    return { baseline, delayed };
  },
};

const overflow: RoomScenario = {
  id: 'overflow-and-gap',
  expected: 'a full queue and a lost frame are both seen, and a snapshot repairs both',
  run: async (context) => {
    const ends: string[] = [];
    const limits = { maxItems: 4, creditBytes: 200, stallMs: 400 };
    const full = await staged(
      context,
      { limits, onFeedEnd: (role, reason) => ends.push(`${role}:${reason}`) },
      async (room) => {
        let stuck = true;
        const { host, guest } = await room.pair(
          {},
          {
            work: async () => {
              if (stuck) await until(() => !stuck, 'the guest to be released', 10_000);
            },
          },
        );
        for (let step = 0; step < 12 && ends.length === 0; step += 1) {
          const actor = step % 2 === 0 ? host : guest;
          assert.equal((await act(actor, `a-${step}`, step)).category, 'accepted');
        }
        await until(() => ends.length > 0, 'the full queue to end the stream');
        stuck = false;
        const { position } = room.store;
        await agree(host.entry, guest.entry, { position });
        await continueTogether(host, guest, position);
        return { position };
      },
    );
    assert.ok(ends.every((end) => end.startsWith('guest:')));
    let losing = true;
    const lose = (role: string, frame: RoomFrame): boolean => {
      if (!losing || role !== 'guest' || frame.kind !== 'acted') return false;
      losing = false;
      return true;
    };
    const gap = await staged(context, { defects: { lose } }, async (room) => {
      const { host, guest } = await room.pair();
      let interrupted = 0;
      guest.entry.subscribe(({ phase }) => {
        if (phase === 'interrupted') interrupted += 1;
      });
      await act(host, 'lost', 1);
      await continueTogether(host, guest, 1);
      assert.equal(interrupted, 1);
      return { interrupted };
    });
    return { ends, full, gap };
  },
};

const negativeControls: RoomScenario = {
  id: 'negative-controls',
  expected: 'a repeated action and an uninformed observer are caught by different checks',
  run: async (context) => {
    const repeated = await staged(
      context,
      { defects: { repeatActions: true } },
      async (room) => {
        const { host, guest } = await room.pair();
        await act(host, 'kick', 1);
        await act(host, 'kick', 1);
        await agree(host.entry, guest.entry, { position: 2 });
        return { position: room.store.position };
      },
    );
    // Both agree, so agreement alone would have passed: the count is what differs.
    assert.equal(repeated.position, 2);
    const lose = (role: string, frame: RoomFrame): boolean =>
      role === 'guest' && frame.kind === 'acted';
    const uninformed = await staged(context, { defects: { lose } }, async (room) => {
      const { host, guest } = await room.pair();
      await act(host, 'kick', 1);
      await until(
        () => placeOf(host.entry.getState())?.position === 1,
        'the host to see it',
      );
      // Nothing follows the lost frame, so no gap shows: only comparing both sides does.
      await assert.rejects(
        until(
          () => placeOf(guest.entry.getState())?.position === 1,
          'the guest to see it',
          200,
        ),
      );
      return { host: 1, guest: placeOf(guest.entry.getState())?.position };
    });
    return { repeated, uninformed };
  },
};

export const roomScenarios: readonly RoomScenario[] = [
  generations,
  agreement,
  lostAcknowledgement,
  apiRestart,
  clientUpdate,
  slowParticipant,
  overflow,
  negativeControls,
];
