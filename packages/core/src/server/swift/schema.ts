/**
 * JSON Schema → the shape a Swift type is made from.
 *
 * A shape keeps what changes a Swift declaration — kinds, fields, optionality,
 * literals, tags — and drops what only the service checks (patterns, lengths,
 * ranges). Two schemas with one shape are therefore one Swift type.
 */
import type { z } from 'zod';
import { definitionName, dereferenced } from '../../internal/json-schema-ref';
import { isRecord } from '../../internal/typed';
import { toJsonSchema } from '../../json-schema/json-schema';
import { shapeKey } from './shape-key';
import { separateVariants } from './union';

type Schema = Record<string, unknown>;
export type Literal = string | number | boolean;
export type SwiftScalar = 'String' | 'Int64' | 'Double' | 'Bool';
export type JsonType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export type VariantTest =
  /** The field holds one of the values; `absent` admits a value without the field. */
  | {
      readonly kind: 'tag';
      readonly key: string;
      readonly values: readonly Literal[];
      readonly absent: boolean;
    }
  | { readonly kind: 'field'; readonly key: string; readonly present: boolean }
  /** The value itself is the literal. */
  | { readonly kind: 'value'; readonly value: Literal }
  | { readonly kind: 'type'; readonly type: JsonType };

export interface SwiftField {
  readonly key: string;
  readonly shape: SwiftShape;
  readonly required: boolean;
  readonly description?: string;
}

export interface SwiftVariant {
  readonly shape: SwiftShape;
  /** Every test has to hold for a value to be this variant. */
  readonly tests: readonly VariantTest[];
  /** What the case is called, as words. */
  readonly label: string;
}

/** A shape that becomes a declaration of its own; `id` is a name the schema itself carries. */
export type DeclaredShape = {
  readonly id?: string;
  readonly description?: string;
} & (
  | { readonly kind: 'enum'; readonly values: readonly string[] }
  | { readonly kind: 'object'; readonly fields: readonly SwiftField[] }
  | { readonly kind: 'union'; readonly variants: readonly SwiftVariant[] }
);

export type SwiftShape =
  | DeclaredShape
  | { readonly kind: 'scalar'; readonly type: SwiftScalar }
  /** One value; `tag` marks a boolean that tells the variants of a union apart. */
  | {
      readonly kind: 'literal';
      readonly type: SwiftScalar;
      readonly value: Literal;
      readonly tag?: true;
    }
  | { readonly kind: 'null' }
  | { readonly kind: 'json' }
  | { readonly kind: 'array'; readonly item: SwiftShape }
  /** `keys` is the pattern every key matches, where the contract has one. */
  | { readonly kind: 'map'; readonly value: SwiftShape; readonly keys?: string }
  | { readonly kind: 'nullable'; readonly inner: SwiftShape };

const ANNOTATIONS = new Set([
  '$schema',
  '$id',
  'id',
  '$defs',
  'title',
  'description',
  'default',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
]);
/** Keywords that narrow a value without changing which Swift type holds it. */
const CONSTRAINTS = new Set([
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'propertyNames',
  'contentEncoding',
  'contentMediaType',
]);

function scalarOf(value: Literal): SwiftScalar {
  if (typeof value === 'string') return 'String';
  if (typeof value === 'boolean') return 'Bool';
  return Number.isSafeInteger(value) ? 'Int64' : 'Double';
}

function isLiteral(value: unknown): value is Literal {
  return ['string', 'number', 'boolean'].includes(typeof value);
}

export function nullable(shape: SwiftShape): SwiftShape {
  return shape.kind === 'nullable' ? shape : { kind: 'nullable', inner: shape };
}

/** The shape of a set of literals: one is a literal, strings an enum, others their scalar. */
function literals(values: readonly unknown[], location: string): SwiftShape {
  const present = [...new Set(values.filter((value) => value !== null))];
  if (values.length && !present.length) return { kind: 'null' };
  if (!present.length || !present.every(isLiteral))
    throw new TypeError(`${location}: unsupported enum values`);
  const strings = present.filter((value) => typeof value === 'string');
  const [first] = present;
  let shape: SwiftShape;
  if (present.length === 1 && first !== undefined) {
    shape = { kind: 'literal', type: scalarOf(first), value: first };
  } else if (strings.length === present.length) {
    shape = { kind: 'enum', values: strings };
  } else {
    const types = new Set(present.map(scalarOf));
    if (types.size === 2 && types.has('Int64') && types.has('Double'))
      types.delete('Int64');
    const [type] = types;
    if (types.size !== 1 || !type)
      throw new TypeError(`${location}: enum mixes value types`);
    shape = { kind: 'scalar', type };
  }
  return present.length < new Set(values).size ? nullable(shape) : shape;
}

