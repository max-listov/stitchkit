import { assertTimerMs } from '../../internal/deadline';
import { isRecord } from '../../internal/typed';
import { type AgentModelCatalog, AgentModelCatalogSchema } from './models';
import type {
  AgentModelDriver,
  AgentModelDriverFactory,
  AgentModelRequest,
} from './models-driver';
import {
  collectOpenRouterBenchmarks,
  type OpenRouterBenchmarkFetchOutcome,
  openRouterCapabilities,
} from './openrouter-benchmarks';
import {
  assertOpenRouterDirectAuth,
  assertValidOpenRouterApiKey,
  buildOpenRouterBaseHeaders,
  type OpenRouterFetch,
  openRouterRequestJson,
  resolveOptionalOpenRouterApiKey,
} from './openrouter-http';
import {
  nonEmptyTrimmed,
  OpenRouterModelsResponseSchema,
  usd,
  withOpenRouterTimeout,
} from './openrouter-models';
import {
  mergeOpenRouterStepPolicy,
  OPENROUTER_POLICY_KEYS,
  type OpenRouterRequestPolicy,
  type OpenRouterWirePolicy,
  resolveOpenRouterWirePolicy,
} from './openrouter-options';
import { sendOpenRouterRequest } from './openrouter-request';
import {
  normalizeOpenRouterUsageDetails,
  parseOpenRouterError,
} from './openrouter-response';
import { openRouterSessionKey } from './openrouter-route';
import { resolveOpenRouterUrl, validateOpenRouterBaseUrl } from './openrouter-url';
import { openRouterAllowsInlineCacheControl } from './provider-cache';
import { assertNoExtraBodyClash, readProviderStreamResponse } from './provider-http';
import { buildOpenAiChatRequestBody } from './provider-openai-chat';
import {
  decodeOpenAiChatJsonResponse,
  decodeOpenAiChatSseStream,
} from './provider-openai-chat-sse';

const EMPTY_WIRE_POLICY: OpenRouterWirePolicy = { looseTools: false };

export interface OpenRouterModelCatalogOptions {
  apiKey?: string | (() => string | Promise<string>);
  /** OpenRouter API v1 root URL override (defaults to `OPENROUTER_API_BASE_URL`). */
  baseUrl?: string;
  fetch?: OpenRouterFetch;
  timeoutMs?: number;
  now?: () => Date;
}

/** One catalog read through the shared OpenRouter transport, under the fan-out's signal. */
async function catalogJson(
  options: OpenRouterModelCatalogOptions,
  timeoutMs: number,
  path: string,
  query: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await openRouterRequestJson({
    path,
    query,
    signal,
    timeoutMs,
    ...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
    ...(options.apiKey !== undefined && { apiKey: options.apiKey }),
    ...(options.fetch !== undefined && { fetch: options.fetch }),
  });
  return response.data;
}

function benchmarkOutcome(
  read: Promise<unknown>,
): Promise<OpenRouterBenchmarkFetchOutcome> {
  return read.then(
    (value): OpenRouterBenchmarkFetchOutcome => ({ outcome: 'ok', value }),
    (error: unknown): OpenRouterBenchmarkFetchOutcome => ({ outcome: 'error', error }),
  );
}

