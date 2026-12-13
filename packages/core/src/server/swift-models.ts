import type { z } from 'zod';
import { isRecord } from '../internal/typed';
import { jsonSchemaFields, toJsonSchema } from '../json-schema/json-schema';

type Schema = Record<string, unknown>;

export function identifier(name: string, location: string) {
  if (
    !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) ||
    ['self', 'Self', 'init', 'deinit', 'Type', 'CodingKeys'].includes(name)
  )
    throw new TypeError(`${location}: unsupported Swift name ${name}`);
  return name;
}

export function capital(name: string) {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function swiftString(text: string) {
  if (/[\p{Cc}]/u.test(text)) throw new TypeError('Control character in Swift literal');
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function unwrap(schema: Schema, location: string) {
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t) => t !== 'null');
    if (types.length === 1 && schema.type.length === 2)
      return { schema: { ...schema, type: types[0] }, nullable: true };
  }
  if (Array.isArray(schema.anyOf)) {
    const variants = schema.anyOf.filter((v) => !isRecord(v) || v.type !== 'null');
    if (variants.length === 1 && schema.anyOf.length === 2 && isRecord(variants[0]))
      return { schema: variants[0], nullable: true };
    throw new TypeError(`${location}: unsupported union`);
  }
  return { schema, nullable: false };
}

export function swiftSchema(input: z.ZodType, io: 'input' | 'output', location: string) {
  try {
    return toJsonSchema(input, io);
  } catch (error) {
    throw new TypeError(`${location}: cannot describe schema (${String(error)})`, {
      cause: error,
    });
  }
}

export function objectFields(schema: Schema, location: string) {
  if (
    schema.type !== 'object' ||
    !isRecord(schema.properties) ||
    (schema.additionalProperties !== undefined && schema.additionalProperties !== false)
  )
    throw new TypeError(`${location}: expected a fixed object schema`);
  const fields = jsonSchemaFields(schema);
  if (!fields.length || fields.length !== Object.keys(schema.properties).length)
    throw new TypeError(`${location}: expected declared fields`);
  return fields;
}

function stringEnum(name: string, values: unknown, location: string) {
  if (
    !Array.isArray(values) ||
    !values.length ||
    !values.every((v) => typeof v === 'string') ||
    new Set(values).size !== values.length
  )
    throw new TypeError(`${location}: expected distinct string cases`);
  const cases = values.map((value, i) => `    case value${i} = ${swiftString(value)}`);
  return `public enum ${name}: String, Codable, Sendable {
${cases.join('\n')}
}`;
}

interface Member {
  key: string;
  type: string;
  required: boolean;
}

function structure(name: string, fields: Member[]) {
  const members: string[] = [];
  const parameters: string[] = [];
  const assign: string[] = [];
  const decode: string[] = [];
  const encode: string[] = [];
  for (const { key, type, required } of fields) {
    const prop = `\`${key}\``;
    const fieldType = required ? type : `Optional<${type}>`;
    members.push(`    public let ${prop}: ${fieldType}`);
    parameters.push(`${prop}: ${fieldType}${required ? '' : ' = nil'}`);
    assign.push(`        self.${prop} = ${prop}`);
    // decodeIfPresent would conflate omission with an explicit JSON null.
    const read = `try fields.decode(${type}.self, forKey: .${prop})`;
    decode.push(
      `        self.${prop} = ${required ? read : `fields.contains(.${prop}) ? ${read} : nil`}`,
    );
    encode.push(
      required
        ? `        try fields.encode(self.${prop}, forKey: .${prop})`
        : `        if let value = self.${prop} { try fields.encode(value, forKey: .${prop}) }`,
    );
  }
  return `public struct ${name}: Codable, Sendable {
${members.join('\n')}

    public init(${parameters.join(', ')}) {
${assign.join('\n')}
    }

    private enum CodingKeys: String, CodingKey {
        case ${fields.map((f) => `\`${f.key}\``).join(', ')}
    }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
${decode.join('\n')}
    }

    public func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
${encode.join('\n')}
    }
}`;
}

export class SwiftModels {
  private readonly names = new Map<string, string>();
  readonly declarations: string[] = [];

  reserve(name: string, location: string) {
    const previous = this.names.get(name);
    if (previous)
      throw new TypeError(`${location}: Swift name ${name} conflicts with ${previous}`);
    this.names.set(name, location);
  }

  emit(input: Schema, name: string, location: string, projection?: readonly string[]): string {
    if (projection) {
      const fields = objectFields(input, location);
      if (!projection.length || new Set(projection).size !== projection.length)
        throw new TypeError(`${location}: expected unique projection fields`);
      for (const key of projection) {
        if (!fields.some((f) => f.name === key))
          throw new TypeError(`${location}.${key}: field not found`);
      }
    }
    const { schema, nullable } = unwrap(input, location);
    const base = this.base(schema, name, location, projection);
    return nullable ? `Optional<${base}>` : base;
  }

  private base(
    schema: Schema,
    name: string,
    location: string,
    projection?: readonly string[],
  ): string {
    if (schema.$ref || schema.oneOf || schema.allOf || schema.anyOf)
      throw new TypeError(`${location}: unsupported composed schema`);
    if (schema.enum || schema.const !== undefined) {
      this.reserve(name, location);
      this.declarations.push(stringEnum(name, schema.enum ?? [schema.const], location));
      return name;
    }
    switch (schema.type) {
      case 'boolean':
        return 'Bool';
      case 'integer':
        return 'Int64';
      case 'number':
        return 'Double';
      case 'string':
        return 'String';
      case 'array':
        if (isRecord(schema.items) && !schema.prefixItems)
          return `[${this.emit(schema.items, `${name}Item`, `${location}[]`)}]`;
        break;
      case 'object': {
        this.reserve(name, location);
        const members = objectFields(schema, location)
          .filter((f) => !projection || projection.includes(f.name))
          .map(({ name: key, schema: child, required }) => {
            const path = `${location}.${key}`;
            identifier(key, path);
            return { key, required, type: this.emit(child, name + capital(key), path) };
          });
        this.declarations.push(structure(name, members));
        return name;
      }
    }
    throw new TypeError(`${location}: unsupported Swift schema`);
  }
}
