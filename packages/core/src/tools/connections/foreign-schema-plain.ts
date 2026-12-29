/**
 * Whether Zod's reader takes a document for certain.
 *
 * A tool whose schema cannot be read is named and left out when a connection is mounted, so a schema
 * is built later only when it is known that nothing in it is refused. This is a list of what is known
 * to be read, and not of what is refused: a keyword or a form that is not here is built at once, and
 * a new one in Zod's reader costs time and never a tool.
 */
import { isRecord } from '../../internal/typed';

type Holds = (value: unknown, node: (value: unknown) => boolean) => boolean;

const isNumber: Holds = (value) => typeof value === 'number' && Number.isFinite(value);
const isBoolean: Holds = (value) => typeof value === 'boolean';
const isText: Holds = (value) => typeof value === 'string';
const isAnything: Holds = () => true;
const isPlainValue = (value: unknown): boolean =>
  value === null || ['string', 'number', 'boolean'].includes(typeof value);
const isNodes: Holds = (value, node) =>
  Array.isArray(value) && value.length > 0 && value.every(node);
const isNamedNodes: Holds = (value, node) =>
  isRecord(value) &&
  !Object.hasOwn(value, '__proto__') &&
  Object.values(value).every(node);
const isNode: Holds = (value, node) => node(value);

const TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'null',
  'object',
  'array',
]);
const isType = (value: unknown): boolean => typeof value === 'string' && TYPES.has(value);

function isExpression(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    return new RegExp(value) instanceof RegExp;
  } catch {
    return false;
  }
}

const KEYWORDS = new Map<string, Holds>([
  [
    'type',
    (value) =>
      isType(value) || (Array.isArray(value) && value.length > 0 && value.every(isType)),
  ],
  [
    'enum',
    (value) => Array.isArray(value) && value.length > 0 && value.every(isPlainValue),
  ],
  ['const', isPlainValue],
  ['properties', isNamedNodes],
  [
    'required',
    (value) => Array.isArray(value) && value.every((name) => typeof name === 'string'),
  ],
  ['additionalProperties', isNode],
  ['propertyNames', isNode],
  ['items', isNode],
  ['anyOf', isNodes],
  ['oneOf', isNodes],
  ['allOf', isNodes],
  ['minItems', isNumber],
  ['maxItems', isNumber],
  ['uniqueItems', isBoolean],
  ['minLength', isNumber],
  ['maxLength', isNumber],
  ['minimum', isNumber],
  ['maximum', isNumber],
  ['exclusiveMinimum', isNumber],
  ['exclusiveMaximum', isNumber],
  ['multipleOf', (value, node) => isNumber(value, node) && value !== 0],
  ['pattern', isExpression],
  ['format', isText],
  ['title', isText],
  ['description', isText],
  ['default', isAnything],
  ['examples', isAnything],
  ['deprecated', isBoolean],
]);

/** Only what an object itself says: a union or a reference at the root is joined into it by other rules. */
const ROOT_KEYWORDS = new Set([
  ...['$schema', '$defs', 'definitions', 'type', 'properties', 'required'],
  ...['additionalProperties', 'title', 'description'],
]);

/** `definitions` is where the references of this document lead: `$defs` or `definitions`. */
export function isPlainObjectDocument(
  root: Record<string, unknown>,
  definitions: '$defs' | 'definitions',
): boolean {
  if (root.type !== 'object') return false;
  if (!Object.keys(root).every((keyword) => ROOT_KEYWORDS.has(keyword))) return false;
  const named = root[definitions];
  const lead = `#/${definitions}/`;
  const isReference = (value: unknown): boolean =>
    typeof value === 'string' &&
    value.startsWith(lead) &&
    /^[\w.-]+$/.test(value.slice(lead.length)) &&
    isRecord(named) &&
    isRecord(named[value.slice(lead.length)]);
  const isPlain = (node: unknown): boolean =>
    typeof node === 'boolean' ||
    (isRecord(node) &&
      Object.entries(node).every(([keyword, value]) =>
        keyword === '$ref'
          ? isReference(value)
          : (KEYWORDS.get(keyword)?.(value, isPlain) ?? false),
      ));
  const { $schema: _dialect, $defs, definitions: older, ...object } = root;
  return (
    [$defs, older].every(
      (nodes) => nodes === undefined || isNamedNodes(nodes, isPlain),
    ) && isPlain(object)
  );
}
