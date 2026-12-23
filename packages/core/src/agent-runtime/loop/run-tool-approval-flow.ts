import type {
  AgentModelMessage,
  AgentModelToolContentPart,
} from '../../agent-parts/model';
import { isRecord } from '../../internal/typed';
import { AgentToolError, isAgentToolError } from '../../tools/agent-tool-error';
import type { AgentTool, AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentStepToolCall,
  AgentToolApprovalConfiguration,
} from '../providers/models-driver-step';
import {
  collectApprovalContinuationsWithIndices,
  evaluateToolApprovalPolicy,
} from './run-approval';
import type { RunExecution } from './run-execution-state';
import type { AgentLoopEvent } from './run-loop-events';
import { createStepCallScheduler, type StepCallSlot } from './run-step-barriers';
import {
  recordAutomaticApproval,
  recordAutomaticDenial,
  recordUserApprovalRequest,
} from './run-tool-approval-records';
import {
  type CallSlotResult,
  runSingleToolExecution,
  type StepExecutionCollector,
} from './run-tool-call';
import type { RawProviderToolCall } from './run-tool-call-input';
import {
  appendToolResultsToTail,
  emitContinuationDenial,
  runContinuationToolCall,
} from './run-tool-continuation';
import { evaluateToolNeedsInput } from './run-tool-input';
import { recordUserInputRequest } from './run-tool-input-flow';
import { recordToolExecutionOutcome } from './run-tool-slots';

function dependencyEntities<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  toolName: string,
  input: unknown,
): string[] {
  const deps = execution.dependencies.config.loop?.stepBarriers?.toolDependencies?.({
    toolName,
    input,
  });
  if (!deps) return [];
  return [...(deps.reads ?? []), ...(deps.writes ?? [])];
}

function recordEntities<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  target: Set<string>,
  toolName: string,
  input: unknown,
): void {
  for (const entity of dependencyEntities(execution, toolName, input)) {
    target.add(entity);
  }
}

function isAwaitingApprovalPredecessor<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  collector: StepExecutionCollector,
  toolName: string,
  input: unknown,
): boolean {
  const entities = dependencyEntities(execution, toolName, input);
  return (
    entities.some((entity) => collector.awaitingApprovalEntities.has(entity)) &&
    !entities.some((entity) => collector.failedEntities.has(entity))
  );
}

export interface ApprovalContinuationsOutcome {
  readonly ran: boolean;
  readonly pausedForInteraction: boolean;
  readonly assistantIndices: ReadonlySet<number>;
}

/**
 * Resolve any pending `tool-approval-response` entries in the tail `role: 'tool'`
 * message before step 0, re-evaluating policy and executing approved calls in
 * their original order.
 */
export async function executeApprovalContinuations<
  CONTEXT,
  TOOLS extends AgentToolSet,
>(input: {
  execution: RunExecution<CONTEXT, TOOLS>;
  tools: TOOLS;
  toolApproval: AgentToolApprovalConfiguration<TOOLS, CONTEXT> | undefined;
  messages: AgentModelMessage[];
  signal: AbortSignal;
  emit: (event: AgentLoopEvent) => Promise<void>;
}): Promise<ApprovalContinuationsOutcome> {
  const { execution, tools, toolApproval, messages, signal, emit } = input;
  const { config } = execution.dependencies;
  const { continuations, assistantIndices } =
    await collectApprovalContinuationsWithIndices({
      messages,
      tools,
      secret: config.loop?.toolApprovalSecret,
    });
  if (continuations.length === 0) {
    return { ran: false, pausedForInteraction: false, assistantIndices };
  }

  const scheduler = createStepCallScheduler(config.loop?.stepBarriers);
  const appended: AgentModelToolContentPart[] = [];
  let pausedForInteraction = false;
  execution.idleDeadline.suspend();
  try {
    for (const item of continuations) {
      signal.throwIfAborted();
      const tool = Object.hasOwn(tools, item.toolName) ? tools[item.toolName] : undefined;
      let approved = item.approved;
      let reason = item.reason;
      if (approved && tool && toolApproval !== undefined) {
        const recheck = await evaluateToolApprovalPolicy({
          tool,
          toolName: item.toolName,
          toolCallId: item.toolCallId,
          toolInput: item.input,
          messages,
          abortSignal: signal,
          runtimeContext: execution.input.context,
          toolApproval,
        });
        if (recheck.kind === 'denied') {
          approved = false;
          reason = recheck.reason ?? reason;
        }
      }
      if (!approved) {
        await emitContinuationDenial({
          scheduler,
          toolCallId: item.toolCallId,
          toolName: item.toolName,
          toolInput: item.input,
          ...(reason !== undefined && { reason }),
          emit,
          appended,
        });
        continue;
      }
      if (tool && typeof tool.execute === 'function') {
        const inputPrompt = await evaluateToolNeedsInput({
          tool,
          toolName: item.toolName,
          toolCallId: item.toolCallId,
          toolInput: item.input,
          messages,
          abortSignal: signal,
        });
        if (inputPrompt !== undefined) {
          pausedForInteraction = true;
          scheduler.recordFailedPredecessor(item.toolName, item.input);
          await recordUserInputRequest({
            execution,
            callId: item.toolCallId,
            toolName: item.toolName,
            parsedInput: item.input,
            callRecord: {
              type: 'tool-call',
              toolCallId: item.toolCallId,
              toolName: item.toolName,
              input: item.input,
            },
            prompt: inputPrompt,
            emit,
          });
          continue;
        }
      }
      await runContinuationToolCall({
        execution,
        scheduler,
        tool,
        toolCallId: item.toolCallId,
        toolName: item.toolName,
        toolInput: item.input,
        notExecutableMessage: `Approved tool "${item.toolName}" is not executable`,
        messages,
        signal,
        emit,
        appended,
      });
    }
  } finally {
    execution.idleDeadline.resume();
  }

  appendToolResultsToTail(messages, appended);
  return { ran: true, pausedForInteraction, assistantIndices };
}

