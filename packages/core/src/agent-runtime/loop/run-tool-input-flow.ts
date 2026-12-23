import type { AgentToolInputPrompt } from '../../agent-parts/input';
import type {
  AgentModelMessage,
  AgentModelToolContentPart,
} from '../../agent-parts/model';
import type { AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentStepToolCall,
  AgentToolApprovalConfiguration,
} from '../providers/models-driver-step';
import { evaluateToolApprovalPolicy } from './run-approval';
import { normalizePersistedToolInput } from './run-approval-signature';
import type { RunExecution } from './run-execution-state';
import type { AgentLoopEvent } from './run-loop-events';
import { createStepCallScheduler } from './run-step-barriers';
import type { CallSlotResult } from './run-tool-call';
import {
  appendToolResultsToTail,
  emitContinuationDenial,
  runContinuationToolCall,
} from './run-tool-continuation';
import {
  collectInputContinuations,
  resolveToolInputSecret,
  signToolInput,
} from './run-tool-input';

export interface InputRecordInput<CONTEXT, TOOLS extends AgentToolSet> {
  readonly execution: RunExecution<CONTEXT, TOOLS>;
  readonly callId: string;
  readonly toolName: string;
  readonly parsedInput: unknown;
  readonly callRecord: AgentStepToolCall;
  readonly prompt: AgentToolInputPrompt;
  readonly emit: (event: AgentLoopEvent) => Promise<void>;
  readonly callSlot?: CallSlotResult;
}

/** Record an unresolved user-input request with an optional HMAC over normalized JSON input & prompt. */
export async function recordUserInputRequest<CONTEXT, TOOLS extends AgentToolSet>(
  input: InputRecordInput<CONTEXT, TOOLS>,
): Promise<void> {
  const { execution, callId, toolName, parsedInput, callRecord, prompt, emit, callSlot } =
    input;
  const { config, generateId } = execution.dependencies;
  const inputId = generateId();
  const secretSpec = resolveToolInputSecret(config.loop);
  const normalizedInput = normalizePersistedToolInput(parsedInput);
  const signature =
    secretSpec !== undefined
      ? await signToolInput({
          secret: secretSpec.secret,
          optionName: secretSpec.optionName,
          inputId,
          toolCallId: callId,
          toolName,
          toolInput: normalizedInput,
          prompt: prompt.prompt,
          ...(prompt.questions !== undefined && { questions: prompt.questions }),
        })
      : undefined;
  await emit({
    type: 'tool-input-request',
    inputId,
    toolCall: callRecord,
    prompt: prompt.prompt,
    ...(prompt.questions !== undefined && { questions: prompt.questions }),
    ...(signature !== undefined && { signature }),
  });
  if (callSlot) {
    callSlot.assistantParts.push({
      type: 'tool-input-request',
      inputId,
      toolCallId: callId,
      prompt: prompt.prompt,
      ...(prompt.questions !== undefined && { questions: prompt.questions }),
      ...(signature !== undefined && { signature }),
    });
    callSlot.stepContent.push({
      type: 'tool-input-request',
      inputId,
      toolCall: callRecord,
      prompt: prompt.prompt,
      ...(prompt.questions !== undefined && { questions: prompt.questions }),
      ...(signature !== undefined && { signature }),
    });
  }
}

export interface InputContinuationsOutcome {
  readonly ran: boolean;
  readonly assistantIndices: ReadonlySet<number>;
}

/**
 * Resolve any pending `tool-input-response` entries in the tail `role: 'tool'` message
 * before step 0, re-evaluating dynamic `toolApproval` policy (preventing TOCTOU bypass),
 * enforcing cancellation safety (I9), and passing validated `userInput` into `tool.execute`.
 */
export async function executeInputContinuations<
  CONTEXT,
  TOOLS extends AgentToolSet,
>(input: {
  readonly execution: RunExecution<CONTEXT, TOOLS>;
  readonly tools: TOOLS;
  readonly toolApproval: AgentToolApprovalConfiguration<TOOLS, CONTEXT> | undefined;
  readonly messages: AgentModelMessage[];
  readonly signal: AbortSignal;
  readonly emit: (event: AgentLoopEvent) => Promise<void>;
}): Promise<InputContinuationsOutcome> {
  const { execution, tools, toolApproval, messages, signal, emit } = input;
  const { config } = execution.dependencies;
  const { continuations, assistantIndices } = await collectInputContinuations({
    messages,
    tools,
    secret: resolveToolInputSecret(config.loop),
  });
  if (continuations.length === 0) return { ran: false, assistantIndices };

  const scheduler = createStepCallScheduler(config.loop?.stepBarriers);
  const appended: AgentModelToolContentPart[] = [];
  execution.idleDeadline.suspend();
  try {
    for (const item of continuations) {
      signal.throwIfAborted();
      if (item.answer.cancelled === true) {
        await emitContinuationDenial({
          scheduler,
          toolCallId: item.toolCallId,
          toolName: item.toolName,
          toolInput: item.input,
          reason: item.answer.text?.trim() || 'User cancelled input request',
          emit,
          appended,
        });
        continue;
      }
      const tool = Object.hasOwn(tools, item.toolName) ? tools[item.toolName] : undefined;
      if (tool && toolApproval !== undefined) {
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
          await emitContinuationDenial({
            scheduler,
            toolCallId: item.toolCallId,
            toolName: item.toolName,
            toolInput: item.input,
            ...(recheck.reason !== undefined && { reason: recheck.reason }),
            emit,
            appended,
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
        notExecutableMessage: `Input-resumed tool "${item.toolName}" is not executable`,
        userInput: item.answer,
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
  return { ran: true, assistantIndices };
}
