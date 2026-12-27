import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createRecipientFeed,
  type FeedLimits,
} from '../examples/realtime/recipient-feed';
import {
  ItemV1Schema,
  ItemV2Schema,
  type RoomFrame,
  roomContract,
  roomContractV1,
  unreadableByPrevious,
} from '../examples/realtime/room-contract';
import { applyRoomFrame } from '../examples/realtime/room-entry';
import { createRoomSeats, type SeatStore } from '../examples/realtime/room-seats';
import { createRoomStore } from '../examples/realtime/room-server';
import { placeOf, stage, until } from '../examples/realtime/room-stage';
import { createRealtimeClient } from '../src/browser/socket-io';

const context = { createClient: createRealtimeClient };

describe('two generations of one contract', () => {
  const join = (items: object) => ({
    ok: true,
    snapshot: {
      stream: 's',
      revision: 0,
      role: 'host',
      items,
      presence: { host: 'here', guest: 'gone' },
      turn: 'host',
      position: 0,
    },
  });

  test('the check names the sample and the value the previous client cannot read', () => {
    const previous = roomContractV1.clientToServer['room:join'].ack;
    const current = roomContract.clientToServer['room:join'].ack;
    expect(
      unreadableByPrevious(previous, current, {
        empty: join({}),
        'a known value': join({ ball: { x: 1, face: 'up' } }),
        'a new value': join({ ball: { x: 1, face: 'side' } }),
      }),
    ).toEqual([{ sample: 'a new value', path: 'snapshot.items.ball.face' }]);
  });

  test('the check looks inside arrays as it does inside records', () => {
    const list = (item: z.ZodType) => z.strictObject({ trail: z.array(item) });
    expect(
      unreadableByPrevious(list(ItemV1Schema), list(ItemV2Schema), {
        empty: { trail: [] },
        used: { trail: [{ x: 1 }, { x: 2, face: 'side' }] },
      }),
    ).toEqual([{ sample: 'used', path: 'trail.1.face' }]);
  });

  test('a field the previous client does not know is dropped by it, so it is not named', () => {
    const list = (item: z.ZodType) =>
      z.union([
        z.strictObject({ ok: z.literal(true), trail: z.array(item) }),
        z.strictObject({ ok: z.literal(false) }),
      ]);
    const current = ItemV2Schema.extend({ angle: z.number().optional() });
    const samples = {
      field: { ok: true, trail: [{ x: 1, angle: 1 }] },
      both: { ok: true, trail: [{ x: 1, angle: 1, face: 'side' }] },
    };
    expect(unreadableByPrevious(list(ItemV1Schema), list(current), samples)).toEqual([
      { sample: 'both', path: 'trail.0.face' },
    ]);
  });
});

describe('the seats of a room', () => {
  const ATTEMPT = 'a'.repeat(32);
  const OTHER = 'b'.repeat(32);
  function room(reserveMs = 10_000) {
    const store: SeatStore = {
      invitations: new Map([['link', { role: 'guest', state: 'open' }]]),
      seats: new Map(),
    };
    const seen: string[] = [];
    const seats = createRoomSeats({
      store,
      reserveMs,
      onPresence: (role, state) => seen.push(`${role} ${state}`),
    });
    return { store, seats, seen };
  }

  test('one attempt returns one seat; any other is refused', () => {
    const { seats, store } = room();
    expect(seats.take('link', ATTEMPT, 'socket-1')).toEqual({ role: 'guest' });
    expect(seats.take('link', ATTEMPT, 'socket-2')).toEqual({ role: 'guest' });
    expect(seats.take('link', OTHER, 'socket-3')).toEqual({ refused: 'invitation-used' });
    expect(seats.take('none', ATTEMPT, 'socket-3')).toEqual({
      refused: 'invitation-invalid',
    });
    expect(store.seats.size).toBe(1);
    expect(JSON.stringify([...store.seats])).not.toContain(ATTEMPT);
  });

  test('the late disconnect of a replaced socket does not evict the participant', () => {
    const { seats, seen } = room();
    seats.take('link', ATTEMPT, 'old');
    seats.take('link', ATTEMPT, 'new');
    seats.drop('old');
    expect(seats.holder('new')).toBe('guest');
    expect(seats.holder('old')).toBeUndefined();
    expect(seen).toEqual(['guest here']);
  });

  test('a dropped place waits for its reserve, then is free and the attempt is over', async () => {
    const { seats, seen, store } = room(15);
    seats.take('link', ATTEMPT, 'one');
    seats.drop('one');
    expect(seats.presence().guest).toBe('away');
    expect(seats.take('link', ATTEMPT, 'two')).toEqual({ role: 'guest' });
    await Bun.sleep(30);
    expect(seats.presence().guest).toBe('here');
    seats.drop('two');
    await until(() => store.seats.size === 0, 'the reserve to end');
    expect(seats.take('link', ATTEMPT, 'three')).toEqual({ refused: 'expired' });
    expect(seen).toEqual([
      'guest here',
      'guest away',
      'guest here',
      'guest away',
      'guest gone',
    ]);
  });

  test('after a restart a place nobody returns to is released like any other', async () => {
    const before = room();
    before.seats.take('link', ATTEMPT, 'socket-of-the-old-process');
    before.seats.close();
    const seen: string[] = [];
    const seats = createRoomSeats({
      store: before.store,
      reserveMs: 10,
      onPresence: (role, state) => seen.push(`${role} ${state}`),
    });
    expect(seats.presence().guest).toBe('away');
    await until(() => seen.length > 0, 'the reserve to end');
    expect(seen).toEqual(['guest gone']);
  });

  test('leaving and revoking end the seat at once', () => {
    const left = room();
    left.seats.take('link', ATTEMPT, 'one');
    left.seats.leave('one');
    expect(left.seats.take('link', ATTEMPT, 'two')).toEqual({ refused: 'expired' });
    const revoked = room();
    revoked.seats.take('link', ATTEMPT, 'one');
    revoked.seats.revoke('link');
    expect(revoked.seats.holder('one')).toBeUndefined();
    expect(revoked.seats.take('link', ATTEMPT, 'two')).toEqual({
      refused: 'invitation-invalid',
    });
  });
});

