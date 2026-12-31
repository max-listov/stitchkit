/**
 * What a program brings into a conversation by itself: messages of people in a chat that the agent
 * follows, or a card made of parts. The program gives the meaning in fields; the host makes the words
 * for the agent and the card for the person of them.
 */
import { z } from 'zod';
import { TONES } from '../fields/values';
import { type ObjectMaker, PictureDigestSchema, ProgramRefSchema } from './values';

const name = z.string().min(1).max(300);
/** Words of the program in the text for the agent: one line, so that none of them begins another. */
const LINE = /^[^\p{Cc}\u2028\u2029]+$/u;
const id = z.string().min(1).max(200).regex(LINE);
const count = z.number().int().nonnegative();

/** The same words in the languages the program has; English is always there. */
export const BroughtWordsSchema = z
  .record(z.string().min(2).max(35), z.string().trim().min(1).max(200).regex(LINE))
  .refine((words) => words.en !== undefined, 'English words are always there');
/** The same words in the languages the program has; English is always there. */
export type BroughtWords = z.infer<typeof BroughtWordsSchema>;

/** Something in a few words, or a number that the reader writes in their own way. */
const valueForm = (object: ObjectMaker) =>
  object({
    number: z.number().optional(),
    /** Where it is no number. */
    text: z.string().optional(),
    /** Of either: `EUR`, `MB`. */
    unit: z.string().optional(),
  });

/**
 * The forms, made of one kind of object. What a program sends is read strictly, so that a field with a
 * wrong name is told of; what a host answers is read with room for the fields a newer one adds.
 */
function forms(object: ObjectMaker) {
  const ValueSchema = valueForm(object);

  /** What the agent can do next: a command as its words, none of them written by another person. */
  const BroughtActionSchema = object({
    id: z.string().min(1).max(64).regex(LINE),
    name: BroughtWordsSchema,
    command: z.array(z.string().min(1).max(4096).regex(LINE)).min(1).max(64),
  });

  /** A place that a person can come to; `ref` is known to the program alone. */
  const BroughtOpenSchema = object({
    ref: ProgramRefSchema,
    name: BroughtWordsSchema,
  });

  const BroughtAttachmentSchema = object({
    kind: z.enum([
      ...(['voice', 'videoNote', 'audio', 'video', 'photo', 'gif'] as const),
      ...(['sticker', 'file', 'location', 'contact', 'poll', 'other'] as const),
    ]),
    name: name.optional(),
    mime: z.string().min(1).max(200).optional(),
    bytes: count.optional(),
    durationMs: z.number().nonnegative().optional(),
    width: count.optional(),
    height: count.optional(),
    /** A smaller picture of it, read from the program when the message is accepted. */
    picture: PictureDigestSchema.optional(),
    /** How loud it is from its beginning to its end, each from 0 to 100. */
    waveform: z.array(z.number().int().min(0).max(100)).min(1).max(400).optional(),
    /** The program can give the sound itself, by these words. It is asked for when a person plays it. */
    sound: ProgramRefSchema.optional(),
    /** The words that were spoken, or why there are none. */
    transcript: z
      .union([
        object({ text: z.string().max(100_000) }),
        object({ missing: z.string().min(1).max(300) }),
      ])
      .optional(),
    actions: z.array(BroughtActionSchema).max(8).default([]),
  });

  const BroughtMessageSchema = object({
    id,
    /** Milliseconds since 1970. */
    at: z.number().int().nonnegative(),
    author: object({
      name,
      handle: name.optional(),
      picture: PictureDigestSchema.optional(),
    }),
    text: z.string().max(100_000),
    replyTo: object({
      id,
      author: name.optional(),
      text: z.string().max(1000).optional(),
    }).optional(),
    attachments: z.array(BroughtAttachmentSchema).max(20).default([]),
  });

  const BroughtMessagesSchema = object({
    kind: z.literal('messages'),
    place: object({
      title: name,
      /** Of a `person` the place and the author have one name. */
      kind: z.enum(['person', 'group', 'channel', 'other']),
      handle: name.optional(),
      picture: PictureDigestSchema.optional(),
      open: BroughtOpenSchema.optional(),
    }),
    /** How many came before the first of these and are not among them. */
    earlier: count.optional(),
    /** The oldest first. */
    messages: z.array(BroughtMessageSchema).min(1).max(50),
    actions: z.array(BroughtActionSchema).max(8).default([]),
  });

  /** A part of a card. The program says which and in what order; how it looks is the same for every program. */
  const BroughtPartSchema = z.discriminatedUnion('kind', [
    object({ kind: z.literal('words'), text: z.string().min(1).max(20_000) }),
    object({
      kind: z.literal('facts'),
      items: z
        .array(object({ name: BroughtWordsSchema, value: ValueSchema }))
        .min(1)
        .max(8),
    }),
    object({
      kind: z.literal('bar'),
      name: BroughtWordsSchema,
      /** How much of it is done, from 0 to 1. */
      share: z.number().min(0).max(1),
      note: name.optional(),
    }),
    object({
      kind: z.literal('pictures'),
      items: z
        .array(
          object({
            picture: PictureDigestSchema,
            title: name.optional(),
            /** In pixels: the place for it is kept free before it is read. */
            width: count.optional(),
            height: count.optional(),
          }),
        )
        .min(1)
        .max(8),
    }),
    object({
      kind: z.literal('list'),
      /** There may be more than `items` has. */
      total: count,
      items: z
        .array(
          object({
            title: name,
            note: name.optional(),
            value: ValueSchema.optional(),
          }),
        )
        .min(1)
        .max(20),
    }),
  ]);

  /** For what is no message of a person: a device, a page, a run. */
  const BroughtCardSchema = object({
    kind: z.literal('card'),
    title: name,
    note: name.optional(),
    picture: PictureDigestSchema.optional(),
    state: object({
      words: BroughtWordsSchema,
      tone: z.enum(TONES).exclude(['out']),
    }).optional(),
    parts: z.array(BroughtPartSchema).max(12).default([]),
    open: BroughtOpenSchema.optional(),
    actions: z.array(BroughtActionSchema).max(8).default([]),
  });

  /** One of the forms that every program shares. A form nobody here knows is refused: there would be no words for the agent. */
  const BroughtSchema = z.discriminatedUnion('kind', [
    BroughtMessagesSchema,
    BroughtCardSchema,
  ]);
  return {
    BroughtActionSchema,
    BroughtOpenSchema,
    BroughtAttachmentSchema,
    BroughtMessageSchema,
    BroughtMessagesSchema,
    BroughtPartSchema,
    BroughtCardSchema,
    BroughtSchema,
  };
}

