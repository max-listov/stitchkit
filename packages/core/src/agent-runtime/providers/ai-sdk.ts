import type { LanguageModel, LanguageModelUsage } from 'ai';
import type { AgentGeneratedFileData } from '../../agent-parts/model';
import type { AgentProviderEnvelope, AgentSourcePart } from '../../agent-parts/parts';
import { abortReason, raceAbort } from '../../internal/abort-race';
import { normalizeTokenUsage, providerEnvelope } from '../runtime-internals';
import type { AgentUsage } from '../schemas';
import { type AiSdkLanguageModelV4, toV4CallOptions } from './ai-sdk-convert';
import { toAgentProviderOptions } from './ai-sdk-normalize';
import type {
  AgentModelDriver,
  AgentModelFinishReason,
  AgentModelStreamPart,
} from './models-driver';

type V4StreamResult = Awaited<ReturnType<AiSdkLanguageModelV4['doStream']>>;
type V4StreamPart = V4StreamResult['stream'] extends ReadableStream<infer P> ? P : never;
type V4FinishPart = Extract<V4StreamPart, { type: 'finish' }>;

/** Options for adapting an AI SDK `LanguageModel` to `AgentModelDriver`. */
export interface FromAiSdkModelOptions {
  /** Convert AI SDK step usage + providerMetadata into provenance-aware `AgentUsage`. */
  normalizeUsage?(input: {
    usage: LanguageModelUsage;
    providerMetadata?: unknown;
  }): AgentUsage;
  /** Resolve the upstream provider name reported inside gateway `providerMetadata`. */
  resolveResponseProvider?(input: { providerMetadata?: unknown }): string | undefined;
}

function isV4LanguageModel(model: LanguageModel): model is AiSdkLanguageModelV4 {
  return (
    typeof model === 'object' &&
    model !== null &&
    'specificationVersion' in model &&
    model.specificationVersion === 'v4' &&
    typeof model.doStream === 'function'
  );
}

function toLanguageModelUsage(v4Usage: V4FinishPart['usage']): LanguageModelUsage {
  const inputTotal = v4Usage.inputTokens.total;
  const outputTotal = v4Usage.outputTokens.total;
  return {
    inputTokens: inputTotal,
    outputTokens: outputTotal,
    totalTokens:
      inputTotal !== undefined && outputTotal !== undefined
        ? inputTotal + outputTotal
        : undefined,
    inputTokenDetails: {
      noCacheTokens: v4Usage.inputTokens.noCache,
      cacheReadTokens: v4Usage.inputTokens.cacheRead,
      cacheWriteTokens: v4Usage.inputTokens.cacheWrite,
    },
    outputTokenDetails: {
      textTokens: v4Usage.outputTokens.text,
      reasoningTokens: v4Usage.outputTokens.reasoning,
    },
    ...(v4Usage.raw !== undefined && { raw: v4Usage.raw }),
  };
}

function mapFinishReason(raw: V4FinishPart['finishReason']): AgentModelFinishReason {
  switch (raw.unified) {
    case 'stop':
    case 'length':
    case 'tool-calls':
    case 'content-filter':
    case 'error':
    case 'interrupted':
      return raw.unified;
    default:
      return 'other';
  }
}

function extractGeneratedFileData(
  data: Extract<V4StreamPart, { type: 'file' }>['data'],
): AgentGeneratedFileData {
  return data.type === 'data'
    ? { type: 'data', data: data.data }
    : { type: 'url', url: data.url };
}