/** Complete tool-capable catalog plus independently sourced popularity and benchmark facts. */
export function openRouterModelCatalog(options: OpenRouterModelCatalogOptions = {}): {
  load(input?: { signal?: AbortSignal }): Promise<AgentModelCatalog>;
} {
  const timeoutMs = options.timeoutMs ?? 10_000;
  assertTimerMs('timeoutMs', timeoutMs);
  assertValidOpenRouterApiKey(options.apiKey);
  validateOpenRouterBaseUrl(options.baseUrl);
  return {
    async load(input = {}) {
      const read = (
        path: string,
        query: Readonly<Record<string, string>>,
        signal: AbortSignal,
      ) => catalogJson(options, timeoutMs, path, query, signal);
      const [modelsRaw, artificialResult, designResult] = await withOpenRouterTimeout(
        timeoutMs,
        input.signal,
        (signal) =>
          Promise.all([
            read(
              '/models',
              {
                supported_parameters: 'tools',
                output_modalities: 'text',
                sort: 'top-weekly',
              },
              signal,
            ),
            benchmarkOutcome(
              read('/benchmarks', { source: 'artificial-analysis' }, signal),
            ),
            benchmarkOutcome(
              read('/benchmarks', { source: 'design-arena', arena: 'agents' }, signal),
            ),
          ]),
      );
      const observedAt = (options.now?.() ?? new Date()).toISOString();
      const models = OpenRouterModelsResponseSchema.parse(modelsRaw).data;
      const { metrics, diagnostics } = collectOpenRouterBenchmarks(
        artificialResult,
        designResult,
      );
      return AgentModelCatalogSchema.parse({
        schemaVersion: 1,
        source: 'openrouter',
        observedAt,
        completeness: diagnostics.length === 0 ? 'complete' : 'partial',
        diagnostics,
        models: models.flatMap((model, index) => {
          const contextWindow =
            model.context_length != null && model.context_length > 0
              ? model.context_length
              : model.top_provider?.context_length != null &&
                  model.top_provider.context_length > 0
                ? model.top_provider.context_length
                : undefined;
          if (contextWindow === undefined) return [];
          const canonical = model.canonical_slug ?? model.id;
          const name = nonEmptyTrimmed(model.name) ?? model.id;
          const promptPrice =
            typeof model.pricing?.prompt === 'string' &&
            usd(model.pricing.prompt) !== undefined
              ? model.pricing.prompt
              : undefined;
          const completionPrice =
            typeof model.pricing?.completion === 'string' &&
            usd(model.pricing.completion) !== undefined
              ? model.pricing.completion
              : undefined;
          return [
            {
              id: model.id,
              name,
              descriptor: {
                provider: 'openrouter',
                modelId: model.id,
                contextWindow,
                capabilities: openRouterCapabilities(model),
                observedAt,
                source: 'openrouter-models',
                availability: 'available',
              },
              ...(model.description && { description: model.description }),
              ...((promptPrice !== undefined || completionPrice !== undefined) && {
                price: {
                  currency: 'USD',
                  ...(promptPrice !== undefined && { inputPerToken: promptPrice }),
                  ...(completionPrice !== undefined && {
                    outputPerToken: completionPrice,
                  }),
                },
              }),
              popularity: {
                rank: index + 1,
                window: 'week',
                source: 'openrouter-token-usage',
                observedAt,
              },
              metrics: metrics.get(canonical) ?? metrics.get(model.id) ?? [],
            },
          ];
        }),
      });
    },
  };
}

/** Configuration for the native OpenRouter model driver factory. → ADR 0336. */
export interface OpenRouterProviderSettings {
  /** Static API key or per-call resolver; omit when `fetch` injects credentials (for example `gateway.fetchFor('openrouter')`). */
  readonly apiKey?: string | (() => string | Promise<string>);
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly appName?: string;
  readonly appUrl?: string;
  readonly providerApiKeys?: Readonly<Record<string, string>>;
  readonly fetch?: OpenRouterFetch;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}

/**
 * How every request of an `openRouterProvider` is shaped; see {@link OpenRouterRequestPolicy}.
 * Applied directly when constructing the OpenRouter wire payload.
 */
export interface OpenRouterProviderAccess {
  /** The policy of a model `resolvePolicy` says nothing about. */
  defaultPolicy?: OpenRouterRequestPolicy;
  /** The policy of one model, from the application's own model table. */
  resolvePolicy?(modelId: string): OpenRouterRequestPolicy | undefined;
  /**
   * Keep each conversation on one upstream: every request carries `session_id`
   * derived from `request.correlation.conversationId` (hashed when longer than
   * 256 characters), unless its policy pins `provider.order`.
   */
  sessionPerConversation?: boolean;
}

