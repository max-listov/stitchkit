import { serializeCanonicalJson } from '../../internal/canonical-json';
import { isRecord } from '../../internal/typed';
import type { ToolPresentationSchema } from './flatten';

export interface VariantProperty {
  schema: ToolPresentationSchema;
  labels: string[];
  required: boolean;
}

const ANNOTATION_KEYS = new Set([
  '$schema',
  'default',
  'description',
  'examples',
  'title',
]);

const TYPE_KEYWORDS: Record<string, readonly string[]> = {
  array: [
    'contains',
    'items',
    'maxContains',
    'maxItems',
    'minContains',
    'minItems',
    'prefixItems',
    'uniqueItems',
  ],
  integer: ['exclusiveMaximum', 'exclusiveMinimum', 'maximum', 'minimum', 'multipleOf'],
  number: ['exclusiveMaximum', 'exclusiveMinimum', 'maximum', 'minimum', 'multipleOf'],
  object: [
    'additionalProperties',
    'dependentRequired',
    'dependentSchemas',
    'maxProperties',
    'minProperties',
    'patternProperties',
    'properties',
    'propertyNames',
    'required',
  ],
  string: [
    'contentEncoding',
    'contentMediaType',
    'format',
    'maxLength',
    'minLength',
    'pattern',
  ],
};

/** Remove nullable `anyOf` only while a DU property is projected. */
function nullableProjection(schema: ToolPresentationSchema): ToolPresentationSchema {
  if (!Array.isArray(schema.anyOf) || schema.anyOf.length !== 2) return schema;
  const branches = schema.anyOf.filter(isRecord);
  if (branches.length !== 2) return schema;
  const nullBranch = branches.find((branch) => branch.type === 'null');
  const value = branches.find(
    (branch) => typeof branch.type === 'string' && branch.type !== 'null',
  );
  if (!nullBranch || !value || Object.keys(nullBranch).some((key) => key !== 'type')) {
    return schema;
  }
  const type = value.type;
  if (typeof type !== 'string') return schema;
  const projected: ToolPresentationSchema = { type: [type, 'null'] };
  for (const key of [...ANNOTATION_KEYS, ...(TYPE_KEYWORDS[type] ?? [])]) {
    if (value[key] !== undefined) projected[key] = value[key];
    else if (schema[key] !== undefined) projected[key] = schema[key];
  }
  if (value.const !== undefined) projected.enum = [value.const, null];
  else if (Array.isArray(value.enum)) projected.enum = [...value.enum, null];
  return projected;
}

function withoutAnnotations(schema: ToolPresentationSchema): ToolPresentationSchema {
  const result: ToolPresentationSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!ANNOTATION_KEYS.has(key)) result[key] = value;
  }
  return result;
}

/** The string members of a `const`/`enum`, or `null` when any member is not one. */
export function stringValues(schema: ToolPresentationSchema): string[] | null {
  if (typeof schema.const === 'string') return [schema.const];
  if (!Array.isArray(schema.enum)) return null;
  const values = schema.enum.filter(
    (value): value is string => typeof value === 'string',
  );
  return values.length === schema.enum.length ? values : null;
}

type JsonSchemaType =
  | 'array'
  | 'boolean'
  | 'integer'
  | 'null'
  | 'number'
  | 'object'
  | 'string';

const JSON_SCHEMA_TYPE_ORDER: JsonSchemaType[] = [
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
];

function jsonSchemaType(value: unknown): JsonSchemaType | null {
  switch (value) {
    case 'array':
    case 'boolean':
    case 'integer':
    case 'null':
    case 'number':
    case 'object':
    case 'string':
      return value;
    default:
      return null;
  }
}

function valueType(value: unknown): JsonSchemaType | null {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (isRecord(value)) return 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return null;
}

function normalizeTypes(types: Iterable<JsonSchemaType>): JsonSchemaType[] {
  const normalized = new Set(types);
  if (normalized.has('number')) normalized.delete('integer');
  return JSON_SCHEMA_TYPE_ORDER.filter((type) => normalized.has(type));
}

function combinedBranchTypes(schema: ToolPresentationSchema): JsonSchemaType[] | null {
  for (const keyword of ['oneOf', 'anyOf']) {
    const value = schema[keyword];
    if (!Array.isArray(value) || value.length === 0) continue;
    const collected: JsonSchemaType[] = [];
    for (const branch of value) {
      if (!isRecord(branch)) return null;
      const types = typeNames(branch);
      if (!types) return null;
      collected.push(...types);
    }
    return normalizeTypes(collected);
  }
  return null;
}

