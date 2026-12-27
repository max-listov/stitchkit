import type {
  AiAudioSource,
  AiCallOptions,
  AiProvider,
  AiSpeechRequest,
  AiSpeechResult,
  AiTranscriptionRequest,
  AiTranscriptionResult,
} from '../../ai/capabilities';
import { AiGatewayError } from '../../ai/errors';
import {
  type AiCapability,
  type AiCost,
  type AiModelInfo,
  type AiProviderId,
  AiProviderIdSchema,
  type AiUsage,
} from '../../ai/schemas';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import {
  type OpenRouterProviderAccess,
  openRouterProvider,
} from '../providers/openrouter';
import {
  type OpenRouterAudioSource,
  openRouterAudioTranscription,
} from '../providers/openrouter-audio';
import {
  loadOpenRouterCatalogSnapshot,
  type OpenRouterSnapshotModel,
} from '../providers/openrouter-catalog';
import type { OpenRouterClientOptions } from '../providers/openrouter-client';
import {
  assertOpenRouterDirectAuth,
  assertValidOpenRouterApiKey,
} from '../providers/openrouter-http';
import { openRouterAudioSpeech } from '../providers/openrouter-speech';
import {
  loadOpenRouterSpeechCatalogSnapshot,
  type OpenRouterSpeechModel,
} from '../providers/openrouter-speech-catalog';
import { validateOpenRouterBaseUrl } from '../providers/openrouter-url';
import type { OpenRouterUsage } from '../providers/openrouter-wire';
import { createAgentDriverTextGenerator } from './ai-gateway-bridge';

/** Configuration for {@link createOpenRouterAiProvider}. */
export interface OpenRouterAiProviderOptions extends OpenRouterClientOptions {
  /** Provider identifier registered in {@link ProviderRegistry} (defaults to `'openrouter'`). */
  readonly id?: AiProviderId;
  /** Human-readable provider label (defaults to `'OpenRouter'`). */
  readonly label?: string;
  /** Maximum JSON response size in bytes for STT and catalog requests. */
  readonly maxResponseBytes?: number;
  /** Timeout in milliseconds for `listModels` catalog requests (defaults to `timeoutMs` or 10 s). */
  readonly catalogTimeoutMs?: number;
  /** Optional OpenRouter policy settings forwarded to the underlying `openRouterProvider` text driver. */
  readonly access?: OpenRouterProviderAccess;
}

interface OpenRouterGatewayContext {
  readonly id: AiProviderId;
  readonly transport: OpenRouterClientOptions;
  readonly maxResponseBytes?: number;
  readonly catalogTimeoutMs?: number;
}

function honestOpenRouterCost(
  costUsd: number | undefined,
  generationId: string | undefined,
): AiCost {
  if (typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0) {
    return { status: 'reported', usd: costUsd };
  }
  if (generationId !== undefined && generationId.length > 0) {
    return { status: 'pending', generationId };
  }
  return { status: 'unpriced', reason: 'provider_did_not_report_cost' };
}

function mapOpenRouterUsage(usage: OpenRouterUsage | undefined): AiUsage | undefined {
  if (usage === undefined) return undefined;
  const inputTokens = usage.prompt_tokens ?? usage.input_tokens;
  const outputTokens = usage.completion_tokens ?? usage.output_tokens;
  const totalTokens = usage.total_tokens;
  const audioSeconds = usage.seconds;
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    audioSeconds === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(audioSeconds !== undefined && { audioSeconds }),
  };
}

function isOpenRouterSnapshotModelFree(
  model: OpenRouterSnapshotModel,
): boolean | undefined {
  if (
    (model.unknownPricingFields !== undefined && model.unknownPricingFields.length > 0) ||
    model.hasUnverifiedPricingOverrides === true
  ) {
    return undefined;
  }
  const prices = [
    model.promptUsdPerMillion,
    model.completionUsdPerMillion,
    model.requestUsd,
    model.imageUsd,
  ].filter((price): price is number => price !== undefined);
  if (prices.length === 0) return undefined;
  return prices.every((price) => price === 0);
}

function mapSpeechCatalogModel(
  providerId: AiProviderId,
  model: OpenRouterSpeechModel,
): AiModelInfo {
  return {
    provider: providerId,
    id: model.id,
    name: model.name,
    capability: 'tts',
    ...(model.description !== undefined && { description: model.description }),
    isFree: model.isFree,
    capabilities: {
      supportedParameters: model.supportedParameters,
      voiceInput: model.voiceInput,
      voices: model.voices,
      responseFormats: model.responseFormats,
      ...(model.speedRange !== undefined && { speedRange: model.speedRange }),
      languages: model.languages,
    },
  };
}

function mapGeneralCatalogModel(
  providerId: AiProviderId,
  capability: 'text' | 'stt',
  model: OpenRouterSnapshotModel,
): AiModelInfo {
  const contextWindow = model.contextLength ?? model.topProviderContextLength;
  const isFree = isOpenRouterSnapshotModelFree(model);
  return {
    provider: providerId,
    id: model.id,
    name: model.name ?? model.id,
    capability,
    ...(model.description !== undefined && { description: model.description }),
    ...(isFree !== undefined && { isFree }),
    capabilities: {
      supportedParameters: model.supportedParameters,
      ...(contextWindow !== undefined && contextWindow > 0 && { contextWindow }),
    },
  };
}

