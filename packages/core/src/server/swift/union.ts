/** How a decoder tells the variants of a union apart, worked out from the shapes alone. */
import type {
  JsonType,
  Literal,
  SwiftField,
  SwiftShape,
  SwiftVariant,
  VariantTest,
} from './schema';

function jsonType(shape: SwiftShape, location: string): JsonType {
  switch (shape.kind) {
    case 'object':
    case 'map':
      return 'object';
    case 'array':
      return 'array';
    case 'enum':
      return 'string';
    case 'scalar':
    case 'literal':
      if (shape.type === 'String') return 'string';
      return shape.type === 'Bool' ? 'boolean' : 'number';
    default:
      throw new TypeError(
        `${location}: a union variant of any type cannot be told apart`,
      );
  }
}

function tagValues(field: SwiftField | undefined): readonly Literal[] | undefined {
  if (field?.shape.kind === 'literal') return [field.shape.value];
  return field?.shape.kind === 'enum' ? field.shape.values : undefined;
}

type ObjectShape = Extract<SwiftShape, { kind: 'object' }>;

const fieldOf = (shape: ObjectShape, key: string) =>
  shape.fields.find((field) => field.key === key);

/** The key whose literals never coincide in the two objects. */
function separatingTag(left: ObjectShape, right: ObjectShape, order: readonly string[]) {
  return order.find((key) => {
    const [a, b] = [fieldOf(left, key), fieldOf(right, key)];
    const [mine, other] = [tagValues(a), tagValues(b)];
    return (
      (a?.required || b?.required) &&
      mine &&
      other &&
      !mine.some((value) => other.includes(value))
    );
  });
}

const missingFrom = (shape: ObjectShape, other: ObjectShape) =>
  shape.fields.find((field) => field.required && !fieldOf(other, field.key))?.key;

/** The key that one of the two always has and the other never: an object beside a map with keys of a pattern. */
function keyOutsideMap(object: SwiftShape, map: SwiftShape): string | undefined {
  if (object.kind !== 'object' || map.kind !== 'map' || map.keys === undefined)
    return undefined;
  const keys = new RegExp(map.keys);
  return object.fields.find((field) => field.required && !keys.test(field.key))?.key;
}

function words(test: VariantTest): string {
  switch (test.kind) {
    case 'type':
      return test.type;
    case 'value':
      return String(test.value);
    case 'field':
      return test.present ? test.key : '';
    case 'tag':
      return test.values
        .map((value) => {
          if (typeof value === 'string') return value || 'empty';
          if (typeof value === 'number') return `${test.key} ${value}`;
          return value ? test.key : `not ${test.key}`;
        })
        .join(' or ');
  }
}

/**
 * Mark the booleans that decide the variant: their value is written, never
 * asked for. Other literals are written wherever they stand.
 */
function withTags(shape: SwiftShape, tags: ReadonlySet<string>): SwiftShape {
  if (shape.kind !== 'object') return shape;
  return {
    ...shape,
    fields: shape.fields.map((field) =>
      field.required &&
      field.shape.kind === 'literal' &&
      field.shape.type === 'Bool' &&
      tags.has(field.key)
        ? { ...field, shape: { ...field.shape, tag: true as const } }
        : field,
    ),
  };
}

export function separateVariants(
  shapes: readonly SwiftShape[],
  location: string,
): SwiftVariant[] {
  const types = shapes.map((shape, index) => jsonType(shape, `${location}|${index}`));
  // The key most variants tag themselves with comes first: `kind` before a second-level `status`.
  const uses = new Map<string, number>();
  for (const shape of shapes) {
    if (shape.kind !== 'object') continue;
    for (const field of shape.fields)
      if (tagValues(field)) uses.set(field.key, (uses.get(field.key) ?? 0) + 1);
  }
  const order = [...uses].sort(([, a], [, b]) => b - a).map(([key]) => key);
  const mixed = new Set(types).size > 1;
  const tests = shapes.map((shape, index) => {
    const found = new Map<string, VariantTest>();
    const add = (test: VariantTest) => {
      const of = test.kind === 'type' ? test.type : test.kind === 'value' ? '' : test.key;
      found.set(`${test.kind}:${of}`, test);
    };
    const type = types[index];
    // A literal is its own test: another value of its type is no variant of the contract.
    if (shape.kind === 'literal') add({ kind: 'value', value: shape.value });
    else if (mixed && type) add({ kind: 'type', type });
    shapes.forEach((other, at) => {
      if (at === index || types[at] !== type) return;
      if (shape.kind === 'literal' && other.kind === 'literal') return;
      const own = keyOutsideMap(shape, other);
      const foreign = keyOutsideMap(other, shape);
      if (own !== undefined || foreign !== undefined) {
        if (own !== undefined) add({ kind: 'field', key: own, present: true });
        if (foreign !== undefined) add({ kind: 'field', key: foreign, present: false });
        return;
      }
      if (shape.kind !== 'object' || other.kind !== 'object')
        throw new TypeError(
          `${location}: variants ${index} and ${at} cannot be told apart in JSON`,
        );
      const tag = separatingTag(shape, other, order);
      const field = tag === undefined ? undefined : fieldOf(shape, tag);
      const values = tagValues(field);
      if (tag !== undefined && field && values) {
        add({ kind: 'tag', key: tag, values, absent: !field.required });
        return;
      }
      const mine = missingFrom(shape, other);
      const theirs = missingFrom(other, shape);
      // Both, when both exist: a value with the marks of two variants is neither, and is kept whole.
      if (mine !== undefined) add({ kind: 'field', key: mine, present: true });
      if (theirs !== undefined) add({ kind: 'field', key: theirs, present: false });
      if (mine === undefined && theirs === undefined)
        throw new TypeError(
          `${location}: variants ${index} and ${at} cannot be told apart in JSON`,
        );
    });
    const rank = (test: VariantTest) =>
      test.kind === 'tag' ? order.indexOf(test.key) : -1;
    return [...found.values()].sort((a, b) => rank(a) - rank(b));
  });
  const tags = new Set(
    tests.flat().flatMap((test) => (test.kind === 'tag' ? [test.key] : [])),
  );
  const labels = new Set<string>();
  return shapes.map((shape, index) => {
    const own = tests[index] ?? [];
    const spoken = own.filter((test) => test.kind !== 'type' || own.length === 1);
    const said = spoken.map(words).filter(Boolean).join(' ') || types[index] || 'object';
    const label = labels.has(said) ? `${said} ${index}` : said;
    labels.add(label);
    return { shape: withTags(shape, tags), tests: own, label };
  });
}
