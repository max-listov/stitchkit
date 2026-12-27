import { abortError } from '../internal/abort-error';
import { assertTimerMs, withSignalDeadline } from '../internal/deadline';
import type { AiCallOptions, AiCallResultMeta, AiProvider } from './capabilities';
import { AiGatewayError, isAiGatewayError } from './errors';
import { assertAiModelParams } from './params';
import { resolveRouteTarget } from './route-resolution';
import {
  errorCodeOf,
  errorMessageOf,
  isAbortLikeError,
  mergeSttParams,
  mergeTextParams,
  mergeTtsParams,
  parseParamsForCapability,
  parseRoutingConfig,
  parseTaskId,
} from './router-helpers';
import type {
  AiTaskCallOptions,
  AiTaskRouter,
  AiTaskRouterConfig,
  ResolvedAiTaskRoute,
} from './router-types';
import {
  type AiCallRecord,
  type AiModelInfo,
  type AiRoutingConfig,
  AiSttParamsSchema,
  type AiTaskId,
  AiTaskIdSchema,
  AiTextParamsSchema,
  AiTtsParamsSchema,
} from './schemas';

async function emitCallRecord(
  onCall: AiTaskRouterConfig['onCall'],
  record: AiCallRecord,
  suppressErrors: boolean,
): Promise<void> {
  if (onCall === undefined) return;
  if (!suppressErrors) {
    await onCall(record);
    return;
  }
  try {
    await onCall(record);
  } catch {
    // Never mask the primary refusal or provider failure with a secondary audit error.
  }
}

async function validateAgainstModelMetadata(
  config: AiTaskRouterConfig,
  provider: AiProvider,
  resolved: ResolvedAiTaskRoute,
  params: Readonly<Record<string, unknown>>,
  callOptions: AiCallOptions,
): Promise<void> {
  if (config.validateModelParams !== true) return;
  let modelInfo: AiModelInfo | undefined;
  if (config.resolveModelInfo !== undefined) {
    modelInfo = await config.resolveModelInfo(
      resolved.provider,
      resolved.capability,
      resolved.model,
      callOptions,
    );
  } else if (provider.listModels !== undefined) {
    const models = await provider.listModels(resolved.capability, callOptions);
    modelInfo = models.find((entry) => entry.id === resolved.model);
  }
  if (modelInfo !== undefined) {
    assertAiModelParams(modelInfo, params, { task: resolved.task });
  }
}

