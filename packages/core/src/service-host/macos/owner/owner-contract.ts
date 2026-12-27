import { z } from 'zod';
import type { ErrorDefinition, ErrorFactory } from '../../../contract/errors-factory';
import { defineEndpoints } from '../../../contract/fragments';
import { liveFeedStream } from '../../../live/feed-contract';
import { type MacosOwnerErrorCode, macosOwnerErrors } from './owner-errors';

/** The words of a question. They come from the service, never from the program that asks for something. */
export const OwnerWordsSchema = z.object({
  /** What macOS shows after the name of the app: “Home wants to <reason>”. */
  reason: z.string().min(1).max(300),
  /** What an app with a window of its own shows besides, each with its label. */
  details: z
    .array(
      z
        .object({ label: z.string().min(1).max(80), value: z.string().max(4000) })
        .meta({ id: 'OwnerAskDetail' }),
    )
    .max(12),
});

// The names are those of the types in a Swift client: `API.OwnerAsk`.
const OwnerAskSchema = OwnerWordsSchema.extend({ id: z.uuid() }).meta({
  id: 'OwnerAsk',
});
/** One question at a time, or `null` when there is none. */
const StateSchema = z
  .object({ ask: OwnerAskSchema.nullable() })
  .meta({ id: 'OwnerAskState' });

/** What the app hears: the question that stands, or `null`. */
export type MacosOwnerAskState = z.infer<typeof StateSchema>;

const OwnerAnswerSchema = z.strictObject({
  id: z.uuid(),
  /** `failed`: macOS could not ask, so the person said nothing. */
  answer: z.enum(['confirmed', 'declined', 'failed']).meta({ id: 'OwnerAnswer' }),
});

/** What the app says about a question. */
export type MacosOwnerAnswer = z.infer<typeof OwnerAnswerSchema>;

/**
 * The two operations of the app that asks the owner: it hears the question that stands in `asks` and
 * gives the answer in `answer`. The product puts them under its own prefix and scope:
 *
 *     export const ownerAsksContract = defineContract(
 *       { prefix: 'owner-asks', scope: 'owner' },
 *       macosOwnerEndpoints,
 *     );
 */
export const macosOwnerEndpoints = defineEndpoints({
  asks: {
    method: 'GET',
    expose: ['HTTP'],
    path: '/asks',
    desc: 'The app hears here what the owner has to decide: one question at a time.',
    stream: liveFeedStream({
      state: StateSchema,
      change: StateSchema,
      // Twelve details of four thousand characters, escaped.
      maxFrameBytes: 512 * 1024,
    }),
  },
  answer: {
    method: 'POST',
    expose: ['HTTP'],
    path: '/answer',
    desc: 'The app says what the owner answered.',
    input: OwnerAnswerSchema,
    output: z.object({ ok: z.literal(true) }),
    // Named for the same reason as the errors of a window: a client gets no `socket.io-client` this way.
    refuses: [macosOwnerErrors.errors.OWNER_APP_REQUIRED] satisfies readonly ErrorFactory<
      MacosOwnerErrorCode,
      { status: ErrorDefinition['status']; retryable: false }
    >[],
  },
});
