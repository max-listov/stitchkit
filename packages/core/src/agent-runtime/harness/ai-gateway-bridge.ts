import type {
  AgentModelMessage,
  AgentModelProviderOptions,
  AgentModelProviderOptionValue,
  AgentModelResponseFormat,
} from '../../agent-parts/model';
import type {
  AiProvider,
  AiTextRequest,
  AiTextResult,
  TextGenerator,
} from '../../ai/capabilities';
import { AiGatewayError } from '../../ai/errors';
import {
  type AiCost,
  type AiProviderId,
  AiProviderIdSchema,
  type AiUsage,
} from '../../ai/schemas';
import { isRecord } from '../../internal/typed';
import { completeText } from '../loop/run-complete';
import type { CompleteTextInput } from '../loop/run-complete-types';
import type {
  AgentModelCallSettings,
  AgentModelDriver,
  AgentModelDriverFactory,
} from '../providers/models-driver';
import type { AgentUsage } from '../schemas';

/** Configuration for {@link fromAgentModelDriver}. */
export interface AgentModelDriverAiProviderOptions {
  /** Provider identifier registered in {@link ProviderRegistry} (defaults to the driver's provider name). */
  readonly id?: AiProviderId;
  /** Optional human-readable label for UI pickers and diagnostics. */
  readonly label?: string;
  /** Optional live model catalog loader attached to the bridged {@link AiProvider}. */
  readonly listModels?: AiProvider['listModels'];
}

function isDriverFactory(
  source: AgentModelDriver | AgentModelDriverFactory,
): source is AgentModelDriverFactory {
  return 'create' in source && typeof source.create === 'function';
}

function toProviderOptionValue(
  value: unknown,
): AgentModelProviderOptionValue | undefined {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    const mapped: AgentModelProviderOptionValue[] = [];
    for (const item of value) {
      const converted = toProviderOptionValue(item);
      if (converted !== undefined) mapped.push(converted);
    }
    return mapped;
  }
  if (isRecord(value)) {
    const mapped: Record<string, AgentModelProviderOptionValue | undefined> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) mapped[k] = toProviderOptionValue(v);
    }
    return mapped;
  }
  return undefined;
}

function mapResponseFormat(
  format: AiTextRequest['responseFormat'],
): AgentModelResponseFormat | undefined {
  if (format === undefined) return undefined;
  if (format.type === 'text') return { type: 'text' };
  if (format.type === 'json_object') return { type: 'json-object' };
  return {
    type: 'json-schema',
    name: format.name,
    schema: format.schema,
    ...(format.strict !== undefined && { strict: format.strict }),
  };
}

function mapTextUsage(usage: AgentUsage): AiUsage | undefined {
  const inputTokens =
    usage.inputTokens.provenance !== 'unavailable' ? usage.inputTokens.value : undefined;
  const outputTokens =
    usage.outputTokens.provenance !== 'unavailable'
      ? usage.outputTokens.value
      : undefined;
  const reasoningTokens =
    usage.reasoningTokens !== undefined &&
    usage.reasoningTokens.provenance !== 'unavailable'
      ? usage.reasoningTokens.value
      : undefined;
  const totalTokens =
    inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined;

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }),
  };
}

function mapTextCost(usage: AgentUsage, generationId: string | undefined): AiCost {
  if (
    usage.cost !== undefined &&
    usage.cost.provenance === 'provider-reported' &&
    typeof usage.cost.value === 'number' &&
    Number.isFinite(usage.cost.value) &&
    usage.cost.value >= 0
  ) {
    return { status: 'reported', usd: usage.cost.value };
  }
  if (generationId !== undefined && generationId.length > 0) {
    return { status: 'pending', generationId };
  }
  return { status: 'unpriced', reason: 'provider_did_not_report_cost' };
}

function buildCompleteMessages(request: AiTextRequest): {
  readonly instructions?: string;
  readonly prompt?: string;
  readonly messages?: readonly AgentModelMessage[];
} {
  const systemParts: string[] = [];
  if (request.system !== undefined && request.system.length > 0) {
    systemParts.push(request.system);
  }
  const messages: AgentModelMessage[] = [];
  if (request.messages !== undefined) {
    for (const message of request.messages) {
      if (message.role === 'system') {
        if (message.content.length > 0) systemParts.push(message.content);
      } else if (message.role === 'user') {
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: message.content }],
        });
      } else {
        messages.push({
          role: 'assistant',
          content: [{ type: 'text', text: message.content }],
        });
      }
    }
  }
  const instructions = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;
  if (messages.length > 0) {
    if (request.prompt !== undefined) {
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: request.prompt }],
      });
    }
    return { ...(instructions !== undefined && { instructions }), messages };
  }
  return {
    ...(instructions !== undefined && { instructions }),
    prompt: request.prompt ?? '',
  };
}

