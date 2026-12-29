/** What a product tells an assistant: the commands it takes now, in words, with the names that are there now.
 *
 * The answers take fields they do not know: the reader and the product are updated at different times.
 */
import { z } from 'zod';
import { OperationEffectSchema } from '../contract/operation-effect';

const idSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/, 'expected an id such as "set-mode"');
const valueSchema = z.string().min(1).max(200);
const asksSchema = z.string().min(1).max(300);

/** One thing that can be named: what the product calls it, and what people call it. */
export const SpokenOptionSchema = z.object({
  value: valueSchema,
  /** What it is called: in English for what the product names, as given for what a person named. */
  names: z.array(z.string().min(1).max(200)).min(1).max(40),
  /** Naming this one needs a person to confirm, whatever the command: the front door among lamps. */
  confirm: z.boolean().optional(),
});
/** One thing that can be named, inferred from `SpokenOptionSchema`. */
export type SpokenOption = z.infer<typeof SpokenOptionSchema>;

/** The numbers that can be said: both ends included, `step` counted from `min`. */
export const SpokenRangeSchema = z
  .object({
    min: z.number(),
    max: z.number(),
    step: z.number().positive().optional(),
    /** The unit as people say it: `°C`, `%`, `minutes`. */
    unit: z.string().min(1).max(40),
  })
  .refine((range) => range.min <= range.max, 'min is above max');
/** A range of numbers, inferred from `SpokenRangeSchema`. */
export type SpokenRange = z.infer<typeof SpokenRangeSchema>;

const optionsSchema = z.array(SpokenOptionSchema).min(1).max(2_000);
const common = { asks: asksSchema, optional: z.boolean() };

/** What can be named in a command. `of` is the slot whose answer decides what this one takes. */
export const SpokenSlotSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('one'), ...common, options: optionsSchema }),
  z.object({
    kind: z.literal('one-of'),
    ...common,
    of: idSchema,
    options: z.record(valueSchema, optionsSchema),
  }),
  z.object({ kind: z.literal('number'), ...common, range: SpokenRangeSchema }),
  z.object({
    kind: z.literal('number-of'),
    ...common,
    of: idSchema,
    ranges: z.record(valueSchema, SpokenRangeSchema),
  }),
  z.object({ kind: z.literal('words'), ...common }),
]);
/** What can be named in a command, inferred from `SpokenSlotSchema`. */
export type SpokenSlotManifest = z.infer<typeof SpokenSlotSchema>;

/** One command as a reader sees it. It holds data only: what carries it out stays in the product. */
export const SpokenCommandSchema = z.object({
  id: idSchema,
  /** When people ask for it. */
  when: z.string().min(1).max(600),
  /** What sounds like it and is something else. */
  not: z.string().min(1).max(600).optional(),
  effect: OperationEffectSchema,
  confirm: z.boolean(),
  /** What people say, in English: examples, not a grammar. */
  phrases: z.array(z.string().min(1).max(300)).min(1).max(60),
  slots: z.record(idSchema, SpokenSlotSchema),
});
/** One command as a reader sees it, inferred from `SpokenCommandSchema`. */
export type SpokenCommandManifest = z.infer<typeof SpokenCommandSchema>;

/** Everything a product can be asked for now. `revision` changes when anything else here does. */
export const SpokenManifestSchema = z.object({
  product: idSchema,
  about: z.string().min(1).max(600),
  revision: z.string(),
  commands: z.array(SpokenCommandSchema).max(200),
});
/** Everything a product can be asked for now, inferred from `SpokenManifestSchema`. */
export type SpokenManifest = z.infer<typeof SpokenManifestSchema>;

/** A command chosen by the reader, with what the person named. */
export const SpokenRunInputSchema = z.strictObject({
  command: idSchema,
  named: z
    .record(idSchema, z.union([z.string().min(1).max(2_000), z.number()]))
    .default({}),
  /** A person has confirmed this very call. */
  confirmed: z.boolean().default(false),
});
/** A call as it is sent, inferred from `SpokenRunInputSchema`. */
export type SpokenRunInput = z.input<typeof SpokenRunInputSchema>;

const answerDataSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string(), z.number()])),
]);

/**
 * What became of the call, for the client to tell the person in their language: `code` and `data` for
 * a client that has its own words for it, `text` in English for one that has not.
 */
export const SpokenAnswerSchema = z.object({
  code: idSchema,
  text: z.string().min(1).max(2_000),
  data: z.record(z.string(), answerDataSchema).optional(),
});
/** What became of the call, inferred from `SpokenAnswerSchema`. */
export type SpokenAnswer = z.infer<typeof SpokenAnswerSchema>;

/** The revision a reader compares with the one it holds. */
export const SpokenRevisionSchema = z.object({ revision: z.string() });
/** The revision a reader compares with the one it holds, inferred from `SpokenRevisionSchema`. */
export type SpokenRevision = z.infer<typeof SpokenRevisionSchema>;
