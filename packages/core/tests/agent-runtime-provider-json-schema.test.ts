import { describe, expect, test } from 'bun:test';
import type { AgentModelRequest } from '../src/agent-runtime/providers/models-driver';
import {
  normalizeOpenAiJsonSchema,
  prepareAnthropicJsonSchema,
} from '../src/agent-runtime/providers/provider-json-schema';
import { anthropicProvider } from '../src/entrypoints/agent-runtime/anthropic';
import { openAiProvider } from '../src/entrypoints/agent-runtime/openai';
import { openRouterProvider } from '../src/entrypoints/agent-runtime/openrouter';
import { isRecord } from '../src/internal/typed';
import { flattenToolJsonSchema, freezeToolJsonSchema } from '../src/tools/schema/flatten';

const KEYWORD_PROPERTY_NAMES = [
  'pattern',
  'minimum',
  'maximum',
  'minLength',
  'examples',
  'type',
  'description',
  '$schema',
  'propertyNames',
  '$ref',
  'oneOf',
  'default',
] as const;

const LITERAL_DEFAULT_VALUE = {
  minimum: 5,
  $ref: '#',
  propertyNames: ['a', 'b'],
  $schema: 'literal-schema-value',
  examples: ['keep-me'],
  type: 'object',
  additionalProperties: { nested: true },
  oneOf: [
    {
      type: 'object',
      properties: { kind: { const: 'a' }, x: { type: 'string' } },
      required: ['kind', 'x'],
    },
    {
      type: 'object',
      properties: { kind: { const: 'b' }, y: { type: 'number' } },
      required: ['kind', 'y'],
    },
  ],
};

function makeKeywordNamedSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      pattern: { type: 'string', pattern: '^[a-z]+$' },
      minimum: { type: 'number', minimum: 0 },
      maximum: { type: 'number', maximum: 100 },
      minLength: { type: 'integer', minimum: 1 },
      examples: {
        type: 'array',
        items: { type: 'string' },
        examples: [['alpha']],
      },
      type: { type: 'string' },
      description: { type: 'string', minLength: 2 },
      $schema: { type: 'string' },
      propertyNames: { type: 'array', items: { type: 'string' } },
      $ref: { type: 'string' },
      oneOf: { type: 'string' },
      default: {
        type: 'object',
        properties: {
          minimum: { type: 'number' },
          $ref: { type: 'string' },
        },
        required: ['minimum', '$ref'],
      },
    },
    required: ['pattern', 'type', 'description'],
    default: structuredClone(LITERAL_DEFAULT_VALUE),
  };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected ${label} to be a record, got ${JSON.stringify(value)}`);
  }
  return value;
}

function firstArrayRecord(value: unknown, label: string): Record<string, unknown> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      `Expected ${label} to be a non-empty array, got ${JSON.stringify(value)}`,
    );
  }
  return asRecord(value[0], `${label}[0]`);
}

function makeCapturingFetch(responsePayload: Record<string, unknown>): {
  readonly bodies: Record<string, unknown>[];
  readonly fetcher: typeof fetch;
} {
  const bodies: Record<string, unknown>[] = [];
  const fetcher = Object.assign(
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const rawBody =
        input instanceof Request ? await input.text() : String(init?.body ?? '{}');
      bodies.push(asRecord(JSON.parse(rawBody), 'request body'));
      return Response.json(responsePayload);
    },
    { preconnect: (): void => undefined },
  );
  return { bodies, fetcher };
}

function makeBaseRequest(overrides: Partial<AgentModelRequest> = {}): AgentModelRequest {
  return {
    instructions: [{ role: 'system', content: 'Return JSON.' }],
    messages: [{ role: 'user', content: 'Go.' }],
    tools: [],
    settings: { maxOutputTokens: 1024 },
    correlation: { conversationId: 'conv-kw', attemptId: 'att-kw', step: 1 },
    ...overrides,
  };
}

async function drainParts(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _part of iterable) {
    // consume stream
  }
}

function assertOpenAiWireSchema(schema: Record<string, unknown>): void {
  expect(schema.$schema).toBeUndefined();
  expect(schema.additionalProperties).toBe(false);
  expect(schema.default).toEqual(LITERAL_DEFAULT_VALUE);
  expect(schema.required).toEqual([...KEYWORD_PROPERTY_NAMES]);

  const props = asRecord(schema.properties, 'wire properties');
  expect(Object.keys(props)).toEqual([...KEYWORD_PROPERTY_NAMES]);
  expect(props.pattern).toEqual({ type: 'string', pattern: '^[a-z]+$' });
  expect(props.minimum).toEqual({ type: ['number', 'null'], minimum: 0 });
  expect(props.maximum).toEqual({ type: ['number', 'null'], maximum: 100 });
  expect(props.minLength).toEqual({ type: ['integer', 'null'], minimum: 1 });
  expect(props.examples).toEqual({ type: ['array', 'null'], items: { type: 'string' } });
  expect(props.type).toEqual({ type: 'string' });
  expect(props.description).toEqual({ type: 'string', minLength: 2 });
  expect(props.$schema).toEqual({ type: ['string', 'null'] });
  expect(props.propertyNames).toEqual({
    type: ['array', 'null'],
    items: { type: 'string' },
  });
  expect(props.$ref).toEqual({ type: ['string', 'null'] });
  expect(props.oneOf).toEqual({ type: ['string', 'null'] });
  expect(props.default).toEqual({
    type: ['object', 'null'],
    properties: {
      minimum: { type: 'number' },
      $ref: { type: 'string' },
    },
    required: ['minimum', '$ref'],
    additionalProperties: false,
  });
}

function assertAnthropicWireSchema(schema: Record<string, unknown>): void {
  expect(schema.$schema).toBeUndefined();
  expect(schema.additionalProperties).toBe(false);
  expect(schema.default).toEqual(LITERAL_DEFAULT_VALUE);
  expect(schema.required).toEqual(['pattern', 'type', 'description']);

  const props = asRecord(schema.properties, 'wire properties');
  expect(Object.keys(props)).toEqual([...KEYWORD_PROPERTY_NAMES]);
  expect(props.pattern).toEqual({
    type: 'string',
    description: 'Constraints: pattern="^[a-z]+$"',
  });
  expect(props.minimum).toEqual({
    type: 'number',
    description: 'Constraints: minimum=0',
  });
  expect(props.maximum).toEqual({
    type: 'number',
    description: 'Constraints: maximum=100',
  });
  expect(props.minLength).toEqual({
    type: 'integer',
    description: 'Constraints: minimum=1',
  });
  expect(props.examples).toEqual({
    type: 'array',
    items: { type: 'string' },
    examples: [['alpha']],
  });
  expect(props.type).toEqual({ type: 'string' });
  expect(props.description).toEqual({
    type: 'string',
    description: 'Constraints: minLength=2',
  });
  expect(props.$schema).toEqual({ type: 'string' });
  expect(props.propertyNames).toEqual({
    type: 'array',
    items: { type: 'string' },
  });
  expect(props.$ref).toEqual({ type: 'string' });
  expect(props.oneOf).toEqual({ type: 'string' });
  expect(props.default).toEqual({
    type: 'object',
    properties: {
      minimum: { type: 'number' },
      $ref: { type: 'string' },
    },
    required: ['minimum', '$ref'],
    additionalProperties: false,
  });
}

describe('provider HTTP wire schemas preserve JSON Schema keyword-named properties', () => {
  test('openAiProvider preserves keyword-named properties and literal default in responseFormat and strict tool HTTP bodies', async () => {
    const { bodies, fetcher } = makeCapturingFetch({
      id: 'resp-1',
      model: 'gpt-4.1',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '{}' }],
        },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const driver = openAiProvider({ apiKey: 'sk-test', fetch: fetcher }).create(
      'gpt-4.1',
    );

    const res = await driver.stream(
      makeBaseRequest({
        responseFormat: {
          type: 'json-schema',
          name: 'KeywordProps',
          schema: makeKeywordNamedSchema(),
          strict: true,
        },
        tools: [
          {
            type: 'function',
            name: 'inspect_keywords',
            description: 'Accepts keyword-named fields',
            inputSchema: makeKeywordNamedSchema(),
            strict: true,
          },
        ],
      }),
      new AbortController().signal,
    );
    await drainParts(res.parts);

    expect(bodies).toHaveLength(1);
    const body = asRecord(bodies[0], 'OpenAI request body');
    const textFormat = asRecord(
      asRecord(body.text, 'body.text').format,
      'body.text.format',
    );
    assertOpenAiWireSchema(asRecord(textFormat.schema, 'text.format.schema'));

    const tool = firstArrayRecord(body.tools, 'body.tools');
    expect(tool.strict).toBe(true);
    assertOpenAiWireSchema(asRecord(tool.parameters, 'tools[0].parameters'));
  });

  test('openRouterProvider preserves keyword-named properties and literal default in responseFormat and strict tool HTTP bodies', async () => {
    const { bodies, fetcher } = makeCapturingFetch({
      id: 'gen-1',
      model: 'openai/gpt-4.1',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '{}' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const driver = openRouterProvider({ apiKey: 'sk-or-test', fetch: fetcher }).create(
      'openai/gpt-4.1',
    );

    const res = await driver.stream(
      makeBaseRequest({
        responseFormat: {
          type: 'json-schema',
          name: 'KeywordProps',
          schema: makeKeywordNamedSchema(),
          strict: true,
        },
        tools: [
          {
            type: 'function',
            name: 'inspect_keywords',
            description: 'Accepts keyword-named fields',
            inputSchema: makeKeywordNamedSchema(),
            strict: true,
          },
        ],
      }),
      new AbortController().signal,
    );
    await drainParts(res.parts);

    expect(bodies).toHaveLength(1);
    const body = asRecord(bodies[0], 'OpenRouter request body');
    const responseFormat = asRecord(body.response_format, 'body.response_format');
    const jsonSchema = asRecord(
      responseFormat.json_schema,
      'response_format.json_schema',
    );
    assertOpenAiWireSchema(
      asRecord(jsonSchema.schema, 'response_format.json_schema.schema'),
    );

    const tool = firstArrayRecord(body.tools, 'body.tools');
    const fn = asRecord(tool.function, 'body.tools[0].function');
    expect(fn.strict).toBe(true);
    assertOpenAiWireSchema(asRecord(fn.parameters, 'tools[0].function.parameters'));
  });

  test('anthropicProvider preserves keyword-named properties and literal default in output_config and strict tool HTTP bodies', async () => {
    const { bodies, fetcher } = makeCapturingFetch({
      id: 'msg-1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: '{}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const driver = anthropicProvider({ apiKey: 'sk-ant-test', fetch: fetcher }).create(
      'claude-sonnet-4-5',
    );

    const res = await driver.stream(
      makeBaseRequest({
        responseFormat: {
          type: 'json-schema',
          name: 'KeywordProps',
          schema: makeKeywordNamedSchema(),
          strict: true,
        },
        tools: [
          {
            type: 'function',
            name: 'inspect_keywords',
            description: 'Accepts keyword-named fields',
            inputSchema: makeKeywordNamedSchema(),
            strict: true,
          },
        ],
      }),
      new AbortController().signal,
    );
    await drainParts(res.parts);

    expect(bodies).toHaveLength(1);
    const body = asRecord(bodies[0], 'Anthropic request body');
    const outputConfig = asRecord(body.output_config, 'body.output_config');
    const format = asRecord(outputConfig.format, 'output_config.format');
    assertAnthropicWireSchema(asRecord(format.schema, 'output_config.format.schema'));

    const tool = firstArrayRecord(body.tools, 'body.tools');
    expect(tool.strict).toBe(true);
    assertAnthropicWireSchema(asRecord(tool.input_schema, 'tools[0].input_schema'));
  });
});

describe('structural allowlist traversal edge cases and negative controls', () => {
  test('preserves literal const/enum/example/x-* data while normalizing real subschemas in dependencies and tuple items', () => {
    const literalData = {
      $schema: 'keep',
      propertyNames: { type: 'string' },
      minimum: 10,
      pattern: '(?=lookahead)',
      $ref: '#',
      type: 'object',
      additionalProperties: { dynamic: true },
      oneOf: [{ type: 'string' }, { type: 'number' }],
    };
    const input: Record<string, unknown> = {
      type: 'object',
      properties: {
        tuple: {
          type: 'array',
          items: [
            { type: 'string', minLength: 3, pattern: '(?=abc)def' },
            { type: 'number', minimum: 1 },
          ],
        },
        a: { type: 'string' },
      },
      required: ['tuple', 'a'],
      dependencies: {
        a: ['tuple'],
        tuple: {
          type: 'object',
          properties: { extra: { type: 'string', minLength: 4 } },
          required: ['extra'],
        },
      },
      const: literalData,
      enum: [literalData],
      example: literalData,
      'x-meta': literalData,
      $defs: {
        pattern: {
          type: 'object',
          properties: { minimum: { type: 'number', minimum: 2 } },
          required: ['minimum'],
        },
      },
    };

    const oa = normalizeOpenAiJsonSchema(input, true);
    expect(oa.const).toEqual(literalData);
    expect(oa.enum).toEqual([literalData]);
    expect(oa.example).toEqual(literalData);
    expect(oa['x-meta']).toEqual(literalData);
    const oaProps = asRecord(oa.properties, 'oa.properties');
    expect(asRecord(oaProps.tuple, 'oa.properties.tuple').items).toEqual([
      { type: 'string', minLength: 3 },
      { type: 'number', minimum: 1 },
    ]);
    const oaDeps = asRecord(oa.dependencies, 'oa.dependencies');
    expect(oaDeps.a).toEqual(['tuple']);
    expect(oaDeps.tuple).toEqual({
      type: 'object',
      properties: { extra: { type: 'string', minLength: 4 } },
      required: ['extra'],
      additionalProperties: false,
    });
    const oaDefs = asRecord(oa.$defs, 'oa.$defs');
    expect(oaDefs.pattern).toEqual({
      type: 'object',
      properties: { minimum: { type: 'number', minimum: 2 } },
      required: ['minimum'],
      additionalProperties: false,
    });

    const anth = prepareAnthropicJsonSchema(input);
    expect(anth.const).toEqual(literalData);
    expect(anth.enum).toEqual([literalData]);
    expect(anth.example).toEqual(literalData);
    expect(anth['x-meta']).toEqual(literalData);
    const anthProps = asRecord(anth.properties, 'anth.properties');
    expect(asRecord(anthProps.tuple, 'anth.properties.tuple').items).toEqual([
      { type: 'string', description: 'Constraints: minLength=3, pattern="(?=abc)def"' },
      { type: 'number', description: 'Constraints: minimum=1' },
    ]);
    const anthDeps = asRecord(anth.dependencies, 'anth.dependencies');
    expect(anthDeps.a).toEqual(['tuple']);
    expect(anthDeps.tuple).toEqual({
      type: 'object',
      properties: {
        extra: { type: 'string', description: 'Constraints: minLength=4' },
      },
      required: ['extra'],
      additionalProperties: false,
    });
    const anthDefs = asRecord(anth.$defs, 'anth.$defs');
    expect(anthDefs.pattern).toEqual({
      type: 'object',
      properties: {
        minimum: { type: 'number', description: 'Constraints: minimum=2' },
      },
      required: ['minimum'],
      additionalProperties: false,
    });
  });

  test('prepareAnthropicJsonSchema still rejects real recursive $ref cycles (including inside dependencies) while ignoring literal $ref', () => {
    // Positive: literal $ref in const/enum/default/examples/property name does NOT throw
    expect(() =>
      prepareAnthropicJsonSchema({
        type: 'object',
        properties: { $ref: { type: 'string' } },
        default: { $ref: '#' },
        const: { $ref: '#' },
        enum: [{ $ref: '#' }],
        examples: [{ $ref: '#' }],
      }),
    ).not.toThrow();

    // Negative controls: real cycles still throw TypeError
    expect(() =>
      prepareAnthropicJsonSchema({
        type: 'object',
        properties: { self: { $ref: '#' } },
      }),
    ).toThrow(/recursive \$ref "#"/);

    expect(() =>
      prepareAnthropicJsonSchema({
        type: 'object',
        properties: { a: { type: 'string' } },
        dependencies: {
          a: {
            type: 'object',
            properties: { back: { $ref: '#' } },
          },
        },
      }),
    ).toThrow(/recursive \$ref "#"/);

    expect(() =>
      prepareAnthropicJsonSchema({
        type: 'object',
        properties: { node: { $ref: '#/$defs/Loop' } },
        $defs: {
          Loop: {
            type: 'object',
            properties: { next: { $ref: '#/$defs/Loop' } },
          },
        },
      }),
    ).toThrow(/recursive \$ref "#\/\$defs\/Loop"/);
  });

  test('flattenToolJsonSchema preserves literal default/const/enum/examples/example without flattening them or sharing mutable nodes', () => {
    const unionLikeLiteral = {
      oneOf: [
        {
          type: 'object',
          properties: { kind: { const: 'a' }, x: { type: 'string' } },
          required: ['kind', 'x'],
        },
        {
          type: 'object',
          properties: { kind: { const: 'b' }, y: { type: 'number' } },
          required: ['kind', 'y'],
        },
      ],
    };

    const source: Record<string, unknown> = {
      type: 'object',
      properties: {
        realUnion: structuredClone(unionLikeLiteral),
        oneOf: { type: 'string' },
      },
      required: ['realUnion', 'oneOf'],
      default: structuredClone(unionLikeLiteral),
      const: structuredClone(unionLikeLiteral),
      enum: [structuredClone(unionLikeLiteral)],
      examples: [structuredClone(unionLikeLiteral)],
      example: structuredClone(unionLikeLiteral),
    };

    const flattened = freezeToolJsonSchema(flattenToolJsonSchema(source));

    // Real subschema union IS flattened
    const props = asRecord(flattened.properties, 'flattened.properties');
    const realUnion = asRecord(props.realUnion, 'flattened.properties.realUnion');
    expect(realUnion.type).toBe('object');
    expect(realUnion.oneOf).toBeUndefined();
    expect(props.oneOf).toEqual({ type: 'string' });

    // Literal data keys are NOT flattened
    expect(flattened.default).toEqual(unionLikeLiteral);
    expect(flattened.const).toEqual(unionLikeLiteral);
    expect(flattened.enum).toEqual([unionLikeLiteral]);
    expect(flattened.examples).toEqual([unionLikeLiteral]);
    expect(flattened.example).toEqual(unionLikeLiteral);

    // Freezing the flattened schema must NOT freeze the caller's source objects
    expect(Object.isFrozen(flattened.default)).toBe(true);
    expect(Object.isFrozen(source.default)).toBe(false);
    expect(Object.isFrozen(source.const)).toBe(false);
    expect(Object.isFrozen(source.examples)).toBe(false);
  });

  test('pure keyword-named properties without default are never dropped on OpenAI/OpenRouter', () => {
    const schema = makeKeywordNamedSchema();
    delete schema.default;

    const oa = normalizeOpenAiJsonSchema(schema, true);
    const oaProps = asRecord(oa.properties, 'oa.properties');
    expect(Object.keys(oaProps)).toEqual([...KEYWORD_PROPERTY_NAMES]);
    expect(oaProps.$schema).toEqual({ type: ['string', 'null'] });
    expect(oaProps.examples).toEqual({
      type: ['array', 'null'],
      items: { type: 'string' },
    });
    expect(oaProps.propertyNames).toEqual({
      type: ['array', 'null'],
      items: { type: 'string' },
    });
  });

  test('pure keyword-named properties without default are never dropped or clobbered on Anthropic', () => {
    const schema = makeKeywordNamedSchema();
    delete schema.default;

    const anth = prepareAnthropicJsonSchema(schema);
    const anthProps = asRecord(anth.properties, 'anth.properties');
    expect(Object.keys(anthProps)).toEqual([...KEYWORD_PROPERTY_NAMES]);
    expect(anthProps.pattern).toEqual({
      type: 'string',
      description: 'Constraints: pattern="^[a-z]+$"',
    });
    expect(anthProps.minimum).toEqual({
      type: 'number',
      description: 'Constraints: minimum=0',
    });
    expect(anthProps.description).toEqual({
      type: 'string',
      description: 'Constraints: minLength=2',
    });
    expect(anthProps.$schema).toEqual({ type: 'string' });
    expect(anthProps.propertyNames).toEqual({ type: 'array', items: { type: 'string' } });
  });

  test('prepareAnthropicJsonSchema rewrites oneOf to anyOf while preserving a property named oneOf', () => {
    const anth = prepareAnthropicJsonSchema({
      type: 'object',
      properties: {
        oneOf: { type: 'string' },
        choice: {
          oneOf: [
            { type: 'object', properties: { kind: { const: 'a' } }, required: ['kind'] },
            { type: 'object', properties: { kind: { const: 'b' } }, required: ['kind'] },
          ],
        },
      },
      required: ['oneOf', 'choice'],
    });
    const anthProps = asRecord(anth.properties, 'anth.properties');
    expect(anthProps.oneOf).toEqual({ type: 'string' });
    const choice = asRecord(anthProps.choice, 'anthProps.choice');
    expect(choice.oneOf).toBeUndefined();
    expect(Array.isArray(choice.anyOf)).toBe(true);
    expect(choice.anyOf).toHaveLength(2);
    expect(choice.anyOf).toEqual([
      {
        type: 'object',
        properties: { kind: { const: 'a' } },
        required: ['kind'],
        additionalProperties: false,
      },
      {
        type: 'object',
        properties: { kind: { const: 'b' } },
        required: ['kind'],
        additionalProperties: false,
      },
    ]);
  });
});
