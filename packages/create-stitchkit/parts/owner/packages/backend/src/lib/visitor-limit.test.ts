import { expect, test } from 'bun:test';
import { createVisitorLimit } from './visitor-limit';

function triesOf(
  address: string | undefined,
  limit: ReturnType<typeof createVisitorLimit>,
) {
  let allowed = 0;
  try {
    for (; allowed < 100; allowed += 1) limit.take(address);
  } catch {
    // The refusal is what the count is for.
  }
  return allowed;
}

test('one visitor is stopped and the next one is not', () => {
  const limit = createVisitorLimit({ windowSeconds: 900, each: 5, together: 30 });
  expect(triesOf('203.0.113.7', limit)).toBe(5);
  expect(triesOf('203.0.113.8', limit)).toBe(5);
  limit.close();
});

test('an address of this machine is nobody in particular', () => {
  const limit = createVisitorLimit({ windowSeconds: 900, each: 5, together: 30 });
  expect(triesOf('127.0.0.1', limit)).toBe(30);
  limit.close();
});
