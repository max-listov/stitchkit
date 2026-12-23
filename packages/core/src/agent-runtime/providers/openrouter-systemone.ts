import { z } from 'zod';
import {
  assertNonEmptyOpenRouterField,
  assertOpenRouterDirectAuth,
  type OpenRouterTransportOptions,
  openRouterRequestJson,
  pickOpenRouterTransport,
} from './openrouter-http';
import {
  OpenRouterProviderRoutingSchema,
  serializeOpenRouterProviderRouting,
} from './openrouter-options';
import {
  ExtraBodySchema,
  type OpenRouterResponseMeta,
  OpenRouterUsageSchema,
  parseOpenRouterRequest,
  responseMetaOf,
} from './openrouter-wire';
import { assertNoExtraBodyClash } from './provider-http';
import { Probability } from './provider-usage';

const SYSTEMONE_OWNED_KEYS = [
  'model',
  'state',
  'questions',
  'assets',
  'provider',
  'session_id',
  'user',
  'response_format',
] as const;

/** Guidance as OpenRouter's System One API takes it: a plain string, or a JSON object or array. */
const GuidanceSchema = z.union([
  z.string(),
  z.record(z.string(), z.unknown()).readonly(),
  z.array(z.unknown()).readonly(),
]);

const SystemOneNoulQuestionSchema = z.strictObject({
  type: z.literal('noul'),
  instructions: GuidanceSchema.nullable().optional(),
  criteria: z
    .strictObject({
      true: GuidanceSchema.nullable().optional(),
      false: GuidanceSchema.nullable().optional(),
    })
    .optional(),
});

const SystemOneChoiceQuestionSchema = z.strictObject({
  type: z.literal('choice'),
  instructions: GuidanceSchema.nullable().optional(),
  criteria: z.record(z.string().min(1), GuidanceSchema.nullable()).readonly(),
});

const SystemOneScoreQuestionSchema = z.strictObject({
  type: z.literal('score'),
  instructions: GuidanceSchema.nullable().optional(),
  criteria: z.array(GuidanceSchema).min(1).readonly(),
});

/** One bounding box around a target in an image of `state`; served by TypeSafe Jev endpoints only. */
const SystemOneBoxQuestionSchema = z.strictObject({
  type: z.literal('box'),
  instructions: GuidanceSchema,
});

const SystemOneQuestionSchema = z.discriminatedUnion('type', [
  SystemOneNoulQuestionSchema,
  SystemOneChoiceQuestionSchema,
  SystemOneScoreQuestionSchema,
  SystemOneBoxQuestionSchema,
]);

/** Structured question definition for OpenRouter's `POST /systemone` decision endpoint (`noul`, `choice`, `score`, or `box`). */
export type OpenRouterSystemOneQuestion = z.infer<typeof SystemOneQuestionSchema>;

const SystemOneNoulAnswerSchema = z
  .object({
    type: z.literal('noul'),
    noul: Probability,
    confidence: Probability.optional(),
  })
  .loose();

const SystemOneChoiceAnswerSchema = z
  .object({
    type: z.literal('choice'),
    choice: z.string(),
    confidence: Probability.optional(),
    probabilities: z.record(z.string(), Probability).optional(),
  })
  .loose();

const SystemOneScoreAnswerSchema = z
  .object({
    type: z.literal('score'),
    score: z.number(),
    confidence: Probability.optional(),
    legend: z.record(z.string(), GuidanceSchema).optional(),
    probabilities: z.record(z.string(), Probability).optional(),
  })
  .loose();

/** Edges of the box as fractions of the image. */
const SystemOneBoxAnswerSchema = z
  .object({
    type: z.literal('box'),
    box: z
      .object({
        top: z.number(),
        bottom: z.number(),
        left: z.number(),
        right: z.number(),
      })
      .loose(),
    confidence: Probability.optional(),
  })
  .loose();

/** The provider declined this question; the other answers of the request still stand. */
const SystemOneRefusalAnswerSchema = z.object({ type: z.literal('refusal') }).loose();

const SystemOneAnswerSchema = z.discriminatedUnion('type', [
  SystemOneNoulAnswerSchema,
  SystemOneChoiceAnswerSchema,
  SystemOneScoreAnswerSchema,
  SystemOneBoxAnswerSchema,
  SystemOneRefusalAnswerSchema,
]);

