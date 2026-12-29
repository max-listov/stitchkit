import { assertPositiveSafeInteger } from './positive-integer';

/** How far a chain of causes is read. */
export interface CausesOptions {
  /** The most links to read, the thrown value included. Default 16. */
  readonly maxDepth?: number;
}

const MAX_DEPTH = 16;

/**
 * A thrown value and what caused it, from the outside in: the value, its `cause`, the cause of that.
 * Takes any value and never throws on one: a circle ends where it closes, and a link that cannot be read
 * is the last. A cause may be anything, so a link is `unknown`. `AggregateError.errors` are no causes.
 */
export function causesOf(
  error: unknown,
  { maxDepth = MAX_DEPTH }: CausesOptions = {},
): readonly unknown[] {
  assertPositiveSafeInteger('maxDepth', maxDepth, RangeError);
  const links = new Set<unknown>();
  let link = error;
  while (
    links.size < maxDepth &&
    link !== undefined &&
    link !== null &&
    !links.has(link)
  ) {
    links.add(link);
    if (typeof link !== 'object') break;
    try {
      link = Reflect.get(link, 'cause');
    } catch {
      break;
    }
  }
  return [...links];
}

/**
 * What `match` answers for the outermost link of {@link causesOf} it knows, `undefined` for none. A link
 * that `match` throws on is not known: even `instanceof` can throw on a foreign object.
 */
export function findCause<T>(
  error: unknown,
  match: (link: unknown) => T | undefined,
  options?: CausesOptions,
): T | undefined {
  for (const link of causesOf(error, options)) {
    try {
      const found = match(link);
      if (found !== undefined) return found;
    } catch {
      // The next one may be known.
    }
  }
  return undefined;
}
