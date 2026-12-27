import { z } from 'zod';
import { mapConcurrently } from '../../primitives/map-concurrently';
import {
  assertValidOpenRouterApiKey,
  type OpenRouterFetch,
  openRouterRequestJson,
} from './openrouter-http';
import {
  assertValidOpenRouterEndpointsFor,
  nonEmptyStrings,
  nonEmptyTrimmed,
  nonNegativeFinite,
  OpenRouterEndpointsResponseSchema,
  type OpenRouterModelSchema,
  OpenRouterModelsResponseSchema,
  openRouterEndpointsPath,
  parseOpenRouterWirePricing,
  parseSupportsToolChoice,
  parseUnixSecondsIso,
  percentageMetric,
  usdPerMillion,
} from './openrouter-models';
import { validateOpenRouterBaseUrl } from './openrouter-url';
import { NonNegativeInt, NonNegativeNum, Percentage } from './provider-usage';

const UnknownPricingFieldSchema = z.enum([
  'prompt',
  'completion',
  'request',
  'image',
  'cacheRead',
  'cacheWrite',
  'cacheWrite1h',
]);

const ConditionalPricingCeilingSchema = z.strictObject({
  promptUsdPerMillion: NonNegativeNum.optional(),
  completionUsdPerMillion: NonNegativeNum.optional(),
  cacheReadUsdPerMillion: NonNegativeNum.optional(),
  cacheWriteUsdPerMillion: NonNegativeNum.optional(),
  cacheWrite1hUsdPerMillion: NonNegativeNum.optional(),
  requestUsd: NonNegativeNum.optional(),
  imageUsd: NonNegativeNum.optional(),
});

/** One conditional prompt-volume pricing tier reported in OpenRouter's `pricing.overrides`. */
export const OpenRouterPricingTierSchema = z.strictObject({
  minPromptTokens: z.int().positive(),
  promptUsdPerMillion: NonNegativeNum.optional(),
  completionUsdPerMillion: NonNegativeNum.optional(),
  cacheReadUsdPerMillion: NonNegativeNum.optional(),
  cacheWriteUsdPerMillion: NonNegativeNum.optional(),
  cacheWrite1hUsdPerMillion: NonNegativeNum.optional(),
  requestUsd: NonNegativeNum.optional(),
  imageUsd: NonNegativeNum.optional(),
  /** Pricing keys explicitly present with unknown (`null`, `"-1"`, or invalid) values in this tier. */
  unknownPricingFields: z.array(UnknownPricingFieldSchema).min(1).optional(),
});
/** Conditional pricing tier inferred from `OpenRouterPricingTierSchema`. */
export type OpenRouterPricingTier = z.infer<typeof OpenRouterPricingTierSchema>;

/** Upstream target model referenced by an OpenRouter alias entry. */
export const OpenRouterModelAliasTargetSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
});
/** Alias target metadata inferred from `OpenRouterModelAliasTargetSchema`. */
export type OpenRouterModelAliasTarget = z.infer<typeof OpenRouterModelAliasTargetSchema>;

/** Reasoning effort metadata advertised by OpenRouter for a model. */
export const OpenRouterModelReasoningMetaSchema = z.strictObject({
  supportedEfforts: z.array(z.string().min(1)),
  defaultEffort: z.string().min(1).optional(),
});
/** Reasoning metadata inferred from `OpenRouterModelReasoningMetaSchema`. */
export type OpenRouterModelReasoningMeta = z.infer<
  typeof OpenRouterModelReasoningMetaSchema
>;

