/**
 * The runtime side of the one step loop: a durable run's model steps. A call is recorded in
 * the provider ledger and admitted as an operation before it is sent; its stream is recorded
 * part by part; a discarded call is cut from the draft, checkpointed and announced to
 * subscribers as `attempt-reset`; a step is published as a durable `finish-step`.
 */
import type { AgentModelMessage } from '../../agent-parts/model';
import type { AgentToolSet } from '../../tools/agent-tools';
import { AgentProviderStreamCutError } from '../providers/provider-failure';
import { unknownUsage } from '../schemas-usage-state';
import { markProviderOrigin } from './provider-origin';
import { recordAgentRetryDecision } from './retry-policy';
import { checkpoint, type RunExecution } from './run-execution-state';
import { failureThisRuntimeOwns } from './run-failure';
import type { AgentLoopEvent } from './run-loop-events';
import {
  announceRuntimeRetry,
  startRuntimeCall,
  streamRuntimeCall,
  withdrawRuntimeCall,
} from './run-model-call';
import { finishStepEvent, settleHeldStepText } from './run-model-step';
import { createRunProviderLedger, type RunProviderLedger } from './run-provider-ledger';
import { initialStepLoopState, runModelStepLoop } from './run-step-loop';
import type { StepLoopPort, StepLoopState } from './run-step-port';
import {
  buildStepRequest,
  evaluateStopPolicies,
  evaluateTerminalContinuation,
} from './run-step-prepare';
import {
  applyStreamPart,
  isOutputPart,
  STRUCTURAL_BOUNDARY_PARTS,
  type StreamPartScope,
  TOOL_STATUS_PARTS,
} from './run-stream-parts';
import { executeApprovalContinuations } from './run-tool-approval-flow';
import { hasUnsettledAssistantInteraction } from './run-tool-continuation';
import { executeInputContinuations } from './run-tool-input-flow';
import type { PreparedTurn } from './run-turn-preparation';

const DEFAULT_MAX_CONTINUATIONS = 3;

async function dispatchLoopEvent<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  scope: StreamPartScope,
  part: AgentLoopEvent,
): Promise<void> {
  const { checkpointEveryEvents } = execution.dependencies;
  const { state, operationLifecycle } = execution;
  state.eventsSinceCheckpoint += 1;
  const held =
    part.type === 'text-delta' &&
    execution.dependencies.config.loop?.stepBarriers?.stepText === 'after-tools';
  if (isOutputPart(part) && !held) {
    if (state.firstOutputAt === undefined) state.firstOutputAt = performance.now();
    await operationLifecycle.firstOutput();
  }
  await applyStreamPart(execution, scope, part);
  const preliminaryToolResult = part.type === 'tool-result' && part.preliminary === true;
  if (TOOL_STATUS_PARTS.includes(part.type) && !preliminaryToolResult) {
    state.eventsSinceCheckpoint = 0;
    return;
  }
  const structuralBoundary =
    STRUCTURAL_BOUNDARY_PARTS.includes(part.type) && !preliminaryToolResult;
  if (structuralBoundary || state.eventsSinceCheckpoint >= checkpointEveryEvents) {
    await checkpoint(execution);
    state.eventsSinceCheckpoint = 0;
    if (part.type === 'finish-step') operationLifecycle.checkpointStep(state.step - 1);
  }
}

/** Inputs queued for this run while it works, projected into the next step's messages. */
async function takeInjectedMessages<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  turn: PreparedTurn<CONTEXT, TOOLS>,
): Promise<AgentModelMessage[]> {
  const { state } = execution;
  const taken =
    execution.dependencies.injection?.take(execution.input.key, state.run) ?? [];
  const messages: AgentModelMessage[] = [];
  for (const entry of taken) {
    messages.push(...(await turn.projection.projectInputs([entry.input])));
    const ids = state.absorbed.get(entry.runId) ?? [];
    ids.push(entry.input.id);
    state.absorbed.set(entry.runId, ids);
  }
  return messages;
}