const JSON_VALUE_TYPES = ['array', 'boolean', 'null', 'number', 'object', 'string'];

/**
 * Whether a definition is any JSON value: `z.json()`, or the same written by hand with `z.lazy`.
 * It is the one recursive schema with a Swift type ready for it.
 */
function isJsonValue(definition: unknown, ref: string): boolean {
  const itself = (schema: unknown) => isRecord(schema) && schema.$ref === ref;
  const only = (schema: Schema, keywords: readonly string[]) =>
    Object.keys(schema).every((key) => keywords.includes(key) || ANNOTATIONS.has(key));
  const typesOf = (schema: unknown): unknown[] => {
    if (!isRecord(schema)) return [undefined];
    if (Array.isArray(schema.anyOf) && only(schema, ['anyOf']))
      return schema.anyOf.flatMap(typesOf);
    // Zod writes a union of plain types as one list.
    if (Array.isArray(schema.type))
      return schema.type.flatMap((type: unknown) => typesOf({ ...schema, type }));
    const whole =
      schema.type === 'array'
        ? itself(schema.items) && only(schema, ['type', 'items'])
        : schema.type === 'object'
          ? itself(schema.additionalProperties) &&
            only(schema, ['type', 'additionalProperties', 'propertyNames'])
          : only(schema, ['type']);
    return [whole ? schema.type : undefined];
  };
  const types = typesOf(definition).map(String).sort();
  return types.join() === JSON_VALUE_TYPES.join();
}

class ShapeReader {
  private readonly definitions: Schema;
  /** Definitions being read, with the place that led to each. */
  private readonly open = new Map<string, string>();

  constructor(root: Schema) {
    this.definitions = isRecord(root.$defs) ? root.$defs : {};
  }

  read(schema: unknown, location: string): SwiftShape {
    if (schema === true) return { kind: 'json' };
    if (!isRecord(schema)) throw new TypeError(`${location}: unsupported Swift schema`);
    if (typeof schema.$ref === 'string') return this.reference(schema.$ref, location);
    const shape = this.unnamed(schema, location);
    return named(shape, {
      ...(typeof schema.id === 'string' && { id: schema.id }),
      ...(typeof schema.description === 'string' && { description: schema.description }),
    });
  }

  private reference(ref: string, location: string): SwiftShape {
    const id = definitionName(ref);
    const target = id === undefined ? undefined : this.definitions[id];
    if (id === undefined || !target)
      throw new TypeError(`${location}: ${ref} leads nowhere`);
    // The place where it starts names a field; the depth where it repeats says nothing to a person.
    const started = this.open.get(id);
    if (started !== undefined)
      throw new TypeError(`${started}: recursive schemas are not supported`);
    if (isJsonValue(target, ref)) return { kind: 'json' };
    this.open.set(id, location);
    const shape = this.read(target, location);
    this.open.delete(id);
    // Zod invents `__schema0` for a schema it met twice and did not find named.
    return id.startsWith('__') ? shape : named(shape, { id });
  }

  private unnamed(schema: Schema, location: string): SwiftShape {
    if (Object.hasOwn(schema, 'const')) return literals([schema.const], location);
    if (Array.isArray(schema.enum)) return literals(schema.enum, location);
    const alternatives = schema.oneOf ?? schema.anyOf;
    if (Array.isArray(alternatives)) {
      this.refuseOthers(schema, ['oneOf', 'anyOf'], location);
      return this.union(alternatives, location);
    }
    if (Array.isArray(schema.allOf))
      return this.intersection(schema, schema.allOf, location);
    if (Array.isArray(schema.type)) {
      const members = schema.type.map((type: unknown) => ({ ...schema, type }));
      return this.union(members, location);
    }
    return this.typed(schema, location);
  }

