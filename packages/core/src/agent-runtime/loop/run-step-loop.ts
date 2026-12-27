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
  AgentModelFinishReason,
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
import { createToolSwitchOffTracker } from './run-tool-switch-off';

type CallResult =
  | {
      readonly kind: 'finished';
      readonly consumed: ConsumedStepStream;
      readonly stepStartedAt: number;
      readonly responseFinishedAt: number;
      readonly callId: string;
      readonly request: AgentModelRequest;
      /** The driver chosen for the call, before the port wrapped it, and its name in the records. */
      readonly chosenDriver: AgentModelDriver;
      readonly model: StepModel;
    }
  | { readonly kind: 'ended' };

/** Record one discarded attempt, accumulate its usage, and notify listeners. */
async function recordDiscardedAttempt<CONTEXT, TOOLS extends AgentToolSet>(
  port: StepLoopPort<CONTEXT, TOOLS>,
  state: StepLoopState,
  discarded: DiscardedStepCall[],
  call: DiscardedStepCall,
): Promise<void> {
  discarded.push(call);
  if (call.usage !== undefined) {
    state.discardedUsage = addUsage(state.discardedUsage, call.usage);
  }
  await port.discardCall(call);
  await port.onAttemptDiscarded?.({
    attempt: call.attempt,
    ...(call.model !== undefined && { model: call.model }),
    reason: call.failure.reason,
    error: call.error,
    ...(call.usage !== undefined && { usage: call.usage }),
  });
  await port.announceDiscard(call);
}

/** The model of a step, then the spares that have not failed yet. */
function stepCandidates<CONTEXT, TOOLS extends AgentToolSet>(
  port: StepLoopPort<CONTEXT, TOOLS>,
  state: StepLoopState,
  baseDriver: AgentModelDriver,
): readonly AgentModelDriver[] {
  const spares = port.fallbackDrivers ?? [];
  const next = state.committedDriver ? spares.indexOf(state.committedDriver) + 1 : 0;
  return [baseDriver, ...spares.slice(next).filter((spare) => spare !== baseDriver)];
}

/** Whether the client tools of a finished call run: then its text is not the answer yet. */
function goesOnWithTools(
  consumed: ConsumedStepStream,
  finishReason: AgentModelFinishReason,
): boolean {
  return (
    consumed.rawToolCalls.length > 0 &&
    !isStepUnsafeForClientTools(finishReason, consumed.sawErrorPart)
  );
}

/** The model call of one step, repeated under retry and handed to a spare driver when it may be. */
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
  },
): Promise<CallResult> {
  const candidates = stepCandidates(port, state, step.baseDriver);
  const discarded: DiscardedStepCall[] = [];
  let attempt = 0;

  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
    const candidateDriver = candidates[candidateIndex];
    if (!candidateDriver) continue;
    const stepModel = port.stepModel(candidateDriver);
    const canTakeOver = (): boolean =>
      candidateIndex + 1 < candidates.length &&
      !port.signal.aborted &&
      port.canTakeOver?.(step.stepNumber) === true &&
      !port.callInvokedTool();
    const windowStart = performance.now();

    for (let candidateAttempt = 1; ; candidateAttempt += 1) {
      port.signal.throwIfAborted();
      attempt += 1;
      const callId = port.newCallId();
      const driver = await port.openCall({
        stepNumber: step.stepNumber,
        attempt,
        callId,
        stepModel,
        driver: candidateDriver,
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
          attempt: candidateAttempt,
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
          stepModel,
          retryOnFailure: decide,
        });
        if (outcome.kind === 'ended') return outcome;
        if (outcome.kind === 'finished') {
          const { finishPart } = outcome.consumed;
          if (finishPart) {
            const refusal =
              canTakeOver() && !goesOnWithTools(outcome.consumed, finishPart.finishReason)
                ? port.refuseAnswer?.({
                    consumed: outcome.consumed,
                    finishPart,
                    steps: state.steps,
                  })
                : undefined;
            if (refusal !== undefined) {
              await recordDiscardedAttempt(port, state, discarded, {
                attempt,
                model: stepModel,
                error: refusal,
                failure: { reason: 'unknown', retryable: false, evidence: 'none' },
                usage: statedUsage(finishPart.usage),
              });
              break;
            }
            return {
              ...outcome,
              callId,
              request,
              chosenDriver: candidateDriver,
              model: stepModel,
            };
          }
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
          if (canTakeOver() && port.canFallbackOnError?.(error) !== false) {
            await recordDiscardedAttempt(port, state, discarded, {
              attempt,
              model: stepModel,
              error,
              failure,
              ...(usage !== undefined && { usage }),
            });
            break;
          }
          const spent =
            state.discardedUsage !== undefined
              ? addUsage(state.stepUsage, state.discardedUsage)
              : state.stepUsage;
          throw port.refuseRetry({
            error,
            attempts: [
              ...discarded,
              {
                attempt,
                model: stepModel,
                error,
                failure,
                ...(usage !== undefined && { usage }),
              },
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
        model: stepModel,
        error: decided.error,
        failure: decided.failure,
        ...(usage !== undefined && { usage }),
      };
      await recordDiscardedAttempt(port, state, discarded, call);
      if (decided.delayMs > 0) await sleep(decided.delayMs, port.signal);
      // Stopped during the pause: the next call never starts, so nothing announces it.
      if (port.signal.aborted) return { kind: 'ended' };
      await port.announceRetry(call);
    }
  }
  return { kind: 'ended' };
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
    driver: state.committedDriver ?? port.baseDriver,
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
  const baseDriver = prepared?.driver ?? state.committedDriver ?? port.baseDriver;

  const call = await callStepModel(port, state, {
    stepNumber,
    prepared,
    instructions,
    specs,
    deferredSpecs,
    baseDriver,
  });
  if (call.kind === 'ended') return 'ended';
  if (port.fallbackDrivers?.includes(call.chosenDriver)) {
    state.committedDriver = call.chosenDriver;
  }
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
          ...(state.toolSwitchOff !== undefined && {
            switchOffTracker: state.toolSwitchOff,
          }),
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
    model: call.model,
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
  if (port.switchOffTool !== undefined && state.toolSwitchOff === undefined) {
    state.toolSwitchOff = createToolSwitchOffTracker(port.switchOffTool);
  }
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
