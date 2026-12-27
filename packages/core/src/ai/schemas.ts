import { z } from 'zod';

const NonNegativeFiniteNumber = z.number().nonnegative();
const NonNegativeInt = z.int().nonnegative();
const NonEmptyTrimmedString = (maxLength: number, label: string) =>
  z
    .string()
    .transform((value) => value.trim())
    .pipe(
      z
        .string()
        .min(1, `${label} must be non-empty`)
        .max(maxLength, `${label} must be at most ${maxLength} characters`),
    );

/** Built-in capability vocabulary supported by the AI Gateway routing layer. */
export const AI_CAPABILITIES = [
  'tts',
  'stt',
  'text',
  'embedding',
  'image',
  'video',
] as const;

/** Zod schema validating an AI capability identifier. */
export const AiCapabilitySchema = z.enum(AI_CAPABILITIES);
/** AI capability identifier inferred from {@link AiCapabilitySchema}. */
export type AiCapability = z.infer<typeof AiCapabilitySchema>;

/** Zod schema validating a provider identifier (e.g. `'openrouter'`, `'elevenlabs'`, `'local'`). */
export const AiProviderIdSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .min(1, 'provider id must be non-empty')
      .max(128, 'provider id must be at most 128 characters')
      .regex(
        /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
        'provider id must start with an alphanumeric character and contain only letters, digits, ".", "_" or "-"',
      ),
  );
/** Provider identifier inferred from {@link AiProviderIdSchema}. */
export type AiProviderId = z.infer<typeof AiProviderIdSchema>;

/** Zod schema validating a task identifier (free string owned by the application). */
export const AiTaskIdSchema = NonEmptyTrimmedString(128, 'task id');
/** Task identifier inferred from {@link AiTaskIdSchema}. */
export type AiTaskId = z.infer<typeof AiTaskIdSchema>;

/** Zod schema validating a provider-scoped model identifier. */
export const AiModelIdSchema = NonEmptyTrimmedString(256, 'model id');
/** Model identifier inferred from {@link AiModelIdSchema}. */
export type AiModelId = z.infer<typeof AiModelIdSchema>;

/** Arbitrary per-route parameter bag stored alongside `{ provider, model }`. */
export const AiRouteParamsSchema = z.record(z.string().min(1), z.unknown());
/** Per-route parameter bag inferred from {@link AiRouteParamsSchema}. */
export type AiRouteParams = z.infer<typeof AiRouteParamsSchema>;

/** One resolved or configured route targeting a provider, model and optional parameters. */
export const AiTaskRouteSchema = z.strictObject({
  provider: AiProviderIdSchema,
  model: AiModelIdSchema,
  params: AiRouteParamsSchema.optional(),
});
/** Task route configuration inferred from {@link AiTaskRouteSchema}. */
export type AiTaskRoute = z.infer<typeof AiTaskRouteSchema>;

/** Optional capability-level default routes used when a task has no explicit entry. */
export const AiCapabilityDefaultsSchema = z.strictObject({
  tts: AiTaskRouteSchema.optional(),
  stt: AiTaskRouteSchema.optional(),
  text: AiTaskRouteSchema.optional(),
  embedding: AiTaskRouteSchema.optional(),
  image: AiTaskRouteSchema.optional(),
  video: AiTaskRouteSchema.optional(),
});
/** Capability-level default routes inferred from {@link AiCapabilityDefaultsSchema}. */
export type AiCapabilityDefaults = z.infer<typeof AiCapabilityDefaultsSchema>;

/**
 * Complete routing table for an {@link AiTaskRouter}: optional capability-level defaults plus
 * independent per-task routes keyed by application-defined task IDs.
 */
export const AiRoutingConfigSchema = z.strictObject({
  defaults: AiCapabilityDefaultsSchema.optional(),
  tasks: z.record(AiTaskIdSchema, AiTaskRouteSchema).optional(),
});
/** Routing configuration inferred from {@link AiRoutingConfigSchema}. */
export type AiRoutingConfig = z.infer<typeof AiRoutingConfigSchema>;

/**
 * Honest call cost representation:
 * - `'reported'`: provider returned an exact USD figure;
 * - `'free'`: provider explicitly guarantees zero cost (for example a local runtime);
 * - `'pending'`: cost is not yet reported and may be reconciled later via `generationId`;
 * - `'unpriced'`: cost was not reported and is never substituted with `0`.
 */
