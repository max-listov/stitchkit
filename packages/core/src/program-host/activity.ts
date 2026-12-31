/** What an agent does in a program, and what it asks its person for there. */
import { z } from 'zod';
import { BroughtCardSchema, BroughtInputSchema, BroughtMessagesSchema } from './brought';
import { grantOffer } from './grant';
import {
  MomentSchema,
  type ObjectMaker,
  PictureDigestSchema,
  ProgramIdSchema,
  ProgramWordsSchema,
} from './values';

/** What a page of actions holds when nobody says how many, and what a state holds. */
export const PROGRAM_PAGE = 50;

/** The five forms of a result that a command writes into its steps, and the two that a program brings. */
function resultForms(object: ObjectMaker) {
  const AmountSchema = z.union([
    z.number(),
    object({ value: z.number(), unit: z.string() }),
    ProgramWordsSchema,
  ]);
  const own = [
    object({
      kind: z.literal('numbers'),
      items: z.array(object({ name: ProgramWordsSchema, value: AmountSchema })).min(1),
    }),
    object({
      kind: z.literal('list'),
      /** There may be more than `items` has. */
      total: z.number().int().nonnegative(),
      items: z.array(
        object({
          title: AmountSchema,
          note: AmountSchema.optional(),
          value: AmountSchema.optional(),
          /** Whose it is, by a simple name such as `telegram`. */
          brand: z
            .string()
            .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)
            .optional(),
        }),
      ),
    }),
    object({
      kind: z.literal('change'),
      /** Absent when there was nothing before, or is nothing after. */
      before: AmountSchema.optional(),
      after: AmountSchema.optional(),
    }),
    object({
      kind: z.literal('link'),
      title: AmountSchema.optional(),
      url: z.url({ protocol: /^https?$/ }),
    }),
    object({
      kind: z.literal('media'),
      /** `image`, `video` or `audio`, or a media type such as `image/png`. */
      type: z.string().min(1),
      /** A file on the machine of the program, by its whole path, or an address. */
      path: z.string().startsWith('/').optional(),
      url: z.url({ protocol: /^https?$/ }).optional(),
    }).refine((one) => one.path || one.url, 'a path or an address'),
  ] as const;
  return { AmountSchema, own };
}

const told = resultForms(z.object);
const strict = resultForms(z.strictObject);
/** What came of an action, in one of the forms every program shares. */
export const ProgramResultSchema = z.discriminatedUnion('kind', [
  ...told.own,
  BroughtMessagesSchema,
  BroughtCardSchema,
]);
/** What came of an action, in one of the forms every program shares. */
export type ProgramResult = z.infer<typeof ProgramResultSchema>;
const ProgramResultInputSchema = z.union([
  z.discriminatedUnion('kind', strict.own),
  BroughtInputSchema,
]);

