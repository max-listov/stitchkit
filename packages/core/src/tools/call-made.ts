/** What the description of an operation (`tool.shown.made`) makes of the answer of one call. */
import type { z } from 'zod';
import { shownChoices, shownParts } from '../contract/shown-value';
import {
  MadeStateSchema,
  type ToolShownMade,
  type ToolShownMadeFile,
  type ToolShownMadeValue,
} from '../contract/tool-shown-made';
import {
  DateTextSchema,
  decimalText,
  readValue,
  type Value,
  type Words,
} from '../fields/values';
import { DecimalInputSchema, formatDecimal, parseDecimal } from '../internal/decimal';
import { withoutUndefined } from '../internal/typed';
import { type CallData, cutWord, fill, first, read } from './shown-fill';

const ERROR_LENGTH = 1000;
const SHORT_TEXT = 200;

/** One work of a program, with what the program says of it. What is not known is absent. */
export interface ToolCallMade {
  /** The name of the work in its program: the same from the command that starts it to the one that fetches it. */
  ref: string;
  /** `global` when no other machine has another work of this name. */
  refScope?: 'machine' | 'global';
  /** Absent when the program calls it by a word its description does not name. */
  state?: z.output<typeof MadeStateSchema>;
  error?: string;
  startedAt?: string;
  endedAt?: string;
  /** By the keys of the program, what matters most first. */
  values: Record<string, Value>;
}

type AnyText = string | readonly string[] | undefined;

const said = (value: AnyText, data: CallData): string | number | undefined =>
  value === undefined ? undefined : first(shownChoices(value), (one) => fill(one, data));

const textOf = (value: AnyText, data: CallData): string | undefined => {
  const text = said(value, data);
  return text === undefined ? undefined : String(text);
};

/** A day or a moment as it was given, with its own offset; milliseconds and other writings in UTC. */
function momentOf(value: AnyText, data: CallData): string | undefined {
  const text = textOf(value, data);
  if (text === undefined || DateTextSchema.safeParse(text).success) return text;
  const moment = new Date(/^\d+$/.test(text) ? Number(text) : text);
  return Number.isNaN(moment.getTime()) ? undefined : moment.toISOString();
}

/** A number as a decimal, multiplied without the digits that a multiplication of doubles adds. */
function amountOf(
  value: AnyText,
  scale: string | undefined,
  data: CallData,
): string | undefined {
  const given = said(value, data);
  const amount =
    typeof given === 'number'
      ? decimalText(given)
      : DecimalInputSchema.safeParse(given).data;
  if (amount === undefined || scale === undefined) return amount;
  const [one, by] = [parseDecimal(amount), parseDecimal(scale)];
  return formatDecimal({
    coefficient: one.coefficient * by.coefficient,
    scale: one.scale + by.scale,
  });
}

/** The words of a value in every language whose holes are full; none without the English ones. */
function wordsOf(words: Words | undefined, data: CallData): Words | undefined {
  if (words === undefined) return undefined;
  const filled = (text: string) => {
    const word = textOf(text, data);
    return word === undefined ? undefined : cutWord(word);
  };
  if (typeof words === 'string') return filled(words);
  const en = filled(words.en);
  if (en === undefined) return undefined;
  const others = Object.entries(words).flatMap(([language, text]) => {
    const word = filled(text);
    return word === undefined ? [] : [[language, word] as const];
  });
  return { ...Object.fromEntries(others), en };
}

/** What one hole alone leads to. */
function foundBy(text: string, data: CallData): unknown {
  const [hole] = shownParts(text);
  return hole === undefined || typeof hole === 'string'
    ? undefined
    : read(data, hole.path);
}

const listed = (found: unknown): unknown[] =>
  Array.isArray(found) ? found : found === undefined ? [] : [found];

function fileOf(shown: ToolShownMadeFile, data: CallData): Record<string, unknown> {
  const given = textOf(shown.path, data);
  // An argument that takes a file takes an address as well, and neither is told with the bytes in it.
  const isAddress = given !== undefined && /^https?:\/\//i.test(given);
  const isPlace = (text: string | undefined) =>
    text === undefined || /^data:/i.test(text) ? undefined : text;
  const number = (value: AnyText) => {
    const amount = amountOf(value, undefined, data);
    return amount === undefined ? undefined : Number(amount);
  };
  return withoutUndefined({
    path: isAddress ? undefined : isPlace(given),
    url: isPlace(textOf(shown.url, data)) ?? (isAddress ? given : undefined),
    sha256: textOf(shown.sha256, data),
    mediaType: textOf(shown.mediaType, data),
    bytes: number(shown.bytes),
    width: number(shown.width),
    height: number(shown.height),
    durationSec: number(shown.durationSec),
    place: textOf(shown.place, data),
  });
}

