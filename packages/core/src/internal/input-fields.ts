/**
 * The fields a schema takes, read from its definition. `z.toJSONSchema` tells them too, but whoever calls it
 * brings the converter of every kind of schema into a page that only declares a contract.
 */
import { z } from 'zod';
import { $ZodType } from 'zod/v4/core';
import { isRecord } from './typed';

export interface InputFields {
  readonly names: ReadonlySet<string>;
  readonly required: ReadonlySet<string>;
}

interface Found extends InputFields {
  /** Only fields, without a word about the object: two such objects are written as one in JSON Schema. */
  readonly isBare: boolean;
}

/** A definition as plain data: its members depend on the kind. */
function definitionOf(schema: $ZodType): Record<string, unknown> {
  const definition: unknown = schema._zod.def;
  return isRecord(definition) ? definition : {};
}

const isTransform = (schema: unknown): boolean =>
  schema instanceof $ZodType && schema._zod.def.type === 'transform';

/** The side of a pipe that says what comes in; `z.preprocess` puts a function there, which says nothing. */
const inputSide = (pipe: Record<string, unknown>): unknown =>
  isTransform(pipe.in) ? pipe.out : pipe.in;

/** Whether the field may be left out. A `catch` and a `preprocess` accept that at run time and do not declare it. */
function isOptional(field: $ZodType): boolean {
  const definition = definitionOf(field);
  const declared =
    definition.type === 'catch'
      ? definition.innerType
      : definition.type === 'pipe' && isTransform(definition.in)
        ? definition.out
        : undefined;
  return declared instanceof $ZodType
    ? isOptional(declared)
    : field._zod.optin !== undefined;
}

function fieldsOf(shape: unknown): Found | undefined {
  if (!isRecord(shape)) return undefined;
  const fields = Object.entries(shape);
  return {
    names: new Set(fields.map(([name]) => name)),
    required: new Set(
      fields.flatMap(([name, field]) =>
        field instanceof $ZodType && !isOptional(field) ? [name] : [],
      ),
    ),
    isBare: true,
  };
}

function find(schema: unknown, inside: ReadonlySet<$ZodType>): Found | undefined {
  if (!(schema instanceof $ZodType) || inside.has(schema)) return undefined;
  const found = findByKind(schema, new Set([...inside, schema]));
  const isDescribed = Object.keys(z.globalRegistry.get(schema) ?? {}).length > 0;
  return found && { ...found, isBare: found.isBare && !isDescribed };
}

function findByKind(schema: $ZodType, inside: ReadonlySet<$ZodType>): Found | undefined {
  const definition = definitionOf(schema);
  switch (definition.type) {
    case 'object':
      return fieldsOf(definition.shape);
    case 'optional':
    case 'nonoptional':
    case 'default':
    case 'prefault':
    case 'catch':
    case 'promise':
      return find(definition.innerType, inside);
    case 'readonly': {
      const found = find(definition.innerType, inside);
      return found && { ...found, isBare: false };
    }
    case 'pipe':
      return find(inputSide(definition), inside);
    case 'lazy': {
      const internals: unknown = schema._zod;
      return isRecord(internals) ? find(internals.innerType, inside) : undefined;
    }
    case 'intersection': {
      const left = find(definition.left, inside);
      const right = find(definition.right, inside);
      // OpenAPI has no parameters for an intersection that stays two objects.
      if (!left?.isBare || !right?.isBare) return undefined;
      return {
        names: new Set([...left.names, ...right.names]),
        required: new Set([...left.required, ...right.required]),
        isBare: true,
      };
    }
    default:
      return undefined;
  }
}

/** The fields of an object schema as a caller gives them; `undefined` for a schema that is no one object. */
export function inputFields(schema: $ZodType): InputFields | undefined {
  return find(schema, new Set());
}
