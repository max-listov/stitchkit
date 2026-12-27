/**
 * Plain-text splitting for Telegram messages and captions.
 *
 * Cuts text to at most `limit` UTF-16 code units (default `TELEGRAM_TEXT_LIMIT` = 4096),
 * preferring newline boundaries, then whitespace, then a hard cut that never splits a
 * UTF-16 surrogate pair. Blank input and separator-only slices produce zero empty chunks.
 */

import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { TELEGRAM_TEXT_LIMIT } from './nodes';

/** Options for {@link splitTelegramText}. */
export interface TelegramPlainTextSplitOptions {
  /**
   * Maximum UTF-16 code units per chunk. Default `TELEGRAM_TEXT_LIMIT` (4096);
   * pass `TELEGRAM_CAPTION_LIMIT` (1024) for media captions.
   */
  readonly limit?: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

interface PlainCut {
  readonly end: number;
  readonly next: number;
}

function findPlainCut(text: string, from: number, limit: number): PlainCut {
  const maxEnd = from + limit;

  // 1. Prefer a newline boundary inside (from, maxEnd].
  for (let index = maxEnd; index > from; index -= 1) {
    if (text[index] === '\n') {
      let end = index;
      while (end > from && text[end - 1] === '\n') end -= 1;
      let next = index + 1;
      while (next < text.length && text[next] === '\n') next += 1;
      return { end, next };
    }
  }

  // 2. Fall back to a whitespace boundary inside (from, maxEnd].
  for (let index = maxEnd; index > from; index -= 1) {
    if (/\s/.test(text[index] ?? '')) {
      let end = index;
      while (end > from && /\s/.test(text[end - 1] ?? '')) end -= 1;
      let next = index + 1;
      while (next < text.length && text[next] === ' ') next += 1;
      return { end, next };
    }
  }

  // 3. Hard cut without splitting a UTF-16 surrogate pair.
  let end = maxEnd;
  if (
    end > from &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  if (end <= from) {
    throw new RangeError(
      `[stitchkit] telegram text: limit ${limit} cannot hold a UTF-16 surrogate pair`,
    );
  }
  return { end, next: end };
}

/**
 * Split plain text into Telegram-sized chunks within `limit` UTF-16 code units,
 * preferring newline then space breaks, preserving UTF-16 surrogate pairs, and
 * emitting zero empty chunks.
 */
export function splitTelegramText(
  text: string,
  options: TelegramPlainTextSplitOptions = {},
): string[] {
  const limit = options.limit ?? TELEGRAM_TEXT_LIMIT;
  assertPositiveSafeInteger('limit', limit, RangeError);

  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized.trim() === '') return [];
  if (normalized.length <= limit) return [normalized];

  const chunks: string[] = [];
  let from = 0;
  while (from < normalized.length) {
    if (normalized.length - from <= limit) {
      const tail = normalized.slice(from);
      if (tail.trim() !== '') chunks.push(tail);
      break;
    }
    const cut = findPlainCut(normalized, from, limit);
    const piece = normalized.slice(from, cut.end);
    if (piece.trim() !== '') chunks.push(piece);
    from = cut.next;
  }
  return chunks;
}