/** The value as the answer gives it; what does not hold of it goes when it is read. */
function toldValue(shown: ToolShownMadeValue, data: CallData): Record<string, unknown> {
  switch (shown.type) {
    case 'text':
      return { value: textOf(shown.value, data), brand: textOf(shown.brand, data) };
    case 'number': {
      const amount = amountOf(shown.value, shown.scale, data);
      return {
        value: amount === undefined ? undefined : Number(amount),
        unit: textOf(shown.unit, data),
      };
    }
    case 'money': {
      const { amount, currency, scale } = shown.value;
      return {
        value: {
          amount: amountOf(amount, scale, data),
          currency: textOf(currency, data),
        },
        unit: textOf(shown.unit, data),
      };
    }
    case 'date':
      return { value: momentOf(shown.value, data) };
    case 'choice': {
      const word = textOf(shown.of, data);
      const { words = {}, tones = {} } = shown;
      if (word === undefined) return {};
      return {
        value: word,
        ...(Object.hasOwn(words, word) && { text: words[word] }),
        ...(Object.hasOwn(tones, word) && { tone: tones[word] }),
      };
    }
    case 'file':
      return {
        value: shown.value.flatMap((one) =>
          // An argument may be given once or several times.
          (one.each === undefined ? [undefined] : listed(foundBy(one.each, data))).map(
            (file) => fileOf(one, { ...data, file }),
          ),
        ),
      };
    case 'relation':
      return {
        value: shown.value.flatMap((one) => {
          const found = foundBy(one, data);
          return Array.isArray(found) ? found : (textOf(one, data) ?? []);
        }),
      };
  }
}

function madeValue(shown: ToolShownMadeValue, data: CallData): Value | undefined {
  const { type, name, from, text } = shown;
  return readValue({
    type,
    name,
    from,
    text: wordsOf(text, data),
    ...withoutUndefined(toldValue(shown, data)),
  });
}

function stateOf(state: ToolShownMade['state'], data: CallData): ToolCallMade['state'] {
  const word = textOf(typeof state === 'string' ? state : state.of, data);
  const named =
    typeof state === 'object' && word !== undefined && Object.hasOwn(state.words, word)
      ? state.words[word]
      : word;
  return MadeStateSchema.safeParse(named).data;
}

function oneMade(shown: ToolShownMade, data: CallData): ToolCallMade | undefined {
  const ref = textOf(shown.ref, data);
  // Without its name nobody can tell the work from another one, so it would be counted twice.
  if (ref === undefined) return undefined;
  const values = Object.entries(shown.values).flatMap(([key, value]) => {
    const found = madeValue(value, data);
    return found === undefined ? [] : [[key, found] as const];
  });
  return {
    ref,
    ...withoutUndefined({
      refScope: shown.refScope,
      state: stateOf(shown.state, data),
      error: textOf(shown.error, data)?.slice(0, ERROR_LENGTH),
      startedAt: momentOf(shown.startedAt, data),
      endedAt: momentOf(shown.endedAt, data),
    }),
    values: Object.fromEntries(values),
  };
}

/** Every work the answer names, or `undefined` when there is none. */
export function madeOf(
  shown: ToolShownMade | undefined,
  data: CallData,
): ToolCallMade[] | undefined {
  if (shown === undefined) return undefined;
  const found = shown.each === undefined ? [undefined] : foundBy(shown.each, data);
  if (!Array.isArray(found)) return undefined;
  const made = found.flatMap((item: unknown) => oneMade(shown, { ...data, item }) ?? []);
  return made.length === 0 ? undefined : made;
}

/**
 * The works as the command that started them and the one that waited for them know them: what was asked
 * is known to the first, how it ended to the second.
 */
export function joinedMade(
  started: readonly ToolCallMade[] = [],
  waited: readonly ToolCallMade[] = [],
): ToolCallMade[] | undefined {
  const works = new Map(started.map((one) => [one.ref, one]));
  for (const one of waited) {
    // How it stands is said by the last answer alone: a word nobody named does not leave it running.
    const { state: _, ...began }: Partial<ToolCallMade> = works.get(one.ref) ?? {};
    const startedAt = began.startedAt ?? one.startedAt;
    works.set(one.ref, {
      ...began,
      ...one,
      ...(startedAt !== undefined && { startedAt }),
      values: { ...began.values, ...one.values },
    });
  }
  return works.size === 0 ? undefined : [...works.values()];
}

/** The works with every value put through this. */
export function mapMadeValues(
  made: readonly ToolCallMade[],
  change: (value: Value) => Value,
): ToolCallMade[] {
  return made.map((one) => ({
    ...one,
    values: Object.fromEntries(
      Object.entries(one.values).map(([key, value]) => [key, change(value)]),
    ),
  }));
}

/** The longest texts cut to half, or `undefined` when none is longer than a few lines. */
export function withShorterTexts(
  made: readonly ToolCallMade[],
): ToolCallMade[] | undefined {
  const lengths = made.flatMap(({ values }) =>
    Object.values(values).map((value) =>
      value.type === 'text' ? value.value.length : 0,
    ),
  );
  const longest = lengths.reduce((most, length) => Math.max(most, length), 0);
  if (longest <= SHORT_TEXT) return undefined;
  const length = Math.max(SHORT_TEXT, Math.floor(longest / 2));
  return mapMadeValues(made, (value) =>
    value.type !== 'text' || value.value.length <= length
      ? value
      : {
          ...value,
          // Half of a character at the end is no character.
          value: value.value.slice(0, length).replace(/[\uD800-\uDBFF]$/, ''),
          cut: true,
        },
  );
}
