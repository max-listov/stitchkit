/**
 * Shared tool-continuation indexing, persisted-input re-validation, denial emission,
 * execution scheduling, and tail-message merging used by both approval and user-input
 * continuation flows (I8 single source of truth).
 */
import type { AgentInputAnswer } from '../../agent-parts/input';
import type {
  AgentModelAssistantContentPart,
  AgentModelMessage,
  AgentModelToolContentPart,
} from '../../agent-parts/model';
import type { AgentTool, AgentToolSet } from '../../tools/agent-tools';
import { comparableApprovalJson } from './run-approval-signature';
import type { RunExecution } from './run-execution-state';
import type { AgentLoopEvent } from './run-loop-events';
import {
  type createStepCallScheduler,
  stepToolCallLimitRefusal,
} from './run-step-barriers';
import { runSingleToolExecution } from './run-tool-call';

type StepCallScheduler = ReturnType<typeof createStepCallScheduler>;

export interface IndexedToolCall {
  readonly part: Extract<AgentModelAssistantContentPart, { type: 'tool-call' }>;
  readonly order: number;
  readonly msgIndex: number;
}

export interface BoundApprovalRequest {
  readonly request: Extract<
    AgentModelAssistantContentPart,
    { type: 'tool-approval-request' }
  >;
  readonly callEntry: IndexedToolCall | undefined;
}

export interface BoundInputRequest {
  readonly request: Extract<
    AgentModelAssistantContentPart,
    { type: 'tool-input-request' }
  >;
  readonly callEntry: IndexedToolCall | undefined;
}

function appendMsgIndex(map: Map<string, number[]>, key: string, msgIndex: number): void {
  const indices = map.get(key);
  if (!indices) map.set(key, [msgIndex]);
  else if (indices.at(-1) !== msgIndex) indices.push(msgIndex);
}

/**
 * Single-pass index of assistant tool calls, approval/input request bindings, and
 * interval-scoped settlement checks across `messages`.
 */
export function indexToolInteractionHistory(messages: readonly AgentModelMessage[]): {
  readonly approvalRequests: ReadonlyMap<string, BoundApprovalRequest>;
  readonly inputRequests: ReadonlyMap<string, BoundInputRequest>;
  readonly clientCallsByMsg: ReadonlyMap<number, readonly IndexedToolCall[]>;
  readonly isSettled: (callEntry: IndexedToolCall) => boolean;
} {
  const priorCallsById = new Map<string, IndexedToolCall>();
  const callMsgIndices = new Map<string, number[]>();
  const resultMsgIndices = new Map<string, number[]>();
  const approvalRequests = new Map<string, BoundApprovalRequest>();
  const inputRequests = new Map<string, BoundInputRequest>();
  const clientCallsByMsg = new Map<number, IndexedToolCall[]>();
  let order = 0;

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const message = messages[msgIndex];
    if (!message) continue;
    if (message.role === 'tool') {
      for (const part of message.content) {
        if (part.type === 'tool-result') {
          appendMsgIndex(resultMsgIndices, part.toolCallId, msgIndex);
        }
      }
      continue;
    }
    if (message.role !== 'assistant' || typeof message.content === 'string') continue;

    // Pass 1: collect this message's tool-calls before binding its interaction requests.
    const messageCallsById = new Map<string, IndexedToolCall>();
    const clientCalls: IndexedToolCall[] = [];
    for (const part of message.content) {
      if (part.type !== 'tool-call') continue;
      const entry: IndexedToolCall = { part, order, msgIndex };
      messageCallsById.set(part.toolCallId, entry);
      if (part.providerExecuted !== true) clientCalls.push(entry);
      order += 1;
      appendMsgIndex(callMsgIndices, part.toolCallId, msgIndex);
    }
    if (clientCalls.length > 0) clientCallsByMsg.set(msgIndex, clientCalls);

    // Pass 2: bind each approval/input request to its same-message call or latest prior call.
    for (const part of message.content) {
      if (
        part.type === 'tool-approval-request' &&
        !approvalRequests.has(part.approvalId)
      ) {
        const callEntry =
          messageCallsById.get(part.toolCallId) ?? priorCallsById.get(part.toolCallId);
        approvalRequests.set(part.approvalId, { request: part, callEntry });
      } else if (part.type === 'tool-input-request' && !inputRequests.has(part.inputId)) {
        const callEntry =
          messageCallsById.get(part.toolCallId) ?? priorCallsById.get(part.toolCallId);
        inputRequests.set(part.inputId, { request: part, callEntry });
      }
    }
    for (const [id, entry] of messageCallsById) priorCallsById.set(id, entry);
  }

  const isSettled = (callEntry: IndexedToolCall): boolean => {
    const resultIndices = resultMsgIndices.get(callEntry.part.toolCallId);
    if (!resultIndices) return false;
    const nextReuse =
      callMsgIndices
        .get(callEntry.part.toolCallId)
        ?.find((idx) => idx > callEntry.msgIndex) ?? Number.POSITIVE_INFINITY;
    return resultIndices.some((idx) => callEntry.msgIndex < idx && idx < nextReuse);
  };

  return { approvalRequests, inputRequests, clientCallsByMsg, isSettled };
}

/**
 * Inspect whether any assistant message in `assistantIndices` still has an unsettled
 * client tool call awaiting approval or user input in `messages`.
 */
