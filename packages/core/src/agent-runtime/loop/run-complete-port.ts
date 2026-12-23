/**
 * The standalone side of the one step loop: `completeText`, `streamComplete` and
 * `completeObject` over a bare `AgentModelDriver`, with no store. A call carries its own idle
 * deadline; a discarded call is announced as an `attempt-reset` part; a refused retry after a
 * retry ends in `AgentRetryExhaustedError`.
 */
import {
  type AgentInstructions,
  type AgentModelMessage,
  normalizeAgentInstructions,
} from '../../agent-parts/model';
import { linkAbortSignals } from '../../internal/abort-race';
import type { AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentModelDriver,
  AgentModelFunctionToolSpec,
  AgentModelRequest,
  AgentModelStream,
  AgentModelToolSpec,
} from '../providers/models-driver';
import type { AgentPrepareStepResult } from '../providers/models-driver-step';
import {
  AgentProviderError,
  AgentProviderStreamCutError,
  classifyProviderFailure,
} from '../providers/provider-failure';
import { createIdleDeadline } from '../runtime-internals';
import { statedUsage, unknownUsage } from '../schemas-usage-state';
import { consumeStandaloneDriverStream } from './invocation-stream';
import { hasProviderOrigin, markProviderOrigin } from './provider-origin';
import { providerToolActed } from './provider-stream-parts';
import { resolveAgentRetryDecision } from './retry-policy';
import {
  AgentRetryExhaustedError,
  type CompleteStreamPart,
  type CompleteTextInput,
} from './run-complete-types';
import { mergeStepCallSettings } from './run-step-helpers';
import type { StepCallOutcome, StepLoopPort } from './run-step-port';

export type EmitCompletePart = (
  part: CompleteStreamPart,
  waitSignal?: AbortSignal,
) => void | Promise<void>;

function buildCompleteStepRequest<TOOLS extends AgentToolSet>(params: {
  readonly input: CompleteTextInput<TOOLS>;
  readonly prepared: AgentPrepareStepResult<TOOLS> | undefined;
  readonly instructions: AgentInstructions;
  readonly messages: readonly AgentModelMessage[];
  readonly specs: readonly AgentModelToolSpec[];
  readonly deferredSpecs: readonly AgentModelFunctionToolSpec[];
  readonly conversationId: string;
  readonly callId: string;
  readonly stepNumber: number;
}): AgentModelRequest {
  const { input, prepared } = params;
  const toolChoice = prepared?.toolChoice ?? input.toolChoice;
  const responseFormat = prepared?.responseFormat ?? input.responseFormat;
  const cacheControl = prepared?.cacheControl ?? input.cacheControl;
  const providerOptions = prepared?.providerOptions ?? input.providerOptions;
  const headers = prepared?.headers ?? input.headers;
  return {
    instructions: normalizeAgentInstructions(params.instructions),
    messages: params.messages,
    tools: params.specs,
    ...(params.deferredSpecs.length > 0 && { deferredTools: params.deferredSpecs }),
    ...(toolChoice !== undefined && { toolChoice }),
    ...(responseFormat !== undefined && { responseFormat }),
    ...(cacheControl !== undefined && { cacheControl }),
    settings: mergeStepCallSettings(input.settings, prepared),
    ...(providerOptions !== undefined && { providerOptions }),
    ...(headers !== undefined && { headers }),
    correlation: {
      conversationId: params.conversationId,
      ...(input.correlation?.runId !== undefined && { runId: input.correlation.runId }),
      ...(input.correlation?.invocationId !== undefined && {
        invocationId: input.correlation.invocationId,
      }),
      attemptId: input.correlation?.attemptId ?? params.callId,
      step: params.stepNumber,
    },
  };
}

function idleTimeoutError(
  driver: AgentModelDriver,
  idleTimeoutMs: number | undefined,
  cause?: unknown,
) {
  return markProviderOrigin(
    new AgentProviderError(`Provider stream idle timeout after ${idleTimeoutMs}ms`, {
      provider: driver.provider,
      failureReason: 'timeout',
      ...(cause !== undefined && { cause }),
    }),
  );
}

