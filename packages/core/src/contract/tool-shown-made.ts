/**
 * The part of a description that says what a program made: one work with its name, how it stands and
 * the values the program has of it. Each value has a type (`stitchkit/fields`) and a key of the
 * program's own, so a material and a tempo are told in the same way, and nobody here knows either.
 */
import { z } from 'zod';
import { TONES, WordsSchema } from '../fields/values';
import { DecimalStringSchema } from '../internal/decimal';
import { listedValues, type ShownLead, shownElements } from './shown-schema';
import { shownParts, TextSchema, type ToolShownValue } from './shown-value';

/** A text with holes, or several of which the first that says something is taken. */
const AnyTextSchema = z.union([TextSchema, z.array(TextSchema).min(1).readonly()]);

export const MadeStateSchema = z.enum(['running', 'succeeded', 'failed']);

const ScaleSchema = DecimalStringSchema.refine(
  (scale) => Number(scale) > 0,
  'expected a number above 0',
);

const MadeFileSchema = z.strictObject({
  /** One hole that leads to several files or to one: `{file.…}` is then each of them, `{file}` a text. */
  each: TextSchema.optional(),
  /** Where it is on this machine. An argument that takes an address too may stand here: it is told as `url`. */
  path: AnyTextSchema.optional(),
  url: AnyTextSchema.optional(),
  sha256: AnyTextSchema.optional(),
  /** `image/png`. */
  mediaType: AnyTextSchema.optional(),
  bytes: AnyTextSchema.optional(),
  width: AnyTextSchema.optional(),
  height: AnyTextSchema.optional(),
  durationSec: AnyTextSchema.optional(),
  /** A place inside the file: `t=42`, `page=8`. */
  place: AnyTextSchema.optional(),
});

const COMMON = {
  /** What the field is called for a person. */
  name: WordsSchema.optional(),
  /** The work was made of this, and did not make it. */
  from: z.boolean().optional(),
  /** The same value in words, with holes: what is shown where the type is not known. */
  text: WordsSchema.optional(),
};

export const MadeValueSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...COMMON,
    type: z.literal('text'),
    value: AnyTextSchema,
    /** The brand or service the text names, by a simple name: a reader may draw its mark. */
    brand: TextSchema.optional(),
  }),
  z.strictObject({
    ...COMMON,
    type: z.literal('number'),
    value: AnyTextSchema,
    unit: TextSchema.optional(),
    /** What the number is multiplied by, exactly: `'0.001'`. */
    scale: ScaleSchema.optional(),
  }),
  z.strictObject({
    ...COMMON,
    type: z.literal('money'),
    value: z.strictObject({
      amount: AnyTextSchema,
      currency: TextSchema,
      /** What the amount is multiplied by, exactly: `'0.000001'` for money kept in millionths. */
      scale: ScaleSchema.optional(),
    }),
    /** What it is paid for each of: `min`. */
    unit: TextSchema.optional(),
  }),
  /** A day, a moment, or milliseconds since 1970. */
  z.strictObject({ ...COMMON, type: z.literal('date'), value: AnyTextSchema }),
  z.strictObject({
    ...COMMON,
    type: z.literal('choice'),
    /** A hole that leads to one of the words. */
    of: TextSchema,
    /** What each word is called for a person. */
    words: z.record(z.string(), WordsSchema).optional(),
    tones: z.record(z.string(), z.enum(TONES)).optional(),
  }),
  z.strictObject({
    ...COMMON,
    type: z.literal('file'),
    value: z.array(MadeFileSchema).min(1).readonly(),
  }),
  /** Other records, by their ids; one hole may lead to a list of them. */
  z.strictObject({
    ...COMMON,
    type: z.literal('relation'),
    value: z.array(TextSchema).min(1).readonly(),
  }),
]);

export const ToolShownMadeSchema = z.strictObject({
  /** One hole that leads to an array, for a command that makes several: `{item.…}` is then each of them. */
  each: TextSchema.optional(),
  /** The name of this one work in the program. The commands that start it, wait for it and fetch it give the same. */
  ref: AnyTextSchema,
  /** Where `ref` names one work only: on this `machine`, which is what is meant without it, or everywhere. */
  refScope: z.enum(['machine', 'global']).optional(),
  /** `running`, `succeeded` or `failed`, or what the answer calls it with its names. Write `succeeded` where the answer is the end of the work. */
  state: z.union([
    TextSchema,
    z.strictObject({ of: TextSchema, words: z.record(z.string(), MadeStateSchema) }),
  ]),
  /** Why it failed. */
  error: AnyTextSchema.optional(),
  /** A moment, or milliseconds since 1970. */
  startedAt: AnyTextSchema.optional(),
  endedAt: AnyTextSchema.optional(),
  /** What the program has to say of the work, by keys of its own that stay the same, what matters most first. */
  values: z.record(
    // An object puts keys that are numbers before the others, and the order is what matters most.
    z.string().regex(/^(?!\d+$)[^\p{Cc}]+$/u, 'expected a key that is not a number'),
    MadeValueSchema,
  ),
});

/** What a program made, in the fields of its arguments and its answer. */
export type ToolShownMade = z.input<typeof ToolShownMadeSchema>;
/** One value of a work, by its type. */
export type ToolShownMadeValue = z.input<typeof MadeValueSchema>;
/** One file, or every file of a list. */
export type ToolShownMadeFile = z.input<typeof MadeFileSchema>;