function mapV4StreamPart(
  part: V4StreamPart,
  options: FromAiSdkModelOptions,
): AgentModelStreamPart | undefined {
  const env = (meta: unknown): AgentProviderEnvelope | undefined => {
    const cleaned = toAgentProviderOptions(meta);
    return cleaned !== undefined ? providerEnvelope(cleaned) : undefined;
  };
  switch (part.type) {
    case 'stream-start':
      return undefined;
    case 'response-metadata':
      return {
        type: 'response-metadata',
        ...(part.id !== undefined && { id: part.id }),
        ...(part.modelId !== undefined && { modelId: part.modelId }),
        ...(part.timestamp !== undefined && { timestamp: part.timestamp }),
      };
    case 'text-start':
    case 'text-end':
    case 'reasoning-start':
    case 'reasoning-end': {
      const provider = env(part.providerMetadata);
      return { type: part.type, id: part.id, ...(provider && { provider }) };
    }
    case 'text-delta':
    case 'reasoning-delta': {
      const provider = env(part.providerMetadata);
      return {
        type: part.type,
        id: part.id,
        delta: part.delta,
        ...(provider && { provider }),
      };
    }
    case 'tool-input-start':
      return {
        type: 'tool-input-start',
        toolCallId: part.id,
        toolName: part.toolName,
        ...(part.providerExecuted !== undefined && {
          providerExecuted: part.providerExecuted,
        }),
      };
    case 'tool-input-delta':
      return { type: 'tool-input-delta', toolCallId: part.id, delta: part.delta };
    case 'tool-input-end':
      return { type: 'tool-input-end', toolCallId: part.id };
    case 'tool-call': {
      const provider = env(part.providerMetadata);
      return {
        type: 'tool-call',
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: part.input,
        ...(part.providerExecuted !== undefined && {
          providerExecuted: part.providerExecuted,
        }),
        ...(part.dynamic !== undefined && { dynamic: part.dynamic }),
        ...(provider && { provider }),
      };
    }
    case 'tool-result': {
      const provider = env(part.providerMetadata);
      return {
        type: 'tool-result',
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        result: part.result,
        providerExecuted: true,
        ...(part.isError !== undefined && { isError: part.isError }),
        ...(part.preliminary !== undefined && { preliminary: part.preliminary }),
        ...(provider && { provider }),
      };
    }
    case 'tool-approval-request': {
      const provider = env(part.providerMetadata);
      return {
        type: 'tool-approval-request',
        approvalId: part.approvalId,
        toolCallId: part.toolCallId,
        ...(provider && { provider }),
      };
    }
    case 'source': {
      const validUrl =
        part.sourceType === 'url' &&
        typeof part.url === 'string' &&
        URL.canParse(part.url)
          ? part.url
          : undefined;
      const source: AgentSourcePart = {
        type: 'source',
        sourceId: part.id,
        ...(validUrl !== undefined && { url: validUrl }),
        ...(part.title !== undefined && { title: part.title }),
      };
      return { type: 'source', source };
    }
    case 'file':
    case 'reasoning-file': {
      const provider = env(part.providerMetadata);
      return {
        type: part.type,
        mediaType: part.mediaType,
        data: extractGeneratedFileData(part.data),
        ...(provider && { provider }),
      };
    }
    case 'custom': {
      const provider = env(part.providerMetadata);
      return { type: 'custom', kind: part.kind, ...(provider && { provider }) };
    }
    case 'raw':
      return { type: 'raw', rawValue: part.rawValue };
    case 'error':
      return { type: 'error', error: part.error };
    case 'finish': {
      const sdkUsage = toLanguageModelUsage(part.usage);
      const usage = options.normalizeUsage
        ? options.normalizeUsage({
            usage: sdkUsage,
            providerMetadata: part.providerMetadata,
          })
        : normalizeTokenUsage({
            inputTokens: sdkUsage.inputTokens,
            outputTokens: sdkUsage.outputTokens,
            reasoningTokens: sdkUsage.outputTokenDetails.reasoningTokens,
            cacheReadTokens: sdkUsage.inputTokenDetails.cacheReadTokens,
            cacheWriteTokens: sdkUsage.inputTokenDetails.cacheWriteTokens,
          });
      const responseProvider = options.resolveResponseProvider?.({
        providerMetadata: part.providerMetadata,
      });
      const provider = env(part.providerMetadata);
      return {
        type: 'finish',
        finishReason: mapFinishReason(part.finishReason),
        ...(part.finishReason.raw !== undefined && {
          rawFinishReason: part.finishReason.raw,
        }),
        usage,
        ...(responseProvider !== undefined && { responseProvider }),
        ...(provider && { provider }),
      };
    }
    default:
      return undefined;
  }
}

/**
 * Adapt any AI SDK `LanguageModelV4` (`ai@7`) into a single-step `AgentModelDriver`.
 *
 * Imports neither `streamText` nor `generateText`; drives `model.doStream()`
 * directly so `stitchkit/agent-runtime` owns the one step loop (I8). → ADR 0336.
 */
export function fromAiSdkModel(
  model: LanguageModel,
  options: FromAiSdkModelOptions = {},
): AgentModelDriver {
  if (!isV4LanguageModel(model)) {
    throw new TypeError(
      'fromAiSdkModel requires an AI SDK LanguageModelV4 object (specificationVersion: "v4")',
    );
  }
  return {
    provider: model.provider,
    modelId: model.modelId,
    async stream(request, signal) {
      const result = await model.doStream(toV4CallOptions(request, signal));
      const parts: AsyncIterable<AgentModelStreamPart> = {
        async *[Symbol.asyncIterator]() {
          const reader = result.stream.getReader();
          const onAbort = (): void => {
            void reader.cancel(abortReason(signal)).catch(() => undefined);
          };
          if (signal.aborted) {
            void reader.cancel(abortReason(signal)).catch(() => undefined);
            throw abortReason(signal);
          }
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            for (;;) {
              const next = await raceAbort(reader.read(), signal);
              signal.throwIfAborted();
              if (next.done) break;
              const mapped = mapV4StreamPart(next.value, options);
              if (mapped !== undefined) yield mapped;
            }
          } finally {
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted) {
              void reader.cancel(abortReason(signal)).catch(() => undefined);
            } else {
              await reader.cancel().catch(() => undefined);
              reader.releaseLock();
            }
          }
        },
      };
      return { parts };
    },
  };
}