function activityForms<TResult extends z.ZodType>(
  object: ObjectMaker,
  AmountSchema: typeof told.AmountSchema,
  ResultSchema: TResult,
) {
  /** What the program works with: a page of a site, a chat, a device. */
  const PlaceSchema = object({
    title: z.string().optional(),
    url: z.string().optional(),
    /** The digest of its picture, read with `picture`. */
    picture: PictureDigestSchema.optional(),
  });
  const EntrySchema = object({
    /** The same while it runs and once it has ended. */
    id: ProgramIdSchema,
    /** When it began. */
    at: MomentSchema,
    durationMs: z.number().nonnegative().optional(),
    /** The name the program has for it: `browser_open`. */
    operation: z.string().min(1),
    /** What people call that. Without it the reader has the words of `operation`. */
    name: ProgramWordsSchema.optional(),
    /** It only reads. */
    reads: z.boolean().optional(),
    outcome: z.enum(['running', 'succeeded', 'refused', 'failed', 'unknown']),
    /** Why it was refused or failed, in the word of the program. */
    code: z.string().optional(),
    /** The same as a sentence. */
    reason: ProgramWordsSchema.optional(),
    /** What the agent says it does, in a few words. */
    caption: z.string().optional(),
    /** More of it, such as the beginning of the message that was sent. */
    detail: z.string().optional(),
    place: PlaceSchema.optional(),
    /** The one thing of its result worth a place in its line. */
    main: AmountSchema.optional(),
    result: ResultSchema.optional(),
    /** How the place looked after it: the digest of a picture, read with `picture`. It may come later than the end. */
    view: PictureDigestSchema.optional(),
    /** Where on that picture it pressed, as parts of its width and height from the top left. */
    point: object({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
    }).optional(),
    /** `show` can bring its place to the front. */
    showable: z.boolean().optional(),
    /** What a person presses for that: `Open Chat in Messages`. */
    opens: ProgramWordsSchema.optional(),
    /**
     * What the person said to it, where it needed their word. `waiting` only once the call is over:
     * while the call itself waits it brings the answer, and nobody has to be told of it.
     */
    approval: object({
      state: z.enum(['waiting', 'allowed', 'denied', 'expired', 'withdrawn']),
      /** When that was. */
      at: MomentSchema.optional(),
    }).optional(),
  });
  const AskSchema = object({
    id: ProgramIdSchema,
    /** What the agent asks for, in one line. */
    request: z.string().min(1),
    place: PlaceSchema.optional(),
    expiresAt: MomentSchema.optional(),
    /** All that the person allows, in words: the account, the chat, the whole text. */
    details: z
      .array(object({ label: z.string().min(1).max(80), value: z.string().max(4000) }))
      .max(12)
      .optional(),
    /** `show` can bring it to the front. */
    showable: z.boolean().optional(),
    /** `decide` takes the answer. Without it the person answers in the program. */
    decidable: z.boolean().optional(),
    /** The owner is asked now, and no other answer is taken meanwhile. */
    deciding: z.boolean().optional(),
    /** A phone that the owner allowed may answer it: `challenge` gives what it shows and signs. */
    signable: z.boolean().optional(),
    /** The next times can be allowed too. */
    grant: grantOffer(object).optional(),
  });
  const PermissionSchema = object({
    /** The name the program has for it; it is revoked by that. */
    id: ProgramIdSchema,
    /** What is allowed, in the words of an action: `Read Chat`. */
    name: ProgramWordsSchema,
    /** With whom or with what. Absent when it is allowed everywhere. */
    place: PlaceSchema.optional(),
    /** Who may do it: this session, or every one of the project, the machine or all. */
    scope: z.enum(['session', 'project', 'machine', 'all']),
    /** The name of that project or machine; with `all` which agents, such as `Claude Code`. */
    scopeLabel: z.string().min(1).max(200).optional(),
    /** `null`: until somebody revokes it. */
    expiresAt: MomentSchema.nullable(),
  });
  return {
    EntrySchema,
    AskSchema,
    PermissionSchema,
    state: object({
      entries: z.array(EntrySchema),
      asks: z.array(AskSchema),
      /** What holds for the conversation now. Absent when the program does not tell. */
      permissions: z.array(PermissionSchema).optional(),
    }),
    waiting: object({
      waiting: z.array(
        object({ conversation: z.string().min(1), request: z.string().min(1) }),
      ),
    }),
    page: object({
      /** The newest first. */
      entries: z.array(EntrySchema),
      /** The `before` of the next page; absent on the last one. */
      nextBefore: ProgramIdSchema.optional(),
    }),
  };
}

const forms = activityForms(z.object, told.AmountSchema, ProgramResultSchema);
/** What an agent did in the program, or does now. Extend it with fields of your own for your own readers. */
export const ProgramEntrySchema = forms.EntrySchema;
/** What an agent did in the program, or does now. */
export type ProgramEntry = z.infer<typeof ProgramEntrySchema>;
/** Something an agent asks its person for, for as long as it waits for that. */
export const ProgramAskSchema = forms.AskSchema;
/** Something an agent asks its person for, for as long as it waits for that. */
export type ProgramAsk = z.infer<typeof ProgramAskSchema>;
/** What the agent of a conversation may do in the program now, without asking again. */
export const ProgramPermissionSchema = forms.PermissionSchema;
/** What the agent of a conversation may do in the program now, without asking again. */
export type ProgramPermission = z.infer<typeof ProgramPermissionSchema>;
/** Every conversation in which somebody is asked, whole each time. */
export const ProgramWaitingSchema = forms.waiting;
/** Every conversation in which somebody is asked, whole each time. */
export type ProgramWaiting = z.infer<typeof ProgramWaitingSchema>;