/** Zod schema validating OpenRouter's `POST /systemone` wire response envelope. */
export const OpenRouterSystemOneResponseSchema = z
  .object({
    id: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    answers: z.record(z.string(), SystemOneAnswerSchema),
    usage: OpenRouterUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /systemone` wire response inferred from `OpenRouterSystemOneResponseSchema`. */
export type OpenRouterSystemOneResponse = z.infer<
  typeof OpenRouterSystemOneResponseSchema
>;

/** `state` as OpenRouter's System One API defines it: a string, a JSON object, or a JSON array. */
const SystemOneStateSchema = z.union(
  [
    z.string(),
    z.record(z.string(), z.unknown()).readonly(),
    z.array(z.unknown()).readonly(),
  ],
  { error: 'state must be a string, a JSON object, or a JSON array' },
);

const SystemOneQuestionsMapSchema = z
  .record(z.string().min(1), SystemOneQuestionSchema)
  .readonly()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'openRouterSystemOne requires at least one question',
  });

/** A PNG or JPEG image sent once and referenced by its key wherever it belongs in `state`, `instructions` or `criteria`. */
const SystemOneImageAssetSchema = z.strictObject({
  format: z.enum(['png', 'jpg', 'jpeg']),
  /** Standard base64 of the file, without a `data:` prefix. */
  dataBase64: z.base64().min(1),
});

const SystemOneRequestSchema = z.object({
  /** Decision model identifier (for example `'typesafe/jev-1.13'`). */
  model: z.string(),
  /** Content the decision model evaluates: plain text, or a JSON object or array of related context. */
  state: SystemOneStateSchema,
  /** Named map of typed decision questions (`noul`, `choice`, `score`, or `box`); must contain at least one question. */
  questions: SystemOneQuestionsMapSchema,
  /** Images keyed by the reference string written where each belongs; every asset must be referenced. */
  assets: z.record(z.string().min(1), SystemOneImageAssetSchema).readonly().optional(),
  /** Groups related requests in OpenRouter's observability; never sent to the provider (max 256 characters). */
  sessionId: z.string().min(1).max(256).optional(),
  /** End-user id for OpenRouter's logging; never sent to the provider (max 256 characters). */
  user: z.string().min(1).max(256).optional(),
  /** Optional OpenRouter upstream provider routing preferences. */
  provider: OpenRouterProviderRoutingSchema.optional(),
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  extraBody: ExtraBodySchema.optional(),
});

/** Input options for {@link openRouterSystemOne} (`POST /systemone`): the request fields plus the shared transport. */
export type OpenRouterSystemOneInput = z.input<typeof SystemOneRequestSchema> &
  OpenRouterTransportOptions & {
    /** Maximum JSON response size in bytes (default 16 MiB). */
    readonly maxResponseBytes?: number;
  };

/** Structured decision answers and OpenRouter metadata returned by {@link openRouterSystemOne}. */
export interface OpenRouterSystemOneResult extends OpenRouterResponseMeta {
  readonly model?: string;
  readonly answers: OpenRouterSystemOneResponse['answers'];
  readonly usage?: OpenRouterSystemOneResponse['usage'];
  readonly raw: OpenRouterSystemOneResponse;
}

/** Call OpenRouter's `POST /systemone` decision endpoint with typed questions and calibrated probability answers. */
export async function openRouterSystemOne(
  input: OpenRouterSystemOneInput,
): Promise<OpenRouterSystemOneResult> {
  assertOpenRouterDirectAuth(input);
  const request = parseOpenRouterRequest(
    'openRouterSystemOne',
    SystemOneRequestSchema,
    input,
  );
  const model = assertNonEmptyOpenRouterField(
    'openRouterSystemOne',
    'model',
    request.model,
  );
  assertNoExtraBodyClash('openRouterSystemOne', request.extraBody, SYSTEMONE_OWNED_KEYS);
  const provider =
    request.provider !== undefined
      ? serializeOpenRouterProviderRouting(request.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(request.extraBody ?? {}),
    model,
    state: request.state,
    questions: request.questions,
    ...(request.assets !== undefined && {
      assets: Object.fromEntries(
        Object.entries(request.assets).map(([key, asset]) => [
          key,
          { type: 'image', format: asset.format, data_base64: asset.dataBase64 },
        ]),
      ),
    }),
    ...(provider !== undefined && { provider }),
    ...(request.sessionId !== undefined && { session_id: request.sessionId }),
    ...(request.user !== undefined && { user: request.user }),
  };

  const response = await openRouterRequestJson({
    ...pickOpenRouterTransport(input),
    path: '/systemone',
    method: 'POST',
    body,
    schema: OpenRouterSystemOneResponseSchema,
  });

  return {
    ...(response.data.model !== undefined && { model: response.data.model }),
    answers: response.data.answers,
    ...(response.data.usage !== undefined && { usage: response.data.usage }),
    raw: response.data,
    ...responseMetaOf(response),
  };
}