interface MadeCheck {
  readonly at: string;
  /** What is wrong with the holes of a value, or `undefined`. */
  readonly check: (
    where: string,
    value: ToolShownValue | undefined,
  ) => string | undefined;
  readonly lead: ShownLead;
  /** What the holes inside a list begin with. */
  readonly inside: Map<string, readonly z.core.$ZodType[]>;
}

const firstIssue = (
  checks: readonly (() => string | undefined)[],
): string | undefined => {
  for (const check of checks) {
    const issue = check();
    if (issue !== undefined) return issue;
  }
  return undefined;
};

/** The schemas one hole alone leads to; none for a text that is more than that. */
function leadsTo(text: string, lead: ShownLead): readonly z.core.$ZodType[] {
  const [only, ...more] = shownParts(text);
  return more.length > 0 || only === undefined || typeof only === 'string'
    ? []
    : lead(only.path);
}

/** A state that is none of the three, when the text or the schema says it. */
function stateIssue(
  state: ToolShownMade['state'],
  lead: ShownLead,
  where: string,
): string | undefined {
  const text = typeof state === 'string' ? state : state.of;
  const words = typeof state === 'string' ? {} : state.words;
  const found = leadsTo(text, lead);
  const values = found.length > 0 ? listedValues(found) : /[{}]/.test(text) ? [] : [text];
  for (const value of values ?? [])
    if (!Object.hasOwn(words, value) && !MadeStateSchema.safeParse(value).success)
      return `${where}: "${value}" is not one of ${MadeStateSchema.options.join(', ')}; name it: { of: '…', words: { ${JSON.stringify(value)}: 'running' } }`;
  return undefined;
}

function fileIssue(
  file: ToolShownMadeFile,
  where: string,
  { at, check, lead, inside }: MadeCheck,
): string | undefined {
  const { each, ...fields } = file;
  inside.delete('file');
  if (each !== undefined) {
    const found = leadsTo(each, lead);
    if (found.length === 0)
      return `${at}.${where}.each: "${each}" must be one hole that leads to files`;
    const several = shownElements(found);
    inside.set('file', several.length > 0 ? several : found);
  }
  if ((fields.path ?? fields.url ?? fields.sha256) === undefined)
    return `${at}.${where}: a file is named by its \`path\`, \`url\` or \`sha256\``;
  return firstIssue(
    Object.entries(fields).map(
      ([name, value]) =>
        () =>
          check(`${where}.${name}`, value),
    ),
  );
}

/** A word that the answer never is, among those a choice has a name or a tone for. */
function choiceIssue(
  { of, words = {}, tones = {} }: Extract<ToolShownMadeValue, { type: 'choice' }>,
  where: string,
  lead: ShownLead,
): string | undefined {
  const found = leadsTo(of, lead);
  const values = found.length > 0 ? listedValues(found) : undefined;
  const never = Object.keys({ ...words, ...tones }).find(
    (word) => values?.has(word) === false,
  );
  return never === undefined ? undefined : `${where}: "${of}" is never "${never}"`;
}

function valueIssue(
  value: ToolShownMadeValue,
  where: string,
  given: MadeCheck,
): string | undefined {
  const { at, check, lead } = given;
  const text = check(`${where}.text`, value.text);
  if (text !== undefined) return text;
  switch (value.type) {
    case 'text':
      return check(`${where}.value`, value.value) ?? check(`${where}.brand`, value.brand);
    case 'number':
      return check(`${where}.value`, value.value) ?? check(`${where}.unit`, value.unit);
    case 'money':
      return (
        check(`${where}.value.amount`, value.value.amount) ??
        check(`${where}.value.currency`, value.value.currency) ??
        check(`${where}.unit`, value.unit)
      );
    case 'date':
    case 'relation':
      return check(`${where}.value`, value.value);
    case 'choice':
      return check(`${where}.of`, value.of) ?? choiceIssue(value, `${at}.${where}`, lead);
    case 'file':
      return firstIssue(
        value.value.map(
          (file, index) => () => fileIssue(file, `${where}.value.${index}`, given),
        ),
      );
  }
}

/** What is wrong with this part of a description, or `undefined`. */
export function madeIssue(made: ToolShownMade, given: MadeCheck): string | undefined {
  const { at, check, lead, inside } = given;
  const { each, ref, state, error, startedAt, endedAt, values } = made;
  if (each !== undefined) {
    const item = shownElements(leadsTo(each, lead));
    if (item.length === 0)
      return `${at}.made.each: "${each}" must be one hole that leads to an array`;
    inside.set('item', item);
  }
  const issue = firstIssue([
    () => check('made.ref', ref),
    () => check('made.state', typeof state === 'string' ? state : state.of),
    () => stateIssue(state, lead, `${at}.made.state`),
    () => check('made.error', error),
    () => check('made.startedAt', startedAt),
    () => check('made.endedAt', endedAt),
    ...Object.entries(values).map(
      ([key, value]) =>
        () =>
          valueIssue(value, `made.values.${key}`, given),
    ),
  ]);
  inside.clear();
  return issue;
}
