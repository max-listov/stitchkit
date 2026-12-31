/** The operations of a program that a host calls on its socket. */
import { z } from 'zod';
import type { ErrorDefinition, ErrorFactory } from '../contract/errors-factory';
import { defineEndpoints } from '../contract/fragments';
import { liveFeedStream } from '../live/feed-contract';
import {
  macosOwnerPhoneChallengeSchema,
  macosOwnerPhoneDecisionSchema,
  macosOwnerProofSchema,
} from '../service-host/macos/owner/owner-phone-contract';
import {
  ProgramAskSchema,
  type ProgramEntry,
  type ProgramEntrySchema,
  ProgramPermissionSchema,
  ProgramWaitingSchema,
} from './activity';
import { type ProgramHostErrorCode, programHostErrors } from './errors';
import { ProgramGrantChoiceSchema } from './grant';
import { PictureDigestSchema, ProgramIdSchema, ProgramRefSchema } from './values';

/** A state of fifty actions is some thirty kilobytes. A host reads no longer line than this. */
const MAX_STATE_BYTES = 512 * 1024;
/** Two minutes for the finger, and twenty seconds for an app that has to start first. */
const DECIDE_MS = 150_000;
/** The program may have to fetch the sound first. */
const SOUND_MS = 30_000;
/** Eight megabytes, as base64 writes them. */
const MAX_SOUND_LENGTH = Math.ceil((8 * 1024 * 1024) / 3) * 4;

const { errors } = programHostErrors;
// Named, so that the declarations of a client do not go through the root entry of the package.
type Refusals = readonly ErrorFactory<
  ProgramHostErrorCode,
  { status: ErrorDefinition['status']; retryable: false; message: string }
>[];
const callerRefused = [errors.PROGRAM_CALLER_REFUSED] satisfies Refusals;

/** A conversation by the identifier its runtime gives to the processes it starts. */
const ConversationSchema = z.string().min(1).max(256);
const OneSchema = z.object({ id: ProgramIdSchema });

/**
 * A conversation, and whose it is. A host adds the rest for a program that `tells` of `permissions`, so
 * that one for a project or a machine is found also for an agent that works elsewhere. What the host does
 * not know is absent.
 */
export const ProgramConversationSchema = z.object({
  conversation: ConversationSchema,
  machine: z.string().min(1).max(256).optional(),
  /** The identifier of the session that stays when it starts a new conversation. */
  session: z.string().min(1).max(256).optional(),
  project: z.string().min(1).max(256).optional(),
});
/** A conversation, and whose it is, as far as the host knows. */
export type ProgramConversation = z.infer<typeof ProgramConversationSchema>;

/** Whether the place came to the front; `false` when it is gone. */
export const ProgramShownSchema = z.object({ shown: z.boolean() });

/** `false`: there was no such permission any more. */
export const ProgramRevokedSchema = z.object({ revoked: z.boolean() });

