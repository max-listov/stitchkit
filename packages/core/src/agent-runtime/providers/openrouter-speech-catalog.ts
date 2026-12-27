import { z } from 'zod';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { isRecord } from '../../internal/typed';
import {
  assertValidOpenRouterApiKey,
  type OpenRouterFetch,
  openRouterRequestJson,
} from './openrouter-http';
import {
  nonEmptyTrimmed,
  parseOpenRouterWirePricing,
  parseUnixSecondsIso,
  usd,
  usdPerMillion,
} from './openrouter-models';
import { validateOpenRouterBaseUrl } from './openrouter-url';
import { NonNegativeNum } from './provider-usage';

const DEFAULT_SPEECH_CATALOG_TIMEOUT_MS = 10_000;

/** How a speech model accepts the `voice` parameter: closed enum, free-form voice id, or none. */
export const OpenRouterSpeechVoiceInputModeSchema = z.enum(['enum', 'free-form', 'none']);
/** Voice input mode inferred from `OpenRouterSpeechVoiceInputModeSchema`. */
export type OpenRouterSpeechVoiceInputMode = z.infer<
  typeof OpenRouterSpeechVoiceInputModeSchema
>;

/** Supported playback speed range advertised for an OpenRouter speech model. */
export const OpenRouterSpeechSpeedRangeSchema = z
  .strictObject({
    min: NonNegativeNum,
    max: NonNegativeNum,
  })
  .refine((range) => range.min <= range.max, {
    message: 'speedRange.min must not exceed speedRange.max',
  });
/** Speed range inferred from `OpenRouterSpeechSpeedRangeSchema`. */
export type OpenRouterSpeechSpeedRange = z.infer<typeof OpenRouterSpeechSpeedRangeSchema>;

/** One text-to-speech model returned by OpenRouter's `/audio/speech/models` catalog. */
export const OpenRouterSpeechModelSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
  /** Enumerated voices advertised under `supported_parameters.voice.values`; empty when `voiceInput` is `'free-form'` or `'none'`. */
  voices: z.array(z.string().min(1)),
  /** Whether `voice` takes a closed enum (`'enum'`), an arbitrary voice id (`'free-form'`), or is absent (`'none'`). */
  voiceInput: OpenRouterSpeechVoiceInputModeSchema,
  responseFormats: z.array(z.string().min(1)),
  streamFormats: z.array(z.string().min(1)),
  speedRange: OpenRouterSpeechSpeedRangeSchema.optional(),
  languages: z.array(z.string().min(1)),
  inputModalities: z.array(z.string().min(1)),
  supportedParameters: z.array(z.string().min(1)),
  providers: z.array(z.string().min(1)),
  /** Prompt price in USD per million tokens when explicitly stated; omitted when unknown. */
  promptUsdPerMillion: NonNegativeNum.optional(),
  /** Completion price in USD per million tokens when explicitly stated; omitted when unknown. */
  completionUsdPerMillion: NonNegativeNum.optional(),
  /** Per-request price in USD when explicitly stated; omitted when unknown. */
  requestUsd: NonNegativeNum.optional(),
  /** Audio unit price in USD when explicitly stated; omitted when unknown. */
  audioUsd: NonNegativeNum.optional(),
  /** Pricing keys explicitly present with unknown (`null`, `"-1"`, or invalid) values or unverified overrides. */
  unknownPricingFields: z.array(z.string().min(1)).min(1).optional(),
  /** `true` only when pricing is explicitly present with zero cost on every stated charge and no unknown or unverified fields. */
  isFree: z.boolean(),
});
/** Speech model metadata inferred from `OpenRouterSpeechModelSchema`. */
export type OpenRouterSpeechModel = z.infer<typeof OpenRouterSpeechModelSchema>;

/** Timestamped snapshot of OpenRouter's `/audio/speech/models` catalog. */
export const OpenRouterSpeechCatalogSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  observedAt: z.iso.datetime({ offset: true }),
  models: z.array(OpenRouterSpeechModelSchema),
});
/** Speech catalog snapshot inferred from `OpenRouterSpeechCatalogSnapshotSchema`. */
export type OpenRouterSpeechCatalogSnapshot = z.infer<
  typeof OpenRouterSpeechCatalogSnapshotSchema
>;

