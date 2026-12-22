/**
 * The single Zod → JSON Schema conversion point for the tools layer.
 *
 * MCP and agent both ultimately turn a contract schema into JSON Schema. This
 * is the one place stitchkit converts — with the options that match what the
 * transport SDKs emit, so a build-time validity probe tests the same thing the
 * SDK will later emit, not a divergent code path.
 */
import { z } from 'zod';
import { definitionsOf, dereferenced } from '../internal/json-schema-ref';
import { setOwnMember } from '../internal/own-member';
import { isRecord } from '../internal/typed';
import { keepFormatName } from './string-format';

/** Conversion direction — `input` for tool arguments, `output` for results. */
export type JsonSchemaIo = 'input' | 'output';

type JsonSchemaTarget = 'draft-07' | 'draft-2020-12';

const jsonSchemaCache = new WeakMap<z.ZodType, Map<string, Record<string, unknown>>>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (!isPlainRecord(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    setOwnMember(copy, key, cloneJsonValue(child));
  }
  return copy;
}

function cloneJsonRecord(schema: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(schema)) {
    setOwnMember(copy, key, cloneJsonValue(child));
  }
  return copy;
}

function freezeJsonValue(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) freezeJsonValue(item);
    Object.freeze(value);
  } else if (isPlainRecord(value)) {
    for (const child of Object.values(value)) freezeJsonValue(child);
    Object.freeze(value);
  }
}

/**
 * Memoized read-only conversion for internal callers that never mutate the
 * returned document. Keyed by `(schema, io, unrepresentable, target)` in a
 * `WeakMap` (at most 8 entries per schema, bounded by I10). Thrown conversions
 * are never cached; a successful `'throw'` conversion also satisfies `'any'`.
 */
export function toJsonSchemaReadonly(
  schema: z.ZodType,
  io: JsonSchemaIo,
  unrepresentable: 'throw' | 'any' = 'throw',
  target: JsonSchemaTarget = 'draft-2020-12',
): Record<string, unknown> {
  let bucket = jsonSchemaCache.get(schema);
  const key = `${io}:${unrepresentable}:${target}`;
  const cached = bucket?.get(key);
  if (cached !== undefined) return cached;

  const converted = z.toJSONSchema(schema, {
    io,
    target,
    unrepresentable,
    cycles: 'ref',
    override: keepFormatName,
  });
  const frozen = cloneJsonRecord(converted);
  freezeJsonValue(frozen);
  if (!bucket) {
    bucket = new Map();
    jsonSchemaCache.set(schema, bucket);
  }
  bucket.set(key, frozen);
  if (unrepresentable === 'throw') {
    bucket.set(`${io}:any:${target}`, frozen);
  }
  return frozen;
}

/**
 * Convert a Zod schema to JSON Schema (draft-2020-12, the dialect OpenAPI 3.1
 * uses). `unrepresentable` controls a construct JSON Schema cannot represent
 * (`z.date()`, `z.bigint()`, `z.map()`, …):
 *
 *  - `'throw'` (default) — throws for the whole schema. The tools layer wants
 *    this: it mirrors what the MCP SDK does, so a build-time probe catches an
 *    incompatible schema instead of shipping a tool the SDK would later reject.
 *  - `'any'` — degrades only the offending field to `{}` and keeps the rest.
 *    The OpenAPI generator wants this: one `z.date()` field must not collapse a
 *    whole endpoint's schema to `{}`.
 */
export function toJsonSchema(
  schema: z.ZodType,
  io: JsonSchemaIo,
  unrepresentable: 'throw' | 'any' = 'throw',
  target: JsonSchemaTarget = 'draft-2020-12',
): Record<string, unknown> {
  return cloneJsonRecord(toJsonSchemaReadonly(schema, io, unrepresentable, target));
}

/** One top-level property of an object JSON Schema. */
export interface JsonSchemaField {
  /** Property name. */
  name: string;
  /** The property's own JSON Schema sub-document. */
  schema: Record<string, unknown>;
  /** Whether the property is in the schema's `required` list. */
  required: boolean;
  /** `description` (a Zod `.describe()`), when present. */
  description?: string;
}

/** True for a record we can index — narrows `unknown` JSON Schema nodes. */
function isObjectNode(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extract the top-level object properties of a JSON Schema as a flat field list
 * — the shared traversal behind CLI `--help` flag tables and OpenAPI
 * `parameters`. Returns `[]` for a non-object schema (a union, a scalar); the
 * caller decides how to degrade.
 */
export function jsonSchemaFields(
  given: Record<string, unknown>,
  definitions = definitionsOf(given),
): JsonSchemaField[] {
  const jsonSchema = dereferenced(given, definitions);
  const properties = jsonSchema.properties;
  if (!isObjectNode(properties)) {
    // `allOf` (an intersection): every member applies, so a field required by
    // ANY member stays required. `oneOf`/`anyOf` (alternatives): a field is
    // required only when EVERY alternative requires it.
    const conjunctive = Array.isArray(jsonSchema.allOf);
    const members = conjunctive
      ? jsonSchema.allOf
      : Array.isArray(jsonSchema.oneOf)
        ? jsonSchema.oneOf
        : Array.isArray(jsonSchema.anyOf)
          ? jsonSchema.anyOf
          : [];
    const byName = new Map<string, JsonSchemaField>();
    for (const member of Array.isArray(members) ? members : []) {
      if (!isObjectNode(member)) continue;
      for (const field of jsonSchemaFields(member, definitions)) {
        const existing = byName.get(field.name);
        const required = existing
          ? conjunctive
            ? existing.required || field.required
            : existing.required && field.required
          : field.required;
        byName.set(field.name, existing ? { ...field, required } : field);
      }
    }
    return [...byName.values()];
  }
  const required = new Set(
    Array.isArray(jsonSchema.required)
      ? jsonSchema.required.filter((k): k is string => typeof k === 'string')
      : [],
  );
  const fields: JsonSchemaField[] = [];
  for (const [name, raw] of Object.entries(properties)) {
    const schema = isObjectNode(raw) ? raw : {};
    const description =
      typeof schema.description === 'string' ? schema.description : undefined;
    fields.push({
      name,
      schema,
      required: required.has(name),
      ...(description && { description }),
    });
  }
  return fields;
}
