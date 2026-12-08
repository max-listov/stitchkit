import type { CanonicalJsonRefusal } from './json-data';

const MESSAGES: Record<CanonicalJsonRefusal, string> = {
  cycle: 'Value contains a cycle',
  'negative-zero': 'Value contains -0, which JSON cannot carry',
  depth: 'Value is nested deeper than maxDepth',
  nodes: 'Value has more nodes than maxNodes',
  bytes: 'Value is longer than maxBytes in UTF-8',
  'not-json':
    'Expected bounded plain JSON: dense arrays, finite numbers, plain objects, no accessors',
};

/**
 * A `TypeError` whose `reason` tells an exceeded limit from a value that is not JSON.
 */
export class CanonicalJsonError extends TypeError {
  constructor(readonly reason: CanonicalJsonRefusal) {
    super(MESSAGES[reason]);
    this.name = 'CanonicalJsonError';
  }
}
