/** What a window needs to draw the field of a setting, read from its schema. */
import { z } from 'zod';
import { definitionName } from '../internal/json-schema-ref';
import { isRecord } from '../internal/typed';
import { toJsonSchemaReadonly } from '../json-schema/json-schema';

const about = {
  /** From `.meta({ title })` of the schema. */
  title: z.string().optional(),
  /** From `.describe()` of the schema. */
  description: z.string().optional(),
  /** The value may be left out. */
  optional: z.literal(true).optional(),
  /** The value may be `null`. */
  nullable: z.literal(true).optional(),
};
const count = z.int().optional();
const bound = z.number().optional();

/**
 * How a value is given: one of the kinds a window has a field for. A `list`, `entries` (a record),
 * an `object` and `either` (one of several kinds) hold other values, told in the parts beside it.
 * `unknown` is a schema this version cannot name; a window must not offer a text field for it.
 */
export const SettingKindSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('toggle'), ...about }),
  z.object({
    type: z.literal('choice'),
    options: z.array(z.union([z.string(), z.number(), z.boolean()])),
    ...about,
  }),
  z.object({
    type: z.literal('number'),
    whole: z.boolean(),
    min: bound,
    max: bound,
    /** The value is greater than this one. */
    above: bound,
    /** The value is less than this one. */
    below: bound,
    step: bound,
    ...about,
  }),
  z.object({
    type: z.literal('text'),
    minLength: count,
    maxLength: count,
    /** The name JSON Schema has for it: `uri`, `email`, `duration`, `date-time`. */
    format: z.string().optional(),
    ...about,
  }),
  z.object({ type: z.literal('list'), minItems: count, maxItems: count, ...about }),
  z.object({
    type: z.literal('entries'),
    /** The only names an entry may have. */
    keys: z.array(z.string()).optional(),
    ...about,
  }),
  z.object({ type: z.literal('object'), ...about }),
  z.object({ type: z.literal('either'), ...about }),
  z.object({ type: z.literal('unknown'), ...about }),
]);
/** One answer of {@link SettingKindSchema}: which field a window draws, and its bounds. */
export type SettingKind = z.output<typeof SettingKindSchema>;

/**
 * A value inside a setting. The parts are one flat list, so a client in a language without recursive
 * types reads them too: `holder` is the place of what it lies in, 0 for the setting itself and N for the Nth part.
 */
export const SettingPartSchema = z.object({
  holder: z.int(),
  /** The name of the field, in an `object`. Items, entries and the kinds of an `either` have none. */
  field: z.string().optional(),
  kind: SettingKindSchema,
});
/** One value inside a setting, as {@link SettingPartSchema} describes it. */
export type SettingPart = z.output<typeof SettingPartSchema>;

export interface SettingShape {
  readonly kind: SettingKind;
  readonly parts?: SettingPart[];
}

type Document = Readonly<Record<string, unknown>>;
type About = Pick<SettingKind, 'title' | 'description' | 'optional' | 'nullable'>;
type Option = string | number | boolean;

const numberIn = (value: unknown) => (typeof value === 'number' ? value : undefined);
const textIn = (value: unknown) => (typeof value === 'string' ? value : undefined);
const listIn = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];
const isOption = (value: unknown): value is Option =>
  ['string', 'number', 'boolean'].includes(typeof value);

/** Every member that says something. */
function told<T extends object>(kind: T): T {
  for (const [name, value] of Object.entries(kind))
    if (value === undefined) Reflect.deleteProperty(kind, name);
  return kind;
}

/** The literals a schema spells; `undefined` when it holds more than literals. */
function literalsOf(schema: Document): readonly unknown[] | undefined {
  if (Object.hasOwn(schema, 'const')) return [schema.const];
  if (Array.isArray(schema.enum)) return schema.enum;
  return schema.type === 'null' ? [null] : undefined;
}

function numberKind(schema: Document, more: About): SettingKind {
  const whole = schema.type === 'integer';
  // Zod writes the ends of the safe integers for every whole number; they are no choice of the program.
  const said = (value: unknown) => {
    const limit = numberIn(value);
    return limit !== undefined && Math.abs(limit) === Number.MAX_SAFE_INTEGER
      ? undefined
      : limit;
  };
  return told({
    type: 'number',
    whole,
    min: said(schema.minimum),
    max: said(schema.maximum),
    above: numberIn(schema.exclusiveMinimum),
    below: numberIn(schema.exclusiveMaximum),
    step: numberIn(schema.multipleOf),
    ...more,
  });
}

class ShapeReader {
  readonly parts: SettingPart[] = [];
  /** The named schemas being read: one that holds itself has no end. */
  private readonly open = new Set<string>();

  constructor(private readonly definitions: Document) {}

