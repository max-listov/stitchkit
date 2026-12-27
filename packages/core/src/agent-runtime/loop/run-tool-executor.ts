import type { AgentModelMessage, AgentModelSystemMessage } from '../../agent-parts/model';
import { linkAbortSignals } from '../../internal/abort-race';
import type { AgentToolError } from '../../tools/agent-tool-error';
import type { AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentStepToolCallBatchHook,
  AgentToolApprovalConfiguration,
  AgentToolCallRepairFunction,
} from '../providers/models-driver-step';
import type { CompleteStreamPart } from './run-complete-types';
import type { RunExecution } from './run-execution-state';
import type { AgentLoopEvent } from './run-loop-events';
import {
  type AgentStepBarriers,
  createStepCallScheduler,
  type StepCallSlot,
  stepToolCallLimitRefusal,
} from './run-step-barriers';
import { authorizeAndScheduleCall } from './run-tool-approval-flow';
import {
  type CallSlotResult,
  createCallSlotResult,
  preflightStandaloneApprovals,
  runSingleToolExecution,
  type StepExecutionCollector,
} from './run-tool-call';
import type { RawProviderToolCall } from './run-tool-call-input';
import {
  collectStepToolExecutionResult,
  createDurableStepToolEventSink,
  createStandaloneStepToolEventSink,
  createStandaloneToolHooks,
  emptyStepToolExecutionResult,
  type InvalidClientCall,
  type ParsedClientCall,
  parseStepClientCalls,
  recordInvalidToolCall,
  recordRefusedToolCall,
  recordSwitchedOffToolCall,
  recordToolExecutionOutcome,
  recordValidatedCallStart,
  type StepToolEventSink,
  type StepToolExecutionResult,
} from './run-tool-slots';
import {
  appendSwitchedOffNotice,
  type SwitchedOffToolState,
  type ToolSwitchOffTracker,
} from './run-tool-switch-off';

export type StepToolExecutionMode<CONTEXT, TOOLS extends AgentToolSet> =
  | {
      readonly kind: 'durable';
      readonly execution: RunExecution<CONTEXT, TOOLS>;
      readonly toolApproval: AgentToolApprovalConfiguration<TOOLS, CONTEXT> | undefined;
      readonly emit: (event: AgentLoopEvent) => Promise<void>;
    }
  | {
      readonly kind: 'standalone';
      readonly stepBarriers:
        | Pick<
            AgentStepBarriers,
            'maxToolCallsPerStep' | 'toolDependencies' | 'onPredecessorFailure'
          >
        | undefined;
      readonly beforeStepToolCalls: AgentStepToolCallBatchHook<undefined> | undefined;
      readonly onPart?: (
        part: CompleteStreamPart,
        waitSignal?: AbortSignal,
      ) => void | Promise<void>;
    };

function recordFailedEntities(
  scheduler: ReturnType<typeof createStepCallScheduler>,
  collector: StepExecutionCollector,
  toolName: string,
  parsedInput: unknown,
): void {
  for (const entity of scheduler.recordFailedPredecessor(toolName, parsedInput)) {
    collector.failedEntities.add(entity);
  }
}

async function evaluateBatchHook<CONTEXT, TOOLS extends AgentToolSet>(input: {
  readonly mode: StepToolExecutionMode<CONTEXT, TOOLS>;
  readonly stepNumber: number;
  readonly validCalls: readonly ParsedClientCall[];
  readonly instructions: readonly AgentModelSystemMessage[];
  readonly messages: readonly AgentModelMessage[];
}) {
  const { mode, stepNumber, validCalls, instructions, messages } = input;
  if (validCalls.length === 0) return undefined;
  const calls = validCalls.map((entry) => ({
    toolCallId: entry.raw.toolCallId,
    toolName: entry.toolName,
    input: entry.parsedInput,
  }));
  if (mode.kind === 'durable') {
    const hook = mode.execution.dependencies.config.loop?.beforeStepToolCalls;
    if (!hook) return undefined;
    return hook({
      stepNumber,
      calls,
      instructions,
      messages,
      context: mode.execution.input.context,
    });
  }
  if (!mode.beforeStepToolCalls) return undefined;
  return mode.beforeStepToolCalls({
    stepNumber,
    calls,
    instructions,
    messages,
    context: undefined,
  });
}