/**
 * The idle deadline fired while the caller held a part (a full `parts` buffer nobody reads, a
 * slow `onPart`): the provider was not being read, so this is not its failure. It still ends the
 * call — a consumer that never reads must not hold the provider stream forever — but it carries
 * no provider origin, so the loop never pays for a retry of it.
 */
function consumerStallError(
  driver: AgentModelDriver,
  idleTimeoutMs: number | undefined,
  cause?: unknown,
) {
  return new AgentProviderError(
    `Completion consumer held a part for ${idleTimeoutMs}ms; the provider stream was not read`,
    {
      provider: driver.provider,
      failureReason: 'timeout',
      ...(cause !== undefined && { cause }),
    },
  );
}

/** One provider call under its own idle deadline. */
async function streamStandaloneCall(input: {
  readonly driver: AgentModelDriver;
  readonly request: AgentModelRequest;
  readonly signal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
  readonly idleTimeoutMs: number | undefined;
  readonly captureErrorUsage: boolean;
  readonly onPart: EmitCompletePart | undefined;
  readonly onToolPart: () => void;
}): Promise<StepCallOutcome> {
  const stepAbort = new AbortController();
  const idleDeadline = createIdleDeadline(input.signal, input.idleTimeoutMs);
  const link = linkAbortSignals(idleDeadline.signal, stepAbort.signal);
  const stepStartedAt = performance.now();
  let holding = false;
  let firedWhileHolding = false;
  const onIdle = (): void => {
    firedWhileHolding = holding;
  };
  idleDeadline.signal.addEventListener('abort', onIdle, { once: true });
  const deadlineError = (cause?: unknown) =>
    firedWhileHolding
      ? consumerStallError(input.driver, input.idleTimeoutMs, cause)
      : idleTimeoutError(input.driver, input.idleTimeoutMs, cause);
  try {
    idleDeadline.start();
    let modelStream: AgentModelStream;
    try {
      modelStream = await input.driver.stream(input.request, link.signal);
    } catch (error) {
      throw !input.callerSignal?.aborted ? markProviderOrigin(error) : error;
    }
    const onPart = input.onPart;
    const consumed = await consumeStandaloneDriverStream({
      modelStream,
      abortAttempt: () =>
        stepAbort.abort(new Error('Completion released provider stream')),
      onChunk: () => idleDeadline.touch(),
      onProviderPart: (part) => {
        if (providerToolActed(part)) input.onToolPart();
      },
      ...(onPart !== undefined && {
        onPart: async (part: CompleteStreamPart) => {
          holding = true;
          try {
            await onPart(part, link.signal);
          } finally {
            holding = false;
          }
        },
      }),
      captureErrorUsage: input.captureErrorUsage,
      // Not `link`: releasing the stream on a failed read aborts the call's own controller.
      signal: idleDeadline.signal,
    });
    const responseFinishedAt = performance.now();
    if (idleDeadline.signal.aborted && !input.callerSignal?.aborted)
      throw deadlineError();
    if (consumed.errorPart !== undefined) {
      return {
        kind: 'failed',
        error: markProviderOrigin(consumed.errorPart),
        ...(consumed.finishPart && { usage: statedUsage(consumed.finishPart.usage) }),
      };
    }
    return { kind: 'finished', consumed, stepStartedAt, responseFinishedAt };
  } catch (error) {
    if (
      idleDeadline.signal.aborted &&
      !input.callerSignal?.aborted &&
      (hasProviderOrigin(error) || error === idleDeadline.signal.reason)
    ) {
      throw deadlineError(error);
    }
    throw error;
  } finally {
    idleDeadline.signal.removeEventListener('abort', onIdle);
    idleDeadline.dispose();
    link.release();
    idleDeadline.release();
  }
}

