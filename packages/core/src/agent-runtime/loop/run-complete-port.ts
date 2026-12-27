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
import { linkAbortSignals, raceAbort } from '../../internal/abort-race';
import { SpendGatewayError } from '../../spend/gateway';
import type { AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentModelDriver,
  AgentModelFunctionToolSpec,
  AgentModelRequest,
  AgentModelStream,
  AgentModelStreamPart,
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
import type { StructuredAnswer } from './run-structured-answer';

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

/** Parts held back before the answer starts; one more and the model counts as the one that answers. */
const MAX_PREAMBLE_BUFFER = 64;

function isSpendGatewayError(error: unknown): boolean {
  let depth = 0;
  for (let current: unknown = error; current instanceof Error && depth < 8; depth += 1) {
    if (current instanceof SpendGatewayError) return true;
    current = current.cause;
  }
  return false;
}

/** True when a provider stream part begins substantive output (disarming first-part failover). */
function isSubstantiveStreamPart(part: AgentModelStreamPart): boolean {
  switch (part.type) {
    case 'ping':
    case 'response-metadata':
    case 'text-start':
    case 'text-end':
    case 'reasoning-start':
    case 'reasoning-end':
    case 'raw':
    case 'error':
    case 'finish':
      return false;
    case 'text-delta':
    case 'reasoning-delta':
      return part.delta.length > 0;
    default:
      return true;
  }
}

function firstPartTimeoutError(
  driver: AgentModelDriver,
  firstPartTimeoutMs: number | undefined,
  cause?: unknown,
) {
  return markProviderOrigin(
    new AgentProviderError(
      `Provider stream produced no first part within ${firstPartTimeoutMs}ms`,
      {
        provider: driver.provider,
        failureReason: 'timeout',
        deadline: 'first-part',
        ...(cause !== undefined && { cause }),
      },
    ),
  );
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
      deadline: 'idle',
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

/** One provider call under its own idle deadline and optional first-part deadline. */
async function streamStandaloneCall(input: {
  readonly driver: AgentModelDriver;
  readonly request: AgentModelRequest;
  readonly signal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
  readonly idleTimeoutMs: number | undefined;
  readonly firstPartTimeoutMs: number | undefined;
  readonly bufferPreamble: boolean;
  readonly captureErrorUsage: boolean;
  readonly onPart: EmitCompletePart | undefined;
  readonly onToolPart: () => void;
  readonly onSubstantivePart: () => void;
}): Promise<StepCallOutcome> {
  const stepAbort = new AbortController();
  const idleDeadline = createIdleDeadline(input.signal, input.idleTimeoutMs);
  const firstPartAbort =
    input.firstPartTimeoutMs !== undefined ? new AbortController() : undefined;
  const streamLink = firstPartAbort
    ? linkAbortSignals(idleDeadline.signal, firstPartAbort.signal)
    : undefined;
  const streamSignal = streamLink?.signal ?? idleDeadline.signal;
  const link = linkAbortSignals(streamSignal, stepAbort.signal);
  const stepStartedAt = performance.now();
  let holding = false;
  let firedWhileHolding = false;
  let sawSubstantive = false;
  let firstPartTimer: ReturnType<typeof setTimeout> | undefined;
  const preambleBuffer: CompleteStreamPart[] = [];
  const onIdle = (): void => {
    firedWhileHolding = holding;
  };
  idleDeadline.signal.addEventListener('abort', onIdle, { once: true });
  const deadlineError = (cause?: unknown) =>
    firedWhileHolding
      ? consumerStallError(input.driver, input.idleTimeoutMs, cause)
      : idleTimeoutError(input.driver, input.idleTimeoutMs, cause);
  const disarmFirstPart = (): void => {
    if (firstPartTimer !== undefined) {
      clearTimeout(firstPartTimer);
      firstPartTimer = undefined;
    }
  };
  const emitNow = async (part: CompleteStreamPart): Promise<void> => {
    if (!input.onPart) return;
    holding = true;
    try {
      await input.onPart(part, link.signal);
    } finally {
      holding = false;
    }
  };
  /** The answer starts: this model keeps it, and the wait for a first part is over. */
  const startAnswer = (): void => {
    if (sawSubstantive) return;
    sawSubstantive = true;
    disarmFirstPart();
    input.onSubstantivePart();
  };
  const flushPreamble = async (): Promise<void> => {
    if (preambleBuffer.length === 0) return;
    const queued = preambleBuffer.splice(0);
    for (const buffered of queued) await emitNow(buffered);
  };
  try {
    idleDeadline.start();
    if (firstPartAbort && input.firstPartTimeoutMs !== undefined) {
      const timeoutMs = input.firstPartTimeoutMs;
      const arm = (): void => {
        firstPartTimer = setTimeout(() => {
          // The caller holds a ping: the provider is not being read, so it is not late yet.
          if (holding) arm();
          else firstPartAbort.abort(firstPartTimeoutError(input.driver, timeoutMs));
        }, timeoutMs);
      };
      arm();
    }
    let modelStream: AgentModelStream;
    try {
      modelStream = await raceAbort(
        input.driver.stream(input.request, link.signal),
        link.signal,
        (late) => {
          void late.parts[Symbol.asyncIterator]()
            .return?.()
            .catch(() => undefined);
        },
      );
    } catch (error) {
      if (firstPartAbort?.signal.aborted && !input.callerSignal?.aborted) {
        throw firstPartTimeoutError(input.driver, input.firstPartTimeoutMs, error);
      }
      throw !input.callerSignal?.aborted && !isSpendGatewayError(error)
        ? markProviderOrigin(error)
        : error;
    }
    const onPart = input.onPart;
    const consumed = await consumeStandaloneDriverStream({
      modelStream,
      abortAttempt: () =>
        stepAbort.abort(new Error('Completion released provider stream')),
      onChunk: () => idleDeadline.touch(),
      onProviderPart: (part) => {
        if (providerToolActed(part)) input.onToolPart();
        if (isSubstantiveStreamPart(part)) startAnswer();
      },
      ...(onPart !== undefined && {
        onPart: async (part: CompleteStreamPart) => {
          if (part.type === 'ping') return emitNow(part);
          if (input.bufferPreamble && !sawSubstantive) {
            // An empty delta says nothing, so nobody misses it.
            if (part.type === 'text-delta' || part.type === 'reasoning-delta') return;
            preambleBuffer.push(part);
            if (preambleBuffer.length <= MAX_PREAMBLE_BUFFER) return;
            startAnswer();
            return flushPreamble();
          }
          await flushPreamble();
          await emitNow(part);
        },
      }),
      captureErrorUsage: input.captureErrorUsage,
      signal: streamSignal,
    });
    const responseFinishedAt = performance.now();
    disarmFirstPart();
    if (firstPartAbort?.signal.aborted && !input.callerSignal?.aborted) {
      throw firstPartTimeoutError(input.driver, input.firstPartTimeoutMs);
    }
    if (idleDeadline.signal.aborted && !input.callerSignal?.aborted)
      throw deadlineError();
    if (consumed.errorPart !== undefined) {
      return {
        kind: 'failed',
        error: markProviderOrigin(consumed.errorPart),
        ...(consumed.finishPart && { usage: statedUsage(consumed.finishPart.usage) }),
      };
    }
    if (onPart !== undefined && consumed.finishPart !== undefined) {
      await flushPreamble();
    }
    return { kind: 'finished', consumed, stepStartedAt, responseFinishedAt };
  } catch (error) {
    if (firstPartAbort?.signal.aborted && !input.callerSignal?.aborted) {
      throw firstPartTimeoutError(input.driver, input.firstPartTimeoutMs, error);
    }
    if (
      idleDeadline.signal.aborted &&
      !input.callerSignal?.aborted &&
      (hasProviderOrigin(error) || error === idleDeadline.signal.reason)
    ) {
      throw deadlineError(error);
    }
    throw error;
  } finally {
    disarmFirstPart();
    idleDeadline.signal.removeEventListener('abort', onIdle);
    idleDeadline.dispose();
    link.release();
    streamLink?.release();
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
  readonly answer?: StructuredAnswer<unknown>;
}): {
  readonly port: StepLoopPort<undefined, TOOLS>;
  stoppedByPolicy(): string | undefined;
} {
  const { input, emitPart, callerSignal } = params;
  const signal = callerSignal ?? new AbortController().signal;
  const conversationId = input.correlation?.conversationId ?? crypto.randomUUID();
  const fallbackDrivers = input.fallback?.drivers;
  const hasFallbackDrivers = fallbackDrivers !== undefined && fallbackDrivers.length > 0;
  /** Nobody gets the parts of an answer: it can be dropped whole at any step. */
  const unseen = emitPart === undefined;
  let stoppedByPolicy: string | undefined;
  let callInvokedTool = false;
  let callStartedOutput = false;
  const port: StepLoopPort<undefined, TOOLS> = {
    tools: input.tools,
    baseDriver: input.driver,
    initialMessages: params.initialMessages,
    initialInstructions: input.instructions ?? '',
    signal,
    repairToolCall: input.repairToolCall,
    ...(input.switchOffTool !== undefined && { switchOffTool: input.switchOffTool }),
    retry: input.retry,
    ...(hasFallbackDrivers && { fallbackDrivers }),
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
      callStartedOutput = false;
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
        firstPartTimeoutMs:
          unseen || call.stepNumber === 0
            ? input.fallback?.firstPartTimeoutMs
            : undefined,
        bufferPreamble:
          call.stepNumber === 0 &&
          (hasFallbackDrivers || input.fallback?.firstPartTimeoutMs !== undefined),
        captureErrorUsage: input.retry !== undefined || hasFallbackDrivers,
        onPart: emitPart,
        onToolPart: () => {
          callInvokedTool = true;
        },
        onSubstantivePart: () => {
          callStartedOutput = true;
        },
      }),
    callInvokedTool: () => callInvokedTool,
    canTakeOver: (stepNumber) => unseen || (stepNumber === 0 && !callStartedOutput),
    refuseAnswer: ({ consumed, finishPart, steps }) => {
      const read = params.answer?.read({
        finishReason: finishPart.finishReason,
        text: consumed.stepText,
        usage: statedUsage(finishPart.usage),
        steps,
      });
      return read && 'refusal' in read ? read.refusal : undefined;
    },
    canFallbackOnError: (error) =>
      hasProviderOrigin(error) && !isSpendGatewayError(error),
    missingFinish: async (_consumed, driver) => {
      callerSignal?.throwIfAborted();
      throw markProviderOrigin(
        new AgentProviderStreamCutError('Provider stream ended without a finish event', {
          provider: driver.provider,
        }),
      );
    },
    decideRetry: async ({ error, attempt, failure, elapsedMs }) => {
      if (isSpendGatewayError(error)) return { retry: false, delayMs: 0 };
      return input.retry
        ? resolveAgentRetryDecision({ attempt, failure, policy: input.retry, elapsedMs })
        : { retry: false, delayMs: 0 };
    },
    discardCall: async () => undefined,
    announceDiscard: async ({ attempt, model, failure, usage }) => {
      await emitPart?.(
        {
          type: 'attempt-reset',
          attempt,
          ...(model !== undefined && { model }),
          reason: failure.reason,
          ...(usage !== undefined && { usage }),
        },
        callerSignal,
      );
    },
    announceRetry: async () => undefined,
    refuseRetry: ({ error, attempts, usage }) => {
      if (isSpendGatewayError(error)) return error;
      const failure = attempts.at(-1)?.failure ?? classifyProviderFailure(error);
      if (
        attempts.length === 1 &&
        (!input.retry || !failure.retryable || callInvokedTool)
      ) {
        return error;
      }
      return new AgentRetryExhaustedError(
        `Completion failed after ${attempts.length} attempt(s) (${failure.reason})`,
        {
          attempts: attempts.map((attempt) => ({
            attempt: attempt.attempt,
            ...(attempt.model !== undefined && { model: attempt.model }),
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
