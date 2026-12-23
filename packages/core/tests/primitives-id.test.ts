/**
 * `createId` against the checks that already hold cuid2 ids: Zod's `z.cuid2()` and the patterns
 * consuming projects validate ids with, a 24-character column or length budget, and a first
 * character that is a letter. A UUID fails the same checks, which is what keeps the test honest.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createId } from '../src/entrypoints/primitives';

const COUNT = 10_000;
const CUID2 = z.cuid2();
/** An id check written as `/^[a-z0-9]+$/` (a user id), and the URL attribution pattern of a site SDK. */
const PROJECT_PATTERNS = [/^[a-z0-9]+$/, /^[a-z0-9]{10,40}$/];

/** Every check an id must pass, by name; an empty list is an id that passes them all. */
function failedChecks(id: string): string[] {
  const failed: string[] = [];
  if (!CUID2.safeParse(id).success) failed.push('z.cuid2()');
  for (const pattern of PROJECT_PATTERNS)
    if (!pattern.test(id)) failed.push(String(pattern));
  if (id.length !== 24) failed.push('length 24');
  if (!/^[a-z]/.test(id)) failed.push('a letter first');
  return failed;
}

const realCrypto = globalThis.crypto;

afterEach(() => {
  Object.defineProperty(globalThis, 'crypto', {
    value: realCrypto,
    configurable: true,
    writable: true,
  });
});

describe('createId', () => {
  test(`${COUNT} ids pass every check and none repeats`, () => {
    const ids = Array.from({ length: COUNT }, () => createId());
    const failures = ids.filter((id) => failedChecks(id).length > 0);
    expect(failures).toEqual([]);
    expect(new Set(ids).size).toBe(COUNT);
  });

  test('a UUID fails the same checks, so they can tell', () => {
    // A fixed one: a random UUID starts with a letter six times in sixteen.
    expect(failedChecks('018f3a9e-7c4d-4b2a-9f10-2c3d4e5f6a7b')).toEqual([
      'z.cuid2()',
      '/^[a-z0-9]+$/',
      '/^[a-z0-9]{10,40}$/',
      'length 24',
      'a letter first',
    ]);
  });

  test('every character position is spread over its whole alphabet', () => {
    const ids = Array.from({ length: COUNT }, () => createId());
    const first = new Set(ids.map((id) => id[0]));
    const rest = new Set(ids.flatMap((id) => [...id.slice(1)]));
    expect(first.size).toBe(26);
    expect(rest.size).toBe(36);
    // 10 000 × 23 characters over 36: each is expected ≈ 6 389 times; ±10 % is far outside chance.
    const counts = new Map<string, number>();
    for (const char of ids.flatMap((id) => [...id.slice(1)])) {
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }
    const expected = (COUNT * 23) / 36;
    for (const count of counts.values()) {
      expect(Math.abs(count - expected) / expected).toBeLessThan(0.1);
    }
  });

  test('draws again rather than folding a byte above the last whole alphabet', () => {
    // The first draw is all 255s — above 234 for the letter and 252 for the rest — so every byte
    // of it is refused; the second draw is all 0s.
    let draws = 0;
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues(bytes: Uint8Array): Uint8Array {
          draws += 1;
          bytes.fill(draws === 1 ? 255 : 0);
          return bytes;
        },
      },
      configurable: true,
      writable: true,
    });
    expect(createId()).toBe(`a${'0'.repeat(23)}`);
    expect(draws).toBe(2);
  });

  test('a runtime without crypto.getRandomValues is refused by name', () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    expect(() => createId()).toThrow(/createId requires crypto\.getRandomValues/);
  });
});
