import { describe, expect, test } from 'bun:test';
import {
  splitTelegramText,
  TELEGRAM_CAPTION_LIMIT,
  TELEGRAM_TEXT_LIMIT,
} from '../src/entrypoints/telegram/html';

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('splitTelegramText', () => {
  test('uses TELEGRAM_TEXT_LIMIT by default and honors exact boundary lengths', () => {
    const exact = 'a'.repeat(TELEGRAM_TEXT_LIMIT);
    expect(splitTelegramText(exact)).toEqual([exact]);

    const overByOne = `${'a'.repeat(TELEGRAM_TEXT_LIMIT)}b`;
    const parts = splitTelegramText(overByOne);
    expect(parts).toEqual(['a'.repeat(TELEGRAM_TEXT_LIMIT), 'b']);

    const captionExact = 'c'.repeat(TELEGRAM_CAPTION_LIMIT);
    expect(splitTelegramText(captionExact, { limit: TELEGRAM_CAPTION_LIMIT })).toEqual([
      captionExact,
    ]);
  });

  test('prefers newline breaks, then spaces, and hard-splits long words cleanly', () => {
    expect(splitTelegramText('line one\nline two\nline three', { limit: 18 })).toEqual([
      'line one\nline two',
      'line three',
    ]);

    expect(splitTelegramText('alpha beta gamma delta', { limit: 12 })).toEqual([
      'alpha beta',
      'gamma delta',
    ]);

    expect(splitTelegramText('abcdefghij', { limit: 4 })).toEqual(['abcd', 'efgh', 'ij']);
  });

  test('never splits UTF-16 surrogate pairs across chunk boundaries', () => {
    // Each 😀 is 2 UTF-16 code units; with limit 5, at most 2 emojis (4 units) fit in chunk 1.
    const emojiRun = '😀😀😀😀😀';
    const chunks = splitTelegramText(emojiRun, { limit: 5 });
    expect(chunks).toEqual(['😀😀', '😀😀', '😀']);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(5);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }

    // Odd ASCII prefix + emoji right on the cut boundary.
    const mixed = 'a😀b😀c';
    const mixedChunks = splitTelegramText(mixed, { limit: 2 });
    expect(mixedChunks).toEqual(['a', '😀', 'b', '😀', 'c']);
    for (const chunk of mixedChunks) {
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
  });

  test('produces zero empty chunks for blank input and repeated separators', () => {
    expect(splitTelegramText('')).toEqual([]);
    expect(splitTelegramText('   \n\n\t  ')).toEqual([]);
    const parts = splitTelegramText('hello\n\n\n   \nworld', { limit: 6 });
    expect(parts).toEqual(['hello', 'world']);
    for (const part of parts) {
      expect(part.trim().length).toBeGreaterThan(0);
    }
  });

  test('refuses invalid limits and a limit too small for a surrogate pair', () => {
    expect(() => splitTelegramText('hello', { limit: 0 })).toThrow(RangeError);
    expect(() => splitTelegramText('hello', { limit: -5 })).toThrow(RangeError);
    expect(() => splitTelegramText('hello', { limit: 2.5 })).toThrow(RangeError);
    expect(() => splitTelegramText('😀', { limit: 1 })).toThrow(RangeError);
  });
});
