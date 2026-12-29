import { describe, expect, test } from 'bun:test';
import { createRemoteCreditWindow } from '../src/entrypoints/application';

describe('credit that only the reader gives', () => {
  test('starts empty, holds no more than its capacity and does not refill by itself', () => {
    const window = createRemoteCreditWindow({ capacity: 10 });
    expect(window.spend(1)).toEqual({
      outcome: 'refused',
      reason: 'insufficient-credit',
    });
    expect(window.grant(10)).toEqual({ outcome: 'granted' });
    expect(window.spend(6)).toEqual({ outcome: 'spent' });
    expect(window.available).toBe(4);
    // A grant past the ceiling is refused whole.
    expect(window.grant(7)).toEqual({ outcome: 'refused', reason: 'exceeds-window' });
    expect(window.available).toBe(4);
    expect(window.grant(6)).toEqual({ outcome: 'granted' });
    expect(window.available).toBe(10);
    expect(window.spend(11)).toEqual({
      outcome: 'refused',
      reason: 'larger-than-window',
    });
  });

  test('a grant wakes the senders in the order they asked', async () => {
    const window = createRemoteCreditWindow({ capacity: 10 });
    const order: string[] = [];
    window.grant(3);
    const large = window.spend(8, {}).then(() => order.push('large'));
    // Fits into the 3 that are there, and still comes second: chunks keep their order.
    const small = window.spend(2, {}).then(() => order.push('small'));
    await Bun.sleep(1);
    expect(order).toEqual([]);
    window.grant(7);
    await Promise.all([large, small]);
    expect(order).toEqual(['large', 'small']);
    expect(window.available).toBe(0);
  });

  test('a wait ends with its budget, its signal or the window', async () => {
    const window = createRemoteCreditWindow({ capacity: 10 });
    const controller = new AbortController();
    const late = window.spend(5, { timeoutMs: 5 });
    const aborted = window.spend(5, { signal: controller.signal });
    const closed = window.spend(5, {});
    controller.abort();
    expect(await late).toEqual({ outcome: 'refused', reason: 'timed-out' });
    expect(await aborted).toEqual({ outcome: 'refused', reason: 'aborted' });
    window.close();
    expect(await closed).toEqual({ outcome: 'refused', reason: 'closed' });
    expect(window.grant(1)).toEqual({ outcome: 'refused', reason: 'closed' });
    expect(window.spend(1)).toEqual({ outcome: 'refused', reason: 'closed' });
  });

  test('refuses a number that is no amount of credit', () => {
    expect(() => createRemoteCreditWindow({ capacity: 0 })).toThrow(RangeError);
    const window = createRemoteCreditWindow({ capacity: 10 });
    for (const units of [0, -1, 1.5, Number.NaN]) {
      expect(() => window.grant(units)).toThrow(RangeError);
      expect(() => window.spend(units)).toThrow(RangeError);
      expect(() => window.spend(units, {})).toThrow(RangeError);
    }
  });
});
