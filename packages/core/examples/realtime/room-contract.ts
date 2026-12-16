/**
 * One room's wire contract in two generations, and the check that keeps them apart.
 *
 * Generation 2 added `angle` to an item. The field is optional, and still breaks a strict reader
 * of generation 1 the first time the server sends it: an empty room hides that, a used one does
 * not. So the protocol number moves with the schema, and the server compares it before it spends
 * an invitation or builds a snapshot.
 */
import { defineRealtimeContract } from 'stitchkit';
import { z } from 'zod';

export const ROOM_PROTOCOL = 2;

export const ItemV1Schema = z.strictObject({ x: z.number() });
export const ItemV2Schema = ItemV1Schema.extend({ angle: z.number().optional() });
export type RoomItem = z.infer<typeof ItemV2Schema>;

export const RoleSchema = z.enum(['host', 'guest']);
export type Role = z.infer<typeof RoleSchema>;
export const PresenceSchema = z.enum(['here', 'away', 'gone']);
export type Presence = z.infer<typeof PresenceSchema>;

const Place = { stream: z.string(), revision: z.number().int().nonnegative() };

/**
 * A refusal reads as data in every later generation: `reason` is an open string. Generation 1
 * closed the list, so it cannot read a new reason — which still ends its attempt, as an invalid
 * acknowledgement.
 */
const Refusal = z.strictObject({ ok: z.literal(false), reason: z.string() });
const RefusalV1 = Refusal.extend({
  reason: z.enum(['invitation-invalid', 'invitation-used', 'expired']),
});

function contractOf<Item extends z.ZodType, Join extends z.ZodType, No extends z.ZodType>(
  item: Item,
  join: Join,
  refusal: No,
) {
  const snapshot = z.strictObject({
    ...Place,
    role: RoleSchema,
    items: z.record(z.string(), item),
    presence: z.record(RoleSchema, PresenceSchema),
    turn: RoleSchema,
    position: z.number(),
  });
  return defineRealtimeContract({
    serverToClient: {
      'room:frame': {
        args: z.tuple([
          z.discriminatedUnion('kind', [
            z.strictObject({
              ...Place,
              kind: z.literal('moved'),
              items: z.record(z.string(), item),
            }),
            z.strictObject({
              ...Place,
              kind: z.literal('acted'),
              id: z.string(),
              item,
              turn: RoleSchema,
              position: z.number(),
            }),
            z.strictObject({
              ...Place,
              kind: z.literal('presence'),
              role: RoleSchema,
              state: PresenceSchema,
            }),
          ]),
        ]),
      },
      /** This stream ended before its frames did; a new snapshot is the only way on. */
      'room:lost': { args: z.tuple([z.string()]) },
    },
    clientToServer: {
      'room:join': {
        args: z.tuple([join]),
        ack: z.union([z.strictObject({ ok: z.literal(true), snapshot }), refusal]),
      },
      'room:act': {
        args: z.tuple([z.strictObject({ actionId: z.string(), id: z.string(), item })]),
        ack: z.union([
          z.strictObject({ ok: z.literal(true), position: z.number() }),
          z.strictObject({ ok: z.literal(false), reason: z.string() }),
        ]),
      },
      /** Deliberately not idempotent: the client never repeats it. */
      'room:say': {
        args: z.tuple([z.string()]),
        ack: z.strictObject({ ok: z.literal(true) }),
      },
      'room:leave': { args: z.tuple([]), ack: z.strictObject({ ok: z.literal(true) }) },
      'room:move': { args: z.tuple([z.strictObject({ id: z.string(), item })]) },
      'room:applied': { args: z.tuple([z.strictObject(Place)]) },
    },
  });
}

const JoinV1 = z.strictObject({ invitation: z.string(), attempt: z.string().min(16) });

export const roomContract = contractOf(
  ItemV2Schema,
  // Optional, so a client older than the number is answered instead of rejected as malformed.
  JoinV1.extend({ protocol: z.number().int().optional() }),
  Refusal,
);
export const roomContractV1 = contractOf(ItemV1Schema, JoinV1, RefusalV1);

type Frame = z.infer<(typeof roomContract.serverToClient)['room:frame']['args']>[0];
export type RoomFrame = Frame;
/** A frame before the recipient's own stream numbers it. */
export type RoomChange = Frame extends infer F
  ? F extends Frame
    ? Omit<F, 'stream' | 'revision'>
    : never
  : never;
type JoinReply = z.infer<(typeof roomContract.clientToServer)['room:join']['ack']>;
export type RoomSnapshot = Extract<JoinReply, { ok: true }>['snapshot'];

export type ProtocolVerdict = 'protocol-missing' | 'client-outdated' | 'server-outdated';

/** `undefined` when both sides speak one generation. */
export function protocolMismatch(
  offered: number | undefined,
  own: number,
): ProtocolVerdict | undefined {
  if (offered === undefined) return 'protocol-missing';
  if (offered < own) return 'client-outdated';
  return offered > own ? 'server-outdated' : undefined;
}

/**
 * Which values the current server may send are unreadable for the previous client, and where.
 *
 * Give it real, non-empty samples: an empty list inside a sample proves nothing about its items.
 */
export function unreadableByPrevious(
  previous: z.ZodType,
  current: z.ZodType,
  samples: Readonly<Record<string, unknown>>,
): { sample: string; path: string }[] {
  return Object.entries(samples).flatMap(([sample, value]) => {
    // `encode` would refuse a transform; a wire schema has none, so the output is the value sent.
    const result = previous.safeParse(current.parse(value));
    if (result.success) return [];
    return issuePaths(result.error.issues).map((path) => ({ sample, path }));
  });
}

type Issue = z.core.$ZodIssue;

/** A union reports its branches; only the one that got furthest names the field. */
function issuePaths(issues: readonly Issue[], at: readonly PropertyKey[] = []): string[] {
  return issues.flatMap((issue) => {
    const path = [...at, ...issue.path];
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => [...path, key].map(String).join('.'));
    }
    if (issue.code === 'invalid_union') {
      const deepest = issue.errors
        .map((branch) => issuePaths(branch, path))
        .toSorted((left, right) => depth(right) - depth(left))[0];
      if (deepest) return deepest;
    }
    return [path.map(String).join('.')];
  });
}

function depth(paths: readonly string[]): number {
  return Math.max(0, ...paths.map((path) => path.split('.').length));
}