/** Options for {@link loadOpenRouterSpeechCatalogSnapshot}. */
export interface OpenRouterSpeechSnapshotOptions {
  /** Static API key or per-request resolver; omit to fetch the public speech catalog without `Authorization`. */
  readonly apiKey?: string | (() => string | Promise<string>);
  /** OpenRouter API v1 root URL override (defaults to `OPENROUTER_API_BASE_URL`). */
  readonly baseUrl?: string;
  readonly fetch?: OpenRouterFetch;
  /** Per request. Default 10 s. */
  readonly timeoutMs?: number;
  /** Largest response body read. Default 16 MiB. */
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

/** Filter criteria for querying speech models from an {@link OpenRouterSpeechCatalogSnapshot}. */
export interface OpenRouterSpeechModelFilter {
  /** Exact author prefix before `/` in `model.id` (case-insensitive). */
  readonly author?: string;
  /** Require the model to advertise this language code (case-insensitive). */
  readonly language?: string;
  /** Require the model to support this response format such as `'mp3'` or `'wav'` (case-insensitive). */
  readonly responseFormat?: string;
  /** Match models by how they accept `voice` (`'enum'`, `'free-form'`, or `'none'`). */
  readonly voiceInput?: OpenRouterSpeechVoiceInputMode;
  /** When `true`, keep only models with explicit zero pricing across all stated charges. */
  readonly freeOnly?: boolean;
}

const WireInputModalitySchema = z.union([
  z.string(),
  z.object({ type: z.string() }).loose(),
]);

const WireOutputModalitySchema = z
  .object({
    type: z.string(),
    supported_parameters: z.record(z.string(), z.unknown()).nullish(),
    languages: z.array(z.string()).nullish(),
  })
  .loose();

const WireSpeechEndpointSchema = z
  .object({
    provider_name: z.string().nullish(),
  })
  .loose();

const WireSpeechModelSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().nullish(),
    description: z.string().nullish(),
    created: z.number().nullish(),
    input_modalities: z.array(WireInputModalitySchema).nullish(),
    output_modalities: z.array(WireOutputModalitySchema).nullish(),
    endpoints: z.array(WireSpeechEndpointSchema).nullish(),
    pricing: z.record(z.string(), z.unknown()).nullish(),
  })
  .loose();

const WireSpeechModelsResponseSchema = z
  .object({
    data: z.array(WireSpeechModelSchema),
    links: z
      .object({
        next: z.string().nullable().optional(),
      })
      .loose()
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (typeof value.links?.next === 'string' && value.links.next.trim().length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['links', 'next'],
        message:
          'Incomplete OpenRouter speech catalog response (paginated next link present)',
      });
    }
    const seen = new Set<string>();
    for (let index = 0; index < value.data.length; index += 1) {
      const id = value.data[index]?.id;
      if (id === undefined) continue;
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['data', index, 'id'],
          message: `Duplicate OpenRouter speech model id: ${id}`,
        });
      } else {
        seen.add(id);
      }
    }
  });

function uniqueNonEmptyStrings(values: readonly unknown[] | null | undefined): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function parseEnumValues(spec: unknown): string[] {
  if (!isRecord(spec) || spec.type !== 'enum' || !Array.isArray(spec.values)) return [];
  return uniqueNonEmptyStrings(spec.values);
}

function parseVoiceParameter(spec: unknown): {
  readonly voiceInput: OpenRouterSpeechVoiceInputMode;
  readonly voices: string[];
} {
  if (spec === undefined || spec === null) {
    return { voiceInput: 'none', voices: [] };
  }
  if (isRecord(spec) && spec.type === 'enum') {
    return { voiceInput: 'enum', voices: parseEnumValues(spec) };
  }
  return { voiceInput: 'free-form', voices: [] };
}

function parseSpeedRange(spec: unknown): OpenRouterSpeechSpeedRange | undefined {
  if (!isRecord(spec) || spec.type !== 'range') return undefined;
  const { min, max } = spec;
  if (
    typeof min !== 'number' ||
    typeof max !== 'number' ||
    !Number.isFinite(min) ||
    !Number.isFinite(max) ||
    min < 0 ||
    max < 0 ||
    min > max
  ) {
    return undefined;
  }
  return { min, max };
}

