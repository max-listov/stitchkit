/**
 * A schema may name a property `__proto__`. Every rebuild of a schema goes through the one
 * structural walk (`mapSubschemas` in `json-schema/keywords.ts`), which writes members as own
 * members: an assignment `out[key] = value` with that key sets the prototype and the property is
 * gone — from OpenAI strict `properties`/`required`, and from Anthropic `properties` while its
 * `required` still names it.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  normalizeOpenAiJsonSchema,
  prepareAnthropicJsonSchema,
  stripStrictOptionalNulls,
} from '../src/agent-runtime/providers/provider-json-schema';
import { withDraft2020Keywords } from '../src/json-schema/dialect';
import { mapSubschemas } from '../src/json-schema/keywords';
import { withServedFormats } from '../src/json-schema/string-format';
import { zodObjectFromJsonSchema } from '../src/tools/connections/runtime';
import { coerceJsonArgs } from '../src/tools/schema/coerce';
import { flattenToolJsonSchema } from '../src/tools/schema/flatten';
import { inlineSchemaReferences } from '../src/tools/schema/inline-references';
import { limitInputNesting } from '../src/tools/schema/nesting-limit';
import { buildToolPresentationSchema } from '../src/tools/schema/presentation';

/** A document with an own `__proto__` property, as `JSON.parse` reads one off the wire. */
function protoPropertySchema(): Record<string, unknown> {
  return JSON.parse(
    '{"type":"object","properties":{"__proto__":{"type":"string","default":{"__proto__":1}},"name":{"type":"string"}},"required":["__proto__"]}',
  );
}

function ownKeys(value: unknown): string[] {
  return value !== null && typeof value === 'object' ? Object.keys(value) : [];
}

describe('a property named __proto__ survives every schema rebuild', () => {
  test('OpenAI strict keeps it in properties and required', () => {
    const out = normalizeOpenAiJsonSchema(protoPropertySchema(), true);
    expect(ownKeys(out.properties)).toEqual(['__proto__', 'name']);
    expect(out.required).toEqual(['__proto__', 'name']);
    expect(Object.getPrototypeOf(out.properties)).toBe(Object.prototype);
    const member = Object.getOwnPropertyDescriptor(out.properties, '__proto__')?.value;
    expect(ownKeys(member && typeof member === 'object' ? member : {})).toContain(
      'default',
    );
  });

  test('Anthropic keeps it in properties, where required points', () => {
    const out = prepareAnthropicJsonSchema(protoPropertySchema());
    expect(ownKeys(out.properties)).toEqual(['__proto__', 'name']);
    expect(out.required).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(out.properties)).toBe(Object.prototype);
  });

  test('literal data keeps its own __proto__ member too', () => {
    const out = normalizeOpenAiJsonSchema(protoPropertySchema(), false);
    const properties = Object.getOwnPropertyDescriptor(out, 'properties')?.value;
    const member = Object.getOwnPropertyDescriptor(properties, '__proto__')?.value;
    expect(JSON.stringify(member.default)).toBe('{"__proto__":1}');
  });

  test('the dialect, served-format, flatten and inline rebuilds keep it', () => {
    for (const rebuilt of [
      withDraft2020Keywords(protoPropertySchema()),
      withServedFormats(protoPropertySchema()),
      flattenToolJsonSchema(protoPropertySchema()),
    ]) {
      expect(ownKeys(rebuilt.properties)).toEqual(['__proto__', 'name']);
    }
    const referenced = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"$ref":"#/$defs/S"},"name":{"type":"string"}},"$defs":{"S":{"type":"string"}}}',
    );
    const inlined = inlineSchemaReferences(referenced, 2);
    expect(ownKeys(inlined.properties)).toEqual(['__proto__', 'name']);
    expect(
      Object.getOwnPropertyDescriptor(inlined.properties, '__proto__')?.value,
    ).toEqual({
      type: 'string',
    });
  });

  test('mapSubschemas leaves literal data and map names as written', () => {
    const node = JSON.parse(
      '{"properties":{"items":{"type":"string"}},"default":{"items":[1]},"items":{"type":"number"}}',
    );
    const seen: unknown[] = [];
    mapSubschemas(node, {
      schema: (child) => {
        seen.push(child);
        return child;
      },
    });
    expect(seen).toEqual([{ type: 'string' }, { type: 'number' }]);
  });
});

