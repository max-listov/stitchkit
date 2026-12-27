/**
 * What every scenario stands on: a room, its participants, and the checks both of them must pass.
 *
 * Agreement compares what the two participants SEE, never the server with itself.
 */
import { strict as assert } from 'node:assert';
import { io } from 'socket.io-client';
import type { createRealtimeClient } from 'stitchkit';
import type { UpdateMemory } from './client-update';
import { settleRequest } from './request-outcome';
import { type RoomSnapshot, roomContract, roomContractV1 } from './room-contract';
import {
  type AttemptStore,
  createRoomEntry,
  type RoomEntry,
  type RoomEntryOptions,
  type RoomEntryState,
} from './room-entry';
import {
  createRoomStore,
  openRoom,
  type RoomServerOptions,
  type RoomStore,
} from './room-server';

export interface ScenarioContext {
  /** The client library under test; the server is always the candidate's. */
  readonly createClient: typeof createRealtimeClient;
}
export type Measurements = Readonly<Record<string, unknown>>;
const INVITATIONS = { 'host-invitation': 'host', 'guest-invitation': 'guest' } as const;
const quiet = (): void => undefined;
export const silent = { debug: quiet, info: quiet, warn: quiet, error: quiet };
export const STEP_MS = 2_000;

export function memoryStore(): AttemptStore & UpdateMemory {
  let kept: string | null = null;
  return {
    read: () => kept,
    write: (value) => {
      kept = value;
    },
    clear: () => {
      kept = null;
    },
  };
}

/** Wait for a fact, not for a duration. */
export async function until(
  fact: () => boolean,
  what: string,
  limitMs = 5_000,
): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!fact()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type Place = Pick<RoomSnapshot, 'items' | 'turn' | 'position' | 'presence'>;
export function placeOf(state: RoomEntryState): Place | undefined {
  if (state.phase !== 'ready') return undefined;
  const { items, turn, position, presence } = state.view;
  return { items, turn, position, presence };
}

type ParticipantOptions = Partial<Omit<RoomEntryOptions, 'client'>>;

/** A server, its store and every client opened against it, closed together. */
export async function stage(
  context: ScenarioContext,
  server: Partial<RoomServerOptions> = {},
) {
  const store: RoomStore = server.store ?? createRoomStore(INVITATIONS);
  let room = await openRoom({ ...server, store });
  const { port } = room;
  const clients = new Set<{ disconnect(): void }>();
  const peers = { client: () => Promise.resolve({ io }) };
  const transport = {
    url: room.url,
    peers,
    reconnectionDelay: 20,
    reconnectionDelayMax: 50,
    transports: ['websocket' as const],
    // A refused reply is an expected outcome here; the scenario reports it.
    logger: silent,
  };

  const connect = () => {
    const client = context.createClient(roomContract, transport);
    clients.add(client);
    client.connect();
    return client;
  };
  const participant = (
    invitation: keyof typeof INVITATIONS,
    options: ParticipantOptions = {},
  ) => {
    const client = connect();
    const entry = createRoomEntry({
      client,
      invitation,
      stepTimeoutMs: STEP_MS,
      maxRequests: 5,
      ...options,
    });
    return { client, entry };
  };
  return {
    store,
    connect,
    participant,
    stats: () => room.stats(),
    seats: () => room.seats,
    /** A client of the previous generation: its schemas, and no protocol number. */
    connectPrevious() {
      const client = context.createClient(roomContractV1, transport);
      clients.add(client);
      client.connect();
      return client;
    },
    async pair(host: ParticipantOptions = {}, guest: ParticipantOptions = {}) {
      const both = {
        host: participant('host-invitation', host),
        guest: participant('guest-invitation', guest),
      };
      await ready(both.host.entry);
      await ready(both.guest.entry);
      await agree(both.host.entry, both.guest.entry);
      return both;
    },
    async restart(change: Partial<RoomServerOptions> = {}) {
      await room.close();
      room = await openRoom({ ...server, ...change, store, port });
    },
    async close() {
      for (const client of clients) client.disconnect();
      await room.close();
    },
  };
}
export type Stage = Awaited<ReturnType<typeof stage>>;

export async function staged(
  context: ScenarioContext,
  server: Partial<RoomServerOptions>,
  run: (room: Stage) => Promise<Measurements>,
): Promise<Measurements> {
  const room = await stage(context, server);
  try {
    return await run(room);
  } finally {
    await room.close();
  }
}

export async function ready(entry: RoomEntry): Promise<void> {
  const state = await entry.start();
  assert.equal(state.phase, 'ready', JSON.stringify(state));
}

/** Both see one room, and it is the one the check names. */
export async function agree(
  left: RoomEntry,
  right: RoomEntry,
  expected?: Partial<Place>,
) {
  const same = (): boolean => {
    const [a, b] = [placeOf(left.getState()), placeOf(right.getState())];
    if (!a || !b) return false;
    try {
      assert.deepEqual(a, b);
      if (expected) assert.deepEqual({ ...a, ...expected }, a);
      return a.presence.host === 'here' && a.presence.guest === 'here';
    } catch {
      return false;
    }
  };
  await until(same, `both participants to agree on ${JSON.stringify(expected ?? {})}`);
}

export type Seated = { client: ReturnType<Stage['connect']>; entry: RoomEntry };
export const act = ({ client }: Seated, actionId: string, x: number) =>
  settleRequest('room:act', (onPhase) =>
    client.request(
      'room:act',
      { actionId, id: 'ball', item: { x, face: 'side' } },
      {
        timeoutMs: STEP_MS,
        onPhase,
      },
    ),
  );

/** The proof that a return is a return: each side takes the next turn and the other sees it. */
export async function continueTogether(
  host: Seated,
  guest: Seated,
  from: number,
): Promise<void> {
  const [first, second] = from % 2 === 0 ? [host, guest] : [guest, host];
  assert.equal((await act(first, `go-${from}`, from + 1)).category, 'accepted');
  await agree(host.entry, guest.entry, { position: from + 1 });
  assert.equal((await act(second, `go-${from + 1}`, from + 2)).category, 'accepted');
  await agree(host.entry, guest.entry, { position: from + 2 });
}