export const AiCostSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('reported'),
    usd: NonNegativeFiniteNumber,
  }),
  z.strictObject({
    status: z.literal('free'),
    usd: z.literal(0),
  }),
  z.strictObject({
    status: z.literal('pending'),
    generationId: z.string().min(1).optional(),
  }),
  z.strictObject({
    status: z.literal('unpriced'),
    reason: z.string().min(1).optional(),
  }),
]);
/** Call cost metadata inferred from {@link AiCostSchema}. */
export type AiCost = z.infer<typeof AiCostSchema>;

/** Provider-agnostic usage counters observed on one AI call. */
export const AiUsageSchema = z.strictObject({
  inputTokens: NonNegativeInt.optional(),
  outputTokens: NonNegativeInt.optional(),
  totalTokens: NonNegativeInt.optional(),
  reasoningTokens: NonNegativeInt.optional(),
  audioSeconds: NonNegativeFiniteNumber.optional(),
  characters: NonNegativeInt.optional(),
  workUnit: z.string().min(1).optional(),
  workAmount: NonNegativeFiniteNumber.optional(),
});
/** Observed usage counters inferred from {@link AiUsageSchema}. */
export type AiUsage = z.infer<typeof AiUsageSchema>;

/** How a TTS model accepts the `voice` parameter. */
export const AiModelVoiceInputModeSchema = z.enum(['enum', 'free-form', 'none']);
/** Voice input mode inferred from {@link AiModelVoiceInputModeSchema}. */
export type AiModelVoiceInputMode = z.infer<typeof AiModelVoiceInputModeSchema>;

/** Inclusive playback speed range advertised by a speech model. */
export const AiModelSpeedRangeSchema = z
  .strictObject({
    min: NonNegativeFiniteNumber,
    max: NonNegativeFiniteNumber,
  })
  .refine((range) => range.min <= range.max, {
    message: 'speedRange.min must not exceed speedRange.max',
  });
/** Speed range inferred from {@link AiModelSpeedRangeSchema}. */
export type AiModelSpeedRange = z.infer<typeof AiModelSpeedRangeSchema>;

/**
 * Capability metadata advertised by a provider catalog for one model. Used for UI selection and
 * metadata-driven parameter validation without string-matching model identifiers.
 */
export const AiModelCapabilitiesSchema = z.strictObject({
  supportedParameters: z.array(z.string().min(1)).optional(),
  voiceInput: AiModelVoiceInputModeSchema.optional(),
  voices: z.array(z.string().min(1)).optional(),
  responseFormats: z.array(z.string().min(1)).optional(),
  speedRange: AiModelSpeedRangeSchema.optional(),
  languages: z.array(z.string().min(1)).optional(),
  contextWindow: z.int().positive().optional(),
});
/** Model capability metadata inferred from {@link AiModelCapabilitiesSchema}. */
export type AiModelCapabilities = z.infer<typeof AiModelCapabilitiesSchema>;

/** Normalized model catalog entry returned by a registered provider. */
export const AiModelInfoSchema = z.strictObject({
  provider: AiProviderIdSchema,
  id: AiModelIdSchema,
  name: z.string().min(1),
  capability: AiCapabilitySchema,
  description: z.string().min(1).optional(),
  isFree: z.boolean().optional(),
  capabilities: AiModelCapabilitiesSchema.optional(),
});
/** Model catalog entry inferred from {@link AiModelInfoSchema}. */
export type AiModelInfo = z.infer<typeof AiModelInfoSchema>;

/** Supported generic audio output encodings for text-to-speech requests. */
export const AiSpeechFormatSchema = z.enum(['mp3', 'pcm', 'wav', 'opus', 'aac', 'flac']);
/** Speech output format inferred from {@link AiSpeechFormatSchema}. */
export type AiSpeechFormat = z.infer<typeof AiSpeechFormatSchema>;

/** One speaker turn for multi-turn speech synthesis. */
export const AiSpeechTurnSchema = z.strictObject({
  text: NonEmptyTrimmedString(100_000, 'turn text'),
  voice: NonEmptyTrimmedString(256, 'turn voice').optional(),
  instructions: z.string().optional(),
});
/** Multi-speaker turn inferred from {@link AiSpeechTurnSchema}. */
export type AiSpeechTurn = z.infer<typeof AiSpeechTurnSchema>;

