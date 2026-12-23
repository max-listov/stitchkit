import { z } from 'zod';
import { assertTimerMs } from '../../internal/deadline';
import { isRecord } from '../../internal/typed';
import { openAiCompatibleUsage, type SpendFactsReader } from '../../spend/facts';
import type { SpendProvider } from '../../spend/gateway';
import type { SpendReconciler } from '../../spend/reconcile';
import type { SpendFacts, SpendRecord } from '../../spend/schemas';
import { type OpenRouterFetch, openRouterRequestJson } from './openrouter-http';
import { nonEmptyTrimmed } from './openrouter-models';
import { formatOpenRouterErrorMessage } from './openrouter-response';
import { validateOpenRouterBaseUrl } from './openrouter-url';
import { AgentProviderError } from './provider-failure';
import { NonNegativeInt, NonNegativeNum } from './provider-usage';

function readOptional<T>(schema: z.ZodType<T>, value: unknown): T | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const openRouterSpendFacts: SpendFactsReader = {
  headers(headers) {
    const generationId = nonEmptyTrimmed(headers.get('x-generation-id'));
    return generationId !== undefined ? { providerRequestId: generationId } : {};
  },
  event(value) {
    const base: Partial<SpendFacts> = openAiCompatibleUsage.event?.(value) ?? {};
    const { providerRequestId: rawId, ...restBase } = base;
    if (!isRecord(value)) return restBase;
    const trimmedRawId = nonEmptyTrimmed(rawId);
    const generationId =
      nonEmptyTrimmed(
        typeof value.generation_id === 'string' ? value.generation_id : undefined,
      ) ?? (trimmedRawId?.startsWith('gen-') ? trimmedRawId : undefined);
    const usage = isRecord(value.usage) ? value.usage : undefined;
    const inputDetails =
      usage && isRecord(usage.input_tokens_details)
        ? usage.input_tokens_details
        : undefined;
    const outputDetails =
      usage && isRecord(usage.output_tokens_details)
        ? usage.output_tokens_details
        : undefined;
    const inputTokens =
      restBase.inputTokens ?? readOptional(NonNegativeInt, usage?.input_tokens);
    const outputTokens =
      restBase.outputTokens ?? readOptional(NonNegativeInt, usage?.output_tokens);
    const cacheReadTokens =
      restBase.cacheReadTokens ??
      readOptional(NonNegativeInt, inputDetails?.cached_tokens);
    const cacheWriteTokens =
      restBase.cacheWriteTokens ??
      readOptional(NonNegativeInt, inputDetails?.cache_write_tokens);
    const reasoningTokens =
      restBase.reasoningTokens ??
      readOptional(NonNegativeInt, outputDetails?.reasoning_tokens);
    const seconds = readOptional(NonNegativeNum, usage?.seconds);
    const failureMessage = formatOpenRouterErrorMessage(value);
    return {
      ...restBase,
      ...(generationId !== undefined && { providerRequestId: generationId }),
      ...(inputTokens !== undefined && { inputTokens }),
      ...(outputTokens !== undefined && { outputTokens }),
      ...(cacheReadTokens !== undefined && { cacheReadTokens }),
      ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
      ...(reasoningTokens !== undefined && { reasoningTokens }),
      ...(seconds !== undefined && { workUnit: 'seconds', workAmount: seconds }),
      ...(failureMessage !== undefined && { failureMessage }),
    };
  },
};

/** OpenRouter as a `stitchkit/spend` gateway provider: its origin, its key, and chat + non-chat usage facts. */
export function openRouterSpendProvider(options: {
  /** Read per call, so a rotated key needs no restart. */
  apiKey: () => string | Promise<string>;
  /** Optional OpenRouter API root override (defaults to `OPENROUTER_API_BASE_URL`); its origin is trusted. */
  baseUrl?: string;
}): SpendProvider {
  const origin = validateOpenRouterBaseUrl(options.baseUrl).origin;
  return {
    name: 'openrouter',
    origin,
    headers: async () => ({ authorization: `Bearer ${await options.apiKey()}` }),
    facts: openRouterSpendFacts,
  };
}

const GenerationSchema = z.object({
  data: z
    .object({
      total_cost: NonNegativeNum.nullish(),
      provider_name: z.string().min(1).nullish(),
      model: z.string().min(1).nullish(),
      native_tokens_prompt: NonNegativeInt.nullish(),
      native_tokens_completion: NonNegativeInt.nullish(),
      native_tokens_reasoning: NonNegativeInt.nullish(),
    })
    .loose(),
});

/**
 * Ask OpenRouter what an attempt cost (`GET /api/v1/generation?id=`), by the
 * generation id the gateway read from the response. A 404 or missing `total_cost`
 * returns `undefined` ("not yet", settled as `unknown` once `maxPendingAgeMs`
 * passes in `reconcilePendingSpend`); an attempt with no generation id can never
 * be priced.
 */
export function createOpenRouterSpendReconciler(options: {
  /**
   * The key that made the call: OpenRouter prices a generation only for it. A
   * function when keys differ per space or per caller.
   */
  apiKey: string | ((record: SpendRecord) => string | Promise<string>);
  /** Optional OpenRouter API root override (defaults to `OPENROUTER_API_BASE_URL`). */
  baseUrl?: string;
  fetch?: OpenRouterFetch;
  timeoutMs?: number;
}): SpendReconciler {
  const timeoutMs = options.timeoutMs ?? 10_000;
  assertTimerMs('timeoutMs', timeoutMs);
  validateOpenRouterBaseUrl(options.baseUrl);
  return async (record) => {
    const id = record.receipt?.facts.providerRequestId;
    if (id === undefined)
      return { costStatus: 'unknown', failureCode: 'no-generation-id' };
    let data: z.infer<typeof GenerationSchema>['data'];
    try {
      const apiKey =
        typeof options.apiKey === 'string'
          ? options.apiKey
          : await options.apiKey(record);
      const response = await openRouterRequestJson({
        path: '/generation',
        query: { id },
        schema: GenerationSchema,
        apiKey,
        timeoutMs,
        maxResponseBytes: 1024 * 1024,
        ...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
        ...(options.fetch !== undefined && { fetch: options.fetch }),
      });
      data = response.data.data;
    } catch (error) {
      if (error instanceof AgentProviderError && error.statusCode === 404)
        return undefined;
      throw error;
    }
    if (data.total_cost == null) return undefined;
    return {
      costStatus: 'reported',
      costUsd: data.total_cost,
      ...(data.provider_name && { provider: data.provider_name }),
      ...(data.model && { resolvedModel: data.model }),
      ...(data.native_tokens_prompt != null && {
        inputTokens: data.native_tokens_prompt,
      }),
      ...(data.native_tokens_completion != null && {
        outputTokens: data.native_tokens_completion,
      }),
      ...(data.native_tokens_reasoning != null && {
        reasoningTokens: data.native_tokens_reasoning,
      }),
    };
  };
}
