import { z } from 'zod';
import { completeObject } from '../src/entrypoints/agent-runtime';
import {
  assertCondition,
  extractMetrics,
  type ModelScenarioSpec,
  type ScenarioExecution,
  STANDARD_MAX_OUTPUT_TOKENS,
} from './live-provider-smoke-helpers';

const StructuredCitySchema = z.object({
  city: z.string().min(1),
  country: z.enum(['JP', 'FR', 'US']),
  note: z.string().optional(),
  meta: z.object({
    populationRank: z.number().int(),
  }),
  classification: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('capital'),
      seat: z.string().min(1),
      alias: z.string().optional(),
    }),
    z.object({
      kind: z.literal('port'),
      harbor: z.string().min(1),
    }),
  ]),
  landmarks: z
    .array(
      z.object({
        id: z.string().min(1),
        note: z.string().optional(),
      }),
    )
    .nullable(),
});

const KeywordNamedRuleSchema = z.object({
  pattern: z.string().min(1),
  minimum: z.number(),
  examples: z.array(z.string().min(1)),
});

/** Scenario 3: Structured object completion with optional fields, discriminated union, and nullable array. */
export async function runCompleteObjectScenario(
  spec: ModelScenarioSpec,
  signal: AbortSignal,
): Promise<ScenarioExecution> {
  const result = await completeObject({
    driver: spec.driver,
    schema: StructuredCitySchema,
    schemaName: 'city_record',
    strict: true,
    prompt:
      'Return JSON for Tokyo: city="Tokyo", country="JP", meta.populationRank=1, ' +
      'classification={ kind: "capital", seat: "Chiyoda" } (omit optional "alias"), ' +
      'landmarks=[{ id: "tokyo-tower" }] (omit optional "note" on the landmark). ' +
      'Also omit top-level optional "note" completely (leave omitted optional fields unset or null).',
    settings: { maxOutputTokens: STANDARD_MAX_OUTPUT_TOKENS },
    ...(spec.standardProviderOptions !== undefined && {
      providerOptions: spec.standardProviderOptions,
    }),
    signal,
  });
  assertCondition(
    result.object.city.toLowerCase().includes('tokyo'),
    `Unexpected city: ${result.object.city}`,
  );
  assertCondition(
    result.object.country === 'JP',
    `Unexpected country: ${result.object.country}`,
  );
  assertCondition(
    result.object.note === undefined,
    `Expected omitted optional note === undefined, got ${JSON.stringify(result.object.note)}`,
  );
  assertCondition(
    result.object.meta.populationRank === 1,
    `Unexpected populationRank: ${String(result.object.meta.populationRank)}`,
  );
  assertCondition(
    result.object.classification.kind === 'capital',
    `Unexpected classification.kind: ${result.object.classification.kind}`,
  );
  assertCondition(
    result.object.classification.seat.toLowerCase().includes('chiyoda'),
    `Unexpected classification.seat: ${result.object.classification.seat}`,
  );
  assertCondition(
    result.object.classification.alias === undefined,
    `Expected omitted classification.alias === undefined, got ${JSON.stringify(result.object.classification.alias)}`,
  );
  assertCondition(
    Array.isArray(result.object.landmarks) && result.object.landmarks.length >= 1,
    `Expected non-empty landmarks array, got ${JSON.stringify(result.object.landmarks)}`,
  );
  const firstLandmark = result.object.landmarks[0];
  assertCondition(
    firstLandmark !== undefined && firstLandmark.id.trim().length > 0,
    `Unexpected first landmark: ${JSON.stringify(firstLandmark)}`,
  );
  assertCondition(
    firstLandmark.note === undefined,
    `Expected omitted landmark.note === undefined, got ${JSON.stringify(firstLandmark.note)}`,
  );
  return {
    metrics: extractMetrics(result.usage),
    detail: 'optional=undefined,union=ok,arrNull=ok',
  };
}

/**
 * Scenario 3b: Regression guard proving JSON Schema sanitization preserves object properties
 * literally named after schema keywords (`pattern`, `minimum`, `examples`) across providers.
 */
export async function runKeywordNamedSchemaScenario(
  spec: ModelScenarioSpec,
  signal: AbortSignal,
): Promise<ScenarioExecution> {
  const result = await completeObject({
    driver: spec.driver,
    schema: KeywordNamedRuleSchema,
    schemaName: 'keyword_named_rule',
    strict: true,
    prompt:
      'Return JSON with exact fields: pattern="SKU-000", minimum=10, ' +
      'examples=["SKU-101", "SKU-202"].',
    settings: { maxOutputTokens: STANDARD_MAX_OUTPUT_TOKENS },
    ...(spec.standardProviderOptions !== undefined && {
      providerOptions: spec.standardProviderOptions,
    }),
    signal,
  });
  assertCondition(
    result.object.pattern.trim() === 'SKU-000',
    `Unexpected pattern: ${JSON.stringify(result.object.pattern)}`,
  );
  assertCondition(
    result.object.minimum === 10,
    `Unexpected minimum: ${String(result.object.minimum)}`,
  );
  assertCondition(
    result.object.examples.length >= 2 &&
      result.object.examples.includes('SKU-101') &&
      result.object.examples.includes('SKU-202'),
    `Unexpected examples: ${JSON.stringify(result.object.examples)}`,
  );
  return {
    metrics: extractMetrics(result.usage),
    detail: `pattern=ok,minimum=${result.object.minimum},examples=${result.object.examples.length}`,
  };
}
