import { z } from 'zod';
import type { OpenRouterJsonResponse } from './openrouter-http';
import { NonNegativeInt, NonNegativeNum } from './provider-usage';

/** Shared wire pieces of the OpenRouter non-chat clients: counts, usage, response metadata, request parsing. */

/**
 * `usage` of an OpenRouter non-chat answer. Endpoints report different subsets: tokens for text and
 * media models, `seconds` for speech-to-text, `cost` (USD) and `is_byok` where billing applies.
 */
export const OpenRouterUsageSchema = z
  .object({
    prompt_tokens: NonNegativeInt.optional(),
    completion_tokens: NonNegativeInt.optional(),
    input_tokens: NonNegativeInt.optional(),
    output_tokens: NonNegativeInt.optional(),
    total_tokens: NonNegativeInt.optional(),
    seconds: NonNegativeNum.optional(),
    cost: NonNegativeNum.optional(),
    is_byok: z.boolean().optional(),
  })
  .loose();

/** `usage` of an OpenRouter non-chat answer, inferred from `OpenRouterUsageSchema`. */
export type OpenRouterUsage = z.infer<typeof OpenRouterUsageSchema>;

/** What every OpenRouter non-chat result carries about the HTTP answer that produced it. */
export interface OpenRouterResponseMeta {
  readonly status: number;
  /** `X-Generation-Id` (or the body's generation id), for `/generation` lookups and spend reconciliation. */
  readonly generationId?: string;
  readonly requestId?: string;
  /** `usage.cost` in USD, when the answer reports it. */
  readonly costUsd?: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** The {@link OpenRouterResponseMeta} of one answer. */
export function responseMetaOf(
  response: Pick<OpenRouterJsonResponse, keyof OpenRouterResponseMeta>,
): OpenRouterResponseMeta {
  return {
    status: response.status,
    ...(response.generationId !== undefined && { generationId: response.generationId }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.costUsd !== undefined && { costUsd: response.costUsd }),
    headers: response.headers,
  };
}

/**
 * A numeric request field whose range the client checks itself and refuses with a `RangeError`
 * (NaN and infinities included); the schema only insists on a JavaScript number.
 */
export const RangedNumber = z.custom<number>((value) => typeof value === 'number', {
  error: 'expected a number',
});

/** `extraBody`: provider-specific body fields beside the ones a client owns. */
export const ExtraBodySchema = z.record(z.string(), z.unknown()).readonly();

/**
 * Validate the request fields of a non-chat call before any request, so a value the schema does not
 * accept (an unknown `responseFormat`, a non-boolean flag) fails here with the field it names. The
 * transport fields of the input are not part of `schema` and are dropped from the result.
 */
export function parseOpenRouterRequest<S extends z.ZodType>(
  caller: string,
  schema: S,
  input: unknown,
): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(input)'}: ${issue.message}`)
      .join('; ');
    throw new TypeError(`${caller}: invalid request: ${issues}`, { cause: parsed.error });
  }
  return parsed.data;
}
