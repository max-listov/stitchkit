/** The room behind the contract: admission, one ordered feed per participant, actions once. */
import {
  bindRealtimeServer,
  createServer,
  createSocketIOServer,
  type RealtimeServerConnection,
} from 'stitchkit/server';
import {
  createRecipientFeed,
  type FeedEnd,
  type FeedLimits,
  type RecipientFeed,
} from './recipient-feed';
import {
  type Presence,
  protocolMismatch,
  ROOM_PROTOCOL,
  type Role,
  type RoomChange,
  type RoomFrame,
  type RoomItem,
  roomContract,
} from './room-contract';
import { createRoomSeats, type SeatStore } from './room-seats';

/** What a restart of the API keeps. */
export interface RoomStore extends SeatStore {
  readonly items: Map<string, RoomItem>;
  readonly actions: Map<string, number>;
  readonly said: string[];
  turn: Role;
  position: number;
}

export function createRoomStore(invitations: Readonly<Record<string, Role>>): RoomStore {
  return {
    invitations: new Map(
      Object.entries(invitations).map(([key, role]) => [
        key,
        { role, state: 'open' as const },
      ]),
    ),
    seats: new Map(),
    items: new Map(),
    actions: new Map(),
    said: [],
    turn: 'host',
    position: 0,
  };
}

type Connection = RealtimeServerConnection<
  typeof roomContract.serverToClient,
  typeof roomContract.clientToServer
>;

export interface RoomServerOptions {
  readonly store: RoomStore;
  readonly port?: number;
  readonly reserveMs?: number;
  readonly limits?: Partial<FeedLimits>;
  /** Runs after a request changed the room and before its reply; a test cuts the socket here. */
  readonly beforeReply?: (
    event: 'room:join' | 'room:act' | 'room:say',
    raw: Connection['raw'],
  ) => void;
  readonly onFeedEnd?: (role: Role, reason: FeedEnd) => void;
  /** Deliberate defects, so a check can show that it would notice them. */
  readonly defects?: {
    /** Admit any protocol, as a server without the comparison does. */
    readonly anyProtocol?: boolean;
    /** Forget which actions were applied. */
    readonly repeatActions?: boolean;
    /** Lose a frame on its way to one participant. */
    readonly lose?: (role: Role, frame: RoomFrame) => boolean;
  };
}

const LIMITS: FeedLimits = {
  maxItems: 32,
  maxBytes: 16 * 1024,
  creditBytes: 1024,
  stallMs: 5_000,
};

export async function openRoom(options: RoomServerOptions) {
  const { store, defects = {} } = options;
  const limits = { ...LIMITS, ...options.limits };
  const feeds = new Map<string, { role: Role; feed: RecipientFeed }>();
  const tell = (change: RoomChange): void => {
    for (const { feed } of feeds.values()) feed.tell(change);
  };
  const seats = createRoomSeats({
    store,
    reserveMs: options.reserveMs ?? 10_000,
    onPresence: (role: Role, state: Presence) => tell({ kind: 'presence', role, state }),
  });
  const socket = await createSocketIOServer({});

  bindRealtimeServer(roomContract, socket).onConnection(({ raw, events }) => {
    const closeFeed = (): void => {
      feeds.get(raw.id)?.feed.close();
      feeds.delete(raw.id);
    };
    const openFeed = (role: Role): RecipientFeed => {
      closeFeed();
      const feed = createRecipientFeed({
        limits,
        send: (frame) => {
          if (!defects.lose?.(role, frame)) events.emit('room:frame', frame);
        },
        onEnd: (stream, reason) => {
          options.onFeedEnd?.(role, reason);
          events.emit('room:lost', stream);
        },
      });
      feeds.set(raw.id, { role, feed });
      return feed;
    };

    events.on('room:join', ({ protocol, invitation, attempt }, reply) => {
      // Before the seat: an incompatible client must not spend the invitation it came with.
      const mismatch = protocolMismatch(protocol, ROOM_PROTOCOL);
      if (mismatch && !defects.anyProtocol) return reply({ ok: false, reason: mismatch });
      const taken = seats.take(invitation, attempt, raw.id);
      if ('refused' in taken) return reply({ ok: false, reason: taken.refused });
      // One synchronous step: whatever changes after this snapshot is already in the feed.
      const feed = openFeed(taken.role);
      options.beforeReply?.('room:join', raw);
      reply({
        ok: true,
        snapshot: {
          stream: feed.stream,
          revision: 0,
          role: taken.role,
          items: Object.fromEntries(store.items),
          presence: seats.presence(),
          turn: store.turn,
          position: store.position,
        },
      });
    });

    events.on('room:act', ({ actionId, id, item }, reply) => {
      const role = seats.holder(raw.id);
      if (!role) return reply({ ok: false, reason: 'not-seated' });
      const before = defects.repeatActions ? undefined : store.actions.get(actionId);
      if (before !== undefined) return reply({ ok: true, position: before });
      if (store.turn !== role && !defects.repeatActions) {
        return reply({ ok: false, reason: 'not-your-turn' });
      }
      store.items.set(id, item);
      store.position += 1;
      store.turn = role === 'host' ? 'guest' : 'host';
      store.actions.set(actionId, store.position);
      const { turn, position } = store;
      tell({ kind: 'acted', id, item, turn, position });
      options.beforeReply?.('room:act', raw);
      reply({ ok: true, position });
    });

    events.on('room:say', (text, reply) => {
      if (!seats.holder(raw.id)) return;
      store.said.push(text);
      options.beforeReply?.('room:say', raw);
      reply({ ok: true });
    });
    events.on('room:move', ({ id, item }) => {
      if (!seats.holder(raw.id)) return;
      store.items.set(id, item);
      for (const { feed } of feeds.values()) feed.move(id, item);
    });
    events.on('room:applied', ({ stream, revision }) => {
      const own = feeds.get(raw.id)?.feed;
      if (own?.stream === stream) own.applied(revision);
    });
    events.on('room:leave', (reply) => {
      closeFeed();
      seats.leave(raw.id);
      reply({ ok: true });
    });
    raw.on('disconnect', () => {
      closeFeed();
      seats.drop(raw.id);
    });
  });

  const server = createServer({
    port: options.port ?? 0,
    hostname: '127.0.0.1',
    groups: [],
    socket,
  });
  return {
    url: String(server.url),
    port: Number(new URL(String(server.url)).port),
    seats,
    stats: () =>
      new Map([...feeds.values()].map(({ role, feed }) => [role, feed.stats()] as const)),
    async close() {
      await server.shutdown();
      for (const { feed } of feeds.values()) feed.close();
      feeds.clear();
      seats.close();
    },
  };
}
