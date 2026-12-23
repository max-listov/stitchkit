/**
 * The one loop of model steps. `completeText` / `streamComplete` / `completeObject` and
 * `createAgentRuntime` run the same sequence — prepare, call the model, execute client tools,
 * record the step, decide whether to go on — and differ only in their {@link StepLoopPort}:
 * where messages come from, how a call is admitted and its stream recorded, what a retry
 * leaves behind and how a step is published.
 *
 * A retry repeats the model call of one step, in both: earlier steps and their tools stand,
 * and a call whose stream already carried a provider-executed tool call or a tool result is
 * not repeated — that tool has acted. A client tool call in a failed stream has not run yet.
 */
import type { AgentInstructions, AgentModelMessage } from '../../agent-parts/model';
import { sleep } from '../../internal/timers';
import type { AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentModelDriver,
  AgentModelFunctionToolSpec,
  AgentModelRequest,
  AgentModelToolSpec,
} from '../providers/models-driver';
import type { AgentPrepareStepResult } from '../providers/models-driver-step';
import {
  type AgentProviderFailure,
  classifyProviderFailure,
} from '../providers/provider-failure';
import { addUsage } from '../runtime-internals';
import type { AgentUsage } from '../schemas';
import { statedUsage } from '../schemas-usage-state';
import { hasProviderOrigin } from './provider-origin';
import type { ConsumedStepStream } from './provider-stream-segments';
import {
  assembleStepResult,
  buildActiveToolSpecs,
  buildStepTimings,
  isStepUnsafeForClientTools,
} from './run-step-helpers';
import type {
  DiscardedStepCall,
  StepLoopEnd,
  StepLoopPort,
  StepLoopState,
  StepModel,
} from './run-step-port';
import { executeStepToolCalls } from './run-tool-executor';
import { emptyStepToolExecutionResult } from './run-tool-slots';

type CallResult =
  | {
      readonly kind: 'finished';
      readonly consumed: ConsumedStepStream;
      readonly stepStartedAt: number;
      readonly responseFinishedAt: number;
      readonly callId: string;
      readonly request: AgentModelRequest;
      readonly driver: AgentModelDriver;
    }
  | { readonly kind: 'ended' };

