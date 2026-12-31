/**
 * What a description of a call (`tool.shown`) is written in: a text with holes, words per language, an
 * amount, a state, and several of them to try in order.
 */
import { z } from 'zod';

/** A text with holes: `{input.…}`, `{output.…}` and, inside a list, `{item.…}`. */
export const TextSchema = z.string().min(1);

const PerLanguageSchema = z.record(
  z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'expected a language code'),
  TextSchema,
);

/** One wording, or one per language (`{ en: 'Bot statistics', de: '…' }`). */
export const WordsSchema = z.union([z.string().min(1), PerLanguageSchema]);

export const AmountSchema = z.strictObject({
  /** A number. */
  value: TextSchema,
  /** What it is counted in: a currency, `KB`, `%`. */
  unit: TextSchema,
  /** What the number is multiplied by: `0.000001` for money kept in millionths. */
  scale: z.number().positive().optional(),
});

const StateSchema = z.strictObject({
  /** A hole that leads to a state. */
  of: TextSchema,
  /** What each state is called. One that is not here is shown as it is, `true` and `false` are not. */
  words: z.record(z.string(), WordsSchema),
});

const OneValueSchema = z.union([
  TextSchema,
  AmountSchema,
  StateSchema,
  PerLanguageSchema,
]);

/** A value, or several of which the first that says something is taken. */
export const ValueSchema = z.union([
  OneValueSchema,
  z.array(OneValueSchema).min(1).readonly(),
]);

/** One wording, or one per language. */
export type ToolShownWords = z.input<typeof WordsSchema>;
/** A text, a text per language, a number with its unit, or a state with its names. */
export type ToolShownOneValue = z.input<typeof OneValueSchema>;
/** One of them, or several of which the first that says something is taken. */
export type ToolShownValue = z.input<typeof ValueSchema>;

/** The values to try, in order. */
export function shownChoices<T extends string | object>(
  value: T | readonly T[],
): readonly T[] {
  return isChoice(value) ? value : [value];
}

function isChoice<T>(value: T | readonly T[]): value is readonly T[] {
  return Array.isArray(value);
}

export function isShownAmount(
  value: ToolShownOneValue,
): value is z.input<typeof AmountSchema> {
  return typeof value === 'object' && 'unit' in value;
}

export function isShownState(
  value: ToolShownOneValue,
): value is z.input<typeof StateSchema> {
  return typeof value === 'object' && 'words' in value;
}

/** Every text of a value that can have holes. */
export function textsOf(value: ToolShownOneValue): readonly string[] {
  if (typeof value === 'string') return [value];
  if (isShownAmount(value)) return [value.value, value.unit];
  if (isShownState(value)) return [value.of];
  return Object.values(value);
}

/** Splits a text into what is written and the holes in it. */
export function shownParts(
  text: string,
): readonly (string | { readonly path: readonly string[] })[] {
  return text
    .split(/(\{[^{}]*\})/)
    .filter((part) => part !== '')
    .map((part) =>
      part.startsWith('{') && part.endsWith('}')
        ? { path: part.slice(1, -1).split('.') }
        : part,
    );
}

/**
 * Whether a value is made of what was asked and of nothing the answer has. Such a value is known
 * before the answer and stays true without one; a text without a hole may name what was reached.
 */
export function isShownFromInput(value: ToolShownValue): boolean {
  const roots = shownChoices<ToolShownOneValue>(value)
    .flatMap(textsOf)
    .flatMap(shownParts)
    .flatMap((part) => (typeof part === 'string' ? [] : [part.path[0]]));
  return roots.length > 0 && roots.every((root) => root === 'input');
}
