/**
 * What the description of an operation (`tool.shown`) makes of one call: values, words and a result.
 *
 * One reading for both ways an agent calls: a command writes it to the file of steps, and a reader of
 * a conversation asks {@link describeToolCall} about a call that went through MCP.
 */
import {
  isShownAmount,
  isShownFromInput,
  isShownMediaType,
  isShownState,
  shownBrand,
  shownChoices,
  shownParts,
  type ToolShown,
  type ToolShownMediaType,
  type ToolShownOneValue,
  ToolShownSchema,
  type ToolShownValue,
  type ToolShownView,
  type ToolShownWords,
} from '../contract/tool-shown';
import { isRecord } from '../internal/typed';
import { unwrapMcpResult } from './connections/mcp-envelope';

const WORD_LENGTH = 200;
const LIST_ROWS = 8;

/** What a call gives to its description: `input`, `output` and, inside a list, `item`. */
type CallData = Readonly<Record<string, unknown>>;

/** A word, a word per language, a number, or a number with what it is counted in. */
export type ToolCallValue = ToolShownWords | number | { value: number; unit: string };

/** What a call gave, ready to be laid out. */
export type ToolCallResult =
  | { kind: 'numbers'; items: { name: ToolShownWords; value: ToolCallValue }[] }
  | {
      kind: 'list';
      total: number;
      items: {
        title: ToolCallValue;
        note?: ToolCallValue;
        value?: ToolCallValue;
        /** The brand the row is about: a simple name in lower case. */
        brand?: string;
      }[];
    }
  | { kind: 'change'; before: ToolCallValue; after: ToolCallValue }
  | { kind: 'link'; title: ToolCallValue; url: string }
  | { kind: 'media'; type: string; path?: string; url?: string };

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

function read(data: CallData, path: readonly string[]): unknown {
  return path.reduce<unknown>((at, key) => {
    if (Array.isArray(at)) return key === 'length' ? at.length : at[Number(key)];
    return isRecord(at) && Object.hasOwn(at, key) ? at[key] : undefined;
  }, data);
}

/** Fills the holes. One hole alone is the value itself; a text with an empty hole says nothing. */
function fill(text: string | undefined, data: CallData): string | number | undefined {
  if (text === undefined) return undefined;
  const parts = shownParts(text).map((part) =>
    typeof part === 'string' ? part : readable(read(data, part.path)),
  );
  if (parts.length === 1) return parts[0];
  return parts.includes(undefined) ? undefined : parts.join('');
}

/** What the first of several says; `undefined` when none says anything. */
function first<T, R>(of: readonly T[], say: (one: T) => R | undefined): R | undefined {
  for (const one of of) {
    const said = say(one);
    if (said !== undefined) return said;
  }
  return undefined;
}

function shownValue(
  value: ToolShownValue | undefined,
  data: CallData,
): ToolCallValue | undefined {
  return value === undefined
    ? undefined
    : first(shownChoices<ToolShownOneValue>(value), (one) => oneValue(one, data));
}