/** The model call of one step, repeated under the retry policy. */
async function callStepModel<CONTEXT, TOOLS extends AgentToolSet>(
  port: StepLoopPort<CONTEXT, TOOLS>,
  state: StepLoopState,
  step: {
    readonly stepNumber: number;
    readonly prepared: AgentPrepareStepResult<TOOLS> | undefined;
    readonly instructions: AgentInstructions;
    readonly specs: readonly AgentModelToolSpec[];
    readonly deferredSpecs: readonly AgentModelFunctionToolSpec[];
    readonly baseDriver: AgentModelDriver;
    readonly stepModel: StepModel;
  },
): Promise<CallResult> {
  const windowStart = performance.now();
  const discarded: DiscardedStepCall[] = [];
  for (let attempt = 1; ; attempt += 1) {
    port.signal.throwIfAborted();
    const callId = port.newCallId();
    const driver = await port.openCall({
      stepNumber: step.stepNumber,
      attempt,
      callId,
      stepModel: step.stepModel,
      driver: step.baseDriver,
      instructions: step.instructions,
      messages: state.currentMessages,
    });
    const request = port.buildRequest({
      prepared: step.prepared,
      instructions: step.instructions,
      messages: state.currentMessages,
      specs: step.specs,
      deferredSpecs: step.deferredSpecs,
      callId,
      stepNumber: step.stepNumber,
    });
    let decided:
      | { error: unknown; failure: AgentProviderFailure; delayMs: number }
      | undefined;
    let refused = false;
    const decide = async (error: unknown): Promise<boolean> => {
      if (decided !== undefined) return true;
      if (refused || port.signal.aborted || !port.retry || port.callInvokedTool())
        return false;
      const failure = classifyProviderFailure(error);
      const decision = await port.decideRetry({
        error,
        attempt,
        failure,
        elapsedMs: Math.max(0, performance.now() - windowStart),
      });
      if (!decision.retry) {
        refused = true;
        return false;
      }
      decided = { error, failure, delayMs: decision.delayMs };
      return true;
    };
    let usage: AgentUsage | undefined;
    let failedError: unknown;
    try {
      const outcome = await port.streamCall({
        stepNumber: step.stepNumber,
        attempt,
        callId,
        driver,
        request,
        stepModel: step.stepModel,
        retryOnFailure: decide,
      });
      if (outcome.kind === 'ended') return outcome;
      if (outcome.kind === 'finished') {
        if (outcome.consumed.finishPart) return { ...outcome, callId, request, driver };
        if ((await port.missingFinish(outcome.consumed, driver)) === 'ended') {
          return { kind: 'ended' };
        }
      } else {
        usage = outcome.usage;
        if (outcome.kind === 'failed') failedError = outcome.error;
      }
    } catch (error) {
      if (port.signal.aborted || !hasProviderOrigin(error)) throw error;
      failedError = error;
    }
    if (decided === undefined) {
      const error = failedError;
      if (!(await decide(error))) {
        const failure = classifyProviderFailure(error);
        const spent =
          state.discardedUsage !== undefined
            ? addUsage(state.stepUsage, state.discardedUsage)
            : state.stepUsage;
        throw port.refuseRetry({
          error,
          attempts: [
            ...discarded,
            { attempt, error, failure, ...(usage !== undefined && { usage }) },
          ],
          usage: usage !== undefined ? addUsage(spent, usage) : spent,
        });
      }
    }
    if (decided === undefined) throw failedError;
    // Stopped while the failed call drained: the run ends; nothing is retried or discarded.
    if (port.signal.aborted) return { kind: 'ended' };
    const call: DiscardedStepCall = {
      attempt,
      error: decided.error,
      failure: decided.failure,
      ...(usage !== undefined && { usage }),
    };
    discarded.push(call);
    if (usage !== undefined) state.discardedUsage = addUsage(state.discardedUsage, usage);
    await port.discardCall(call);
    await port.onAttemptDiscarded?.({
      attempt,
      reason: call.failure.reason,
      ...(usage !== undefined && { usage }),
    });
    await port.announceDiscard(call);
    if (decided.delayMs > 0) await sleep(decided.delayMs, port.signal);
    // Stopped during the pause: the next call never starts, so nothing announces it.
    if (port.signal.aborted) return { kind: 'ended' };
    await port.announceRetry(call);
  }
}