describe('the feed of one recipient', () => {
  const LIMITS: FeedLimits = {
    maxItems: 4,
    maxBytes: 4_096,
    creditBytes: 4_096,
    stallMs: 1_000,
  };
  function feed(limits: Partial<FeedLimits> = {}) {
    const sent: RoomFrame[] = [];
    const ends: string[] = [];
    const recipient = createRecipientFeed({
      limits: { ...LIMITS, ...limits },
      send: (frame) => sent.push(frame),
      onEnd: (_stream, reason) => ends.push(reason),
    });
    return { recipient, sent, ends };
  }
  const acted = (id: string) =>
    ({ kind: 'acted', id, item: { x: 0 }, turn: 'host', position: 1 }) as const;
  const bytes = (change: object) => Buffer.byteLength(JSON.stringify(change));
  const kinds = (sent: readonly RoomFrame[]) =>
    sent.map((frame) =>
      frame.kind === 'moved' ? JSON.stringify(frame.items) : frame.kind,
    );

  test('unsent coordinates of one item merge, and never across a command', async () => {
    // Credit for the command alone: everything after the first frame waits.
    const { recipient, sent } = feed({ creditBytes: bytes(acted('a')) });
    await Bun.sleep(0);
    recipient.tell(acted('a'));
    recipient.move('run', { x: 1 });
    recipient.move('run', { x: 2 });
    recipient.move('cart', { x: 9 });
    recipient.tell(acted('b'));
    recipient.move('run', { x: 3 });
    for (let revision = 1; revision <= 4; revision += 1) {
      await until(() => sent.length >= revision, `frame ${revision}`);
      recipient.applied(revision);
    }
    expect(kinds(sent)).toEqual([
      'acted',
      '{"run":{"x":2},"cart":{"x":9}}',
      'acted',
      '{"run":{"x":3}}',
    ]);
    expect(sent.map(({ revision }) => revision)).toEqual([1, 2, 3, 4]);
    expect(recipient.stats()).toMatchObject({ merged: 1, refused: 0, queuedItems: 0 });
    recipient.close();
  });

  test.each([
    ['item-capacity', { maxItems: 2, creditBytes: 100 }, 5],
    ['byte-capacity', { maxBytes: 150, maxItems: 100, creditBytes: 100 }, 5],
    ['item-too-large', { creditBytes: 20 }, 1],
    ['stalled', { creditBytes: 100, stallMs: 10 }, 2],
  ] as const)('%s ends the stream once and visibly', async (reason, limits, commands) => {
    const { recipient, ends } = feed(limits);
    await Bun.sleep(0);
    for (let sent = 0; sent < commands; sent += 1) recipient.tell(acted(`c${sent}`));
    await until(() => ends.length > 0, reason);
    recipient.tell(acted('after'));
    recipient.move('run', { x: 1 });
    await Bun.sleep(15);
    expect(ends).toEqual([reason]);
    expect(recipient.stats()).toMatchObject({ queuedItems: 0, queuedBytes: 0 });
  });
});

