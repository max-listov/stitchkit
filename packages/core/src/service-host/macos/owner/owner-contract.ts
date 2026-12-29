import { z } from 'zod';
import type { ErrorDefinition, ErrorFactory } from '../../../contract/errors-factory';
import { defineEndpoints } from '../../../contract/fragments';
import { liveFeedStream } from '../../../live/feed-contract';
import { type MacosOwnerErrorCode, macosOwnerErrors } from './owner-errors';
import { OwnerPhoneCheckSchema } from './owner-phone-contract';
import { OwnerWordsSchema } from './owner-words';

// The names are those of the types in a Swift client: `API.OwnerAsk`.
const OwnerAskSchema = OwnerWordsSchema.extend({ id: z.uuid() }).meta({
  id: 'OwnerAsk',
});
/** One question at a time, or `null` when there is none, and the same for the signature of a phone. */
const StateSchema = z
  .object({ ask: OwnerAskSchema.nullable(), phone: OwnerPhoneCheckSchema.nullable() })
  .meta({ id: 'OwnerAskState' });

/** What the app hears: the question it asks at the Mac, and the signature of a phone it checks. */
export type MacosOwnerAskState = z.infer<typeof StateSchema>;

const OwnerAnswerSchema = z.strictObject({
  id: z.uuid(),
  /** `failed`: macOS could not ask, or the list of phones could not be read, so nobody said anything. */
  answer: z.enum(['confirmed', 'declined', 'failed']).meta({ id: 'OwnerAnswer' }),
});

/** What the app says about a question, or about the signature of a phone: `declined` is a bad one. */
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
      // Twelve details of four thousand characters, escaped, and once more in base64 for a phone.
      maxFrameBytes: 1024 * 1024,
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
