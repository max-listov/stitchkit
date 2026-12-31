/**
 * The values a person describes fields of. A type says how a value is written, added and laid out;
 * what it is about, a price or a tolerance, is the name of the field and is known to nobody here.
 */
import { z } from 'zod';
import {
  addDecimal as addParts,
  DecimalInputSchema,
  DecimalStringSchema,
  formatDecimal,
  parseDecimal,
} from '../internal/decimal';

/** The types a value can have. */
export const VALUE_TYPES = [
  'text',
  'number',
  'money',
  'date',
  'choice',
  'file',
  'relation',
] as const;
/** One of the types a value can have. */
export type ValueType = (typeof VALUE_TYPES)[number];

/** What a mark means. A tone is a sign and a colour, and nothing behaves by it. */
export const TONES = ['ready', 'works', 'asks', 'danger', 'quiet', 'out'] as const;
/** One of the tones of a mark. */
export type Tone = (typeof TONES)[number];

const text = z.string().refine((value) => value.trim() !== '', 'expected some text');
const size = z.number().nonnegative();
const count = size.int();

/** One wording, or one per language with English among them. */
export const WordsSchema = z.union([text, z.object({ en: text }).catchall(text)]);
/** What something is called: one wording, or one per language with English among them. */
export type Words = z.infer<typeof WordsSchema>;

const FileAtSchema = z
  .strictObject({
    path: text.optional(),
    url: text.optional(),
    sha256: text.optional(),
    /** `image/png`. */
    mediaType: text.optional(),
    bytes: count.optional(),
    width: count.optional(),
    height: count.optional(),
    durationSec: size.optional(),
    /** A place inside the file, as the end of an address: `t=42`, `page=8`, `xywh=percent:10,82,80,12`. */
    place: text.optional(),
  })
  .refine(
    ({ path, url, sha256 }) => (path ?? url ?? sha256) !== undefined,
    'a file is named by its `path`, `url` or `sha256`',
  );
/** A file, by where it is or by what is in it. */
export type FileAt = z.infer<typeof FileAtSchema>;

const COMMON = {
  /** What the field is called for a person. */
  name: WordsSchema.optional(),
  /** The work was made of this, and did not make it. */
  from: z.boolean().optional(),
  /** The same value in words: what a reader shows that does not know the type. */
  text: WordsSchema.optional(),
};

/** A day, or a moment that says its offset. */
export const DateTextSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

/** One value with its type. What is not known is not written: there is no `null` and no empty text. */
export const ValueSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...COMMON,
    type: z.literal('text'),
    value: text,
    /** The brand or service the text names, by a simple name: a reader may draw its mark. */
    brand: text.optional(),
    /** The text was longer, and its end is not here. */
    cut: z.literal(true).optional(),
  }),
  z.strictObject({
    ...COMMON,
    type: z.literal('number'),
    value: z.number(),
    unit: text.optional(),
  }),
  z.strictObject({
    ...COMMON,
    type: z.literal('money'),
    /** `amount` is a decimal in its one spelling, `1.4` and not `1.40`, so that a sum is exact. */
    value: z.strictObject({ amount: DecimalStringSchema, currency: text }),
    /** What it is paid for each of: `min`. Such prices are never added up. */
    unit: text.optional(),
  }),
  z.strictObject({ ...COMMON, type: z.literal('date'), value: DateTextSchema }),
  z.strictObject({
    ...COMMON,
    type: z.literal('choice'),
    value: text,
    tone: z.enum(TONES).optional(),
  }),
  z.strictObject({
    ...COMMON,
    type: z.literal('file'),
    value: z.array(FileAtSchema).min(1),
  }),
  z.strictObject({ ...COMMON, type: z.literal('relation'), value: z.array(text).min(1) }),
]);
/** One value with its type. */
export type Value = z.infer<typeof ValueSchema>;

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === 'string' && value.trim() === '') ||
  (Array.isArray(value) && value.length === 0);

const RecordSchema = z.record(z.string(), z.unknown());

/** The parts of a record that hold, each read on its own. */
function parts<T extends z.ZodRawShape>(
  shape: T,
  from: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(shape).flatMap(([key, schema]) => {
      const found = isEmpty(from[key]) ? undefined : z.safeParse(schema, from[key]);
      return found?.success && found.data !== undefined ? [[key, found.data]] : [];
    }),
  );
}

function readWords(value: unknown): Words | undefined {
  return WordsSchema.safeParse(value).data;
}

/** The value itself, spelled as the strict form wants it. */
function plainValue(type: string, value: unknown): unknown {
  if (type === 'money') {
    const { amount, currency } = RecordSchema.safeParse(value).data ?? {};
    return { amount: DecimalInputSchema.safeParse(amount).data, currency };
  }
  if (!Array.isArray(value)) return value;
  if (type === 'relation') return value.filter((id) => text.safeParse(id).success);
  if (type !== 'file') return value;
  return value
    .map((file) => parts(FileAtSchema.shape, RecordSchema.safeParse(file).data ?? {}))
    .filter((file) => FileAtSchema.safeParse(file).success);
}

/**
 * A value as another program or an older version told it. What does not hold is left out alone: a tone
 * nobody knows is `quiet`, a file without a place goes from its list. A type nobody knows is a text of
 * its words. `undefined` is a value that says nothing.
 */
export function readValue(told: unknown): Value | undefined {
  const given = RecordSchema.safeParse(told).data;
  const type = given?.type;
  if (given === undefined || typeof type !== 'string') return undefined;
  const common = parts(COMMON, given);
  const option = ValueSchema.options.find(({ shape }) => shape.type.value === type);
  if (option === undefined) {
    const words = readWords(given.text);
    if (words === undefined) return undefined;
    const value = typeof words === 'string' ? words : words.en;
    return ValueSchema.safeParse({ ...common, type: 'text', value }).data;
  }
  if (isEmpty(given.value)) return undefined;
  const { type: _, value: __, ...more } = option.shape;
  return ValueSchema.safeParse({
    ...parts(more, given),
    ...(type === 'choice' && !isEmpty(given.tone) && { tone: readTone(given.tone) }),
    type,
    value: plainValue(type, given.value),
  }).data;
}

const readTone = (tone: unknown): Tone => z.enum(TONES).safeParse(tone).data ?? 'quiet';

/** A number in its shortest writing, without an exponent. */
export function decimalText(value: number): string {
  const [digits = '', exponent = '0'] = String(value).split('e');
  const { coefficient, scale } = parseDecimal(digits);
  const moved = scale - Number(exponent);
  return formatDecimal(
    moved < 0
      ? { coefficient: coefficient * 10n ** BigInt(-moved), scale: 0 }
      : { coefficient, scale: moved },
  );
}

/** Adds two decimals exactly: `0.1` and `0.2` are `0.3`. A number is taken by its shortest writing. */
export function addDecimal(left: string | number, right: string | number): string {
  const read = (value: string | number) =>
    parseDecimal(typeof value === 'number' ? decimalText(value) : value);
  return formatDecimal(addParts(read(left), read(right)));
}