const told = forms(z.object);
/** What the agent can do next: a command as its words. */
export const BroughtActionSchema = told.BroughtActionSchema;
/** A place a person can come to, by the `ref` the program knows. */
export const BroughtOpenSchema = told.BroughtOpenSchema;
/** A file, a voice or a place that came with a message. */
export const BroughtAttachmentSchema = told.BroughtAttachmentSchema;
/** One message of a person. */
export const BroughtMessageSchema = told.BroughtMessageSchema;
/** Messages of one chat, the oldest first. */
export const BroughtMessagesSchema = told.BroughtMessagesSchema;
/** A part of a card: words, facts, a bar, pictures or a list. */
export const BroughtPartSchema = told.BroughtPartSchema;
/** A card about what is no message of a person: a device, a page, a run. */
export const BroughtCardSchema = told.BroughtCardSchema;
/** What a program brings, as it is read: a field nobody knows is left out. */
export const BroughtSchema = told.BroughtSchema;
/** What the agent can do next: a command as its words. */
export type BroughtAction = z.infer<typeof BroughtActionSchema>;
/** A place a person can come to, by the `ref` the program knows. */
export type BroughtOpen = z.infer<typeof BroughtOpenSchema>;
/** A file, a voice or a place that came with a message. */
export type BroughtAttachment = z.infer<typeof BroughtAttachmentSchema>;
/** One message of a person. */
export type BroughtMessage = z.infer<typeof BroughtMessageSchema>;
/** Messages of one chat, the oldest first. */
export type BroughtMessages = z.infer<typeof BroughtMessagesSchema>;
/** A part of a card: words, facts, a bar, pictures or a list. */
export type BroughtPart = z.infer<typeof BroughtPartSchema>;
/** A card about what is no message of a person: a device, a page, a run. */
export type BroughtCard = z.infer<typeof BroughtCardSchema>;
/** What a program brings: messages or a card. */
export type Brought = z.infer<typeof BroughtSchema>;
/** What a program brings, as it sends it: a field nobody knows is an error. */
export const BroughtInputSchema = forms(z.strictObject).BroughtSchema;

/** Where a person comes to from it. */
export const placeOf = (brought: Brought): BroughtOpen | undefined =>
  brought.kind === 'card' ? brought.open : brought.place.open;

/** What a program brought, with the program it was. */
export const BroughtRecordSchema = z.object({
  /** Which program it was, with the name it had then: it may be gone when the conversation is read. */
  program: z.object({ id: z.string(), name: z.string() }),
  brought: BroughtSchema,
});
/** What a program brought, with the program it was. */
export type BroughtRecord = z.infer<typeof BroughtRecordSchema>;

/** The digests of all pictures that belong to it. */
export function picturesOf(brought: Brought): string[] {
  const all =
    brought.kind === 'card'
      ? [
          brought.picture,
          ...brought.parts.flatMap((part) =>
            part.kind === 'pictures' ? part.items.map(({ picture }) => picture) : [],
          ),
        ]
      : [
          brought.place.picture,
          ...brought.messages.flatMap(({ author, attachments }) => [
            author.picture,
            ...attachments.map(({ picture }) => picture),
          ]),
        ];
  return [...new Set(all.filter((one) => one !== undefined))];
}