async function scheduleStandaloneToolCall(input: {
  readonly entry: ParsedClientCall;
  readonly slot: StepCallSlot;
  readonly callSlot: CallSlotResult;
  readonly messages: readonly AgentModelMessage[];
  readonly signal: AbortSignal;
  readonly sink: StepToolEventSink;
  readonly collector: StepExecutionCollector;
}): Promise<void> {
  const { entry, slot, callSlot, messages, signal, sink, collector } = input;
  const { raw, toolName, tool, parsedInput } = entry;
  if (tool.onInputAvailable) {
    try {
      await tool.onInputAvailable.call(tool, {
        input: parsedInput,
        toolCallId: raw.toolCallId,
        messages,
        abortSignal: signal,
      });
      signal.throwIfAborted();
    } catch (error) {
      slot.settle(false);
      throw error;
    }
  }

  const task = runSingleToolExecution({
    tool,
    toolName,
    toolCallId: raw.toolCallId,
    parsedInput,
    messages,
    signal,
    ...(slot.hasPredecessors && { waitAhead: () => slot.waitAhead(signal) }),
    settle: (ok) => slot.settle(ok),
    hooks: createStandaloneToolHooks(sink, raw.toolCallId, toolName, parsedInput),
  })
    .then((outcome) => {
      recordToolExecutionOutcome({
        callId: raw.toolCallId,
        toolName,
        parsedInput,
        outcome,
        callSlot,
        collector,
      });
    })
    .catch((error: unknown) => {
      collector.onFatalError?.(error);
      throw error;
    });
  // Guard against unhandled rejection if a fatal throw settles before `Promise.all`.
  void task.catch(() => undefined);
  collector.pendingExecutions.push(task);
}