async function executeRoutedCall<R extends AiCallResultMeta>(input: {
  readonly config: AiTaskRouterConfig;
  readonly routing: AiRoutingConfig;
  readonly rawTask: AiTaskId;
  readonly capability: 'tts' | 'stt' | 'text';
  readonly options?: AiTaskCallOptions;
  readonly invoke: (ctx: {
    readonly provider: AiProvider;
    readonly resolved: ResolvedAiTaskRoute;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }) => Promise<R>;
}): Promise<R> {
  const { config, routing, rawTask, capability, options, invoke } = input;
  const startedAt = Date.now();
  const effectiveTimeoutMs = options?.timeoutMs ?? config.defaultTimeoutMs;
  assertTimerMs('timeoutMs', effectiveTimeoutMs);

  let resolved: ResolvedAiTaskRoute;
  let provider: AiProvider;
  try {
    const target = resolveRouteTarget(
      routing,
      config.registry,
      rawTask,
      capability,
      options?.route,
    );
    resolved = target.resolved;
    provider = target.provider;
  } catch (error) {
    const taskId = AiTaskIdSchema.safeParse(rawTask).success
      ? rawTask.trim()
      : 'invalid-task';
    const errCode = errorCodeOf(error);
    await emitCallRecord(
      config.onCall,
      {
        task: taskId,
        capability,
        ...(isAiGatewayError(error) &&
          error.provider !== undefined && { provider: error.provider }),
        ...(isAiGatewayError(error) &&
          error.model !== undefined && { model: error.model }),
        routeSource: 'unresolved',
        status: 'refused',
        durationMs: Math.max(0, Date.now() - startedAt),
        cost: { status: 'unpriced', reason: 'call_refused' },
        ...(errCode !== undefined && { errorCode: errCode }),
        errorMessage: errorMessageOf(error),
      },
      true,
    );
    throw error;
  }

  const runWithSignal = (signal?: AbortSignal): Promise<R> =>
    invoke({
      provider,
      resolved,
      ...(signal !== undefined && { signal }),
      ...(effectiveTimeoutMs !== undefined && { timeoutMs: effectiveTimeoutMs }),
    });

  try {
    let result: R;
    if (effectiveTimeoutMs !== undefined) {
      result = await withSignalDeadline(
        effectiveTimeoutMs,
        options?.signal,
        () =>
          abortError(
            `AI task "${resolved.task}" (${resolved.provider}/${resolved.model}) timed out after ${effectiveTimeoutMs} ms`,
            'TimeoutError',
          ),
        (signal) => runWithSignal(signal),
      );
    } else {
      options?.signal?.throwIfAborted();
      result = await runWithSignal(options?.signal);
    }

    const durationMs = result.durationMs ?? Math.max(0, Date.now() - startedAt);
    const enriched: R =
      result.durationMs === undefined ? { ...result, durationMs } : result;
    await emitCallRecord(
      config.onCall,
      {
        task: resolved.task,
        capability,
        provider: enriched.provider,
        model: enriched.model,
        ...(enriched.resolvedModel !== undefined && {
          resolvedModel: enriched.resolvedModel,
        }),
        routeSource: resolved.source,
        status: 'succeeded',
        durationMs,
        cost: enriched.cost,
        ...(enriched.usage !== undefined && { usage: enriched.usage }),
        ...(enriched.generationId !== undefined && {
          generationId: enriched.generationId,
        }),
        ...(enriched.requestId !== undefined && { requestId: enriched.requestId }),
      },
      false,
    );
    return enriched;
  } catch (error) {
    const status = isAbortLikeError(error, options?.signal)
      ? 'aborted'
      : isAiGatewayError(error) &&
          (error.code === 'INVALID_MODEL_PARAMS' || error.code === 'INVALID_REQUEST')
        ? 'refused'
        : 'failed';
    const errCode = errorCodeOf(error);
    await emitCallRecord(
      config.onCall,
      {
        task: resolved.task,
        capability,
        provider: resolved.provider,
        model: resolved.model,
        routeSource: resolved.source,
        status,
        durationMs: Math.max(0, Date.now() - startedAt),
        cost: {
          status: 'unpriced',
          reason:
            status === 'aborted'
              ? 'call_aborted'
              : status === 'refused'
                ? 'call_refused'
                : 'call_failed',
        },
        ...(errCode !== undefined && { errorCode: errCode }),
        errorMessage: errorMessageOf(error),
      },
      true,
    );
    throw error;
  }
}

