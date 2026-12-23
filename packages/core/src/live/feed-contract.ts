/**
 * A live feed on the wire: the state once, then every change of it, as items of an ordinary
 * contract stream.
 *
 * A contract stream already works over TCP and over a Unix socket, in TypeScript and in Swift.
 * What it does not say is whether a reader has seen everything. A feed does: each item carries its
 * place, the feed it belongs to (`epoch`, new in every process) and its number among the items this
 * reader was given (`seq`). A reader that cannot be given the next change is given the state again,
 * and is told why.
 */
import { z } from 'zod';

/**
 * Why the state was sent: the reader has just opened the feed (`opened`), was too slow for the
 * changes (`behind`), or may now see something else than before (`refreshed`).
 */
export const LiveFeedSnapshotReasonSchema = z.enum(['opened', 'behind', 'refreshed']);

/**
 * Why the state was sent: the reader has just opened the feed (`opened`), was too slow for the
 * changes (`behind`), or may now see something else than before (`refreshed`).
 */
export type LiveFeedSnapshotReason = z.infer<typeof LiveFeedSnapshotReasonSchema>;

/** One item of a feed: the whole state, or the change that follows the item before it. */
export type LiveFeedItem<TState, TChange> =
  | {
      readonly kind: 'snapshot';
      readonly epoch: string;
      readonly seq: number;
      readonly reason: LiveFeedSnapshotReason;
      readonly state: TState;
    }
  | {
      readonly kind: 'change';
      readonly epoch: string;
      readonly seq: number;
      readonly change: TChange;
    };

/** What a feed carries and how large one item may be. */
export interface LiveFeedStreamOptions<
  TState extends z.ZodType,
  TChange extends z.ZodType,
> {
  readonly state: TState;
  readonly change: TChange;
  /** The largest encoded item; the whole state has to fit. Default 256 KiB. */
  readonly maxFrameBytes?: number;
  /** How often a quiet feed says it is alive. Default five seconds. */
  readonly heartbeatMs?: number;
}

const feeds = new WeakSet<z.ZodType>();

/** Whether a stream item was made by {@link liveFeedStream}: the Swift generator adds a reader then. */
export function isLiveFeedItemSchema(schema: z.ZodType): boolean {
  return feeds.has(schema);
}

function itemSchema<TState extends z.ZodType, TChange extends z.ZodType>(
  state: TState,
  change: TChange,
) {
  const place = { epoch: z.string(), seq: z.number().int().nonnegative() };
  return z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('snapshot'),
      ...place,
      reason: LiveFeedSnapshotReasonSchema,
      state,
    }),
    z.object({ kind: z.literal('change'), ...place, change }),
  ]);
}

/**
 * The `stream` of an endpoint that serves a live feed:
 * `watch: { method: 'GET', path: '/watch', desc, stream: liveFeedStream({ state, change }) }`.
 */
export function liveFeedStream<TState extends z.ZodType, TChange extends z.ZodType>(
  options: LiveFeedStreamOptions<TState, TChange>,
) {
  const item = itemSchema(options.state, options.change);
  feeds.add(item);
  return {
    item,
    ...(options.maxFrameBytes !== undefined && { maxFrameBytes: options.maxFrameBytes }),
    ...(options.heartbeatMs !== undefined && { heartbeatMs: options.heartbeatMs }),
  };
}