function typeNames(schema: ToolPresentationSchema): JsonSchemaType[] | null {
  const direct = jsonSchemaType(schema.type);
  if (direct) return [direct];
  if (Array.isArray(schema.type)) {
    const values: JsonSchemaType[] = [];
    for (const value of schema.type) {
      const type = jsonSchemaType(value);
      if (!type) return null;
      values.push(type);
    }
    return values.length > 0 ? normalizeTypes(values) : null;
  }
  if (schema.const !== undefined) {
    const type = valueType(schema.const);
    return type ? [type] : null;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const values: JsonSchemaType[] = [];
    for (const value of schema.enum) {
      const type = valueType(value);
      if (!type) return null;
      values.push(type);
    }
    return normalizeTypes(values);
  }
  return combinedBranchTypes(schema);
}

function typeSchema(type: JsonSchemaType, nullable: boolean): ToolPresentationSchema {
  return { type: nullable ? [type, 'null'] : type };
}

/** One variant's projected field and the discriminator values that select it. */
interface LabelledSchema {
  schema: ToolPresentationSchema;
  labels: string[];
}

function commonBaseType(
  variants: LabelledSchema[],
  discriminator: string,
): ToolPresentationSchema {
  const schemas = variants.map(({ schema }) => schema);
  const names = schemas.map(typeNames);
  if (names.some((value) => value === null)) return {};
  let nullable = false;
  const bases = new Set<JsonSchemaType>();
  for (const branch of names) {
    if (!branch) return {};
    for (const name of branch) {
      if (name === 'null') nullable = true;
      else bases.add(name);
    }
  }
  if (bases.size === 0) return nullable ? { type: 'null' } : {};
  // Structured alternatives carry the model's field/item vocabulary. A bare
  // type union loses it, and an array without items is rejected by providers.
  // anyOf preserves every allowed value without inventing cross-branch rules.
  if (bases.has('array') || bases.has('object')) {
    const alternatives = new Map<string, LabelledSchema>();
    for (const { schema, labels } of variants) {
      const key = serializeCanonicalJson(schema);
      const known = alternatives.get(key);
      if (known) known.labels.push(...labels);
      else alternatives.set(key, { schema, labels: [...labels] });
    }
    // Alternatives are a set of kinds, not a list the author ordered: their order is the
    // canonical-JSON order, so the same union reads the same whatever order its variants came in.
    // Each one says which discriminator values select it — the one link a model cannot recover
    // from an unordered set, and text keeps it inside the portable profile (no `oneOf`).
    const ordered = [...alternatives]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, { schema, labels }]) => ({
        ...structuredClone(schema),
        description: `When ${discriminator} = ${[...new Set(labels)].join(' | ')}.`,
      }));
    return { anyOf: ordered };
  }
  if (bases.size === 1) {
    const [only] = bases;
    return only ? typeSchema(only, nullable) : {};
  }
  if ([...bases].every((name) => name === 'integer' || name === 'number')) {
    return typeSchema('number', nullable);
  }
  const types = normalizeTypes(nullable ? [...bases, 'null'] : bases);
  return types.length > 0 ? { type: types } : {};
}

/** Descriptions are semantic annotations; structural dedup must not select their meaning. */
function describeVariants(
  properties: VariantProperty[],
  discriminator: string,
): string | undefined {
  const groups = new Map<string, string[]>();
  for (const { schema, labels } of properties) {
    if (typeof schema.description !== 'string') continue;
    const group = groups.get(schema.description) ?? [];
    group.push(...labels);
    groups.set(schema.description, group);
  }
  if (groups.size === 0) return undefined;
  if (
    groups.size === 1 &&
    properties.every(({ schema }) => typeof schema.description === 'string')
  ) {
    return groups.keys().next().value;
  }
  return [...groups]
    .map(([description, labels]) => ({
      description,
      labels: [...new Set(labels)].join(' | '),
    }))
    .map(({ description, labels }) => `When ${discriminator} = ${labels}: ${description}`)
    .join(' ');
}

export function mergePropertySchemas(
  properties: VariantProperty[],
  discriminator: string,
): ToolPresentationSchema {
  const schemas = properties.map((property) => nullableProjection(property.schema));
  const structural = schemas.map(withoutAnnotations);
  const [first] = structural;
  let merged: ToolPresentationSchema;
  if (
    first &&
    structural.every(
      (schema) => serializeCanonicalJson(schema) === serializeCanonicalJson(first),
    )
  ) {
    merged = structuredClone(first);
  } else {
    const values = schemas.map(stringValues);
    const allStrings = values.every((value) => value !== null);
    merged = allStrings
      ? { type: 'string', enum: [...new Set(values.flatMap((value) => value ?? []))] }
      : commonBaseType(
          structural.map((schema, index) => ({
            schema,
            labels: properties[index]?.labels ?? [],
          })),
          discriminator,
        );
  }
  const description = describeVariants(
    properties.map((property, index) => ({
      ...property,
      // The outer annotation describes the field, including null; a nullable
      // projection's value annotation describes only the non-null alternative.
      schema:
        typeof property.schema.description === 'string'
          ? property.schema
          : (schemas[index] ?? property.schema),
    })),
    discriminator,
  );
  if (description !== undefined) merged.description = description;
  return merged;
}