describe('the way into a room', () => {
  test('a frame of the previous stream is dropped, not applied and not a gap', () => {
    const view = {
      stream: 'new',
      revision: 3,
      role: 'host',
      items: {},
      presence: { host: 'here', guest: 'here' },
      turn: 'host',
      position: 1,
    } as const;
    const frame = (stream: string, revision: number) =>
      applyRoomFrame(view, { kind: 'moved', items: { ball: { x: 9 } }, stream, revision })
        .outcome;
    expect([frame('old', 4), frame('old', 9), frame('new', 3)]).toEqual([
      'duplicate',
      'duplicate',
      'duplicate',
    ]);
    expect([frame('new', 4), frame('new', 5)]).toEqual(['applied', 'gap']);
  });

  test('a failed load keeps the place, and the next start uses the same attempt', async () => {
    const room = await stage(context);
    try {
      let broken = true;
      const { entry } = room.participant('guest-invitation', {
        loadAssets: async () => {
          if (broken) throw new Error('503');
        },
      });
      expect(await entry.start()).toEqual({
        phase: 'stopped',
        stop: { step: 'assets', reason: 'failed', action: 'retry' },
      });
      broken = false;
      expect((await entry.start()).phase).toBe('ready');
      expect(room.store.seats.size).toBe(1);
    } finally {
      await room.close();
    }
  });

  test('a command needs a seat and a turn, and a refused one changes nothing', async () => {
    const store = createRoomStore({
      'host-invitation': 'host',
      'guest-invitation': 'guest',
    });
    const room = await stage(context, { store });
    try {
      const { guest } = await room.pair();
      const stranger = room.connect();
      await until(() => stranger.connected, 'the stranger to connect');
      const command = { actionId: 'a', id: 'ball', item: { x: 1 } };
      const options = { timeoutMs: 1_000 };
      expect([
        await stranger.request('room:act', command, options),
        await guest.client.request('room:act', command, options),
      ]).toEqual([
        { ok: false, reason: 'not-seated' },
        { ok: false, reason: 'not-your-turn' },
      ]);
      expect([store.position, store.items.size, store.actions.size]).toEqual([0, 0, 0]);
    } finally {
      await room.close();
    }
  });

  test('storage that throws does not stop an entry or its return', async () => {
    const refuse = (): never => {
      throw new Error('storage is disabled');
    };
    const room = await stage(context);
    try {
      const { entry } = room.participant('guest-invitation', {
        attempts: { read: refuse, write: refuse, clear: refuse },
      });
      expect((await entry.start()).phase).toBe('ready');
      await room.restart();
      await until(() => entry.getState().phase !== 'ready', 'the loss to show');
      await until(() => entry.getState().phase === 'ready', 'the return');
      await entry.leave();
      expect(room.store.seats.size).toBe(0);
    } finally {
      await room.close();
    }
  });

  test('the observer sees a participant away, back, and gone after the reserve', async () => {
    const room = await stage(context, { reserveMs: 150 });
    try {
      const { host, guest } = await room.pair();
      const seen: string[] = [];
      host.entry.subscribe((state) => {
        const now = placeOf(state)?.presence.guest;
        if (now && seen.at(-1) !== now) seen.push(now);
      });
      guest.client.disconnect();
      await until(() => seen.at(-1) === 'away', 'the guest to be away');
      guest.client.connect();
      await until(() => seen.at(-1) === 'here', 'the guest to be back');
      guest.entry.cancel();
      guest.client.disconnect();
      await until(() => seen.at(-1) === 'gone', 'the place to be free');
      expect(seen).toEqual(['away', 'here', 'away', 'gone']);
      const late = await room.participant('guest-invitation').entry.start();
      expect(late).toMatchObject({ phase: 'stopped', stop: { reason: 'expired' } });
    } finally {
      await room.close();
    }
  });

  test('an unreachable server and a cancelled entry both end, and leave nothing running', async () => {
    const room = await stage(context);
    const { client, entry } = room.participant('guest-invitation', { stepTimeoutMs: 40 });
    client.disconnect();
    expect(await entry.start()).toEqual({
      phase: 'stopped',
      stop: { step: 'socket', reason: 'timeout', action: 'retry' },
    });
    const waiting = entry.start();
    entry.cancel();
    expect(await waiting).toEqual({
      phase: 'stopped',
      stop: { step: 'socket', reason: 'cancelled', action: 'none' },
    });
    client.connect();
    await until(() => client.connected, 'the transport to return');
    await Bun.sleep(20);
    expect(entry.getState().phase).toBe('stopped');
    expect(room.store.seats.size).toBe(0);
    await room.close();
  });
});