/** One upstream serving a model, as `/models/{author}/{slug}/endpoints` reports it. */
export const OpenRouterEndpointSchema = z.strictObject({
  provider: z.string().min(1),
  contextLength: NonNegativeInt.optional(),
  /** Maximum prompt tokens this upstream endpoint accepts, when reported. */
  maxPromptTokens: NonNegativeInt.optional(),
  maxCompletionTokens: NonNegativeInt.optional(),
  /** Absent when OpenRouter did not state a real price (it writes `-1` for unknown). */
  promptUsdPerMillion: NonNegativeNum.optional(),
  completionUsdPerMillion: NonNegativeNum.optional(),
  cacheReadUsdPerMillion: NonNegativeNum.optional(),
  cacheWriteUsdPerMillion: NonNegativeNum.optional(),
  cacheWrite1hUsdPerMillion: NonNegativeNum.optional(),
  supportedParameters: z.array(z.string()),
  /** Per-mode `tool_choice` support flags reported by OpenRouter (`none`, `auto`, `required`, `function`, ...); omitted when absent. */
  supportsToolChoice: z.record(z.string().min(1), z.boolean()).optional(),
  /** OpenRouter's status code for the endpoint; `0` is up. */
  status: z.int().optional(),
  /** Observed 30-minute P50 latency in milliseconds, when reported. */
  latencyP50Ms: NonNegativeNum.optional(),
  /** Observed 30-minute P50 throughput (tokens/sec), when reported. */
  throughputP50: NonNegativeNum.optional(),
  /** Observed 1-day uptime percentage (0–100), when reported. */
  uptime1d: Percentage.optional(),
  /** OpenRouter endpoint tag, when reported. */
  tag: z.string().min(1).optional(),
});
/** Upstream provider endpoint metadata inferred from `OpenRouterEndpointSchema`. */
export type OpenRouterEndpoint = z.infer<typeof OpenRouterEndpointSchema>;

/** A model in a stored snapshot: what admission, routing and discovery need. */
export const OpenRouterSnapshotModelSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  canonicalSlug: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
  aliasTarget: OpenRouterModelAliasTargetSchema.optional(),
  /** `text`, `image`, `file`, `audio` — what a request may carry. */
  inputModalities: z.array(z.string().min(1)).default([]),
  outputModalities: z.array(z.string().min(1)).optional(),
  tokenizer: z.string().min(1).optional(),
  contextLength: NonNegativeInt.optional(),
  topProviderContextLength: NonNegativeInt.optional(),
  maxCompletionTokens: NonNegativeInt.optional(),
  reasoning: OpenRouterModelReasoningMetaSchema.optional(),
  promptUsdPerMillion: NonNegativeNum.optional(),
  completionUsdPerMillion: NonNegativeNum.optional(),
  requestUsd: NonNegativeNum.optional(),
  imageUsd: NonNegativeNum.optional(),
  cacheReadUsdPerMillion: NonNegativeNum.optional(),
  cacheWriteUsdPerMillion: NonNegativeNum.optional(),
  cacheWrite1hUsdPerMillion: NonNegativeNum.optional(),
  pricingTiers: z.array(OpenRouterPricingTierSchema).optional(),
  hasConditionalPricing: z.boolean().optional(),
  /** Pricing keys explicitly present with unknown (`null`, `"-1"`, or invalid) values on base pricing or non-token overrides. */
  unknownPricingFields: z.array(UnknownPricingFieldSchema).min(1).optional(),
  /** Worst-case rates from recognized non-token conditional overrides (such as UTC time-window schedules). */
  conditionalPricingCeiling: ConditionalPricingCeilingSchema.optional(),
  /** True when `pricing.overrides` included an unrecognized or malformed rule whose ceiling cannot be verified. */
  hasUnverifiedPricingOverrides: z.boolean().optional(),
  supportedParameters: z.array(z.string()),
  /** Set by the application when it knows the id stands for another model. */
  aliasOf: z.string().min(1).optional(),
  endpoints: z.array(OpenRouterEndpointSchema).optional(),
});
/** Snapshot model record inferred from `OpenRouterSnapshotModelSchema`. */
export type OpenRouterSnapshotModel = z.infer<typeof OpenRouterSnapshotModelSchema>;

/** A stored, timestamped picture of OpenRouter's catalog: admission decides from it, not from a live call. */
export const OpenRouterCatalogSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  observedAt: z.iso.datetime({ offset: true }),
  models: z.array(OpenRouterSnapshotModelSchema),
});
/** Timestamped OpenRouter catalog snapshot inferred from `OpenRouterCatalogSnapshotSchema`. */
export type OpenRouterCatalogSnapshot = z.infer<typeof OpenRouterCatalogSnapshotSchema>;