/** The standalone port, and the stop rule that ended its loop when one did. */
export function createStandaloneStepPort<TOOLS extends AgentToolSet>(params: {
  readonly input: CompleteTextInput<TOOLS>;
  readonly initialMessages: readonly AgentModelMessage[];
  readonly maxSteps: number;
  readonly idleTimeoutMs: number | undefined;
  readonly emitPart: EmitCompletePart | undefined;
  readonly callerSignal: AbortSignal | undefined;
}): {
  readonly port: StepLoopPort<undefined, TOOLS>;
  stoppedByPolicy(): string | undefined;
} {
  const { input, emitPart, callerSignal } = params;
  const signal = callerSignal ?? new AbortController().signal;
  const conversationId = input.correlation?.conversationId ?? crypto.randomUUID();
  let stoppedByPolicy: string | undefined;
  let callInvokedTool = false;
  const port: StepLoopPort<undefined, TOOLS> = {
    tools: input.tools,
    baseDriver: input.driver,
    initialMessages: params.initialMessages,
    initialInstructions: input.instructions ?? '',
    signal,
    repairToolCall: input.repairToolCall,
    retry: input.retry,
    ...(input.onAttemptDiscarded !== undefined && {
      onAttemptDiscarded: input.onAttemptDiscarded,
    }),
    toolMode: {
      kind: 'standalone',
      stepBarriers: input.stepBarriers,
      beforeStepToolCalls: input.beforeStepToolCalls,
      ...(emitPart !== undefined && { onPart: emitPart }),
    },
    startStep: async () => undefined,
    prepareStep: async (prepareInput) =>
      (await input.prepareStep?.(prepareInput)) ?? undefined,
    takeInjectedMessages: async () => [],
    stepModel: (driver) => ({ provider: driver.provider, modelId: driver.modelId }),
    newCallId: () => crypto.randomUUID(),
    openCall: async ({ driver }) => {
      callInvokedTool = false;
      return driver;
    },
    buildRequest: (request) =>
      buildCompleteStepRequest({ input, conversationId, ...request }),
    streamCall: (call) =>
      streamStandaloneCall({
        driver: call.driver,
        request: call.request,
        signal,
        callerSignal,
        idleTimeoutMs: params.idleTimeoutMs,
        captureErrorUsage: input.retry !== undefined,
        onPart: emitPart,
        onToolPart: () => {
          callInvokedTool = true;
        },
      }),
    callInvokedTool: () => callInvokedTool,
    missingFinish: async (_consumed, driver) => {
      callerSignal?.throwIfAborted();
      throw markProviderOrigin(
        new AgentProviderStreamCutError('Provider stream ended without a finish event', {
          provider: driver.provider,
        }),
      );
    },
    decideRetry: async ({ attempt, failure, elapsedMs }) =>
      input.retry
        ? resolveAgentRetryDecision({ attempt, failure, policy: input.retry, elapsedMs })
        : { retry: false, delayMs: 0 },
    discardCall: async () => undefined,
    announceDiscard: async ({ attempt, failure, usage }) => {
      await emitPart?.(
        {
          type: 'attempt-reset',
          attempt,
          reason: failure.reason,
          ...(usage !== undefined && { usage }),
        },
        callerSignal,
      );
    },
    announceRetry: async () => undefined,
    refuseRetry: ({ error, attempts, usage }) => {
      const failure = attempts.at(-1)?.failure ?? classifyProviderFailure(error);
      if (
        !input.retry ||
        (attempts.length === 1 && (!failure.retryable || callInvokedTool))
      ) {
        return error;
      }
      return new AgentRetryExhaustedError(
        `Completion failed after ${attempts.length} attempt(s) (${failure.reason})`,
        {
          attempts: attempts.map((attempt) => ({
            attempt: attempt.attempt,
            error: attempt.error,
            failure: attempt.failure,
            ...(attempt.usage !== undefined && { usage: attempt.usage }),
          })),
          lastError: error,
          usage: statedUsage(usage ?? unknownUsage()),
        },
      );
    },
    stepTextOverrides: async () => undefined,
    finishStep: async ({ stepResult }) => {
      await emitPart?.({ type: 'finish-step', step: stepResult }, callerSignal);
      await input.onStepFinish?.(stepResult);
    },
    shouldStop: async (steps) => {
      for (const policy of input.stopPolicies ?? []) {
        if (await policy.when({ steps })) {
          stoppedByPolicy = policy.name;
          return true;
        }
      }
      return steps.length >= params.maxSteps;
    },
    afterLastStep: async () => ({ action: 'stop' }),
  };
  return { port, stoppedByPolicy: () => stoppedByPolicy };
}