/** Typed parameter schema for `tts` task routes and call overrides. */
export const AiTtsParamsSchema = z.strictObject({
  voice: NonEmptyTrimmedString(256, 'voice').optional(),
  instructions: z.string().optional(),
  responseFormat: AiSpeechFormatSchema.optional(),
  sampleRate: z.int().positive().optional(),
  bitRate: z.int().positive().optional(),
  speed: z.number().positive().optional(),
  language: NonEmptyTrimmedString(64, 'language').optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
/** Typed TTS parameters inferred from {@link AiTtsParamsSchema}. */
export type AiTtsParams = z.infer<typeof AiTtsParamsSchema>;

/** Typed parameter schema for `stt` task routes and call overrides. */
export const AiSttParamsSchema = z.strictObject({
  language: NonEmptyTrimmedString(64, 'language').optional(),
  prompt: z.string().optional(),
  temperature: z.number().min(0).max(1).optional(),
  responseFormat: z.enum(['json', 'verbose_json']).optional(),
  timestampGranularities: z.array(z.enum(['segment', 'word'])).optional(),
  diarize: z.boolean().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
/** Typed STT parameters inferred from {@link AiSttParamsSchema}. */
export type AiSttParams = z.infer<typeof AiSttParamsSchema>;

/** One chat-style message for `text` generation requests. */
export const AiTextMessageSchema = z.strictObject({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string(),
});
/** Text generation message inferred from {@link AiTextMessageSchema}. */
export type AiTextMessage = z.infer<typeof AiTextMessageSchema>;

/** Structured output response format for `text` generation requests. */
export const AiTextResponseFormatSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text') }),
  z.strictObject({ type: z.literal('json_object') }),
  z.strictObject({
    type: z.literal('json_schema'),
    name: NonEmptyTrimmedString(128, 'schema name'),
    schema: z.record(z.string(), z.unknown()),
    strict: z.boolean().optional(),
  }),
]);
/** Text response format inferred from {@link AiTextResponseFormatSchema}. */
export type AiTextResponseFormat = z.infer<typeof AiTextResponseFormatSchema>;

/** Typed parameter schema for `text` task routes and call overrides. */
export const AiTextParamsSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.int().positive().optional(),
  topP: z.number().gt(0).lte(1).optional(),
  stopSequences: z.array(z.string().min(1)).optional(),
  responseFormat: AiTextResponseFormatSchema.optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});
/** Typed text generation parameters inferred from {@link AiTextParamsSchema}. */
export type AiTextParams = z.infer<typeof AiTextParamsSchema>;

/** One parameter compatibility violation detected against {@link AiModelCapabilities}. */
export const AiParamValidationIssueSchema = z.strictObject({
  param: z.string().min(1),
  reason: z.enum([
    'unsupported_parameter',
    'voice_not_supported',
    'invalid_voice',
    'unsupported_format',
    'speed_out_of_range',
    'unsupported_language',
  ]),
  message: z.string().min(1),
});
/** Parameter validation issue inferred from {@link AiParamValidationIssueSchema}. */
export type AiParamValidationIssue = z.infer<typeof AiParamValidationIssueSchema>;

/** Where a resolved route originated during task dispatch. */
export const AiRouteSourceSchema = z.enum(['override', 'task', 'default', 'unresolved']);
/** Route resolution source inferred from {@link AiRouteSourceSchema}. */
export type AiRouteSource = z.infer<typeof AiRouteSourceSchema>;

/** Terminal status recorded for one routed AI call. */
export const AiCallStatusSchema = z.enum(['succeeded', 'failed', 'aborted', 'refused']);
/** Call status inferred from {@link AiCallStatusSchema}. */
export type AiCallStatus = z.infer<typeof AiCallStatusSchema>;

/** Audit and spend telemetry record emitted to `onCall` after every routed invocation. */
export const AiCallRecordSchema = z.strictObject({
  task: AiTaskIdSchema,
  capability: AiCapabilitySchema,
  provider: AiProviderIdSchema.optional(),
  model: AiModelIdSchema.optional(),
  resolvedModel: AiModelIdSchema.optional(),
  routeSource: AiRouteSourceSchema,
  status: AiCallStatusSchema,
  durationMs: NonNegativeInt,
  cost: AiCostSchema,
  usage: AiUsageSchema.optional(),
  generationId: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
  errorCode: z.string().min(1).optional(),
  errorMessage: z.string().max(1024).optional(),
});
/** Audit/spend call record inferred from {@link AiCallRecordSchema}. */
export type AiCallRecord = z.infer<typeof AiCallRecordSchema>;