/** Options for loading an OpenRouter catalog snapshot and optional endpoint details. */
export interface OpenRouterSnapshotOptions {
  /** Static API key or per-request resolver; omit to fetch the public catalog without `Authorization`. */
  readonly apiKey?: string | (() => string | Promise<string>);
  /** OpenRouter API v1 root URL override (defaults to `OPENROUTER_API_BASE_URL`). */
  readonly baseUrl?: string;
  readonly fetch?: OpenRouterFetch;
  /** Per request. Default 10 s. */
  readonly timeoutMs?: number;
  /** Largest response body read. Default 16 MiB. */
  readonly maxResponseBytes?: number;
  /** Models whose endpoints are fetched too (one request each). */
  readonly endpointsFor?: readonly string[];
  /** Endpoint requests in flight at once, 1–16. Default 4. */
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

function mapSnapshotModel(
  model: z.infer<typeof OpenRouterModelSchema>,
  endpoints: readonly OpenRouterEndpoint[] | undefined,
): OpenRouterSnapshotModel {
  const pricing = parseOpenRouterWirePricing(model.pricing);
  const createdAt = parseUnixSecondsIso(model.created);
  const name = model.name != null && model.name.trim().length > 0 ? model.name : model.id;
  const description =
    model.description != null && model.description.trim().length > 0
      ? model.description
      : undefined;
  const canonicalSlug = nonEmptyTrimmed(model.canonical_slug);
  const aliasTargetName = nonEmptyTrimmed(model.alias_target?.name);
  const aliasTarget = model.alias_target
    ? { id: model.alias_target.slug, ...(aliasTargetName && { name: aliasTargetName }) }
    : undefined;
  const outputModalities =
    model.architecture.output_modalities != null
      ? nonEmptyStrings(model.architecture.output_modalities)
      : undefined;
  const tokenizer = nonEmptyTrimmed(model.architecture.tokenizer);
  const supportedEfforts = nonEmptyStrings(model.reasoning?.supported_efforts);
  const defaultEffort = nonEmptyTrimmed(model.reasoning?.default_effort);
  const reasoning =
    supportedEfforts.length > 0 || defaultEffort !== undefined
      ? { supportedEfforts, ...(defaultEffort && { defaultEffort }) }
      : undefined;

  return {
    id: model.id,
    name,
    ...(canonicalSlug && { canonicalSlug }),
    ...(description && { description }),
    ...(createdAt && { createdAt }),
    ...(aliasTarget && { aliasTarget }),
    inputModalities: nonEmptyStrings(model.architecture.input_modalities),
    ...(outputModalities !== undefined && { outputModalities }),
    ...(tokenizer && { tokenizer }),
    ...(model.context_length != null && { contextLength: model.context_length }),
    ...(model.top_provider?.context_length != null && {
      topProviderContextLength: model.top_provider.context_length,
    }),
    ...(model.top_provider?.max_completion_tokens != null && {
      maxCompletionTokens: model.top_provider.max_completion_tokens,
    }),
    ...(reasoning && { reasoning }),
    ...pricing.base,
    ...(pricing.pricingTiers && { pricingTiers: pricing.pricingTiers }),
    ...(pricing.hasConditionalPricing && { hasConditionalPricing: true }),
    ...(pricing.unknownPricingFields.length > 0 && {
      unknownPricingFields: pricing.unknownPricingFields,
    }),
    ...(pricing.conditionalPricingCeiling !== undefined && {
      conditionalPricingCeiling: pricing.conditionalPricingCeiling,
    }),
    ...(pricing.hasUnverifiedPricingOverrides && { hasUnverifiedPricingOverrides: true }),
    supportedParameters: model.supported_parameters,
    ...(endpoints !== undefined && { endpoints: [...endpoints] }),
  };
}

/** One catalog read through the shared OpenRouter transport, whose deadline is the snapshot timeout. */
async function readOpenRouterCatalog<T>(
  options: Omit<OpenRouterSnapshotOptions, 'endpointsFor' | 'concurrency'>,
  schema: z.ZodType<T>,
  path: string,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const response = await openRouterRequestJson({
    path,
    schema,
    timeoutMs,
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
    ...(options.apiKey !== undefined && { apiKey: options.apiKey }),
    ...(options.fetch !== undefined && { fetch: options.fetch }),
    ...(options.maxResponseBytes !== undefined && {
      maxResponseBytes: options.maxResponseBytes,
    }),
  });
  return response.data;
}

/** Every upstream of one model; a refused id or empty static key never reaches the network. */
export async function fetchOpenRouterModelEndpoints(
  modelId: string,
  options: Omit<OpenRouterSnapshotOptions, 'endpointsFor' | 'concurrency'> = {},
): Promise<OpenRouterEndpoint[]> {
  assertValidOpenRouterApiKey(options.apiKey);
  validateOpenRouterBaseUrl(options.baseUrl);
  const path = openRouterEndpointsPath(modelId);
  const parsed = await readOpenRouterCatalog(
    options,
    OpenRouterEndpointsResponseSchema,
    path,
  );
  return parsed.data.endpoints.map((endpoint) => {
    const prompt = usdPerMillion(endpoint.pricing?.prompt);
    const completion = usdPerMillion(endpoint.pricing?.completion);
    const cacheRead = usdPerMillion(endpoint.pricing?.input_cache_read);
    const cacheWrite = usdPerMillion(endpoint.pricing?.input_cache_write);
    const cacheWrite1h = usdPerMillion(endpoint.pricing?.input_cache_write_1h);
    const latencyP50Ms = nonNegativeFinite(endpoint.latency_last_30m?.p50);
    const throughputP50 = nonNegativeFinite(endpoint.throughput_last_30m?.p50);
    const uptime1d = percentageMetric(endpoint.uptime_last_1d);
    const tag = nonEmptyTrimmed(endpoint.tag);
    const supportsToolChoice = parseSupportsToolChoice(endpoint.supports_tool_choice);
    return OpenRouterEndpointSchema.parse({
      provider: endpoint.provider_name,
      ...(endpoint.context_length != null && { contextLength: endpoint.context_length }),
      ...(endpoint.max_prompt_tokens != null && {
        maxPromptTokens: endpoint.max_prompt_tokens,
      }),
      ...(endpoint.max_completion_tokens != null && {
        maxCompletionTokens: endpoint.max_completion_tokens,
      }),
      ...(prompt !== undefined && { promptUsdPerMillion: prompt }),
      ...(completion !== undefined && { completionUsdPerMillion: completion }),
      ...(cacheRead !== undefined && { cacheReadUsdPerMillion: cacheRead }),
      ...(cacheWrite !== undefined && { cacheWriteUsdPerMillion: cacheWrite }),
      ...(cacheWrite1h !== undefined && { cacheWrite1hUsdPerMillion: cacheWrite1h }),
      supportedParameters: endpoint.supported_parameters ?? [],
      ...(supportsToolChoice !== undefined && { supportsToolChoice }),
      ...(endpoint.status != null && { status: endpoint.status }),
      ...(latencyP50Ms !== undefined && { latencyP50Ms }),
      ...(throughputP50 !== undefined && { throughputP50 }),
      ...(uptime1d !== undefined && { uptime1d }),
      ...(tag && { tag }),
    });
  });
}

/** Read `/models` (and, for `endpointsFor`, each model's upstreams) into a snapshot to store. */
export async function loadOpenRouterCatalogSnapshot(
  options: OpenRouterSnapshotOptions = {},
): Promise<OpenRouterCatalogSnapshot> {
  const concurrency = options.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16)
    throw new RangeError('concurrency must be an integer from 1 to 16');
  assertValidOpenRouterApiKey(options.apiKey);
  validateOpenRouterBaseUrl(options.baseUrl);
  assertValidOpenRouterEndpointsFor(options.endpointsFor);
  const observedAt = (options.now?.() ?? new Date()).toISOString();
  const listing = (
    await readOpenRouterCatalog(options, OpenRouterModelsResponseSchema, '/models')
  ).data;
  const wanted = [...new Set(options.endpointsFor ?? [])];
  // A failure fails the snapshot: no further request
  // goes out with the key once the answer is already "no snapshot".
  const endpoints = new Map(
    await mapConcurrently(wanted, {
      limit: concurrency,
      signal: options.signal,
      run: async (modelId, { signal }) =>
        [
          modelId,
          await fetchOpenRouterModelEndpoints(modelId, { ...options, signal }),
        ] as const,
    }),
  );
  return OpenRouterCatalogSnapshotSchema.parse({
    schemaVersion: 1,
    observedAt,
    models: listing.map((model) => mapSnapshotModel(model, endpoints.get(model.id))),
  });
}