export function hasUnsettledAssistantInteraction(
  messages: readonly AgentModelMessage[],
  assistantIndices: ReadonlySet<number>,
): boolean {
  if (assistantIndices.size === 0) return false;
  const { clientCallsByMsg, isSettled } = indexToolInteractionHistory(messages);
  for (const msgIndex of assistantIndices) {
    const calls = clientCallsByMsg.get(msgIndex);
    if (!calls) continue;
    for (const callEntry of calls) {
      if (!isSettled(callEntry)) return true;
    }
  }
  return false;
}

/**
 * Re-parse a persisted tool call input against `tool.parseInput` and prove its canonical JSON
 * representation did not mutate between the original request and continuation resume.
 */
export async function revalidateContinuationToolInput<TError extends Error>(input: {
  readonly tools: AgentToolSet;
  readonly toolName: string;
  readonly rawInput: unknown;
  readonly onValidationError: (cause: unknown) => TError;
  readonly onMutationError: () => TError;
}): Promise<unknown> {
  const tool = Object.hasOwn(input.tools, input.toolName)
    ? input.tools[input.toolName]
    : undefined;
  if (!tool?.parseInput) return input.rawInput;
  let parsed: Awaited<ReturnType<NonNullable<AgentTool['parseInput']>>>;
  try {
    parsed = await tool.parseInput(structuredClone(input.rawInput));
  } catch (error) {
    throw input.onValidationError(error);
  }
  if (!parsed.ok) throw input.onValidationError(parsed.error);
  if (comparableApprovalJson(parsed.value) !== comparableApprovalJson(input.rawInput)) {
    throw input.onMutationError();
  }
  return parsed.value;
}

/** Record a denied or cancelled continuation without executing the tool body. */
export async function emitContinuationDenial(input: {
  readonly scheduler: StepCallScheduler;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly reason?: string;
  readonly emit: (event: AgentLoopEvent) => Promise<void>;
  readonly appended: AgentModelToolContentPart[];
}): Promise<void> {
  const { scheduler, toolCallId, toolName, toolInput, reason, emit, appended } = input;
  scheduler.recordFailedPredecessor(toolName, toolInput);
  await emit({
    type: 'tool-output-denied',
    toolCallId,
    toolName,
    input: toolInput,
    ...(reason !== undefined && { reason }),
  });
  appended.push({
    type: 'tool-result',
    toolCallId,
    toolName,
    output: { type: 'execution-denied', ...(reason !== undefined && { reason }) },
  });
}

/** Execute one authorized continuation tool call under the step scheduler and append its result. */
export async function runContinuationToolCall<
  CONTEXT,
  TOOLS extends AgentToolSet,
>(input: {
  readonly execution: RunExecution<CONTEXT, TOOLS>;
  readonly scheduler: StepCallScheduler;
  readonly tool: AgentTool | undefined;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly notExecutableMessage: string;
  readonly userInput?: AgentInputAnswer;
  readonly messages: readonly AgentModelMessage[];
  readonly signal: AbortSignal;
  readonly emit: (event: AgentLoopEvent) => Promise<void>;
  readonly appended: AgentModelToolContentPart[];
}): Promise<void> {
  const {
    execution,
    scheduler,
    tool,
    toolCallId,
    toolName,
    toolInput,
    notExecutableMessage,
    userInput,
    messages,
    signal,
    emit,
    appended,
  } = input;
  if (!tool || typeof tool.execute !== 'function') {
    scheduler.recordFailedPredecessor(toolName, toolInput);
    const error = new Error(notExecutableMessage);
    await emit({
      type: 'tool-error',
      toolCallId,
      toolName,
      input: toolInput,
      error,
    });
    appended.push({
      type: 'tool-result',
      toolCallId,
      toolName,
      output: { type: 'error-text', value: error.message },
    });
    return;
  }
  const slot = scheduler.enter(toolName, toolInput);
  if (slot.refused) {
    scheduler.recordFailedPredecessor(toolName, toolInput);
    const refusal = stepToolCallLimitRefusal(slot.limit ?? 0);
    await emit({
      type: 'tool-error',
      toolCallId,
      toolName,
      input: toolInput,
      error: refusal,
    });
    appended.push({
      type: 'tool-result',
      toolCallId,
      toolName,
      output: { type: 'error-text', value: refusal.message },
    });
    return;
  }
  const outcome = await runSingleToolExecution({
    execution,
    tool,
    toolName,
    toolCallId,
    parsedInput: toolInput,
    ...(userInput !== undefined && { userInput }),
    messages,
    signal,
    waitAhead: () => slot.waitAhead(signal),
    settle: (ok) => slot.settle(ok),
    emit,
  });
  appended.push({
    type: 'tool-result',
    toolCallId,
    toolName,
    output: outcome.wireOutput,
  });
}

/** Merge newly produced continuation `tool-result` parts onto the tail `role: 'tool'` message. */
export function appendToolResultsToTail(
  messages: AgentModelMessage[],
  appended: readonly AgentModelToolContentPart[],
): void {
  if (appended.length === 0) return;
  const tail = messages.at(-1);
  if (tail && tail.role === 'tool') {
    messages[messages.length - 1] = { ...tail, content: [...tail.content, ...appended] };
  } else {
    messages.push({ role: 'tool', content: [...appended] });
  }
}