/** Which page of the actions is asked for. Extend it with filters of your own for your own readers. */
export const ProgramListInputSchema = z.object({
  /** Without it the actions of every conversation. */
  conversation: ConversationSchema.optional(),
  /** The `nextBefore` of the page before this one. */
  before: ProgramIdSchema.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
/** Which page of the actions is asked for. */
export type ProgramListInput = z.infer<typeof ProgramListInputSchema>;

/** A picture that an action names by its digest. */
export const ProgramPictureSchema = z.object({
  mediaType: z.enum([
    'image/avif',
    'image/jpeg',
    'image/png',
    'image/svg+xml',
    'image/webp',
  ]),
  base64: z.base64(),
});
/** A picture that an action names by its digest. */
export type ProgramPicture = z.infer<typeof ProgramPictureSchema>;

/** The sound of a voice or a track that the program brought, of no more than 8 MiB. */
export const ProgramSoundSchema = z.object({
  /** As the program has it: `audio/ogg`. */
  mediaType: z.string().min(1).max(200),
  base64: z.base64().max(MAX_SOUND_LENGTH),
});
/** The sound of a voice or a track that the program brought. */
export type ProgramSound = z.infer<typeof ProgramSoundSchema>;

/** The answer of a person to a question of an agent. */
export const ProgramDecideInputSchema = z
  .object({
    id: ProgramIdSchema,
    allow: z.boolean(),
    /** The signature of a phone under a challenge. Without it the owner is asked at the computer. */
    proof: macosOwnerProofSchema.optional(),
    /** The next times too, as the person chose of what was offered. */
    grant: ProgramGrantChoiceSchema.optional(),
  })
  .refine((one) => one.allow || (!one.proof && !one.grant), {
    message: 'A no needs no proof and allows nothing',
    path: ['allow'],
  })
  .refine((one) => !one.proof || !one.grant, {
    message: 'A phone allows this one time only',
    path: ['grant'],
  });
/** The answer of a person to a question of an agent. */
export type ProgramDecideInput = z.infer<typeof ProgramDecideInputSchema>;

/**
 * What came of asking the owner. Only `confirmed` allows anything. `declined`: the owner said no at the
 * computer. `changed`: the question is another one than the owner was shown. The rest is as for a phone.
 */
export const ProgramDecisionSchema = z.enum([
  ...macosOwnerPhoneDecisionSchema.options,
  'declined',
]);
/** What came of asking the owner. */
export type ProgramDecision = z.infer<typeof ProgramDecisionSchema>;

/** What became of the answer. */
export const ProgramDecidedSchema = z.object({
  /** `false`: the question is gone or is answered in the program only, so the person goes there. */
  asked: z.boolean(),
  /** Absent when the owner was not asked, as for a no. */
  decision: ProgramDecisionSchema.optional(),
});
/** What became of the answer. */
export type ProgramDecided = z.infer<typeof ProgramDecidedSchema>;

/**
 * The operations about what agents do in the program, for a contract with the prefix `activity`:
 *
 *     defineContract({ prefix: 'activity' }, programActivityEndpoints({
 *       entry: ProgramEntrySchema,
 *       list: ProgramListInputSchema,
 *     }));
 *
 * An app of your own may need more: extend the two schemas, and the host leaves out what it does not know.
 */
export function programActivityEndpoints<
  TEntry extends z.ZodType<ProgramEntry, z.input<typeof ProgramEntrySchema>>,
  TList extends z.ZodType<ProgramListInput, z.input<typeof ProgramListInputSchema>>,
>({ entry, list }: { readonly entry: TEntry; readonly list: TList }) {
  const state = z.object({
    /** What was done last, the newest first; the rest is read with `list`. */
    entries: z.array(entry),
    asks: z.array(ProgramAskSchema),
    permissions: z.array(ProgramPermissionSchema).optional(),
  });
  return defineEndpoints({
    follow: {
      method: 'GET',
      expose: ['HTTP'],
      path: '/follow',
      desc: 'What the agent of one conversation does here and asks for, whole after each change.',
      input: ProgramConversationSchema,
      stream: liveFeedStream({ state, change: state, maxFrameBytes: MAX_STATE_BYTES }),
      refuses: callerRefused,
    },
    waiting: {
      method: 'GET',
      expose: ['HTTP'],
      path: '/waiting',
      desc: 'Every conversation in which a person is asked, whole after each change.',
      stream: liveFeedStream({
        state: ProgramWaitingSchema,
        change: ProgramWaitingSchema,
        maxFrameBytes: MAX_STATE_BYTES,
      }),
      refuses: callerRefused,
    },
    list: {
      method: 'POST',
      effect: 'read',
      expose: ['HTTP'],
      path: '/list',
      desc: 'Older actions, the newest first.',
      input: list,
      output: z.object({
        entries: z.array(entry),
        /** The `before` of the next page; absent on the last one. */
        nextBefore: ProgramIdSchema.optional(),
      }),
      refuses: callerRefused,
    },
    picture: {
      method: 'POST',
      effect: 'read',
      expose: ['HTTP'],
      path: '/picture',
      desc: 'A picture by the digest an action names.',
      input: z.object({ sha256: PictureDigestSchema }),
      output: ProgramPictureSchema,
      refuses: [errors.PROGRAM_CALLER_REFUSED, errors.PROGRAM_PICTURE_GONE],
    },
    sound: {
      method: 'POST',
      effect: 'read',
      expose: ['HTTP'],
      path: '/sound',
      desc: 'The sound of an attachment by the `sound` the program gave with it.',
      timeout: SOUND_MS,
      input: z.object({ ref: ProgramRefSchema }),
      output: ProgramSoundSchema,
      refuses: [errors.PROGRAM_CALLER_REFUSED, errors.PROGRAM_SOUND_GONE],
    },
    show: {
      method: 'POST',
      expose: ['HTTP'],
      path: '/show',
      desc: 'Bring the place of an action to the front.',
      input: OneSchema,
      output: ProgramShownSchema,
      refuses: callerRefused,
    },
    open: {
      method: 'POST',
      expose: ['HTTP'],
      path: '/open',
      desc: 'Bring a place to the front by the `ref` the program gave with what it brought.',
      input: z.object({ ref: ProgramRefSchema }),
      output: ProgramShownSchema,
      refuses: callerRefused,
    },
  });
}

/**
 * The operations about what agents ask their person for, for a contract with the prefix `access/ask`:
 * `defineContract({ prefix: 'access/ask' }, programAskEndpoints)`.
 */
export const programAskEndpoints = defineEndpoints({
  show: {
    method: 'POST',
    expose: ['HTTP'],
    path: '/show',
    desc: 'Bring a question to the front, for a person who answers it in the program.',
    input: OneSchema,
    output: ProgramShownSchema,
    refuses: callerRefused,
  },
  decide: {
    method: 'POST',
    expose: ['HTTP'],
    path: '/decide',
    desc: 'Take the answer of the person. For a yes the owner is asked first, so this can take minutes.',
    timeout: DECIDE_MS,
    input: ProgramDecideInputSchema,
    output: ProgramDecidedSchema,
    refuses: [errors.PROGRAM_CALLER_REFUSED, errors.PROGRAM_GRANT_REFUSED],
    // The owner cannot always be asked, and the program says why in codes of its own.
    refusesOthers: true,
  },
  challenge: {
    method: 'POST',
    expose: ['HTTP'],
    path: '/challenge',
    desc: 'What a phone shows and signs to allow this one time.',
    input: OneSchema,
    output: macosOwnerPhoneChallengeSchema,
    refuses: [errors.PROGRAM_CALLER_REFUSED, errors.PROGRAM_ASK_NOT_SIGNABLE],
    refusesOthers: true,
  },
});

/**
 * The operation about what is allowed already, for a contract with the prefix `access/permission`:
 * `defineContract({ prefix: 'access/permission' }, programPermissionEndpoints)`. What holds is told in
 * the state of the conversation.
 */
export const programPermissionEndpoints = defineEndpoints({
  revoke: {
    method: 'POST',
    expose: ['HTTP'],
    path: '/revoke',
    desc: 'Take a permission back. It answers once the program has written that down.',
    input: OneSchema,
    output: ProgramRevokedSchema,
    refuses: callerRefused,
  },
});