/** The amount in its unit; the digits a multiplication of doubles adds at the end are left out. */
function scaled(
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

/** The action of this call, when the description names it: a word of the description, not of the caller. */
export function shownActionOf(
  shown: ToolShown | undefined,
  input: object,
): string | undefined {
  if (shown?.action === undefined) return undefined;
  const name = fill(shown.action.of, { input });
  return name !== undefined && Object.hasOwn(shown.action.cases, name)
    ? String(name)
    : undefined;
}

/** The description of this call: what its action says of itself, over what all of them share. */
export function shownCall(
  shown: ToolShown | undefined,
  input: object,
): ToolShownView | undefined {
  if (shown?.action === undefined) return shown;
  const { action, ...shared } = shown;
  const name = shownActionOf(shown, input);
  return name === undefined ? shared : { ...shared, ...action.cases[name] };
}

function shownPlace(
  shown: ToolShownView | undefined,
  data: CallData,
): string | undefined {
  const place =
    shown?.place && first(shownChoices(shown.place), (text) => fill(text, data));
  return place === undefined ? undefined : cutWord(String(place));
}

function mediaTypeOf(type: ToolShownMediaType, data: CallData): string | undefined {
  const given = fill(typeof type === 'string' ? type : type.of, data);
  const named =
    typeof type === 'object' && given !== undefined && Object.hasOwn(type.words, given)
      ? type.words[given]
      : given;
  return isShownMediaType(named) ? named : undefined;
}

function listOf(
  shown: Extract<ToolShown['result'], { kind: 'list' }>,
  data: CallData,
): ToolCallResult | undefined {
  const [hole] = shownParts(shown.items);
  const found =
    hole === undefined || typeof hole === 'string' ? undefined : read(data, hole.path);
  if (!Array.isArray(found)) return undefined;
  const total = fill(shown.total, data);
  const items = found.slice(0, LIST_ROWS).flatMap((item: unknown) => {
    const row = { ...data, item };
    const title = shownValue(shown.item.title, row);
    if (title === undefined) return [];
    const note = shownValue(shown.item.note, row);
    const value = shownValue(shown.item.value, row);
    const brand = shownBrand(fill(shown.item.brand, row));
    return [
      {
        title,
        ...(note !== undefined && { note }),
        ...(value !== undefined && { value }),
        ...(brand !== undefined && { brand }),
      },
    ];
  });
  return {
    kind: 'list',
    total: typeof total === 'number' ? total : found.length,
    items,
  };
}

function shownResult(
  shown: ToolShown['result'],
  data: CallData,
): ToolCallResult | undefined {
  switch (shown?.kind) {
    case undefined:
      return undefined;
    case 'numbers': {
      const items = shown.items.flatMap(({ name, value }) => {
        const filled = shownValue(value, data);
        return filled === undefined ? [] : [{ name: shownWords(name), value: filled }];
      });
      return items.length === 0 ? undefined : { kind: 'numbers', items };
    }
    case 'list':
      return listOf(shown, data);
    case 'change': {
      const before = shownValue(shown.before, data);
      const after = shownValue(shown.after, data);
      return before === undefined || after === undefined
        ? undefined
        : { kind: 'change', before, after };
    }
    case 'link': {
      // An address that was cut leads nowhere, so it is whole or absent.
      const url = fill(shown.url, data);
      if (typeof url !== 'string') return undefined;
      return { kind: 'link', title: shownValue(shown.title, data) ?? cutWord(url), url };
    }
    case 'media': {
      const type = mediaTypeOf(shown.type, data);
      const path = fill(shown.path, data);
      const url = fill(shown.url, data);
      if (type === undefined) return undefined;
      if (typeof path === 'string') return { kind: 'media', type, path };
      return typeof url === 'string' ? { kind: 'media', type, url } : undefined;
    }
  }
}

/** What a person may see of one call. A part that says nothing is absent. */
export interface ToolCallView {
  name?: ToolShownWords;
  /** Whether it only reads; absent when nothing says it. */
  reads?: boolean;
  place?: string;
  main?: ToolCallValue;
  result?: ToolCallResult;
}

/** The main value, when it can be told: one that names the answer waits for it. */
function mainOf(
  shown: ToolShownView | undefined,
  input: object,
  answer?: { readonly output: unknown },
): ToolCallValue | undefined {
  const main = shown?.main;
  return main !== undefined && (answer !== undefined || isShownFromInput(main))
    ? shownValue(main, { input, output: answer?.output })
    : undefined;
}

/** What is known of a call before it answers. */
export function callView(
  shown: ToolShownView | undefined,
  reads: boolean | undefined,
  input: object,
): Pick<ToolCallView, 'name' | 'reads' | 'place' | 'main'> {
  const readsOnly = shown?.effect === undefined ? reads : shown.effect === 'read';
  const place = shownPlace(shown, { input });
  const main = mainOf(shown, input);
  return {
    ...(shown?.name !== undefined && { name: shownWords(shown.name) }),
    ...(readsOnly !== undefined && { reads: readsOnly }),
    ...(place !== undefined && { place }),
    ...(main !== undefined && { main }),
  };
}

/**
 * What is known at the end. The place is said again, because the answer may name it better. The
 * result needs an answer, and so does a main value that is not made of what was asked alone.
 */
export function answerView(
  shown: ToolShownView | undefined,
  input: object,
  answer: { readonly output: unknown } | undefined,
): Pick<ToolCallView, 'place' | 'main' | 'result'> {
  const data = { input, output: answer?.output };
  const place = shownPlace(shown, data);
  const main = mainOf(shown, input, answer);
  const result = answer && shownResult(shown?.result, data);
  return {
    ...(place !== undefined && { place }),
    ...(main !== undefined && { main }),
    ...(result !== undefined && { result }),
  };
}

/** The answer of a `tools/call`, however the log of a conversation keeps it. */
function answered(answer: unknown): { output: unknown } | undefined {
  if (answer === undefined || (isRecord(answer) && answer.isError === true))
    return undefined;
  const result =
    typeof answer === 'string'
      ? { content: [{ type: 'text', text: answer }] }
      : Array.isArray(answer)
        ? { content: answer }
        : answer;
  return { output: unwrapMcpResult(result) };
}

/**
 * What a person may see of one call of a tool, by the description its program gives
 * (`stitchkit/cli` `defineShownCommand`). The same words, values and limits as in the step of a
 * command. A description that is absent or cannot be used gives `undefined`; nothing here throws
 * because of what another program wrote.
 */
export function describeToolCall(
  tool: { readonly reads?: boolean | undefined; readonly shown?: unknown },
  call: {
    readonly input?: unknown;
    /**
     * The result of `tools/call`, its list of `content`, or its text. Leave it out while the call
     * runs and when it was refused.
     */
    readonly answer?: unknown;
  },
): ToolCallView | undefined {
  const declared = ToolShownSchema.safeParse(tool.shown).data;
  if (declared === undefined) return undefined;
  const input = isRecord(call.input) ? call.input : {};
  const shown = shownCall(declared, input);
  return {
    ...callView(shown, tool.reads, input),
    ...answerView(shown, input, answered(call.answer)),
  };
}