function mapProviderOptions(
  driverProvider: string,
  extra: Readonly<Record<string, unknown>> | undefined,
): AgentModelProviderOptions | undefined {
  if (extra === undefined) return undefined;
  const converted = toProviderOptionValue(extra);
  if (converted === undefined || !isRecord(converted)) return undefined;
  if (driverProvider === 'openrouter') {
    return { openrouter: { extraBody: converted } };
  }
  return { [driverProvider]: converted };
}

/**
 * Create a {@link TextGenerator} backed by StitchKit's canonical {@link completeText} loop and an
 * existing {@link AgentModelDriver} or {@link AgentModelDriverFactory}.
 */
export function createAgentDriverTextGenerator(
  source: AgentModelDriver | AgentModelDriverFactory,
  providerId: AiProviderId,
): TextGenerator {
  return {
    async generate(request: AiTextRequest): Promise<AiTextResult> {
      const driver = isDriverFactory(source) ? source.create(request.model) : source;
      const settings: AgentModelCallSettings = {
        ...(request.temperature !== undefined && { temperature: request.temperature }),
        ...(request.maxTokens !== undefined && { maxOutputTokens: request.maxTokens }),
        ...(request.topP !== undefined && { topP: request.topP }),
        ...(request.stopSequences !== undefined && {
          stopSequences: request.stopSequences,
        }),
      };
      const responseFormat = mapResponseFormat(request.responseFormat);
      const providerOptions = mapProviderOptions(driver.provider, request.extra);
      const promptInput = buildCompleteMessages(request);

      let observedResponseId: string | undefined;
      let observedModelId: string | undefined;

      const shared = {
        driver,
        maxSteps: 1,
        idleTimeoutMs: request.timeoutMs ?? null,
        ...(promptInput.instructions !== undefined && {
          instructions: promptInput.instructions,
        }),
        ...(Object.keys(settings).length > 0 && { settings }),
        ...(responseFormat !== undefined && { responseFormat }),
        ...(providerOptions !== undefined && { providerOptions }),
        ...(request.signal !== undefined && { signal: request.signal }),
        onPart(part: {
          readonly type: string;
          readonly id?: string;
          readonly modelId?: string;
        }) {
          if (part.type === 'response-metadata') {
            if (part.id !== undefined && part.id.length > 0) {
              observedResponseId = part.id;
            }
            if (part.modelId !== undefined && part.modelId.length > 0) {
              observedModelId = part.modelId;
            }
          }
        },
      };

      const completeInput: CompleteTextInput =
        promptInput.messages !== undefined
          ? { ...shared, messages: promptInput.messages }
          : { ...shared, prompt: promptInput.prompt ?? '' };

      const result = await completeText(completeInput);
      const lastStep = result.steps.at(-1);
      const resolvedModel = observedModelId ?? lastStep?.response.modelId;
      const usage = mapTextUsage(result.usage);
      const cost = mapTextCost(result.usage, observedResponseId);

      return {
        provider: providerId,
        model: request.model,
        ...(resolvedModel !== undefined && { resolvedModel }),
        text: result.text,
        finishReason: result.finishReason,
        cost,
        ...(usage !== undefined && { usage }),
        ...(observedResponseId !== undefined && { generationId: observedResponseId }),
      };
    },
  };
}

/**
 * Bridge any StitchKit {@link AgentModelDriver} or {@link AgentModelDriverFactory} (such as
 * `openRouterProvider`, `openaiProvider`, `anthropicProvider`, `fromAiSdkModel`, or
 * `createScriptedModelDriver`) into an {@link AiProvider} for `stitchkit/ai` without duplicating
 * chat HTTP transports.
 */
export function fromAgentModelDriver(
  source: AgentModelDriver | AgentModelDriverFactory,
  options: AgentModelDriverAiProviderOptions = {},
): AiProvider {
  const inferredId = isDriverFactory(source)
    ? source.create('probe').provider
    : source.provider;
  const parsedId = AiProviderIdSchema.safeParse(options.id ?? inferredId);
  if (!parsedId.success) {
    throw new AiGatewayError(
      `Invalid bridged provider id "${String(options.id ?? inferredId)}": ${parsedId.error.issues.map((issue) => issue.message).join('; ')}`,
      { code: 'INVALID_REQUEST', cause: parsedId.error },
    );
  }
  const id = parsedId.data;
  return {
    id,
    ...(options.label !== undefined && { label: options.label }),
    capabilities: {
      text: createAgentDriverTextGenerator(source, id),
    },
    ...(options.listModels !== undefined && { listModels: options.listModels }),
  };
}
