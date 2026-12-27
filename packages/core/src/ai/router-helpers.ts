import { errnoOf } from '../internal/errno';
import type {
  AiSpeechRequest,
  AiTextRequest,
  AiTranscriptionRequest,
} from './capabilities';
import { AiGatewayError, isAiGatewayError } from './errors';
import type {
  AiTaskSpeechInput,
  AiTaskTextInput,
  AiTaskTranscriptionInput,
} from './router-types';
import {
  type AiCapability,
  type AiModelId,
  type AiProviderId,
  type AiRoutingConfig,
  AiRoutingConfigSchema,
  type AiSttParams,
  type AiTaskId,
  AiTaskIdSchema,
  type AiTextParams,
  type AiTtsParams,
} from './schemas';

export function parseRoutingConfig(routing: AiRoutingConfig): AiRoutingConfig {
  const parsed = AiRoutingConfigSchema.safeParse(routing);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(routing)'}: ${issue.message}`)
      .join('; ');
    throw new AiGatewayError(`Invalid AI routing configuration: ${details}`, {
      code: 'INVALID_ROUTE_CONFIG',
      cause: parsed.error,
    });
  }
  return parsed.data;
}

export function parseTaskId(task: string): AiTaskId {
  const parsed = AiTaskIdSchema.safeParse(task);
  if (!parsed.success) {
    throw new AiGatewayError(
      `Invalid AI task id "${task}": ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      { code: 'INVALID_REQUEST', cause: parsed.error },
    );
  }
  return parsed.data;
}

export function mergeExtraRecords(
  base: Readonly<Record<string, unknown>> | undefined,
  override: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (base === undefined && override === undefined) return undefined;
  return { ...(base ?? {}), ...(override ?? {}) };
}

export function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TimeoutError';
  }
  return false;
}

export function errorMessageOf(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 1024 ? raw.slice(0, 1024) : raw;
}

export function errorCodeOf(error: unknown): string | undefined {
  if (isAiGatewayError(error)) return error.code;
  const code = errnoOf(error);
  if (code !== undefined) return code;
  if (error instanceof Error && error.name.length > 0) return error.name;
  return undefined;
}

export function parseParamsForCapability<T>(
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  params: Readonly<Record<string, unknown>>,
  context: {
    readonly task: AiTaskId;
    readonly capability: AiCapability;
    readonly provider: AiProviderId;
    readonly model: AiModelId;
  },
): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map(
        (issue) => `${issue.path.map(String).join('.') || '(params)'}: ${issue.message}`,
      )
      .join('; ');
    throw new AiGatewayError(
      `Invalid ${context.capability} parameters for task "${context.task}" (${context.provider}/${context.model}): ${summary}`,
      {
        code: 'INVALID_MODEL_PARAMS',
        task: context.task,
        capability: context.capability,
        provider: context.provider,
        model: context.model,
      },
    );
  }
  return parsed.data;
}

export function mergeTtsParams(
  routeParams: AiTtsParams,
  input: AiTaskSpeechInput,
): Omit<AiSpeechRequest, 'model' | 'signal' | 'timeoutMs'> {
  const extra = mergeExtraRecords(routeParams.extra, input.extra);
  const voice = input.voice ?? routeParams.voice;
  const instructions = input.instructions ?? routeParams.instructions;
  const responseFormat = input.responseFormat ?? routeParams.responseFormat;
  const sampleRate = input.sampleRate ?? routeParams.sampleRate;
  const bitRate = input.bitRate ?? routeParams.bitRate;
  const speed = input.speed ?? routeParams.speed;
  const language = input.language ?? routeParams.language;
  return {
    input: input.input,
    ...(voice !== undefined && { voice }),
    ...(instructions !== undefined && { instructions }),
    ...(responseFormat !== undefined && { responseFormat }),
    ...(sampleRate !== undefined && { sampleRate }),
    ...(bitRate !== undefined && { bitRate }),
    ...(speed !== undefined && { speed }),
    ...(language !== undefined && { language }),
    ...(extra !== undefined && { extra }),
  };
}

export function mergeSttParams(
  routeParams: AiSttParams,
  input: AiTaskTranscriptionInput,
): Omit<AiTranscriptionRequest, 'model' | 'signal' | 'timeoutMs'> {
  const extra = mergeExtraRecords(routeParams.extra, input.extra);
  const language = input.language ?? routeParams.language;
  const prompt = input.prompt ?? routeParams.prompt;
  const temperature = input.temperature ?? routeParams.temperature;
  const responseFormat = input.responseFormat ?? routeParams.responseFormat;
  const timestampGranularities =
    input.timestampGranularities ?? routeParams.timestampGranularities;
  const diarize = input.diarize ?? routeParams.diarize;
  return {
    audio: input.audio,
    ...(language !== undefined && { language }),
    ...(prompt !== undefined && { prompt }),
    ...(temperature !== undefined && { temperature }),
    ...(responseFormat !== undefined && { responseFormat }),
    ...(timestampGranularities !== undefined && { timestampGranularities }),
    ...(diarize !== undefined && { diarize }),
    ...(extra !== undefined && { extra }),
  };
}

export function mergeTextParams(
  routeParams: AiTextParams,
  input: AiTaskTextInput,
): Omit<AiTextRequest, 'model' | 'signal' | 'timeoutMs'> {
  const extra = mergeExtraRecords(routeParams.extra, input.extra);
  const temperature = input.temperature ?? routeParams.temperature;
  const maxTokens = input.maxTokens ?? routeParams.maxTokens;
  const topP = input.topP ?? routeParams.topP;
  const stopSequences = input.stopSequences ?? routeParams.stopSequences;
  const responseFormat = input.responseFormat ?? routeParams.responseFormat;
  return {
    ...(input.prompt !== undefined && { prompt: input.prompt }),
    ...(input.messages !== undefined && { messages: input.messages }),
    ...(input.system !== undefined && { system: input.system }),
    ...(temperature !== undefined && { temperature }),
    ...(maxTokens !== undefined && { maxTokens }),
    ...(topP !== undefined && { topP }),
    ...(stopSequences !== undefined && { stopSequences }),
    ...(responseFormat !== undefined && { responseFormat }),
    ...(extra !== undefined && { extra }),
  };
}