function parseSpeechPricing(pricing: Record<string, unknown> | null | undefined): {
  readonly promptUsdPerMillion?: number;
  readonly completionUsdPerMillion?: number;
  readonly requestUsd?: number;
  readonly audioUsd?: number;
  readonly unknownPricingFields?: string[];
  readonly isFree: boolean;
} {
  if (!pricing) return { isFree: false };

  let promptUsdPerMillion: number | undefined;
  let completionUsdPerMillion: number | undefined;
  let requestUsd: number | undefined;
  let audioUsd: number | undefined;
  const unknownFields: string[] = [];
  let statedCount = 0;
  let hasPositive = false;

  for (const [key, raw] of Object.entries(pricing)) {
    if (raw === undefined) continue;
    if (key === 'overrides') {
      if (!Array.isArray(raw)) {
        unknownFields.push('overrides');
        continue;
      }
      if (raw.length === 0) continue;
      const parsedOverrides = parseOpenRouterWirePricing({ overrides: raw });
      if (
        parsedOverrides.hasUnverifiedPricingOverrides ||
        parsedOverrides.unknownPricingFields.length > 0
      ) {
        unknownFields.push('overrides');
      }
      for (const tier of parsedOverrides.pricingTiers ?? []) {
        if ((tier.unknownPricingFields?.length ?? 0) > 0) {
          unknownFields.push('overrides');
        }
        const tierRates = [
          tier.promptUsdPerMillion,
          tier.completionUsdPerMillion,
          tier.requestUsd,
          tier.imageUsd,
          tier.cacheReadUsdPerMillion,
          tier.cacheWriteUsdPerMillion,
          tier.cacheWrite1hUsdPerMillion,
        ];
        if (tierRates.some((rate) => rate !== undefined && rate > 0)) {
          hasPositive = true;
        }
      }
      const ceiling = parsedOverrides.conditionalPricingCeiling;
      if (
        ceiling !== undefined &&
        [
          ceiling.promptUsdPerMillion,
          ceiling.completionUsdPerMillion,
          ceiling.requestUsd,
          ceiling.imageUsd,
          ceiling.cacheReadUsdPerMillion,
          ceiling.cacheWriteUsdPerMillion,
          ceiling.cacheWrite1hUsdPerMillion,
        ].some((rate) => rate !== undefined && rate > 0)
      ) {
        hasPositive = true;
      }
      continue;
    }

    const valueString = typeof raw === 'string' ? raw : undefined;
    if (key === 'prompt') {
      const parsed = usdPerMillion(valueString);
      if (parsed === undefined) unknownFields.push('prompt');
      else {
        promptUsdPerMillion = parsed;
        statedCount += 1;
        if (parsed > 0) hasPositive = true;
      }
    } else if (key === 'completion') {
      const parsed = usdPerMillion(valueString);
      if (parsed === undefined) unknownFields.push('completion');
      else {
        completionUsdPerMillion = parsed;
        statedCount += 1;
        if (parsed > 0) hasPositive = true;
      }
    } else if (key === 'request') {
      const parsed = usd(valueString);
      if (parsed === undefined) unknownFields.push('request');
      else {
        requestUsd = parsed;
        statedCount += 1;
        if (parsed > 0) hasPositive = true;
      }
    } else if (key === 'audio') {
      const parsed = usd(valueString);
      if (parsed === undefined) unknownFields.push('audio');
      else {
        audioUsd = parsed;
        statedCount += 1;
        if (parsed > 0) hasPositive = true;
      }
    } else {
      const parsed = usd(valueString);
      if (parsed === undefined) unknownFields.push(key);
      else {
        statedCount += 1;
        if (parsed > 0) hasPositive = true;
      }
    }
  }

  const uniqueUnknown = uniqueNonEmptyStrings(unknownFields);
  return {
    ...(promptUsdPerMillion !== undefined && { promptUsdPerMillion }),
    ...(completionUsdPerMillion !== undefined && { completionUsdPerMillion }),
    ...(requestUsd !== undefined && { requestUsd }),
    ...(audioUsd !== undefined && { audioUsd }),
    ...(uniqueUnknown.length > 0 && { unknownPricingFields: uniqueUnknown }),
    isFree: statedCount > 0 && uniqueUnknown.length === 0 && !hasPositive,
  };
}

