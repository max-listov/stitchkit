/**
 * The shared schemas of one OpenAPI document.
 *
 * Zod writes a schema with an `id`, or a recursive one, as `$ref: '#/$defs/…'`
 * beside a `$defs` of the same conversion. Placed inside an operation, that
 * pointer is read from the root of the document, where there is no `$defs`. So
 * every definition moves to `components.schemas`, once, and each reference
 * follows it. → ADR 0372.
 */
import { definitionName, definitionsOf } from '../internal/json-schema-ref';
import { isRecord } from '../internal/typed';
import { type JsonSchemaField, jsonSchemaFields } from '../json-schema/json-schema';

type Schema = Record<string, unknown>;
type Direction = 'input' | 'output';

const COMPONENTS = '#/components/schemas/';
const ROOT = '#';

interface Shared {
  /** What the schema is called where it was declared; empty when Zod invented the name. */
  readonly name: string;
  readonly schema: Schema;
  readonly directions: Set<Direction>;
  /** The references to rewrite once every name is known. */
  readonly references: Schema[];
  /** Equal for the two sides of one schema that differ only in refusing other fields. */
  readonly loose: string;
}

const SUBSCHEMA_MAPS = ['properties', 'patternProperties', 'dependentSchemas'];
const SUBSCHEMA_LISTS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const SUBSCHEMAS = [
  'items',
  'additionalProperties',
  'propertyNames',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'unevaluatedItems',
  'unevaluatedProperties',
];

/**
 * Every reference below a schema. It walks the places a schema can stand in and
 * no other: a default may look like a reference, and a field may be called
 * `default`.
 */
function references(value: unknown, found: Schema[] = []): Schema[] {
  if (!isRecord(value)) return found;
  if (typeof value.$ref === 'string') found.push(value);
  for (const key of SUBSCHEMAS) references(value[key], found);
  for (const key of SUBSCHEMA_LISTS) {
    const list = value[key];
    if (Array.isArray(list)) for (const item of list) references(item, found);
  }
  for (const key of SUBSCHEMA_MAPS) {
    const map = value[key];
    if (isRecord(map)) for (const item of Object.values(map)) references(item, found);
  }
  return found;
}

const localName = ($ref: unknown) => ($ref === ROOT ? ROOT : definitionName($ref));
const invented = (name: string) => name === ROOT || /^__schema\d*$/.test(name);

export class OpenApiSchemas {
  private readonly shared = new Map<string, Shared>();

  /** Move what a converted schema defines into the document, and return the rest of it. */
  take(converted: Schema, io: Direction): Schema {
    const { $defs: _, ...root } = converted;
    const local = this.definitions(converted);
    const used = this.reachable(root, local);
    if (!used.has(ROOT)) {
      this.move(root, used, local, io);
      return root;
    }
    // A recursive schema without a name refers to its own root, which has just moved.
    const reference = { $ref: ROOT };
    this.move(reference, used, local, io);
    return reference;
  }

  /** The top-level fields of a converted schema, their references followed. */
  fields(converted: Schema, io: Direction): JsonSchemaField[] {
    const fields = jsonSchemaFields(converted);
    const kept = { allOf: fields.map((field) => field.schema) };
    const local = this.definitions(converted);
    this.move(kept, this.reachable(kept, local), local, io);
    return fields;
  }

  private definitions(converted: Schema) {
    const { $defs: _, $schema: __, ...bare } = converted;
    const local = new Map<string, Schema>([[ROOT, bare]]);
    for (const [name, schema] of Object.entries(definitionsOf(converted)))
      if (isRecord(schema)) local.set(name, schema);
    return local;
  }

  /** Every definition a schema leads to. */
  private reachable(from: Schema, local: ReadonlyMap<string, Schema>) {
    const seen = new Set<string>();
    const visit = (schema: Schema) => {
      for (const { $ref } of references(schema)) {
        const name = localName($ref);
        const target = name === undefined ? undefined : local.get(name);
        if (name === undefined || !target || seen.has(name)) continue;
        seen.add(name);
        visit(target);
      }
    };
    visit(from);
    return seen;
  }

  private move(
    root: Schema,
    used: ReadonlySet<string>,
    local: ReadonlyMap<string, Schema>,
    io: Direction,
  ) {
    const targets = new Map<string, Shared>();
    for (const name of used) {
      const schema = local.get(name);
      if (!schema) continue;
      const key = this.identity(name, local);
      const entry: Shared = this.shared.get(key) ?? {
        name: invented(name) ? '' : name,
        schema,
        directions: new Set(),
        references: [],
        loose: key.replaceAll(',"additionalProperties":false', ''),
      };
      entry.directions.add(io);
      this.shared.set(key, entry);
      targets.set(name, entry);
    }
    const follow = (schema: Schema) => {
      for (const reference of references(schema)) {
        const name = localName(reference.$ref);
        if (name !== undefined) targets.get(name)?.references.push(reference);
      }
    };
    for (const entry of targets.values()) follow(entry.schema);
    follow(root);
  }

  /**
   * A definition with everything it leads to, written so that a name Zod
   * invented does not count: equal names do not make equal schemas, and
   * different invented ones may be one schema.
   */
  private identity(start: string, local: ReadonlyMap<string, Schema>) {
    const order = [start];
    const parts: string[] = [];
    for (let index = 0; index < order.length; index += 1) {
      const name = order[index] ?? '';
      const text = JSON.stringify(local.get(name), (key, value: unknown) => {
        const target = key === '$ref' ? localName(value) : undefined;
        if (target === undefined || !local.has(target)) return value;
        if (!order.includes(target)) order.push(target);
        return `@${order.indexOf(target)}`;
      });
      parts.push(`${invented(name) ? '' : JSON.stringify(name)}${text}`);
    }
    return parts.join('\n');
  }

  /** Name every shared schema, point the references at it, and return them by name. */
  settle(): Record<string, Schema> {
    const groups = new Map<string, Shared[]>();
    for (const entry of this.shared.values())
      groups.set(entry.loose, [...(groups.get(entry.loose) ?? []), entry]);
    // A response closes an object its request leaves open. The open form is true of both.
    const merged = [...groups.values()].flatMap((entries) => {
      const [first, second, ...rest] = entries;
      if (!first || !second || rest.length) return entries;
      const input = entries.find((entry) => !entry.directions.has('output'));
      const output = entries.find((entry) => !entry.directions.has('input'));
      if (!input || !output) return entries;
      return [
        {
          ...input,
          directions: new Set<Direction>(['input', 'output']),
          references: [...input.references, ...output.references],
        },
      ];
    });
    // The response side keeps the plain name when the two sides do differ.
    merged.sort(
      (a, b) => Number(b.directions.has('output')) - Number(a.directions.has('output')),
    );
    const settled: Record<string, Schema> = {};
    for (const { name, schema, directions, references: pointing } of merged) {
      const given = name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'Schema';
      const base =
        Object.hasOwn(settled, given) && !directions.has('output')
          ? `${given}Input`
          : given;
      let unique = base;
      for (let copy = 2; Object.hasOwn(settled, unique); copy += 1)
        unique = `${base}${copy}`;
      settled[unique] = schema;
      for (const reference of pointing) reference.$ref = COMPONENTS + unique;
    }
    return Object.fromEntries(
      Object.entries(settled).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  }
}