async function dispatchStepClientCalls<CONTEXT, TOOLS extends AgentToolSet>(input: {
  readonly clientCalls: readonly RawProviderToolCall[];
  readonly switchedOffCalls: ReadonlyMap<number, SwitchedOffToolState>;
  readonly validCalls: readonly ParsedClientCall[];
  readonly invalidCalls: readonly InvalidClientCall[];
  readonly refusals: ReadonlyMap<string, AgentToolError | Error> | undefined;
  readonly callSlots: readonly CallSlotResult[];
  readonly scheduler: ReturnType<typeof createStepCallScheduler>;
  readonly collector: StepExecutionCollector;
  readonly sink: StepToolEventSink;
  readonly messages: readonly AgentModelMessage[];
  readonly signal: AbortSignal;
  readonly mode: StepToolExecutionMode<CONTEXT, TOOLS>;
}): Promise<void> {
  const {
    clientCalls,
    switchedOffCalls,
    validCalls,
    invalidCalls,
    refusals,
    callSlots,
    scheduler,
    collector,
    sink,
    messages,
    signal,
    mode,
  } = input;
  const validByIndex = new Map<number, ParsedClientCall>(
    validCalls.map((entry) => [entry.index, entry]),
  );
  const invalidByIndex = new Map<number, InvalidClientCall>(
    invalidCalls.map((entry) => [entry.index, entry]),
  );
  for (let index = 0; index < clientCalls.length; index += 1) {
    signal.throwIfAborted();
    const callSlot = callSlots[index];
    if (!callSlot) continue;

    const switchedOff = switchedOffCalls.get(index);
    const rawCall = clientCalls[index];
    if (switchedOff !== undefined && rawCall !== undefined) {
      await recordSwitchedOffToolCall({
        raw: rawCall,
        switchedOff,
        callSlot,
        collector,
        sink,
      });
      continue;
    }

    const invalid = invalidByIndex.get(index);
    if (invalid !== undefined) {
      await recordInvalidToolCall({ entry: invalid, callSlot, collector, sink });
      recordFailedEntities(scheduler, collector, invalid.toolName, invalid.parsedInput);
      continue;
    }

    const entry = validByIndex.get(index);
    if (!entry) continue;
    await recordValidatedCallStart(entry, callSlot, sink);

    const batchRefusal = refusals?.get(entry.raw.toolCallId);
    if (batchRefusal !== undefined) {
      recordFailedEntities(scheduler, collector, entry.toolName, entry.parsedInput);
      await recordRefusedToolCall({
        callId: entry.raw.toolCallId,
        toolName: entry.toolName,
        parsedInput: entry.parsedInput,
        refusal: batchRefusal,
        callSlot,
        collector,
        sink,
      });
      continue;
    }

    const slot = scheduler.enter(entry.toolName, entry.parsedInput);
    if (slot.refused) {
      await recordRefusedToolCall({
        callId: entry.raw.toolCallId,
        toolName: entry.toolName,
        parsedInput: entry.parsedInput,
        refusal: stepToolCallLimitRefusal(slot.limit ?? 0),
        callSlot,
        collector,
        sink,
      });
      continue;
    }

    if (typeof entry.tool.execute !== 'function') {
      try {
        if (entry.tool.onInputAvailable) {
          await entry.tool.onInputAvailable.call(entry.tool, {
            input: entry.parsedInput,
            toolCallId: entry.raw.toolCallId,
            messages,
            abortSignal: signal,
          });
          signal.throwIfAborted();
        }
      } finally {
        slot.settle(false);
      }
      continue;
    }

    if (mode.kind === 'durable') {
      await authorizeAndScheduleCall({
        execution: mode.execution,
        raw: entry.raw,
        toolName: entry.toolName,
        tool: entry.tool,
        parsedInput: entry.parsedInput,
        callRecord: entry.callRecord,
        slot,
        callSlot,
        toolApproval: mode.toolApproval,
        messages,
        signal,
        emit: mode.emit,
        collector,
      });
    } else {
      await scheduleStandaloneToolCall({
        entry,
        slot,
        callSlot,
        messages,
        signal,
        sink,
        collector,
      });
    }
  }
}

/**
 * Canonical 4-phase step tool executor shared by durable `createAgentRuntime` and standalone
 * `completeText` / `streamComplete` / `completeObject`:
 * 1. Parse, validate, and repair all client calls on the step.
 * 2. Run `beforeStepToolCalls` over all valid calls.
 * 3. In standalone mode, preflight `needsApproval` across admitted executable calls before any
 *    tool executes.
 * 4. Emit, authorize/schedule (`stepBarriers`, `onInputAvailable`), and execute via the single
 *    canonical `runSingleToolExecution` while preserving original call order.
 */
export async function executeStepToolCalls<
  CONTEXT = undefined,
  TOOLS extends AgentToolSet = AgentToolSet,