describe('a value keyed by __proto__ stays an own member', () => {
  test('stripping strict nulls keeps a required __proto__ value', () => {
    const out = stripStrictOptionalNulls(
      JSON.parse('{"__proto__":"hello","name":"world"}'),
      protoPropertySchema(),
    );
    expect(ownKeys(out)).toEqual(['__proto__', 'name']);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toBe('hello');
  });

  test('stripping strict nulls never rewires the prototype of the result', () => {
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"object"},"name":{"type":"string"}}}',
    );
    const out = stripStrictOptionalNulls(
      JSON.parse('{"__proto__":{"pwned":1},"name":"w"}'),
      schema,
    );
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(ownKeys(out)).toEqual(['__proto__', 'name']);
    expect(Reflect.get(Object(out), 'pwned')).toBeUndefined();
  });

  test('JSON-string coercion keeps a nested __proto__ an own member, as the raw parse does', () => {
    const schema = z.object({ a: z.object({ x: z.number().optional() }) });
    const raw = JSON.parse('{"a":{"__proto__":{"x":1}}}');
    const coerced = coerceJsonArgs(JSON.parse('{"a":{"__proto__":{"x":1}}}'), schema);
    expect(Object.getPrototypeOf(coerced.a)).toBe(Object.prototype);
    expect(ownKeys(coerced.a)).toEqual(['__proto__']);
    expect(schema.parse(coerced)).toEqual(schema.parse(raw));
  });
});

describe('a foreign schema joins and resolves own members only', () => {
  test('a top-level allOf keeps a property named __proto__', () => {
    const object = zodObjectFromJsonSchema(
      JSON.parse(
        '{"allOf":[{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"]},{"type":"object","properties":{"a":{"type":"number"}}}]}',
      ),
    );
    expect(Object.keys(object.shape).sort()).toEqual(['__proto__', 'a']);
  });

  test('a top-level oneOf keeps a property named __proto__', () => {
    const object = zodObjectFromJsonSchema(
      JSON.parse(
        '{"oneOf":[{"type":"object","properties":{"__proto__":{"type":"string"}}},{"type":"object","properties":{"a":{"type":"number"}}}]}',
      ),
    );
    expect(Object.keys(object.shape).sort()).toEqual(['__proto__', 'a']);
  });

  test('a $ref to an inherited name is unresolvable, not Object.prototype', () => {
    expect(() =>
      zodObjectFromJsonSchema(
        JSON.parse(
          '{"$defs":{},"allOf":[{"$ref":"#/$defs/__proto__"},{"type":"object","properties":{"a":{"type":"number"}}}]}',
        ),
      ),
    ).toThrow('unresolvable $ref "#/$defs/__proto__"');
  });

  test('writing references out refuses a pointer to an inherited name', () => {
    expect(() =>
      inlineSchemaReferences(
        { type: 'object', properties: { x: { $ref: '#/$defs/__proto__' } }, $defs: {} },
        2,
      ),
    ).toThrow('Cannot resolve the reference "#/$defs/__proto__"');
  });
});

describe('the tool presentation rebuilds keep a property named __proto__', () => {
  test('the nesting limit keeps it', () => {
    const limited = limitInputNesting(
      JSON.parse(
        '{"type":"object","properties":{"__proto__":{"type":"object","properties":{"a":{"type":"object","properties":{"b":{"type":"string"}}}}},"n":{"type":"string"}}}',
      ),
      2,
    );
    expect(ownKeys(limited.properties)).toEqual(['__proto__', 'n']);
  });

  test('namespacing local references keeps it beside a recursive definition', () => {
    const Node: z.ZodType = z.lazy(() => z.object({ next: Node.optional() }));
    const presentation = buildToolPresentationSchema({
      inputSchema: z.object({ ['__proto__']: z.string(), node: Node }),
    });
    expect(ownKeys(presentation.properties)).toEqual(['__proto__', 'node']);
    expect(presentation.required).toEqual(['__proto__', 'node']);
  });
});
