import { expect, test } from 'bun:test';
import { z } from 'zod';
import { defineContract, type EndpointDef } from '../src/entrypoints/contract';
import {
  generateOpenApiDocument,
  implement,
  type OpenApiConfig,
} from '../src/entrypoints/server';
import { jsonSchemaFields, toJsonSchema } from '../src/json-schema/json-schema';

function documentOf(
  endpoints: Record<string, EndpointDef>,
  config: Partial<OpenApiConfig> = {},
) {
  const contract = defineContract({ prefix: 'demo' }, endpoints);
  const handlers = Object.fromEntries(
    Object.keys(endpoints).map((key) => [key, () => undefined]),
  );
  const service = implement(contract, handlers);
  return generateOpenApiDocument({
    info: { title: 'Demo', version: '1' },
    services: [service],
    ...config,
  });
}

/** Every reference of a document, resolved from its root as a reader of OpenAPI does. */
function resolved(document: unknown) {
  const found: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value !== 'object' || value === null) return;
    if ('$ref' in value && typeof value.$ref === 'string') {
      const target = value.$ref
        .replace(/^#\//, '')
        .split('/')
        .reduce<unknown>(
          (at, key) =>
            typeof at === 'object' && at !== null ? Reflect.get(at, key) : undefined,
          document,
        );
      if (target === undefined) throw new Error(`${value.$ref} leads nowhere`);
      found.push(value.$ref);
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(document);
  return found;
}

const user = z
  .object({ name: z.string(), role: z.string().default('x') })
  .meta({ id: 'User' });
const post = { method: 'POST', path: '/a', desc: 'A' } as const;

test('a schema with an id stands once, and every reference to it resolves', () => {
  const document = documentOf({
    list: { ...post, output: z.object({ first: user, all: z.array(user) }) },
    get: { ...post, path: '/b', output: user },
    put: { ...post, path: '/c', input: user, output: z.string() },
  });
  expect(resolved(document).sort()).toEqual([
    '#/components/schemas/User',
    '#/components/schemas/User',
    '#/components/schemas/User',
    '#/components/schemas/UserInput',
  ]);
  const schemas = document.components?.schemas ?? {};
  expect(Object.keys(schemas)).toEqual(['User', 'UserInput']);
  expect(schemas.User?.required).toEqual(['name', 'role']);
  expect(schemas.UserInput?.required).toEqual(['name']);
  expect(JSON.stringify(document)).not.toContain('$defs');
});

test('recursive schemas resolve, and different ones under one invented name stay apart', () => {
  type Tree = { children: Tree[] };
  const tree: z.ZodType<Tree> = z.lazy(() => z.object({ children: z.array(tree) }));
  type Chain = { next?: Chain };
  const chain: z.ZodType<Chain> = z.lazy(() => z.object({ next: chain.optional() }));
  const document = documentOf({
    tree: { ...post, output: tree },
    trees: { ...post, path: '/b', output: z.object({ a: tree, b: tree }) },
    chain: { ...post, path: '/c', output: z.object({ a: chain, b: chain }) },
  });
  expect(resolved(document).length).toBeGreaterThan(5);
  const bodies = Object.values(document.components?.schemas ?? {}).map((schema) =>
    Object.keys(schema.properties ?? {}).join(),
  );
  expect(new Set(bodies)).toEqual(new Set(['children', 'next']));
});

test('a hidden operation leaves nothing among the shared schemas', () => {
  const secret = z.object({ key: z.string() }).meta({ id: 'Secret' });
  const document = documentOf(
    {
      open: { ...post, output: user },
      hidden: { ...post, path: '/b', output: secret },
    },
    { includeMethod: (method) => method.key !== 'hidden' },
  );
  expect(Object.keys(document.components?.schemas ?? {})).toEqual(['User']);
  expect(JSON.stringify(document)).not.toContain('Secret');
});

test('a query, a body and a multipart form read the fields of an input with an id', () => {
  const filter = z
    .object({ text: z.string(), by: user.optional() })
    .meta({ id: 'Filter' });
  const document = documentOf({
    find: { method: 'GET', path: '/a', desc: 'Find', input: filter, output: z.string() },
    save: { ...post, input: filter, output: z.string() },
    upload: {
      ...post,
      path: '/b',
      input: filter,
      multipart: { files: { file: {} } },
      output: z.string(),
    },
  });
  resolved(document);
  const { get, post: save } = document.paths['/demo/a'] ?? {};
  expect(get).toMatchObject({
    parameters: [{ name: 'text', required: true }, { name: 'by' }],
  });
  expect(save).toMatchObject({ requestBody: { required: true } });
  expect(JSON.stringify(document.paths['/demo/b'])).toContain(
    '"required":["text","file"]',
  );
});

test('a document without shared schemas has no components', () => {
  expect(
    documentOf({ a: { ...post, output: z.object({ a: z.string() }) } }).components,
  ).toBe(undefined);
});

test('the fields of a schema with an id are its own', () => {
  expect(
    jsonSchemaFields(toJsonSchema(user, 'input')).map((field) => field.name),
  ).toEqual(['name', 'role']);
});

test('a field called like a keyword, an id with a slash and a literal like a reference', () => {
  const slashed = z.object({ x: z.string() }).meta({ id: 'a/b~c' });
  const document = documentOf({
    get: {
      ...post,
      output: z.object({
        default: user,
        enum: slashed,
        note: z.string().default('#/$defs/User'),
        like: z.object({ $ref: z.string() }).default({ $ref: '#/$defs/User' }),
      }),
    },
  });
  expect(Object.keys(document.components?.schemas ?? {}).sort()).toEqual([
    'User',
    'a_b_c',
  ]);
  const body = JSON.stringify(document.paths['/demo/a']);
  expect(body).toContain('"default":{"$ref":"#/components/schemas/User"}');
  expect(body).toContain('"enum":{"$ref":"#/components/schemas/a_b_c"}');
  expect(body).toContain('"default":{"$ref":"#/$defs/User"}');
});

test('the two sides of a schema without a default are one schema', () => {
  const plain = z.object({ a: z.string() }).meta({ id: 'Plain' });
  const document = documentOf({ put: { ...post, input: plain, output: plain } });
  expect(document.components?.schemas).toEqual({
    Plain: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
  });
});

test('one recursive schema is one component, wherever it was met first', () => {
  type Tree = { children: Tree[] };
  const tree: z.ZodType<Tree> = z.lazy(() => z.object({ children: z.array(tree) }));
  const document = documentOf({
    root: { ...post, output: tree },
    inside: { ...post, path: '/b', output: z.object({ a: tree, b: tree }) },
  });
  resolved(document);
  expect(Object.keys(document.components?.schemas ?? {})).toEqual(['Schema']);
});

test('equal ids that lead to different schemas stay apart', () => {
  const page = (item: z.ZodType) => z.object({ item }).meta({ id: 'Page' });
  const item = (shape: z.ZodRawShape) => z.object(shape).meta({ id: 'Item' });
  const document = documentOf({
    a: { ...post, output: page(item({ a: z.string() })) },
    b: { ...post, path: '/b', output: page(item({ b: z.string() })) },
  });
  resolved(document);
  expect(Object.keys(document.components?.schemas ?? {})).toEqual([
    'Item',
    'Item2',
    'Page',
    'Page2',
  ]);
});

test('intersections and unions of schemas with an id keep their fields', () => {
  const left = z.object({ a: z.string() }).meta({ id: 'Left' });
  const right = z.object({ b: z.string() }).meta({ id: 'Right' });
  const document = documentOf({
    find: {
      method: 'GET',
      path: '/a',
      desc: 'Find',
      input: left.and(right),
      output: z.string(),
    },
    save: { ...post, input: left.and(right), output: z.string() },
  });
  expect(document.paths['/demo/a']?.get).toMatchObject({
    parameters: [
      { name: 'a', required: true },
      { name: 'b', required: true },
    ],
  });
  expect(document.paths['/demo/a']?.post).toMatchObject({
    requestBody: { required: true },
  });
  expect(
    jsonSchemaFields(toJsonSchema(left.and(right), 'input', 'throw', 'draft-07')).map(
      (field) => field.name,
    ),
  ).toEqual(['a', 'b']);
});

test('path parameters may be a schema with an id', () => {
  const params = z.object({ id: z.string() }).meta({ id: 'Params' });
  const document = documentOf({
    get: { method: 'GET', path: '/:id', desc: 'Get', params, output: z.string() },
  });
  expect(document.paths['/demo/{id}']?.get).toMatchObject({
    parameters: [{ name: 'id' }],
  });
});
