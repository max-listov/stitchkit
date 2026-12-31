/**
 * Why a command did not do what it was asked, in one line for a person.
 *
 * The line goes into a file that another program reads, so an argument stands in it only when the
 * description of the operation shows that argument. An error text that quotes any other one is left
 * out as a whole: the code says what is known, and a text with a gap in it would say something else.
 */
import type { ToolShownWords } from '../../contract/shown-value';
import { safeJsonParse } from '../../internal/safe-json';
import { isRecord } from '../../internal/typed';
import { shownWords } from '../shown-fill';

/** The texts of an argument, however deep; one that is JSON is looked into as well. */
function textsOf(value: unknown): string[] {
  if (typeof value === 'number' || typeof value === 'bigint') return [String(value)];
  if (value instanceof Date) return [value.toISOString()];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (isRecord(value)) return Object.values(value).flatMap(textsOf);
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (text === '') return [];
  if (!/^[[{]/.test(text)) return [text];
  try {
    return [text, ...textsOf(safeJsonParse(text))];
  } catch {
    return [text];
  }
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Whether a text has this value in it as a word of its own: `1` is not in `10`. */
function quotes(text: string, value: string): boolean {
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
    const before = text.slice(0, at).at(-1) ?? '';
    const after = text.charAt(at + value.length);
    if (!LETTER_OR_DIGIT.test(before) && !LETTER_OR_DIGIT.test(after)) return true;
  }
  return false;
}

/** The ways an error writes a value: as it is, inside JSON and inside an address. */
function spellings(value: string): string[] {
  return [
    ...new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]),
  ];
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * The reason as the step has it, or `undefined` when it cannot be told.
 *
 * `open` is what is no secret of the call: what the line already says of it by its description, and the
 * action the description has a case for.
 */
export function stepReason(
  reason: ToolShownWords | undefined,
  inputs: readonly object[],
  open: readonly unknown[],
): ToolShownWords | undefined {
  if (reason === undefined) return undefined;
  try {
    const words = typeof reason === 'string' ? { '': reason } : reason;
    const lines = Object.entries(words).map(([language, text]) => [
      language,
      oneLine(text),
    ]);
    const texts = lines.map(([, text]) => (text ?? '').toLowerCase());
    if (texts.length === 0 || texts.includes('')) return undefined;
    const seen = JSON.stringify(open).toLowerCase();
    const hidden = textsOf(inputs)
      .flatMap(spellings)
      .map((value) => value.toLowerCase())
      .filter((value) => !quotes(seen, value));
    if (hidden.some((value) => texts.some((text) => quotes(text, value))))
      return undefined;
    return shownWords(
      typeof reason === 'string' ? oneLine(reason) : Object.fromEntries(lines),
    );
  } catch {
    // An argument that would not be read: nobody can say the text is free of it.
    return undefined;
  }
}