function buildOpenRouterRequestBody(input: {
  readonly modelId: string;
  readonly request: AgentModelRequest;
  readonly policy: OpenRouterWirePolicy;
  readonly sessionPerConversation: boolean;
  readonly extraBody?: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
  const { modelId, request, policy, sessionPerConversation, extraBody } = input;
  const merged = mergeOpenRouterStepPolicy(policy, request.providerOptions);
  const pinnedOrder =
    isRecord(merged.provider) &&
    Array.isArray(merged.provider.order) &&
    merged.provider.order.length > 0;

  const effectiveSessionId = pinnedOrder
    ? undefined
    : merged.stepSessionId !== undefined
      ? openRouterSessionKey(merged.stepSessionId)
      : merged.baseSessionId !== undefined
        ? merged.baseSessionId
        : sessionPerConversation
          ? openRouterSessionKey(request.correlation.conversationId)
          : undefined;

  const autoTopLevelCacheControl = request.cacheControl ?? merged.baseCacheControl;
  const extraFields: Record<string, unknown> = { ...(merged.stepExtraBody ?? {}) };
  if (merged.provider !== undefined) extraFields.provider = merged.provider;
  if (merged.reasoning !== undefined) extraFields.reasoning = merged.reasoning;
  if (effectiveSessionId !== undefined) extraFields.session_id = effectiveSessionId;

  return buildOpenAiChatRequestBody({
    modelId,
    request,
    hooks: {
      providerKey: 'openrouter',
      looseTools: merged.looseTools,
      supportsInlineCacheControl: true,
      supportsAnthropicCacheControlOnMessages: openRouterAllowsInlineCacheControl,
      normalizeJsonSchema: true,
      ...(merged.explicitCacheControl !== undefined && {
        explicitTopLevelCacheControl: merged.explicitCacheControl,
      }),
      ...(autoTopLevelCacheControl !== undefined && { autoTopLevelCacheControl }),
      usageInclusion: 'openrouter',
      maxTokensField: 'max_tokens',
      supportsTopK: true,
      supportsReasoningDetails: true,
      supportsToolExtraContent: true,
      ...(extraBody !== undefined && { extraBody }),
      ...(Object.keys(extraFields).length > 0 && { extraFields }),
    },
  });
}

/** Chat headers: JSON in, SSE out, attribution, then settings headers, then per-request headers (never `content-type`). */
function chatHeaders(
  settings: OpenRouterProviderSettings,
  apiKey: string | undefined,
  requestHeaders: Readonly<Record<string, string>> | undefined,
): Headers {
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'text/event-stream',
  });
  for (const [k, v] of Object.entries(buildOpenRouterBaseHeaders(settings, apiKey))) {
    headers.set(k, v);
  }
  for (const [k, v] of Object.entries(settings.headers ?? {})) headers.set(k, v);
  for (const [k, v] of Object.entries(requestHeaders ?? {})) {
    if (k.toLowerCase() !== 'content-type') headers.set(k, v);
  }
  return headers;
}

/** Native peer-free OpenRouter driver factory over `fetch` and Chat Completions SSE. → ADR 0336. */
export function openRouterProvider(
  settings: OpenRouterProviderSettings,
  access: OpenRouterProviderAccess = {},
): AgentModelDriverFactory {
  assertOpenRouterDirectAuth(settings);
  assertNoExtraBodyClash(
    'openRouterProvider',
    settings.extraBody,
    OPENROUTER_POLICY_KEYS,
  );
  const defaultPolicy =
    access.defaultPolicy !== undefined
      ? resolveOpenRouterWirePolicy(access.defaultPolicy)
      : EMPTY_WIRE_POLICY;
  const endpoint = resolveOpenRouterUrl(settings.baseUrl, '/chat/completions');
  const policyOf = (modelId: string): OpenRouterWirePolicy => {
    const resolved = access.resolvePolicy?.(modelId);
    return resolved !== undefined ? resolveOpenRouterWirePolicy(resolved) : defaultPolicy;
  };

  return {
    create(modelId: string): AgentModelDriver {
      return {
        provider: 'openrouter',
        modelId,
        async stream(request, signal) {
          const policy = policyOf(modelId);
          const body = buildOpenRouterRequestBody({
            modelId,
            request,
            policy,
            sessionPerConversation: access.sessionPerConversation === true,
            ...(settings.extraBody !== undefined && { extraBody: settings.extraBody }),
          });
          const apiKey = await resolveOptionalOpenRouterApiKey(settings.apiKey);
          const answer = await sendOpenRouterRequest({
            url: endpoint,
            method: 'POST',
            headers: chatHeaders(settings, apiKey, request.headers),
            body: JSON.stringify(body),
            signal,
            ...(settings.fetch !== undefined && { fetch: settings.fetch }),
          });
          const response = await readProviderStreamResponse(answer, {
            provider: 'openrouter',
            signal,
          });
          const decodeOptions = {
            provider: 'openrouter',
            signal,
            parseError: (payload: unknown) => parseOpenRouterError(payload),
            normalizeUsage: normalizeOpenRouterUsageDetails,
          };
          return {
            parts:
              response.kind === 'json'
                ? decodeOpenAiChatJsonResponse(response.json, decodeOptions)
                : decodeOpenAiChatSseStream(response.body, decodeOptions),
          };
        },
      };
    },
  };
}
