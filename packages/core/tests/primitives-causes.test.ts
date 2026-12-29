import { expect, test } from 'bun:test';
import { causesOf, errnoOf, findCause } from '../src/entrypoints/primitives';

class Refused extends Error {}
const asRefused = (link: unknown) => (link instanceof Refused ? link : undefined);
const trap = () => {
  throw new Error('do not look at me');
};
const hostile = new Proxy({}, { get: trap, getPrototypeOf: trap, has: trap });

test('the chain goes from the outside in, and the first known link is found', () => {
  const inner = new Refused('inner');
  const middle = new Refused('middle', { cause: inner });
  const outer = new Error('outer', { cause: middle });
  expect(causesOf(outer)).toEqual([outer, middle, inner]);
  expect(findCause(outer, asRefused)).toBe(middle);
  expect(findCause(new Error('alone'), asRefused)).toBeUndefined();
  // An answer that is false or empty is an answer.
  expect(findCause(outer, () => false)).toBe(false);
});

test('a circle ends where it closes', () => {
  const first = new Error('first');
  const second = new Error('second', { cause: first });
  first.cause = second;
  expect(causesOf(first)).toEqual([first, second]);
  expect(findCause(first, asRefused)).toBeUndefined();
});

test('a chain is read as far as maxDepth and no further', () => {
  let error: Error = new Refused('deep');
  for (let link = 1; link < 17; link++) error = new Error(`${link}`, { cause: error });
  expect(causesOf(error)).toHaveLength(16);
  expect(findCause(error, asRefused)).toBeUndefined();
  expect(findCause(error, asRefused, { maxDepth: 17 })).toBeInstanceOf(Refused);
  for (const maxDepth of [0, -1, 1.5, Number.NaN]) {
    expect(() => causesOf(error, { maxDepth })).toThrow(RangeError);
  }
});

test('an object that throws when it is read ends the chain and is no match', () => {
  const error = new Error('outer', { cause: hostile });
  expect(causesOf(error)).toHaveLength(2);
  expect(findCause(error, asRefused)).toBeUndefined();
  expect(errnoOf(hostile)).toBeUndefined();
  // The links behind one that the match throws on are still read.
  const behind = new Refused('behind');
  const odd = new Error('odd', { cause: behind });
  const match = (link: unknown) => (link === odd ? trap() : asRefused(link));
  expect(findCause(odd, match)).toBe(behind);
});

test('what was thrown may be anything', () => {
  for (const nothing of [undefined, null]) expect(causesOf(nothing)).toEqual([]);
  expect(causesOf('text')).toEqual(['text']);
  expect(causesOf(new Error('outer', { cause: 'text' }))).toHaveLength(2);
  const many = new AggregateError([new Refused('one of many')]);
  expect(findCause(many, asRefused)).toBeUndefined();
  expect(errnoOf(new Error('without a code'))).toBeUndefined();
});
