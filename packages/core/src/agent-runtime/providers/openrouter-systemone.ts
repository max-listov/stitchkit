import { z } from 'zod';
import {
  assertNonEmptyOpenRouterField,
  assertOpenRouterDirectAuth,
  type OpenRouterTransportOptions,
  openRouterRequestJson,
  pickOpenRouterTransport,
} from './openrouter-http';
import {
  type OpenRouterProviderRouting,
  serializeOpenRouterProviderRouting,
} from './openrouter-options';
import { assertNoExtraBodyClash } from './provider-http';

const SYSTEMONE_OWNED_KEYS = [
  'model',
  'state',
  'questions',
  'provider',
  'response_format',
] as const;

const ProbabilitySchema = z.number().min(0).max(1);
const NonNegativeInt = z.int().nonnegative();
const NonNegativeNum = z.number().nonnegative();

const SystemOneNoulQuestionSchema = z.strictObject({
  type: z.literal('noul'),
  instructions: z.string().min(1),
  criteria: z
    .object({
      true: z.string().nullable().optional(),
      false: z.string().nullable().optional(),
    })
    .loose()
    .optional(),
});

const SystemOneChoiceQuestionSchema = z.strictObject({
  type: z.literal('choice'),
  instructions: z.string().min(1),
  criteria: z
    .record(z.string().min(1), z.string().nullable())
    .refine((value) => Object.keys(value).length >= 2, {
      message: 'System One choice question requires at least 2 criteria entries',
    }),
});

const SystemOneScoreQuestionSchema = z.strictObject({
  type: z.literal('score'),
  instructions: z.string().min(1),
  criteria: z.array(z.string().min(1)).min(2),
});

const SystemOneQuestionSchema = z.discriminatedUnion('type', [
  SystemOneNoulQuestionSchema,
  SystemOneChoiceQuestionSchema,
  SystemOneScoreQuestionSchema,
]);

/** Structured question definition for OpenRouter's `POST /systemone` decision endpoint (`noul`, `choice`, or `score`). */
export type OpenRouterSystemOneQuestion = z.infer<typeof SystemOneQuestionSchema>;

const SystemOneNoulAnswerSchema = z
  .object({
    type: z.literal('noul'),
    noul: ProbabilitySchema,
  })
  .loose();

const SystemOneChoiceAnswerSchema = z
  .object({
    type: z.literal('choice'),
    choice: z.string(),
    confidence: ProbabilitySchema.optional(),
    probabilities: z.record(z.string(), ProbabilitySchema).optional(),
  })
  .loose();

const SystemOneScoreAnswerSchema = z
  .object({
    type: z.literal('score'),
    score: z.number().finite(),
    confidence: ProbabilitySchema.optional(),
    legend: z.union([z.array(z.string()), z.record(z.string(), z.string())]).optional(),
    probabilities: z.record(z.string(), ProbabilitySchema).optional(),
  })
  .loose();

const SystemOneAnswerSchema = z.discriminatedUnion('type', [
  SystemOneNoulAnswerSchema,
  SystemOneChoiceAnswerSchema,
  SystemOneScoreAnswerSchema,
]);

const SystemOneUsageSchema = z
  .object({
    input_tokens: NonNegativeInt.optional(),
    output_tokens: NonNegativeInt.optional(),
    prompt_tokens: NonNegativeInt.optional(),
    completion_tokens: NonNegativeInt.optional(),
    total_tokens: NonNegativeInt.optional(),
    cost: NonNegativeNum.optional(),
  })
  .loose();

/** Zod schema validating OpenRouter's `POST /systemone` wire response envelope. */
export const OpenRouterSystemOneResponseSchema = z
  .object({
    id: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    answers: z.record(z.string(), SystemOneAnswerSchema),
    usage: SystemOneUsageSchema.optional(),
  })
  .loose();

/** Parsed OpenRouter `POST /systemone` wire response inferred from `OpenRouterSystemOneResponseSchema`. */
export type OpenRouterSystemOneResponse = z.infer<typeof OpenRouterSystemOneResponseSchema>;

/** Input options for {@link openRouterSystemOne} (`POST /systemone`). */
export interface OpenRouterSystemOneInput extends OpenRouterTransportOptions {
  /** Decision model identifier (for example `'typesafe/jev-1.13'`). */
  readonly model: string;
  /** Application state evaluated by the decision model (plain text or structured JSON object). */
  readonly state: string | Readonly<Record<string, unknown>>;
  /** Named map of typed decision questions (`noul`, `choice`, or `score`); must contain at least one question. */
  readonly questions: Readonly<Record<string, OpenRouterSystemOneQuestion>>;
  /** Optional OpenRouter upstream provider routing preferences. */
  readonly provider?: OpenRouterProviderRouting;
  /** Optional additional provider-specific body fields that do not shadow owned request keys. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  /** Maximum JSON response size in bytes (default 16 MiB). */
  readonly maxResponseBytes?: number;
}

/** Structured decision answers and OpenRouter metadata returned by {@link openRouterSystemOne}. */
export interface OpenRouterSystemOneResult {
  readonly model?: string;
  readonly answers: OpenRouterSystemOneResponse['answers'];
  readonly usage?: OpenRouterSystemOneResponse['usage'];
  readonly raw: OpenRouterSystemOneResponse;
  readonly status: number;
  readonly generationId?: string;
  readonly requestId?: string;
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

const SystemOneQuestionsMapSchema = z
  .record(z.string().min(1), SystemOneQuestionSchema)
  .refine((value) => Object.keys(value).length > 0, {
    message: 'openRouterSystemOne requires at least one question',
  });

/** Call OpenRouter's `POST /systemone` decision endpoint with typed questions and calibrated probability answers. */
export async function openRouterSystemOne(
  input: OpenRouterSystemOneInput,
): Promise<OpenRouterSystemOneResult> {
  assertOpenRouterDirectAuth(input);
  const model = assertNonEmptyOpenRouterField('openRouterSystemOne', 'model', input.model);
  const questions = SystemOneQuestionsMapSchema.parse(input.questions);
  assertNoExtraBodyClash('openRouterSystemOne', input.extraBody, SYSTEMONE_OWNED_KEYS);
  const provider =
    input.provider !== undefined
      ? serializeOpenRouterProviderRouting(input.provider)
      : undefined;

  const body: Record<string, unknown> = {
    ...(input.extraBody ?? {}),
    model,
    state: input.state,
    questions,
    ...(provider !== undefined && { provider }),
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
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.costUsd !== undefined && { costUsd: response.costUsd }),
    headers: response.headers,
  };
}
