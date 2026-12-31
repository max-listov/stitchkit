/**
 * The fields of route params are read from the definition of the schema. JSON Schema tells the same ones, so it is
 * what the reading is held against here; a page that declares a contract does not carry its converter.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { inputFields } from '../src/internal/input-fields';
import { dereferenced } from '../src/internal/json-schema-ref';
import { isRecord } from '../src/internal/typed';

const ID = z.object({ id: z.string() });
const OPEN = z.object({ id: z.string(), page: z.number().optional() });
const EXTRA = z.object({ extra: z.string().default('a') });

interface Tree {
  id: string;
  next?: Tree | undefined;
}
const TREE: z.ZodType<Tree> = z.lazy(() =>
  z.object({ id: z.string(), next: TREE.optional() }),
);

const OBJECTS: Record<string, z.ZodType> = {
  plain: OPEN,
  strict: z.strictObject({ id: z.string() }),
  loose: z.looseObject({ id: z.string() }),
  catchall: ID.catchall(z.number()),
  extended: ID.extend({ page: z.string() }),
  picked: OPEN.pick({ page: true }),
  partial: OPEN.partial(),
  empty: z.object({}),
  refined: OPEN.refine(() => true),
  checked: OPEN.superRefine(() => undefined),
  described: OPEN.describe('Which one'),
  branded: OPEN.brand<'Params'>(),
  'with an id': OPEN.meta({ id: 'RouteParamsFieldsOpen' }),
  optional: OPEN.optional(),
  'non-optional': OPEN.optional().nonoptional(),
  default: OPEN.default({ id: 'a' }),
  prefault: OPEN.prefault({ id: 'a' }),
  catch: OPEN.catch({ id: 'a' }),
  readonly: OPEN.readonly(),
  promise: z.promise(OPEN),
  'pipe into another object': ID.pipe(z.object({ id: z.string(), more: z.string() })),
  'transform of the whole': OPEN.transform(({ id }) => id),
  preprocess: z.preprocess((value) => value, OPEN),
  codec: z.codec(OPEN, z.string(), {
    decode: ({ id }) => id,
    encode: (id) => ({ id }),
  }),
  lazy: z.lazy(() => OPEN),
  recursive: TREE,
  intersection: z.intersection(ID, EXTRA),
  'intersection on one name': z.intersection(ID, OPEN),
  'intersection of three': ID.and(EXTRA).and(z.object({ last: z.string() })),
  'intersection, described': z.intersection(ID, EXTRA).describe('Both'),
  'intersection, readonly': z.intersection(ID, EXTRA).readonly(),
  'intersection of wrapped objects': z.intersection(
    ID.optional(),
    z.lazy(() => EXTRA),
  ),
  'every kind of field': z.object({
    date: z.coerce.date(),
    number: z.coerce.number(),
    big: z.bigint(),
    choice: z.enum(['a', 'b']),
    any: z.any(),
    unknown: z.unknown(),
    missing: z.undefined(),
    maybe: z.string().optional(),
    exact: z.string().exactOptional(),
    nullable: z.string().nullable(),
    nullish: z.string().nullish(),
    defaulted: z.string().default('a'),
    prefaulted: z.string().prefault('a'),
    caught: z.string().catch('a'),
    caughtOptional: z.string().optional().catch('a'),
    transformed: z.string().transform(Number),
    transformedOptional: z.string().optional().transform(String),
    preprocessed: z.preprocess(String, z.string()),
    preprocessedOptional: z.preprocess(String, z.string().optional()),
    piped: z.string().optional().pipe(z.any()),
    lazy: z.lazy(() => z.string()),
    lazyOptional: z.lazy(() => z.string().optional()),
    union: z.union([z.string(), z.undefined()]),
    readonly: z.string().optional().readonly(),
    required: z.string().optional().nonoptional(),
    custom: z.custom<string>(),
  }),
};

const LOOP: z.ZodType = z.lazy(() => LOOP);
const NO_OBJECTS: Record<string, z.ZodType> = {
  string: z.string(),
  any: z.any(),
  array: z.array(ID),
  record: z.record(z.string(), z.string()),
  'record of named keys': z.record(z.enum(['id']), z.string()),
  map: z.map(z.string(), z.string()),
  nullable: OPEN.nullable(),
  union: z.union([ID, OPEN]),
  'union by a field': z.discriminatedUnion('id', [
    z.object({ id: z.literal('a') }),
    z.object({ id: z.literal('b') }),
  ]),
  'transform alone': z.transform((value) => value),
  'lazy that returns itself': LOOP,
  'intersection with a record': ID.and(z.record(z.string(), z.string())),
  'intersection with a union': ID.and(z.union([ID, EXTRA])),
  'intersection with a described object': ID.and(EXTRA.describe('More')),
  'intersection with a refined described object': ID.and(
    EXTRA.describe('More').refine(() => true),
  ),
  'intersection with a named object': ID.and(
    z.object({ extra: z.string() }).meta({ id: 'RouteParamsFieldsExtra' }),
  ),
  'intersection with a readonly object': ID.and(EXTRA.readonly()),
};

function convertedFields(schema: z.ZodType) {
  const json = dereferenced(
    z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }),
  );
  if (!isRecord(json.properties)) return undefined;
  return {
    names: new Set(Object.keys(json.properties)),
    required: new Set(z.array(z.string()).parse(json.required ?? [])),
  };
}

function readFields(schema: z.ZodType) {
  const read = inputFields(schema);
  return read && { names: new Set(read.names), required: new Set(read.required) };
}

describe('the fields of route params', () => {
  test.each(Object.keys(OBJECTS))('%s: as its JSON Schema has them', (name) => {
    const schema = OBJECTS[name] ?? z.never();
    expect(convertedFields(schema)).toBeDefined();
    expect(readFields(schema)).toEqual(convertedFields(schema));
  });

  test.each(Object.keys(NO_OBJECTS))('%s: no object, as before', (name) => {
    const schema = NO_OBJECTS[name] ?? OPEN;
    expect(convertedFields(schema)).toBeUndefined();
    expect(readFields(schema)).toBeUndefined();
  });
});

const PACKAGE = resolve(import.meta.dir, '..');
const Metafile = z.object({
  outputs: z.record(
    z.string(),
    z.object({ inputs: z.record(z.string(), z.object({ bytesInOutput: z.number() })) }),
  ),
});

/** Whether the bundle of this source has the list of all converters, which only `z.toJSONSchema` uses. */
async function carriesConverter(directory: string, source: string): Promise<boolean> {
  const entry = join(directory, 'entry.ts');
  writeFileSync(entry, source);
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    metafile: true,
  });
  const { outputs } = Metafile.parse(built.metafile);
  // The bundle has to be a real one.
  expect(
    Object.values(outputs).some(({ inputs }) =>
      Object.keys(inputs).some((path) => path.endsWith('/zod/v4/core/schemas.js')),
    ),
  ).toBe(true);
  const text = await built.outputs[0]?.text();
  return /\ballProcessors\b/.test(text ?? '');
}

test('a page that declares a contract and calls it has no JSON Schema converter', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stitchkit-contract-page-'));
  const from = (path: string) => JSON.stringify(join(PACKAGE, 'src/entrypoints', path));
  const zod = JSON.stringify(Bun.resolveSync('zod', PACKAGE));
  const page = `
    import { z } from ${zod};
    import { defineContract } from ${from('contract.ts')};
    import { createHttpClient, createClient } from ${from('index.ts')};
    const contract = defineContract({ prefix: 'a' }, { read: {
      method: 'GET', path: '/:id', desc: 'Read', params: z.object({ id: z.string() }),
    } });
    globalThis.kept = [contract, createHttpClient, createClient];
  `;
  try {
    expect(await carriesConverter(directory, page)).toBe(false);
    // The control: this is what the check has to see.
    expect(
      await carriesConverter(directory, `${page}\nglobalThis.more = z.toJSONSchema;`),
    ).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