  private typed(schema: Schema, location: string): SwiftShape {
    switch (schema.type) {
      case 'null':
        return { kind: 'null' };
      case 'boolean':
        return { kind: 'scalar', type: 'Bool' };
      case 'integer':
        return { kind: 'scalar', type: 'Int64' };
      case 'number':
        return { kind: 'scalar', type: 'Double' };
      case 'string':
        return { kind: 'scalar', type: 'String' };
      case 'array':
        if (Array.isArray(schema.prefixItems) || !('items' in schema))
          throw new TypeError(`${location}: tuples are not supported`);
        return { kind: 'array', item: this.read(schema.items, `${location}[]`) };
      case 'object':
        return this.object(schema, location);
      case undefined:
        this.refuseOthers(schema, [], location);
        return { kind: 'json' };
      default:
        throw new TypeError(
          `${location}: unsupported Swift schema ${String(schema.type)}`,
        );
    }
  }

  private object(schema: Schema, location: string): SwiftShape {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const rest = schema.additionalProperties;
    const open = rest !== undefined && rest !== false;
    const keys = Object.keys(properties);
    // An unconstrained rest is a loose object: its other fields are skipped, as any unknown field is.
    const typedRest =
      isRecord(rest) && Object.keys(rest).some((keyword) => !ANNOTATIONS.has(keyword));
    if (open && (typedRest || 'propertyNames' in schema || !keys.length)) {
      if (keys.length)
        throw new TypeError(
          `${location}: declared fields with a typed rest are not supported`,
        );
      const names = schema.propertyNames;
      const pattern = isRecord(names) ? names.pattern : undefined;
      return {
        kind: 'map',
        value: this.read(rest, `${location}{}`),
        ...(typeof pattern === 'string' && { keys: pattern }),
      };
    }
    const required = Array.isArray(schema.required) ? schema.required : [];
    return {
      kind: 'object',
      fields: keys.map((key) => {
        const child = properties[key];
        const description = isRecord(child) ? child.description : undefined;
        return {
          key,
          shape: this.read(child, `${location}.${key}`),
          required: required.includes(key),
          ...(typeof description === 'string' && { description }),
        };
      }),
    };
  }

  private intersection(schema: Schema, members: unknown[], location: string): SwiftShape {
    const { allOf: _, ...own } = schema;
    const typed = [own, ...members].filter(
      (member) =>
        isRecord(member) &&
        Object.keys(member).some((key) => !ANNOTATIONS.has(key) && !CONSTRAINTS.has(key)),
    );
    const shapes = typed.map((member) => this.read(member, location));
    const [first] = shapes;
    if (first && shapes.length === 1) return first;
    const fields = new Map<string, SwiftField>();
    for (const shape of shapes) {
      if (shape.kind !== 'object')
        throw new TypeError(`${location}: only objects can be intersected`);
      for (const field of shape.fields) {
        const other = fields.get(field.key);
        if (other && shapeKey(other.shape) !== shapeKey(field.shape))
          throw new TypeError(
            `${location}.${field.key}: declared differently by both sides`,
          );
        fields.set(field.key, other?.required ? other : field);
      }
    }
    if (!fields.size) throw new TypeError(`${location}: unsupported intersection`);
    return { kind: 'object', fields: [...fields.values()] };
  }

  private union(members: unknown[], location: string): SwiftShape {
    const isNull = (member: unknown) => isRecord(member) && member.type === 'null';
    const values = members.filter((member) => !isNull(member));
    let nulls = values.length < members.length;
    const finish = (shape: SwiftShape) => (nulls ? nullable(shape) : shape);
    // Literals written as a union are the enum they spell.
    const spelled = values.map((member) =>
      isRecord(member) && Object.hasOwn(member, 'const')
        ? [member.const]
        : isRecord(member) && Array.isArray(member.enum)
          ? member.enum
          : undefined,
    );
    if (values.length > 1 && spelled.every((entry) => entry !== undefined)) {
      const all = spelled.flat();
      if (new Set(all.map((value) => typeof value)).size === 1)
        return finish(literals(all, location));
    }
    const shapes: SwiftShape[] = [];
    values.forEach((member, index) => {
      const at = values.length === 1 ? location : `${location}|${index}`;
      let shape = this.read(member, at);
      if (shape.kind === 'nullable') {
        nulls = true;
        shape = shape.inner;
      }
      // A union inside a union is only a way of writing one longer list.
      const listed =
        shape.kind === 'union'
          ? shape.variants.map((variant) => untagged(variant.shape))
          : [shape];
      for (const one of listed)
        if (!shapes.some((other) => shapeKey(other) === shapeKey(one))) shapes.push(one);
    });
    const kept = absorbed(shapes);
    const [only] = kept;
    if (!only) throw new TypeError(`${location}: unsupported union`);
    if (kept.length === 1) return finish(only);
    return finish({ kind: 'union', variants: separateVariants(kept, location) });
  }