/** Create an {@link AiTaskRouter} over a {@link ProviderRegistry}. */
export function createAiTaskRouter(config: AiTaskRouterConfig): AiTaskRouter {
  assertTimerMs('defaultTimeoutMs', config.defaultTimeoutMs);
  let routing = parseRoutingConfig(config.routing ?? {});

  const synthesize: AiTaskRouter['synthesize'] = (task, input, options) =>
    executeRoutedCall({
      config,
      routing,
      rawTask: task,
      capability: 'tts',
      options,
      invoke: async ({ provider, resolved, signal, timeoutMs }) => {
        const tts = provider.capabilities.tts;
        if (tts === undefined) {
          throw new AiGatewayError(
            `AI provider "${provider.id}" does not support capability "tts"`,
            {
              code: 'CAPABILITY_NOT_SUPPORTED',
              task: resolved.task,
              capability: 'tts',
              provider: provider.id,
              model: resolved.model,
            },
          );
        }
        const routeParams = parseParamsForCapability(AiTtsParamsSchema, resolved.params, {
          task: resolved.task,
          capability: 'tts',
          provider: resolved.provider,
          model: resolved.model,
        });
        const merged = mergeTtsParams(routeParams, input);
        const { input: speechInput, ...paramBag } = merged;
        await validateAgainstModelMetadata(config, provider, resolved, paramBag, {
          ...(signal !== undefined && { signal }),
          ...(timeoutMs !== undefined && { timeoutMs }),
        });
        return tts.synthesize({
          ...merged,
          input: speechInput,
          model: resolved.model,
          ...(signal !== undefined && { signal }),
          ...(timeoutMs !== undefined && { timeoutMs }),
        });
      },
    });

  const transcribe: AiTaskRouter['transcribe'] = (task, input, options) =>
    executeRoutedCall({
      config,
      routing,
      rawTask: task,
      capability: 'stt',
      options,
      invoke: async ({ provider, resolved, signal, timeoutMs }) => {
        const stt = provider.capabilities.stt;
        if (stt === undefined) {
          throw new AiGatewayError(
            `AI provider "${provider.id}" does not support capability "stt"`,
            {
              code: 'CAPABILITY_NOT_SUPPORTED',
              task: resolved.task,
              capability: 'stt',
              provider: provider.id,
              model: resolved.model,
            },
          );
        }
        const routeParams = parseParamsForCapability(AiSttParamsSchema, resolved.params, {
          task: resolved.task,
          capability: 'stt',
          provider: resolved.provider,
          model: resolved.model,
        });
        const merged = mergeSttParams(routeParams, input);
        const { audio: _audio, ...paramBag } = merged;
        await validateAgainstModelMetadata(config, provider, resolved, paramBag, {
          ...(signal !== undefined && { signal }),
          ...(timeoutMs !== undefined && { timeoutMs }),
        });
        return stt.transcribe({
          ...merged,
          model: resolved.model,
          ...(signal !== undefined && { signal }),
          ...(timeoutMs !== undefined && { timeoutMs }),
        });
      },
    });

  const generateText: AiTaskRouter['generateText'] = (task, input, options) =>
    executeRoutedCall({
      config,
      routing,
      rawTask: task,
      capability: 'text',
      options,
      invoke: async ({ provider, resolved, signal, timeoutMs }) => {
        const textGen = provider.capabilities.text;
        if (textGen === undefined) {
          throw new AiGatewayError(
            `AI provider "${provider.id}" does not support capability "text"`,
            {
              code: 'CAPABILITY_NOT_SUPPORTED',
              task: resolved.task,
              capability: 'text',
              provider: provider.id,
              model: resolved.model,
            },
          );
        }
        const hasPrompt = typeof input.prompt === 'string' && input.prompt.length > 0;
        const hasMessages = input.messages !== undefined && input.messages.length > 0;
        if (!hasPrompt && !hasMessages) {
          throw new AiGatewayError(
            `AI text task "${resolved.task}" requires either a non-empty prompt or non-empty messages`,
            {
              code: 'INVALID_REQUEST',
              task: resolved.task,
              capability: 'text',
              provider: resolved.provider,
              model: resolved.model,
            },
          );
        }
        const routeParams = parseParamsForCapability(
          AiTextParamsSchema,
          resolved.params,
          {
            task: resolved.task,
            capability: 'text',
            provider: resolved.provider,
            model: resolved.model,
          },
        );
        const merged = mergeTextParams(routeParams, input);
        const { prompt: _p, messages: _m, system: _s, ...paramBag } = merged;
        await validateAgainstModelMetadata(config, provider, resolved, paramBag, {
          ...(signal !== undefined && { signal }),
          ...(timeoutMs !== undefined && { timeoutMs }),
        });
        return textGen.generate({
          ...merged,
          model: resolved.model,
          ...(signal !== undefined && { signal }),
          ...(timeoutMs !== undefined && { timeoutMs }),
        });
      },
    });

  return {
    getRouting() {
      return routing;
    },
    updateRouting(next) {
      routing = parseRoutingConfig(next);
    },
    resolveRoute(task, capability, override) {
      return resolveRouteTarget(routing, config.registry, task, capability, override)
        .resolved;
    },
    synthesize,
    transcribe,
    generateText,
    forTtsTask(task) {
      const parsed = parseTaskId(task);
      return {
        task: parsed,
        synthesize: (input, options) => synthesize(parsed, input, options),
      };
    },
    forSttTask(task) {
      const parsed = parseTaskId(task);
      return {
        task: parsed,
        transcribe: (input, options) => transcribe(parsed, input, options),
      };
    },
    forTextTask(task) {
      const parsed = parseTaskId(task);
      return {
        task: parsed,
        generate: (input, options) => generateText(parsed, input, options),
      };
    },
  };
}
