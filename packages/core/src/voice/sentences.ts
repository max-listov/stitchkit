/*
 * A reply cut into finished sentences while it is still being written, so a voice can start
 * on the first one instead of waiting for the whole turn.
 *
 * A sentence ends at `. ! ? …` (and any closing quote or bracket after it) followed by
 * whitespace and a capital letter, a digit or an opening mark — or at a blank line between
 * paragraphs. So "3.5", "d. h. so" and "e.g. this" are not cut, and the end of the text is
 * not yet the end of a sentence until the turn is over. Nothing is cut inside a fenced code
 * block: code is not read aloud, and a boundary in the middle of one would split what the
 * caller strips.
 *
 * Optional early cutting (`clauseAfter` and `maxLength`) lets a live voice start on the first
 * clause or bound long unpunctuated spans while keeping decimal numbers, numbered addresses,
 * dot-terminated abbreviations, URLs and fenced code blocks intact. It fills the time until the
 * end of the sentence is there: a sentence that can be seen whole is said whole.
 */

import { assertPositiveSafeInteger } from '../internal/positive-integer';

const TERMINAL = /[.!?…]/;
const CLOSING = /["»”)]/;
const CLAUSE = /[,;:—–]/;
const OPENER = /^[\p{Lu}\p{N}"«“(—–-]/u;
const DIGIT = /^\p{N}/u;
const NEXT_WORD = /^\s+(\S)/u;
const WHITESPACE = /\s/u;
const HALF_CHARACTER = /[\uD800-\uDBFF]/;

/** Minimum phrase length (in characters) before `, ; : — –` ends a phrase early. */
export interface SentenceCutterClauseAfter {
  /** Minimum characters before ending the first phrase of a turn on a clause mark. */
  readonly first?: number;
  /** Minimum characters before ending later phrases of a turn on a clause mark. */
  readonly later?: number;
}

/** Optional early-cutting rules for {@link SentenceCutter}. Without options, only sentences and paragraph breaks split. */
export interface SentenceCutterOptions {
  /** End a phrase early at `, ; : — –` once it reaches this length, unless its sentence is there whole. */
  readonly clauseAfter?: SentenceCutterClauseAfter;
  /** Maximum phrase length without punctuation before cutting at the last whitespace (or hard if none). */
  readonly maxLength?: number;
}

export class SentenceCutter {
  private said = 0;
  private emitted = false;
  private readonly firstClauseAfter: number | undefined;
  private readonly laterClauseAfter: number | undefined;
  private readonly maxLength: number | undefined;

  constructor(options?: SentenceCutterOptions) {
    assertPositiveSafeInteger(
      'SentenceCutter.clauseAfter.first',
      options?.clauseAfter?.first,
      RangeError,
    );
    assertPositiveSafeInteger(
      'SentenceCutter.clauseAfter.later',
      options?.clauseAfter?.later,
      RangeError,
    );
    assertPositiveSafeInteger('SentenceCutter.maxLength', options?.maxLength, RangeError);
    this.firstClauseAfter = options?.clauseAfter?.first;
    this.laterClauseAfter = options?.clauseAfter?.later;
    this.maxLength = options?.maxLength;
  }

  /** The sentences finished since the previous call; with `final`, the rest of the turn too. */
  next(text: string, final: boolean): string[] {
    const sentences: string[] = [];
    let start = this.said;
    let trimmedStart = skipWhitespace(text, start);
    let fence = fenceFrom(text, start);
    /** Whether the sentence that begins at `start` is there whole; looked up at its first clause. */
    let isWhole: boolean | undefined;
    const isWaitingForClause = (): boolean => {
      isWhole ??= isWholeSentence(
        text,
        start,
        trimmedStart,
        this.maxLength ?? Number.POSITIVE_INFINITY,
        final,
      );
      return !isWhole;
    };
    for (let index = start; index < text.length; index += 1) {
      if (index >= fence.end) fence = fenceFrom(text, index);
      if (index >= fence.start && index < fence.end) continue;
      if (index < trimmedStart) continue;
      const clauseMin = this.emitted ? this.laterClauseAfter : this.firstClauseAfter;
      if (
        isBoundary(text, index, start) ||
        (clauseMin !== undefined &&
          index - trimmedStart + 1 >= clauseMin &&
          isClauseBoundary(text, index) &&
          isWaitingForClause())
      ) {
        const sentence = text.slice(start, index + 1).trim();
        if (sentence !== '') {
          sentences.push(sentence);
          this.emitted = true;
        }
        start = index + 1;
        trimmedStart = skipWhitespace(text, start);
        isWhole = undefined;
        continue;
      }
      if (
        this.maxLength !== undefined &&
        index - trimmedStart + 1 >= this.maxLength &&
        !hasFenceBetween(text, trimmedStart, index)
      ) {
        const ws = lastWhitespaceBetween(text, trimmedStart, index);
        const cutEnd = ws > trimmedStart ? ws : hardCutEnd(text, trimmedStart, index);
        const phrase = text.slice(trimmedStart, cutEnd).trim();
        if (phrase !== '') {
          sentences.push(phrase);
          this.emitted = true;
        }
        start = ws > trimmedStart ? ws + 1 : cutEnd;
        trimmedStart = skipWhitespace(text, start);
        isWhole = undefined;
        index = start - 1;
      }
    }
    this.said = start;
    if (final) {
      const rest = text.slice(start).trim();
      if (rest !== '') {
        sentences.push(rest);
        this.emitted = true;
      }
      this.said = text.length;
    }
    return sentences;
  }

  /** Start a new turn. */
  reset(): void {
    this.said = 0;
    this.emitted = false;
  }
}

function skipWhitespace(text: string, from: number): number {
  let at = from;
  while (at < text.length && WHITESPACE.test(text[at] ?? '')) at += 1;
  return at;
}

function lastWhitespaceBetween(text: string, from: number, to: number): number {
  for (let at = to; at > from; at -= 1) {
    if (WHITESPACE.test(text[at] ?? '')) return at;
  }
  return -1;
}

/** Where text without a space ends at the latest: past `index`, or before the character it halves. */
function hardCutEnd(text: string, from: number, index: number): number {
  return index > from && HALF_CHARACTER.test(text[index] ?? '') ? index : index + 1;
}

function hasFenceBetween(text: string, from: number, to: number): boolean {
  const open = text.indexOf('```', from);
  return open !== -1 && open <= to;
}

function isClauseBoundary(text: string, index: number): boolean {
  const char = text[index] ?? '';
  if (!CLAUSE.test(char)) return false;
  if (char === ',' && text[index - 1] === '.') return false;
  if (!WHITESPACE.test(text[index + 1] ?? '')) return false;
  const next = text.slice(index + 1, index + 64).match(NEXT_WORD);
  return next !== null && !DIGIT.test(next[1] ?? '');
}

/**
 * The sentence that begins at `start` ends in the text already and fits `maxLength`. A mark at the
 * very end may still be a decimal point; it is no reason to cut at a comma one word earlier.
 */
function isWholeSentence(
  text: string,
  start: number,
  from: number,
  maxLength: number,
  final: boolean,
): boolean {
  const limit = Math.min(text.length, from + maxLength);
  let fence = fenceFrom(text, start);
  for (let index = from; index < limit; index += 1) {
    if (index >= fence.end) fence = fenceFrom(text, index);
    if (index >= fence.start) index = fence.end - 1;
    else if (isBoundary(text, index, start)) return true;
  }
  const end = text.trimEnd().length;
  if (end - from >= maxLength) return false;
  return final || endsSentence(text, end - 1, start);
}

function isBoundary(text: string, index: number, start: number): boolean {
  const char = text[index] ?? '';
  if (char === '\n' && text[index + 1] === '\n') return true;
  if (!TERMINAL.test(char) && !CLOSING.test(char)) return false;
  const following = text[index + 1] ?? '';
  if (TERMINAL.test(following) || CLOSING.test(following)) return false;
  if (!endsSentence(text, index, start)) return false;
  const next = text.slice(index + 1, index + 64).match(NEXT_WORD);
  return next !== null && OPENER.test(next[1] ?? '');
}

/** A mark that ends a sentence stands at `index`, or before the closing signs that end there. */
function endsSentence(text: string, index: number, start: number): boolean {
  let at = index;
  while (at > start && CLOSING.test(text[at] ?? '')) at -= 1;
  return TERMINAL.test(text[at] ?? '');
}

/** The nearest fenced block at or after `from` as `[start, end)`; an unclosed one runs to the end. */
function fenceFrom(text: string, from: number): { start: number; end: number } {
  const open = text.indexOf('```', from);
  if (open === -1) return { start: text.length, end: text.length };
  const close = text.indexOf('```', open + 3);
  return { start: open, end: close === -1 ? text.length : close + 3 };
}