function countSpeechCharacters(input: AiSpeechRequest['input']): number {
  if (typeof input === 'string') return input.length;
  let total = 0;
  for (const turn of input) total += turn.text.length;
  return total;
}

function normalizeOpenRouterAudio(source: AiAudioSource): OpenRouterAudioSource {
  if (source.kind !== 'file') return source;
  const data =
    source.data instanceof Uint8Array ? new Uint8Array(source.data) : source.data;
  return {
    kind: 'file',
    data,
    ...(source.filename !== undefined && { filename: source.filename }),
    ...(source.mimeType !== undefined && { mimeType: source.mimeType }),
  };
}

async function synthesizeOpenRouter(
  ctx: OpenRouterGatewayContext,
  request: AiSpeechRequest,
): Promise<AiSpeechResult> {
  const format = request.responseFormat;
  if (format !== undefined && format !== 'mp3' && format !== 'pcm' && format !== 'wav') {
    throw new AiGatewayError(
      `OpenRouter speech synthesis supports mp3, pcm, or wav; received "${format}"`,
      {
        code: 'INVALID_REQUEST',
        capability: 'tts',
        provider: ctx.id,
        model: request.model,
      },
    );
  }
  const timeoutMs = request.timeoutMs ?? ctx.transport.timeoutMs;
  const result = await openRouterAudioSpeech({
    ...ctx.transport,
    model: request.model,
    input: request.input,
    outputDelivery: 'stream',
    ...(request.voice !== undefined && { voice: request.voice }),
    ...(request.instructions !== undefined && { instructions: request.instructions }),
    ...(format !== undefined && { responseFormat: format }),
    ...(request.sampleRate !== undefined && { sampleRate: request.sampleRate }),
    ...(request.bitRate !== undefined && { bitRate: request.bitRate }),
    ...(request.speed !== undefined && { speed: request.speed }),
    ...(request.extra !== undefined && { extraBody: request.extra }),
    ...(request.signal !== undefined && { signal: request.signal }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  });
  return {
    provider: ctx.id,
    model: request.model,
    audio: result.audio,
    contentType: result.contentType,
    format: result.format,
    cost: honestOpenRouterCost(undefined, result.generationId),
    usage: { characters: countSpeechCharacters(request.input) },
    ...(result.generationId !== undefined && { generationId: result.generationId }),
    ...(result.requestId !== undefined && { requestId: result.requestId }),
  };
}

async function transcribeOpenRouter(
  ctx: OpenRouterGatewayContext,
  request: AiTranscriptionRequest,
): Promise<AiTranscriptionResult> {
  const timeoutMs = request.timeoutMs ?? ctx.transport.timeoutMs;
  const result = await openRouterAudioTranscription({
    ...ctx.transport,
    model: request.model,
    audio: normalizeOpenRouterAudio(request.audio),
    ...(request.language !== undefined && { language: request.language }),
    ...(request.prompt !== undefined && { prompt: request.prompt }),
    ...(request.temperature !== undefined && { temperature: request.temperature }),
    ...(request.responseFormat !== undefined && {
      responseFormat: request.responseFormat,
    }),
    ...(request.timestampGranularities !== undefined && {
      timestampGranularities: request.timestampGranularities,
    }),
    ...(request.diarize !== undefined && { diarize: request.diarize }),
    ...(request.extra !== undefined && { extraBody: request.extra }),
    ...(ctx.maxResponseBytes !== undefined && {
      maxResponseBytes: ctx.maxResponseBytes,
    }),
    ...(request.signal !== undefined && { signal: request.signal }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  });
  const usage = mapOpenRouterUsage(result.usage);
  const costUsd = result.costUsd ?? result.usage?.cost;
  return {
    provider: ctx.id,
    model: request.model,
    text: result.text,
    cost: honestOpenRouterCost(costUsd, result.generationId),
    ...(usage !== undefined && { usage }),
    ...(result.language !== undefined && { language: result.language }),
    ...(result.duration !== undefined && { durationSeconds: result.duration }),
    ...(result.segments !== undefined && { segments: result.segments }),
    ...(result.words !== undefined && { words: result.words }),
    ...(result.generationId !== undefined && { generationId: result.generationId }),
    ...(result.requestId !== undefined && { requestId: result.requestId }),
  };
}

async function listOpenRouterModels(
  ctx: OpenRouterGatewayContext,
  capability?: AiCapability,
  callOptions?: AiCallOptions,
): Promise<readonly AiModelInfo[]> {
  const timeoutMs =
    callOptions?.timeoutMs ?? ctx.catalogTimeoutMs ?? ctx.transport.timeoutMs;
  const shared = {
    ...(ctx.transport.apiKey !== undefined && { apiKey: ctx.transport.apiKey }),
    ...(ctx.transport.baseUrl !== undefined && { baseUrl: ctx.transport.baseUrl }),
    ...(ctx.transport.fetch !== undefined && { fetch: ctx.transport.fetch }),
    ...(ctx.maxResponseBytes !== undefined && {
      maxResponseBytes: ctx.maxResponseBytes,
    }),
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(callOptions?.signal !== undefined && { signal: callOptions.signal }),
  };

  const models: AiModelInfo[] = [];
  if (capability === undefined || capability === 'tts') {
    const snapshot = await loadOpenRouterSpeechCatalogSnapshot(shared);
    for (const model of snapshot.models) {
      models.push(mapSpeechCatalogModel(ctx.id, model));
    }
  }
  if (capability === undefined || capability === 'text' || capability === 'stt') {
    const snapshot = await loadOpenRouterCatalogSnapshot(shared);
    for (const model of snapshot.models) {
      if (capability === undefined || capability === 'text') {
        const outputs = model.outputModalities;
        if (outputs === undefined || outputs.includes('text')) {
          models.push(mapGeneralCatalogModel(ctx.id, 'text', model));
        }
      }
      if (capability === undefined || capability === 'stt') {
        if (model.inputModalities.includes('audio')) {
          models.push(mapGeneralCatalogModel(ctx.id, 'stt', model));
        }
      }
    }
  }
  return models;
}

/**
 * Create the built-in OpenRouter {@link AiProvider} adapter (`tts`, `stt`, `text` + live model
 * catalog) by delegating directly to StitchKit's canonical `openRouterAudioSpeech`,
 * `openRouterAudioTranscription`, and `openRouterProvider` + `completeText` primitives.
 */
export function createOpenRouterAiProvider(
  options: OpenRouterAiProviderOptions = {},
): AiProvider {
  const parsedId = AiProviderIdSchema.safeParse(options.id ?? 'openrouter');
  if (!parsedId.success) {
    throw new AiGatewayError(
      `Invalid OpenRouter provider id "${String(options.id)}": ${parsedId.error.issues.map((issue) => issue.message).join('; ')}`,
      { code: 'INVALID_REQUEST', cause: parsedId.error },
    );
  }
  const id = parsedId.data;
  const label = options.label ?? 'OpenRouter';

  validateOpenRouterBaseUrl(options.baseUrl);
  assertValidOpenRouterApiKey(options.apiKey);
  assertOpenRouterDirectAuth(options);
  assertTimerMs('timeoutMs', options.timeoutMs);
  assertTimerMs('catalogTimeoutMs', options.catalogTimeoutMs);
  if (options.maxResponseBytes !== undefined) {
    assertPositiveSafeInteger('maxResponseBytes', options.maxResponseBytes);
  }
  if (options.maxErrorBytes !== undefined) {
    assertPositiveSafeInteger('maxErrorBytes', options.maxErrorBytes);
  }

  const transport: OpenRouterClientOptions = {
    ...(options.apiKey !== undefined && { apiKey: options.apiKey }),
    ...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
    ...(options.headers !== undefined && { headers: { ...options.headers } }),
    ...(options.appName !== undefined && { appName: options.appName }),
    ...(options.appUrl !== undefined && { appUrl: options.appUrl }),
    ...(options.providerApiKeys !== undefined && {
      providerApiKeys: { ...options.providerApiKeys },
    }),
    ...(options.fetch !== undefined && { fetch: options.fetch }),
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    ...(options.maxErrorBytes !== undefined && {
      maxErrorBytes: options.maxErrorBytes,
    }),
  };

  const ctx: OpenRouterGatewayContext = {
    id,
    transport,
    ...(options.maxResponseBytes !== undefined && {
      maxResponseBytes: options.maxResponseBytes,
    }),
    ...(options.catalogTimeoutMs !== undefined && {
      catalogTimeoutMs: options.catalogTimeoutMs,
    }),
  };

  // Delegate text generation to the canonical OpenRouter chat driver + completeText (PRINCIPLES I8).
  const textDriverFactory = openRouterProvider(
    {
      ...(transport.apiKey !== undefined && { apiKey: transport.apiKey }),
      ...(transport.baseUrl !== undefined && { baseUrl: transport.baseUrl }),
      ...(transport.headers !== undefined && { headers: transport.headers }),
      ...(transport.appName !== undefined && { appName: transport.appName }),
      ...(transport.appUrl !== undefined && { appUrl: transport.appUrl }),
      ...(transport.providerApiKeys !== undefined && {
        providerApiKeys: transport.providerApiKeys,
      }),
      ...(transport.fetch !== undefined && { fetch: transport.fetch }),
    },
    options.access,
  );

  return {
    id,
    label,
    capabilities: {
      tts: { synthesize: (request) => synthesizeOpenRouter(ctx, request) },
      stt: { transcribe: (request) => transcribeOpenRouter(ctx, request) },
      text: createAgentDriverTextGenerator(textDriverFactory, id),
    },
    listModels: (capability, callOptions) =>
      listOpenRouterModels(ctx, capability, callOptions),
  };
}