/**
 * What a program answers, read so that a field with a wrong name or a wrong value is told of: for a
 * test of a program, and for a command that checks one.
 */
export const strictProgramAnswers = (() => {
  const { state, waiting, page } = activityForms(
    z.strictObject,
    strict.AmountSchema,
    ProgramResultInputSchema,
  );
  return { state, waiting, page };
})();

/** One that cannot be read is as if it had not come. */
const soft = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

const { shape: entry } = ProgramEntrySchema;
const { shape: ask } = ProgramAskSchema;
const SoftPlaceSchema = z.object({
  title: soft(z.string()),
  url: soft(z.string()),
  picture: soft(PictureDigestSchema),
});
const LenientEntrySchema = ProgramEntrySchema.extend({
  durationMs: soft(entry.durationMs),
  name: soft(entry.name),
  reads: soft(entry.reads),
  outcome: entry.outcome.catch('unknown'),
  code: soft(entry.code),
  reason: soft(entry.reason),
  caption: soft(entry.caption),
  detail: soft(entry.detail),
  place: soft(SoftPlaceSchema),
  main: soft(entry.main),
  result: soft(entry.result),
  view: soft(entry.view),
  point: soft(entry.point),
  showable: soft(entry.showable),
  opens: soft(entry.opens),
  approval: soft(entry.approval),
});
/**
 * A question that cannot be shown whole can still be seen, and is answered in the program: a yes here
 * would allow what the person has not read.
 */
const LenientAskSchema = ProgramAskSchema.extend({
  place: soft(SoftPlaceSchema),
  expiresAt: soft(ask.expiresAt),
  showable: soft(ask.showable),
  decidable: soft(ask.decidable),
  deciding: soft(ask.deciding),
  signable: soft(ask.signable),
  details: z.unknown().optional(),
  grant: z.unknown().optional(),
}).transform(({ details, grant, ...one }): ProgramAsk => {
  const words = ask.details.safeParse(details ?? undefined);
  const offer = ask.grant.safeParse(grant ?? undefined);
  const isWhole = words.success && offer.success;
  return {
    ...one,
    ...(words.success && { details: words.data }),
    ...(offer.success && { grant: offer.data }),
    ...(!isWhole && { decidable: false, signable: false }),
  };
});

const LenientPermissionSchema = ProgramPermissionSchema.extend({
  // One without a place holds everywhere, so a place whose name cannot be read is not left out.
  place: z
    .object({
      title: z.string().nullish(),
      url: z.string().nullish(),
      picture: SoftPlaceSchema.shape.picture,
    })
    .nullish()
    .transform((place) =>
      place
        ? { ...place, title: place.title ?? undefined, url: place.url ?? undefined }
        : undefined,
    ),
  scopeLabel: soft(ProgramPermissionSchema.shape.scopeLabel),
});
/**
 * All of them or `null`: a list with one left out would say that less is allowed than is. Absent when
 * the program does not tell of any.
 */
const LenientPermissionsSchema = z
  .array(LenientPermissionSchema)
  .nullable()
  .catch(null)
  .optional();

/**
 * What a program answers, read by a host: programs are updated on their own, so what cannot be read of
 * the fields that may be absent is left out, and the action or the question stays.
 * `permissions` are `null` when one of them cannot be read.
 */
export const lenientProgramAnswers = {
  state: z.object({
    entries: z.array(LenientEntrySchema),
    asks: z.array(LenientAskSchema),
    permissions: LenientPermissionsSchema,
  }),
  waiting: ProgramWaitingSchema,
  page: z.object({
    entries: z.array(LenientEntrySchema),
    nextBefore: soft(ProgramIdSchema),
  }),
};