export async function authorizeAndScheduleCall<
  CONTEXT,
  TOOLS extends AgentToolSet,
>(input: {
  execution: RunExecution<CONTEXT, TOOLS>;
  raw: RawProviderToolCall;
  toolName: string;
  tool: AgentTool;
  parsedInput: unknown;
  callRecord: AgentStepToolCall;
  slot: StepCallSlot;
  callSlot: CallSlotResult;
  toolApproval: AgentToolApprovalConfiguration<TOOLS, CONTEXT> | undefined;
  messages: readonly AgentModelMessage[];
  signal: AbortSignal;
  emit: (event: AgentLoopEvent) => Promise<void>;
  collector: StepExecutionCollector;
}): Promise<void> {
  const {
    execution,
    raw,
    toolName,
    tool,
    parsedInput,
    callRecord,
    slot,
    callSlot,
    messages,
    signal,
    emit,
    collector,
  } = input;
  if (tool.onInputAvailable) {
    try {
      await tool.onInputAvailable.call(tool, {
        input: parsedInput,
        toolCallId: raw.toolCallId,
        messages,
        abortSignal: signal,
      });
    } catch (error) {
      recordEntities(execution, collector.failedEntities, toolName, parsedInput);
      slot.settle(false);
      throw error;
    }
  }
  let decision: Awaited<ReturnType<typeof evaluateToolApprovalPolicy>>;
  try {
    decision = await evaluateToolApprovalPolicy({
      tool,
      toolName,
      toolCallId: raw.toolCallId,
      toolInput: parsedInput,
      messages,
      abortSignal: signal,
      runtimeContext: execution.input.context,
      toolApproval: input.toolApproval,
    });
  } catch (error) {
    recordEntities(execution, collector.failedEntities, toolName, parsedInput);
    slot.settle(false);
    throw error;
  }

  const shared = {
    execution,
    callId: raw.toolCallId,
    toolName,
    parsedInput,
    callRecord,
    ...(decision.reason !== undefined && { reason: decision.reason }),
    emit,
    callSlot,
  };
  if (decision.kind === 'user-approval') {
    recordEntities(execution, collector.awaitingApprovalEntities, toolName, parsedInput);
    slot.settle(false);
    await recordUserApprovalRequest(shared);
    return;
  }
  if (decision.kind === 'denied') {
    recordEntities(execution, collector.failedEntities, toolName, parsedInput);
    slot.settle(false);
    await recordAutomaticDenial({ ...shared, collector });
    return;
  }
  if (decision.kind === 'approved') {
    try {
      await recordAutomaticApproval(shared);
    } catch (error) {
      recordEntities(execution, collector.failedEntities, toolName, parsedInput);
      slot.settle(false);
      throw error;
    }
  }

  try {
    const inputPrompt = await evaluateToolNeedsInput({
      tool,
      toolName,
      toolCallId: raw.toolCallId,
      toolInput: parsedInput,
      messages,
      abortSignal: signal,
    });
    if (inputPrompt !== undefined) {
      recordEntities(
        execution,
        collector.awaitingApprovalEntities,
        toolName,
        parsedInput,
      );
      slot.settle(false);
      await recordUserInputRequest({ ...shared, prompt: inputPrompt });
      return;
    }
  } catch (error) {
    recordEntities(execution, collector.failedEntities, toolName, parsedInput);
    slot.settle(false);
    throw error;
  }

  let refusedForAwaitingApproval = false;
  const task = runSingleToolExecution({
    execution,
    tool,
    toolName,
    toolCallId: raw.toolCallId,
    parsedInput,
    messages,
    signal,
    waitAhead: async () => {
      try {
        await slot.waitAhead(signal);
      } catch (error) {
        if (
          isAgentToolError(error) &&
          isRecord(error.output) &&
          error.output.code === 'STEP_PREDECESSOR_FAILED' &&
          isAwaitingApprovalPredecessor(execution, collector, toolName, parsedInput)
        ) {
          refusedForAwaitingApproval = true;
          throw new AgentToolError(
            {
              code: 'STEP_PREDECESSOR_AWAITING_APPROVAL',
              message:
                'Refused: an earlier tool call on the same entity is awaiting approval or user input in this step',
            },
            error,
          );
        }
        throw error;
      }
    },
    settle: (ok) => {
      if (!ok) {
        recordEntities(
          execution,
          refusedForAwaitingApproval
            ? collector.awaitingApprovalEntities
            : collector.failedEntities,
          toolName,
          parsedInput,
        );
      }
      slot.settle(ok);
    },
    emit,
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