/** One step: prepare, call, execute client tools, record. */
async function runOneStep<CONTEXT, TOOLS extends AgentToolSet>(
  port: StepLoopPort<CONTEXT, TOOLS>,
  state: StepLoopState,
  stepNumber: number,
): Promise<'continue' | 'last' | 'ended'> {
  port.signal.throwIfAborted();
  await port.startStep();
  const defaultInstructions = state.continuationInstructions ?? state.carriedInstructions;
  state.continuationInstructions = undefined;
  const declaredTools = port.tools ? Object.keys(port.tools) : [];
  const prepared = await port.prepareStep({
    stepNumber,
    steps: state.steps,
    messages: state.currentMessages,
    responseMessages: state.responseMessages,
    initialMessages: port.initialMessages,
    initialInstructions: port.initialInstructions,
    instructions: defaultInstructions,
    driver: port.baseDriver,
    activeTools: declaredTools,
  });
  const injected = await port.takeInjectedMessages();
  state.currentMessages = [...(prepared?.messages ?? state.currentMessages), ...injected];
  if (prepared?.instructions !== undefined)
    state.carriedInstructions = prepared.instructions;
  const instructions = prepared?.instructions ?? defaultInstructions;
  const { activeNames, specs } = port.tools
    ? buildActiveToolSpecs(port.tools, prepared?.activeTools)
    : { activeNames: [], specs: [] };
  const deferredSpecs =
    port.tools && prepared?.deferredTools !== undefined
      ? buildActiveToolSpecs(port.tools, prepared.deferredTools).specs
      : [];
  const baseDriver = prepared?.driver ?? port.baseDriver;
  const stepModel = port.stepModel(baseDriver);

  const call = await callStepModel(port, state, {
    stepNumber,
    prepared,
    instructions,
    specs,
    deferredSpecs,
    baseDriver,
    stepModel,
  });
  if (call.kind === 'ended') return 'ended';
  const { consumed, stepStartedAt, responseFinishedAt } = call;
  const finishPart = consumed.finishPart;
  if (!finishPart) return 'ended';

  const unsafeForClientTools = isStepUnsafeForClientTools(
    finishPart.finishReason,
    consumed.sawErrorPart,
  );
  const runTools = !unsafeForClientTools && port.tools !== undefined;
  const toolStartedAt = performance.now();
  const toolExecution =
    runTools && port.tools
      ? await executeStepToolCalls({
          stepNumber,
          rawCalls: consumed.rawToolCalls,
          tools: port.tools,
          activeTools: activeNames,
          repairToolCall: port.repairToolCall,
          instructions: call.request.instructions,
          messages: state.currentMessages,
          signal: port.signal,
          mode: port.toolMode,
        })
      : emptyStepToolExecutionResult();
  const stepFinishedAt = performance.now();
  const timings = buildStepTimings({
    stepStartedAt,
    responseFinishedAt,
    stepFinishedAt,
    firstOutputAt: consumed.firstOutputAt,
    toolExecutionMs: runTools ? Math.max(0, stepFinishedAt - toolStartedAt) : 0,
    outputChunkTimestamps: consumed.outputChunkTimestamps,
  });

  const stepTextOverrides = await port.stepTextOverrides({
    finishPart,
    consumed,
    toolExecution,
  });
  const stepUsage = statedUsage(finishPart.usage);
  const { resolvedResponseId, stepResponseMessages, stepResult } = assembleStepResult({
    stepNumber,
    callId: call.callId,
    model: stepModel,
    consumed,
    finishPart,
    toolExecution,
    timings,
    stepUsage,
    ...(stepTextOverrides !== undefined && { stepTextOverrides }),
  });
  state.currentMessages = [...state.currentMessages, ...stepResponseMessages];
  state.responseMessages.push(...stepResponseMessages);
  state.stepUsage = addUsage(state.stepUsage, stepUsage);
  state.lastFinishReason = finishPart.finishReason;
  state.steps.push(stepResult);
  await port.finishStep({
    stepNumber,
    stepResult,
    resolvedResponseId,
    consumed,
    finishPart,
    timings,
    stepUsage,
  });

  const canContinue =
    !unsafeForClientTools &&
    toolExecution.clientToolCallCount > 0 &&
    toolExecution.settledClientToolCount === toolExecution.clientToolCallCount;
  if (!canContinue) return 'last';
  if (await port.shouldStop(state.steps)) return 'last';
  return 'continue';
}

/** Run model steps until one is the last and nothing continues it. */
export async function runModelStepLoop<CONTEXT, TOOLS extends AgentToolSet>(
  port: StepLoopPort<CONTEXT, TOOLS>,
  state: StepLoopState,
): Promise<StepLoopEnd> {
  for (let stepNumber = 0; ; stepNumber += 1) {
    const outcome = await runOneStep(port, state, stepNumber);
    if (outcome === 'ended') return 'ended';
    if (outcome === 'continue') continue;
    const next = await port.afterLastStep(state);
    if (next.action === 'stop') return 'completed';
    state.currentMessages = [...state.currentMessages, next.message];
    state.responseMessages.push(next.message);
    state.continuationInstructions = next.instructions;
  }
}

/** The starting state of a loop over `messages` with `instructions`. */
export function initialStepLoopState(
  messages: readonly AgentModelMessage[],
  instructions: AgentInstructions,
): StepLoopState {
  return {
    currentMessages: [...messages],
    responseMessages: [],
    steps: [],
    stepUsage: undefined,
    discardedUsage: undefined,
    lastFinishReason: 'stop',
    carriedInstructions: instructions,
    continuationInstructions: undefined,
  };
}