  private refuseOthers(schema: Schema, handled: readonly string[], location: string) {
    const other = Object.keys(schema).find(
      (key) => !handled.includes(key) && !ANNOTATIONS.has(key) && !CONSTRAINTS.has(key),
    );
    if (other)
      throw new TypeError(`${location}: unsupported JSON Schema keyword ${other}`);
  }
}

function named(
  shape: SwiftShape,
  given: { readonly id?: string; readonly description?: string },
): SwiftShape {
  if (shape.kind === 'nullable') return nullable(named(shape.inner, given));
  return isDeclared(shape) ? { ...shape, ...given } : shape;
}

export function isDeclared(shape: SwiftShape): shape is DeclaredShape {
  return shape.kind === 'enum' || shape.kind === 'object' || shape.kind === 'union';
}

/** Drop the variants another one already holds: a plain string takes every string literal. */
function absorbed(shapes: readonly SwiftShape[]): SwiftShape[] {
  const plain = new Set(
    shapes.flatMap((shape) => (shape.kind === 'scalar' ? [shape.type] : [])),
  );
  if (plain.has('Double')) plain.add('Int64');
  const kept: SwiftShape[] = [];
  for (const shape of shapes) {
    const type =
      shape.kind === 'enum'
        ? 'String'
        : shape.kind === 'scalar' || shape.kind === 'literal'
          ? shape.type
          : undefined;
    const held = type !== undefined && plain.has(type);
    const widest = shape.kind === 'scalar' && !(type === 'Int64' && plain.has('Double'));
    const repeated = kept.some((other) => other.kind === 'scalar' && other.type === type);
    if (!held || (widest && !repeated)) kept.push(shape);
  }
  return kept;
}

/** The shape on its own, outside the union that made a tag of its boolean. */
export function untagged(shape: SwiftShape): SwiftShape {
  if (shape.kind !== 'object') return shape;
  return {
    ...shape,
    fields: shape.fields.map((field) => {
      if (field.shape.kind !== 'literal' || !field.shape.tag) return field;
      const { tag: _, ...literal } = field.shape;
      return { ...field, shape: literal };
    }),
  };
}

/** Keep the named top-level fields; the ones left out may be anything. */
function projected(given: Schema, fields: readonly string[], location: string): Schema {
  const schema: Schema = { ...dereferenced(given), $defs: given.$defs };
  const { properties } = schema;
  if (schema.type !== 'object' || !isRecord(properties))
    throw new TypeError(`${location}: expected an object to project`);
  if (!fields.length || new Set(fields).size !== fields.length)
    throw new TypeError(`${location}: expected unique projection fields`);
  for (const key of fields)
    if (!Object.hasOwn(properties, key))
      throw new TypeError(`${location}.${key}: field not found`);
  return {
    ...schema,
    // A projection is a type of the client's own, whatever the whole is called.
    id: undefined,
    properties: Object.fromEntries(
      Object.entries(properties).filter(([key]) => fields.includes(key)),
    ),
  };
}

/** Describe one side of a Zod schema, or refuse with the path of what Swift cannot hold. */
export function swiftShape(
  input: z.ZodType,
  io: 'input' | 'output',
  location: string,
  projection?: readonly string[],
): SwiftShape {
  let schema: Schema;
  try {
    schema = toJsonSchema(input, io);
  } catch (error) {
    throw new TypeError(`${location}: cannot describe schema (${String(error)})`, {
      cause: error,
    });
  }
  if (projection) schema = projected(schema, projection, location);
  return new ShapeReader(schema).read(schema, location);
}