>(input: {
  readonly stepNumber: number;
  readonly rawCalls: readonly RawProviderToolCall[];
  readonly tools: TOOLS;
  readonly activeTools: readonly string[];
  readonly repairToolCall: AgentToolCallRepairFunction | undefined;
  readonly instructions: readonly AgentModelSystemMessage[];
  readonly messages: readonly AgentModelMessage[];
  readonly signal: AbortSignal;
  readonly mode: StepToolExecutionMode<CONTEXT, TOOLS>;
  readonly switchOffTracker?: ToolSwitchOffTracker;
}): Promise<StepToolExecutionResult> {
  const {
    stepNumber,
    rawCalls,
    tools,
    activeTools,
    repairToolCall,
    instructions,
    messages,
    signal,
    mode,
    switchOffTracker,
  } = input;
  const clientCalls = rawCalls.filter((raw) => raw.providerExecuted !== true);
  if (clientCalls.length === 0) return emptyStepToolExecutionResult();

  const callSlots: CallSlotResult[] = clientCalls.map(() => createCallSlotResult());
  const stepAbort = new AbortController();
  const stepSignalLink = linkAbortSignals(signal, stepAbort.signal);
  const sink =
    mode.kind === 'durable'
      ? createDurableStepToolEventSink(mode.emit)
      : createStandaloneStepToolEventSink(mode.onPart, stepSignalLink.signal);
  const stepBarriers =
    mode.kind === 'durable'
      ? mode.execution.dependencies.config.loop?.stepBarriers
      : mode.stepBarriers;
  const collector: StepExecutionCollector = {
    settledClientToolCount: 0,
    pendingExecutions: [],
    awaitingApprovalEntities: new Set<string>(),
    failedEntities: new Set<string>(),
    onFatalError(error) {
      if (!stepAbort.signal.aborted) stepAbort.abort(error);
    },
  };
  const scheduler = createStepCallScheduler(stepBarriers);

  if (mode.kind === 'durable') mode.execution.idleDeadline.suspend();
  try {
    const switchedOffCalls = new Map<number, SwitchedOffToolState>();
    if (switchOffTracker) {
      for (const [index, raw] of clientCalls.entries()) {
        const latched = switchOffTracker.isSwitchedOff(raw.toolName);
        if (latched !== undefined) switchedOffCalls.set(index, latched);
      }
    }

    // Phase 1: parse, validate, and repair every active client call on this step.
    const { validCalls, invalidCalls } = await parseStepClientCalls({
      clientCalls,
      tools,
      activeTools,
      messages,
      repairToolCall,
      signal: stepSignalLink.signal,
      ...(switchedOffCalls.size > 0 && { skipIndices: new Set(switchedOffCalls.keys()) }),
    });
    stepSignalLink.signal.throwIfAborted();

    // Phase 2: whole-step batch policy hook over all validated calls.
    const batchDecision = await evaluateBatchHook({
      mode,
      stepNumber,
      validCalls,
      instructions,
      messages,
    });
    stepSignalLink.signal.throwIfAborted();
    const refusals = batchDecision?.refuse;

    // Phase 3: standalone approval preflight barrier before any tool executes.
    if (mode.kind === 'standalone') {
      await preflightStandaloneApprovals({
        validCalls,
        refusals,
        maxToolCallsPerStep: stepBarriers?.maxToolCallsPerStep,
        messages,
        signal: stepSignalLink.signal,
      });
    }

    // Phase 4: emit, authorize, schedule, and await all calls in original call order.
    await dispatchStepClientCalls({
      clientCalls,
      switchedOffCalls,
      validCalls,
      invalidCalls,
      refusals,
      callSlots,
      scheduler,
      collector,
      sink,
      messages,
      signal: stepSignalLink.signal,
      mode,
    });

    if (collector.pendingExecutions.length > 0) {
      await Promise.all(collector.pendingExecutions);
    }
    stepSignalLink.signal.throwIfAborted();

    if (switchOffTracker) {
      for (const callSlot of callSlots) {
        for (const part of callSlot.stepContent) {
          if (part.type !== 'tool-result' && part.type !== 'tool-error') continue;
          const switched = switchOffTracker.recordPart(part);
          if (!switched) continue;
          for (let idx = 0; idx < callSlot.toolParts.length; idx += 1) {
            const toolPart = callSlot.toolParts[idx];
            if (
              toolPart &&
              toolPart.type === 'tool-result' &&
              toolPart.toolCallId === part.toolCallId
            ) {
              callSlot.toolParts[idx] = {
                ...toolPart,
                output: appendSwitchedOffNotice(
                  toolPart.output,
                  part.toolName,
                  switched.reason,
                  switched.failures,
                ),
              };
            }
          }
        }
      }
    }
  } catch (error) {
    if (!stepAbort.signal.aborted) stepAbort.abort(error);
    throw error;
  } finally {
    if (collector.pendingExecutions.length > 0) {
      await Promise.allSettled(collector.pendingExecutions);
    }
    stepSignalLink.release();
    if (mode.kind === 'durable') mode.execution.idleDeadline.resume();
  }

  return collectStepToolExecutionResult(
    callSlots,
    clientCalls.length,
    collector.settledClientToolCount,
  );
}
