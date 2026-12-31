/**
 * What the description of an operation (`tool.shown`) makes of one call: values, words and a result.
 *
 * One reading for both ways an agent calls: a command writes it to the file of steps, and a reader of
 * a conversation asks {@link describeToolCall} about a call that went through MCP.
 */
import {
  isShownFromInput,
  shownChoices,
  shownParts,
  type ToolShownWords,
} from '../contract/shown-value';
import {
  isShownMediaType,
  shownBrand,
  type ToolShown,
  type ToolShownMediaType,
  ToolShownSchema,
  type ToolShownView,
} from '../contract/tool-shown';
import { isRecord } from '../internal/typed';
import { madeOf, type ToolCallMade } from './call-made';
import { unwrapMcpResult } from './connections/mcp-envelope';
import {
  type CallData,
  cutWord,
  fill,
  first,
  read,
  shownValue,
  shownWords,
  type ToolCallValue,
} from './shown-fill';

const LIST_ROWS = 8;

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
  /** What the program made, with what it was made of; one of them for each work it started. */
  made?: ToolCallMade[];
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
): Pick<ToolCallView, 'place' | 'main' | 'result' | 'made'> {
  const data = { input, output: answer?.output };
  const place = shownPlace(shown, data);
  const main = mainOf(shown, input, answer);
  const result = answer && shownResult(shown?.result, data);
  const made = answer && madeOf(shown?.made, data);
  return {
    ...(place !== undefined && { place }),
    ...(main !== undefined && { main }),
    ...(result !== undefined && { result }),
    ...(made !== undefined && { made }),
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