  /** `at` is the place this value has in the list: 0 for the setting, N for the Nth part. */
  read(given: unknown, more: About, at: number): SettingKind {
    if (!isRecord(given)) return { type: 'unknown', ...more };
    const own = told({
      ...more,
      title: textIn(given.title) ?? more.title,
      description: textIn(given.description) ?? more.description,
    });
    if (typeof given.$ref !== 'string') return this.unnamed(given, own, at);
    const name = definitionName(given.$ref);
    if (name === undefined || this.open.has(name)) return { type: 'unknown', ...own };
    this.open.add(name);
    const kind = this.read(this.definitions[name], own, at);
    this.open.delete(name);
    return kind;
  }

  private unnamed(schema: Document, more: About, at: number): SettingKind {
    const literals = literalsOf(schema);
    if (literals !== undefined) return this.choice(literals, more);
    const kinds = schema.anyOf ?? schema.oneOf;
    if (Array.isArray(kinds)) return this.either(kinds, more, at);
    if (Array.isArray(schema.type))
      return this.either(
        schema.type.map((type: unknown) => ({ ...schema, type })),
        more,
        at,
      );
    return this.typed(schema, more, at);
  }

  private typed(schema: Document, more: About, at: number): SettingKind {
    switch (schema.type) {
      case 'boolean':
        return { type: 'toggle', ...more };
      case 'integer':
      case 'number':
        return numberKind(schema, more);
      case 'string':
        return told({
          type: 'text',
          minLength: numberIn(schema.minLength),
          maxLength: numberIn(schema.maxLength),
          format: textIn(schema.format),
          ...more,
        });
      case 'array':
        // A tuple has another kind at every place, which a list of one kind would not tell.
        if (Array.isArray(schema.prefixItems)) return { type: 'unknown', ...more };
        this.hold(at, schema.items);
        return told({
          type: 'list',
          minItems: numberIn(schema.minItems),
          maxItems: numberIn(schema.maxItems),
          ...more,
        });
      case 'object':
        return this.object(schema, more, at);
      default:
        return { type: 'unknown', ...more };
    }
  }

  private object(schema: Document, more: About, at: number): SettingKind {
    if (!isRecord(schema.properties)) {
      const names = isRecord(schema.propertyNames)
        ? literalsOf(schema.propertyNames)
        : undefined;
      this.hold(at, schema.additionalProperties);
      return told({
        type: 'entries',
        keys: names?.filter((name) => typeof name === 'string'),
        ...more,
      });
    }
    const required = listIn(schema.required);
    for (const [field, value] of Object.entries(schema.properties))
      this.hold(at, value, field, required.includes(field) ? {} : { optional: true });
    return { type: 'object', ...more };
  }

  private choice(literals: readonly unknown[], more: About): SettingKind {
    const options = [...new Set(literals.filter(isOption))];
    const own: About = literals.includes(null) ? { ...more, nullable: true } : more;
    return options.length === 0
      ? { type: 'unknown', ...own }
      : { type: 'choice', options, ...own };
  }

  private either(given: readonly unknown[], more: About, at: number): SettingKind {
    const isNull = (kind: unknown) => isRecord(kind) && kind.type === 'null';
    const kinds = given.filter((kind) => !isNull(kind));
    const own: About = kinds.length < given.length ? { ...more, nullable: true } : more;
    if (kinds.length === 1) return this.read(kinds[0], own, at);
    // Words written as a union are the choice they spell.
    const spelled = kinds.map((kind) => (isRecord(kind) ? literalsOf(kind) : undefined));
    if (spelled.length > 0 && spelled.every((literals) => literals !== undefined))
      return this.choice(spelled.flat(), own);
    for (const kind of kinds) this.hold(at, kind);
    return { type: 'either', ...own };
  }

  /** Adds what the value at `holder` holds. The place is taken first: what is inside names it. */
  private hold(holder: number, schema: unknown, field?: string, more: About = {}): void {
    const part: SettingPart = { holder, kind: { type: 'unknown' } };
    if (field !== undefined) part.field = field;
    this.parts.push(part);
    part.kind = this.read(schema, more, this.parts.length);
  }
}

const shapes = new WeakMap<z.ZodType, SettingShape>();

/** The kind of a schema as the value is given, before a transform, and what is inside of it. */
export function settingShape(schema: z.ZodType): SettingShape {
  const shape = shapes.get(schema) ?? read(schema);
  shapes.set(schema, shape);
  // The caller owns its answer: what it changes there is not told to the next one.
  return structuredClone(shape);
}

function read(schema: z.ZodType): SettingShape {
  let document: Document;
  try {
    // In a field, because only a field says whether the value may be left out.
    document = toJsonSchemaReadonly(z.object({ value: schema }), 'input', 'any');
  } catch {
    // The settings work without a window, so a schema nobody can describe does not take the list away.
    return { kind: { type: 'unknown' } };
  }
  const { properties, required, $defs } = document;
  const reader = new ShapeReader(isRecord($defs) ? $defs : {});
  const kind = reader.read(
    isRecord(properties) ? properties.value : undefined,
    listIn(required).includes('value') ? {} : { optional: true },
    0,
  );
  return { kind, ...(reader.parts.length > 0 && { parts: reader.parts }) };
}
