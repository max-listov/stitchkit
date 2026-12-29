import type { RuntimeToolDefinition } from '../runtime-tool-declaration';

/**
 * What is known of the JSON Schemas behind a tool that a server listed.
 *
 * A mounted definition has Zod schemas, and those are built when they are first read. The budget of a
 * mount and the field names of a command are asked for every tool of a catalog, and building all of
 * them for that is what makes a large catalog slow. A WeakMap keeps this off the public type; a
 * definition the application copied has none, and is read as any other.
 */
export interface ListedSchemaFacts {
  /** The size of the input and output documents, in bytes. */
  readonly bytes: number;
  /** The names of the input's fields, when they can be told without its Zod schema. */
  readonly fields?: readonly string[] | undefined;
}

const facts = new WeakMap<object, ListedSchemaFacts>();

export function recordListedSchema(
  tool: RuntimeToolDefinition,
  known: ListedSchemaFacts,
): void {
  facts.set(tool, known);
}

export function listedSchemaOf(
  tool: RuntimeToolDefinition,
): ListedSchemaFacts | undefined {
  return facts.get(tool);
}

/** UTF-8 byte length of a foreign JSON schema, zero when there is none. */
export function jsonSchemaBytes(schema: Record<string, unknown> | undefined): number {
  if (!schema || Object.keys(schema).length === 0) return 0;
  return new TextEncoder().encode(JSON.stringify(schema)).byteLength;
}
