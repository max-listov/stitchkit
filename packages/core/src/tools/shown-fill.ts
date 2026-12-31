/** Fills the holes of a description (`tool.shown`) with the arguments and the answer of one call. */
import {
  isShownAmount,
  isShownState,
  shownChoices,
  shownParts,
  type ToolShownOneValue,
  type ToolShownValue,
  type ToolShownWords,
} from '../contract/shown-value';
import { isRecord } from '../internal/typed';

const WORD_LENGTH = 200;

/** What a call gives to its description: `input`, `output` and, inside a list, `item`. */
export type CallData = Readonly<Record<string, unknown>>;

/** A word, a word per language, a number, or a number with what it is counted in. */
export type ToolCallValue = ToolShownWords | number | { value: number; unit: string };

export function cutWord(text: string): string {
  const characters = [...text];
  return characters.length <= WORD_LENGTH
    ? text
    : `${characters.slice(0, WORD_LENGTH - 1).join('')}…`;
}

export function shownWords(words: ToolShownWords): ToolShownWords {
  return typeof words === 'string'
    ? cutWord(words)
    : Object.fromEntries(
        Object.entries(words).map(([language, text]) => [language, cutWord(text)]),
      );
}

/** A value of the call as a person reads it: a number stays one, a structure is no word. */
function readable(value: unknown): string | number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return value instanceof Date ? value.toISOString() : undefined;
}

export function read(data: CallData, path: readonly string[]): unknown {
  return path.reduce<unknown>((at, key) => {
    if (Array.isArray(at)) return key === 'length' ? at.length : at[Number(key)];
    return isRecord(at) && Object.hasOwn(at, key) ? at[key] : undefined;
  }, data);
}

/** Fills the holes. One hole alone is the value itself; a text with an empty hole says nothing. */
export function fill(
  text: string | undefined,
  data: CallData,
): string | number | undefined {
  if (text === undefined) return undefined;
  const parts = shownParts(text).map((part) =>
    typeof part === 'string' ? part : readable(read(data, part.path)),
  );
  if (parts.length === 1) return parts[0];
  return parts.includes(undefined) ? undefined : parts.join('');
}

/** What the first of several says; `undefined` when none says anything. */
export function first<T, R>(
  of: readonly T[],
  say: (one: T) => R | undefined,
): R | undefined {
  for (const one of of) {
    const said = say(one);
    if (said !== undefined) return said;
  }
  return undefined;
}

export function shownValue(
  value: ToolShownValue | undefined,
  data: CallData,
): ToolCallValue | undefined {
  return value === undefined
    ? undefined
    : first(shownChoices<ToolShownOneValue>(value), (one) => oneValue(one, data));
}

/** The amount in its unit; the digits a multiplication of doubles adds at the end are left out. */
export function scaled(
  amount: string | number | undefined,
  scale: number | undefined,
): string | number | undefined {
  if (amount === undefined || scale === undefined) return amount;
  const number = Number(amount) * scale;
  return Number.isFinite(number) ? Number(number.toPrecision(15)) : undefined;
}

function oneValue(value: ToolShownOneValue, data: CallData): ToolCallValue | undefined {
  if (typeof value === 'string') {
    const filled = fill(value, data);
    return typeof filled === 'string' ? cutWord(filled) : filled;
  }
  if (isShownAmount(value)) {
    const amount = scaled(fill(value.value, data), value.scale);
    const unit = fill(value.unit, data);
    if (amount === undefined || unit === undefined) return amount;
    // An amount that came as a text (`"12.50"`) keeps every digit it was given.
    return typeof amount === 'number'
      ? { value: amount, unit: cutWord(String(unit)) }
      : cutWord(`${amount} ${unit}`);
  }
  if (isShownState(value)) {
    const state = fill(value.of, data);
    if (state === undefined) return undefined;
    const named = Object.hasOwn(value.words, state) ? value.words[state] : undefined;
    // `false` is a word of a program: what has no name for it has nothing to say about it.
    if (named === undefined && (state === 'true' || state === 'false')) return undefined;
    return shownWords(named ?? String(state));
  }
  const texts = Object.entries(value).flatMap(([language, text]): [string, string][] => {
    const filled = fill(text, data);
    return filled === undefined ? [] : [[language, String(filled)]];
  });
  return texts.length === 0 ? undefined : shownWords(Object.fromEntries(texts));
}