function mapSpeechModel(
  model: z.infer<typeof WireSpeechModelSchema>,
): OpenRouterSpeechModel {
  const speechModality = model.output_modalities?.find(
    (entry) => entry.type === 'speech',
  );
  const params = speechModality?.supported_parameters ?? undefined;
  const { voiceInput, voices } = parseVoiceParameter(params?.voice);
  const responseFormats = parseEnumValues(params?.response_format);
  const streamFormats = parseEnumValues(params?.stream_format);
  const speedRange = parseSpeedRange(params?.speed);
  const languages = uniqueNonEmptyStrings(speechModality?.languages);
  const inputModalities = uniqueNonEmptyStrings(
    model.input_modalities?.map((entry) =>
      typeof entry === 'string' ? entry : entry.type,
    ),
  );
  const supportedParameters = uniqueNonEmptyStrings(
    params ? Object.keys(params) : undefined,
  );
  const providers = uniqueNonEmptyStrings(
    model.endpoints?.map((endpoint) => endpoint.provider_name),
  );
  const name = nonEmptyTrimmed(model.name) ?? model.id;
  const description = nonEmptyTrimmed(model.description);
  const createdAt = parseUnixSecondsIso(model.created);
  const pricing = parseSpeechPricing(model.pricing);

  return {
    id: model.id,
    name,
    ...(description !== undefined && { description }),
    ...(createdAt !== undefined && { createdAt }),
    voices,
    voiceInput,
    responseFormats,
    streamFormats,
    ...(speedRange !== undefined && { speedRange }),
    languages,
    inputModalities,
    supportedParameters,
    providers,
    ...pricing,
  };
}

/** Read `/audio/speech/models` into a timestamped snapshot without requiring an API key. */
export async function loadOpenRouterSpeechCatalogSnapshot(
  options: OpenRouterSpeechSnapshotOptions = {},
): Promise<OpenRouterSpeechCatalogSnapshot> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SPEECH_CATALOG_TIMEOUT_MS;
  assertTimerMs('timeoutMs', timeoutMs, { absent: 'refused' });
  if (options.maxResponseBytes !== undefined) {
    assertPositiveSafeInteger('maxResponseBytes', options.maxResponseBytes, RangeError);
  }
  assertValidOpenRouterApiKey(options.apiKey);
  validateOpenRouterBaseUrl(options.baseUrl);
  const observedAt = (options.now?.() ?? new Date()).toISOString();
  const response = await openRouterRequestJson({
    path: '/audio/speech/models',
    schema: WireSpeechModelsResponseSchema,
    timeoutMs,
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
    ...(options.apiKey !== undefined && { apiKey: options.apiKey }),
    ...(options.fetch !== undefined && { fetch: options.fetch }),
    ...(options.maxResponseBytes !== undefined && {
      maxResponseBytes: options.maxResponseBytes,
    }),
  });
  return OpenRouterSpeechCatalogSnapshotSchema.parse({
    schemaVersion: 1,
    observedAt,
    models: response.data.data.map(mapSpeechModel),
  });
}

/** Find a speech model in a snapshot by exact `id`. */
export function findOpenRouterSpeechModel(
  snapshot: OpenRouterSpeechCatalogSnapshot,
  id: string,
): OpenRouterSpeechModel | undefined {
  return snapshot.models.find((model) => model.id === id);
}

function matchesSpeechFilter(
  model: OpenRouterSpeechModel,
  filter: OpenRouterSpeechModelFilter,
): boolean {
  if (filter.author !== undefined) {
    const slash = model.id.indexOf('/');
    const author = slash === -1 ? '' : model.id.slice(0, slash);
    if (author.toLowerCase() !== filter.author.trim().toLowerCase()) return false;
  }
  if (filter.language !== undefined) {
    const target = filter.language.trim().toLowerCase();
    if (!model.languages.some((language) => language.toLowerCase() === target)) {
      return false;
    }
  }
  if (filter.responseFormat !== undefined) {
    const target = filter.responseFormat.trim().toLowerCase();
    if (!model.responseFormats.some((format) => format.toLowerCase() === target)) {
      return false;
    }
  }
  if (filter.voiceInput !== undefined && model.voiceInput !== filter.voiceInput) {
    return false;
  }
  if (filter.freeOnly === true && !model.isFree) return false;
  return true;
}

/** List speech models in a snapshot matching all provided filter criteria. */
export function listOpenRouterSpeechModels(
  snapshot: OpenRouterSpeechCatalogSnapshot,
  filter?: OpenRouterSpeechModelFilter,
): OpenRouterSpeechModel[] {
  if (!filter) return [...snapshot.models];
  return snapshot.models.filter((model) => matchesSpeechFilter(model, filter));
}