function createRuntimeStepPort<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  turn: PreparedTurn<CONTEXT, TOOLS>,
  ledger: RunProviderLedger,
  baseMessages: readonly AgentModelMessage[],
): {
  readonly port: StepLoopPort<CONTEXT, TOOLS>;
  readonly emit: (event: AgentLoopEvent) => Promise<void>;
} {
  const { config, generateId } = execution.dependencies;
  const { state, operationLifecycle, executionSignal } = execution;
  const scope: StreamPartScope = {
    selectedModel: turn.selectedModel,
    ledger,
    providerAttempt: 1,
  };
  const emit = (event: AgentLoopEvent) => dispatchLoopEvent(execution, scope, event);
  let call = startRuntimeCall(execution);
  const maxContinuations = config.loop?.maxContinuations ?? DEFAULT_MAX_CONTINUATIONS;
  let continuations = 0;
  const retry = config.loop?.retry;
  const onAttemptDiscarded = config.loop?.onAttemptDiscarded;
  const port: StepLoopPort<CONTEXT, TOOLS> = {
    tools: turn.tools,
    baseDriver: turn.selectedModel.driver,
    initialMessages: baseMessages,
    initialInstructions: turn.projection.withCarriedSystem(turn.prompt.instructions),
    signal: executionSignal,
    repairToolCall: config.loop?.repairToolCall,
    ...(config.loop?.switchOffTool !== undefined && {
      switchOffTool: config.loop.switchOffTool,
    }),
    retry,
    ...(onAttemptDiscarded !== undefined && { onAttemptDiscarded }),
    toolMode: { kind: 'durable', execution, toolApproval: turn.toolApproval, emit },
    startStep: () => emit({ type: 'start-step' }),
    prepareStep: async (input) =>
      (await config.loop?.prepareStep?.({ ...input, ...turn.runtimeContext })) ??
      undefined,
    takeInjectedMessages: () => takeInjectedMessages(execution, turn),
    stepModel: (driver) => {
      const stepModel =
        driver !== turn.selectedModel.driver
          ? { modelId: driver.modelId, provider: driver.provider }
          : {
              modelId: turn.selectedModel.descriptor.modelId,
              provider: turn.selectedModel.descriptor.provider,
            };
      scope.stepModel = stepModel;
      return stepModel;
    },
    newCallId: generateId,
    openCall: async ({
      stepNumber,
      attempt,
      callId,
      stepModel,
      driver,
      instructions,
      messages,
    }) => {
      call = startRuntimeCall(execution);
      scope.providerAttempt = attempt;
      await ledger.recordRequest({
        stepNumber,
        attempt,
        modelId: stepModel.modelId,
        instructions,
        messages,
      });
      await operationLifecycle.admitModelRequest(stepNumber, callId);
      return execution.invocation
        ? execution.invocation.wrap(turn.selectedModel, stepNumber, driver)
        : driver;
    },
    buildRequest: ({
      prepared,
      instructions,
      messages,
      specs,
      deferredSpecs,
      callId,
      stepNumber,
    }) =>
      buildStepRequest({
        instructions,
        messages,
        toolSpecs: specs,
        deferredSpecs,
        prepared,
        conversationId: state.run.conversationId,
        runId: state.run.id,
        attemptId: callId,
        stepNumber,
      }),
    streamCall: (step) =>
      streamRuntimeCall({ execution, turn, ledger, call, step, emit }),
    callInvokedTool: () => call.invokedTool,
    missingFinish: async (consumed, driver) => {
      if (executionSignal.aborted) {
        await emit({ type: 'abort' });
        return 'ended';
      }
      if (consumed.sawErrorPart) return 'ended';
      throw markProviderOrigin(
        new AgentProviderStreamCutError('Provider stream ended without a finish event', {
          provider: driver.provider,
        }),
      );
    },
    decideRetry: async ({ error, attempt, failure, elapsedMs }) =>
      retry && failureThisRuntimeOwns(error) === undefined
        ? recordAgentRetryDecision({
            store: config.store,
            conversationId: state.run.conversationId,
            attempt,
            failure,
            policy: retry,
            elapsedMs,
          })
        : { retry: false, delayMs: 0 },
    discardCall: () => withdrawRuntimeCall(execution, call),
    announceDiscard: async () => undefined,
    announceRetry: ({ attempt }) => announceRuntimeRetry(execution, call, attempt + 1),
    refuseRetry: ({ error }) => error,
    stepTextOverrides: (input) => settleHeldStepText(execution, input),
    finishStep: (step) => emit(finishStepEvent(step)),
    shouldStop: (steps) => evaluateStopPolicies(execution, turn, steps),
    afterLastStep: async (loopState: StepLoopState) => {
      const verdict = await evaluateTerminalContinuation({
        execution,
        lastFinishReason: loopState.lastFinishReason,
        steps: loopState.steps,
        continuations,
        maxContinuations,
        attemptSignal: executionSignal,
      });
      if (verdict.action === 'continue') continuations += 1;
      return verdict;
    },
  };
  return { port, emit };
}

/** The run's model steps, after any approved tool calls it resumes with. */
export async function runModelSteps<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  turn: PreparedTurn<CONTEXT, TOOLS>,
): Promise<void> {
  const ledger = await createRunProviderLedger({
    store: execution.dependencies.config.store,
    state: execution.state,
    selectedModel: turn.selectedModel,
    audited: execution.invocation !== undefined,
  });
  // Approved continuations run once, before any model call, so a retry never replays them.
  const baseMessages: AgentModelMessage[] = [...turn.history];
  const continuationScope: StreamPartScope = {
    selectedModel: turn.selectedModel,
    ledger,
    providerAttempt: 1,
  };
  const emitContinuation = (event: AgentLoopEvent) =>
    dispatchLoopEvent(execution, continuationScope, event);
  const approvalOutcome = await executeApprovalContinuations({
    execution,
    tools: turn.tools,
    toolApproval: turn.toolApproval,
    messages: baseMessages,
    signal: execution.executionSignal,
    emit: emitContinuation,
  });
  const inputOutcome = await executeInputContinuations({
    execution,
    tools: turn.tools,
    toolApproval: turn.toolApproval,
    messages: baseMessages,
    signal: execution.executionSignal,
    emit: emitContinuation,
  });
  const continuedAssistantIndices = new Set<number>([
    ...approvalOutcome.assistantIndices,
    ...inputOutcome.assistantIndices,
  ]);
  if (
    approvalOutcome.pausedForInteraction ||
    hasUnsettledAssistantInteraction(baseMessages, continuedAssistantIndices)
  ) {
    execution.state.pausedForInteraction = true;
    execution.state.terminalReason = 'provider_stop';
    return;
  }
  const { port, emit } = createRuntimeStepPort(execution, turn, ledger, baseMessages);
  const state = initialStepLoopState(baseMessages, port.initialInstructions);
  if ((await runModelStepLoop(port, state)) === 'ended') return;
  await emit({
    type: 'finish',
    finishReason: state.lastFinishReason,
    totalUsage: state.stepUsage ?? unknownUsage(),
  });
}
