import type { AgentInputAnswer } from '../../agent-parts/input';
import type {
  AgentModelAssistantContentPart,
  AgentModelMessage,
  AgentModelToolContentPart,
  AgentRecordedToolModelOutput,
  AgentToolModelOutput,
} from '../../agent-parts/model';
import type { LocalStepDurability } from '../../durability/contract';
import { createLocalStepDurability } from '../../durability/engine';
import type { JsonValue } from '../../internal/json-stringify';
import { isAsyncIterable } from '../../internal/typed';
import type { AgentTool, AgentToolCall, AgentToolSet } from '../../tools/agent-tools';
import { finalizeAgentToolOutput } from '../../tools/define-agent-tool';
import { isToolExecutionControlError } from '../../tools/execute';
import type {
  AgentStepContentPart,
  AgentStepToolCall,
  AgentStepToolResult,
} from '../providers/models-driver-step';
import { isToolResultFailure } from '../providers/provider-failure';
import {
  defaultToolWireOutput,
  projectModelOutput,
  projectToolOutput,
  recordedModelOutput,
} from '../schemas-json-projection';
import { AgentToolApprovalError, evaluateToolApprovalPolicy } from './run-approval';
import type { RunExecution } from './run-execution-state';
import { failureThisRuntimeOwns } from './run-failure';
import type { AgentLoopEvent } from './run-loop-events';
import type { RawProviderToolCall } from './run-tool-call-input';
import { safeToolErrorMessage } from './run-tool-errors';
import { AgentToolInputError, evaluateToolNeedsInput } from './run-tool-input';
import { createToolProgressReporter } from './run-tool-progress';

/** Deterministic per-call result slot assembled in original tool-call order. */
export interface CallSlotResult {
  assistantParts: AgentModelAssistantContentPart[];
  toolParts: AgentModelToolContentPart[];
  stepContent: AgentStepContentPart[];
  toolCalls: AgentStepToolCall[];
  toolResults: AgentStepToolResult[];
}

export interface StepExecutionCollector {
  settledClientToolCount: number;
  pendingExecutions: Promise<void>[];
  readonly awaitingApprovalEntities: Set<string>;
  readonly failedEntities: Set<string>;
  onFatalError?(error: unknown): void;
}

export function createCallSlotResult(): CallSlotResult {
  return {
    assistantParts: [],
    toolParts: [],
    stepContent: [],
    toolCalls: [],
    toolResults: [],
  };
}

function buildToolDurability<CONTEXT, TOOLS extends AgentToolSet>(
  execution: RunExecution<CONTEXT, TOOLS>,
  toolName: string,
  toolCallId: string,
  signal: AbortSignal | undefined,
): LocalStepDurability | undefined {
  const { config } = execution.dependencies;
  if (!config.durability) return undefined;
  const { state } = execution;
  if (typeof config.durability === 'function') {
    return config.durability({
      store: config.store,
      conversationId: state.run.conversationId,
      runId: state.run.id,
      toolName,
      toolCallId,
      signal,
    });
  }
  return createLocalStepDurability({
    store: config.store,
    conversationId: state.run.conversationId,
    runId: JSON.stringify([state.run.id, toolName, toolCallId]),
    signal,
  });
}

export type SingleToolExecutionOutcome =
  | {
      readonly ok: true;
      readonly output: unknown;
      /** `output` as JSON, read once: what the model was sent and what the record keeps. */
      readonly recorded: JsonValue;
      /** What `toModelOutput` showed the model, where the record can keep it (`recordedModelOutput`). */
      readonly modelOutput?: AgentRecordedToolModelOutput;
      readonly wireOutput: AgentToolModelOutput;
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly wireOutput: AgentToolModelOutput;
    };

export interface SingleToolExecutionHooks {
  readonly createCallContext: (input: {
    readonly toolName: string;
    readonly toolCallId: string;
    readonly messages: readonly AgentModelMessage[];
    readonly signal: AbortSignal;
  }) => AgentToolCall;
  readonly isFatalError?: (error: unknown) => boolean;
  readonly onPreliminary: (chunk: unknown) => Promise<void>;
  readonly onResult: (result: {
    readonly output: unknown;
    readonly recorded: JsonValue;
    readonly modelOutput?: AgentRecordedToolModelOutput;
  }) => Promise<void>;
  readonly onError: (error: unknown) => Promise<void>;
}

interface SingleToolExecutionBaseInput {
  readonly tool: AgentTool;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly parsedInput: unknown;
  readonly userInput?: AgentInputAnswer;
  readonly messages: readonly AgentModelMessage[];
  readonly signal: AbortSignal;
  readonly waitAhead?: () => Promise<void>;
  readonly settle: (ok?: boolean) => void;
}

export type DurableSingleToolExecutionInput<
  CONTEXT,
  TOOLS extends AgentToolSet,
> = SingleToolExecutionBaseInput & {
  readonly execution: RunExecution<CONTEXT, TOOLS>;
  readonly emit: (event: AgentLoopEvent) => Promise<void>;
  readonly hooks?: never;
};

export type HookedSingleToolExecutionInput = SingleToolExecutionBaseInput & {
  readonly hooks: SingleToolExecutionHooks;
  readonly execution?: never;
  readonly emit?: never;
};

export type SingleToolExecutionInput<
  CONTEXT = unknown,
  TOOLS extends AgentToolSet = AgentToolSet,
> = DurableSingleToolExecutionInput<CONTEXT, TOOLS> | HookedSingleToolExecutionInput;

function resolveSingleToolHooks<CONTEXT, TOOLS extends AgentToolSet>(
  input: SingleToolExecutionInput<CONTEXT, TOOLS>,
): SingleToolExecutionHooks {
  if (input.hooks !== undefined) return input.hooks;
  const { execution, toolName, toolCallId, parsedInput, userInput, emit } = input;
  return {
    createCallContext: ({ messages, signal }) => {
      const durability = buildToolDurability(execution, toolName, toolCallId, signal);
      return {
        toolCallId,
        messages,
        abortSignal: signal,
        ...(durability !== undefined && { durability }),
        reportProgress: createToolProgressReporter(
          execution,
          toolName,
          toolCallId,
          signal,
        ),
        ...(userInput !== undefined && { userInput }),
      };
    },
    isFatalError: (error) => failureThisRuntimeOwns(error) !== undefined,
    onPreliminary: (chunk) =>
      emit({
        type: 'tool-result',
        toolCallId,
        toolName,
        input: parsedInput,
        output: chunk,
        preliminary: true,
      }),
    onResult: ({ output, recorded, modelOutput }) =>
      emit({
        type: 'tool-result',
        toolCallId,
        toolName,
        input: parsedInput,
        output,
        recorded,
        ...(modelOutput && { modelOutput }),
        preliminary: false,
      }),
    onError: (error) =>
      emit({
        type: 'tool-error',
        toolCallId,
        toolName,
        input: parsedInput,
        error,
      }),
  };
}

/**
 * Canonical single tool call execution engine shared by durable `createAgentRuntime`
 * (including approval continuations) and standalone `completeText` / `streamComplete` /
 * `completeObject`.
 */
export async function runSingleToolExecution<
  CONTEXT = unknown,
  TOOLS extends AgentToolSet = AgentToolSet,
>(input: SingleToolExecutionInput<CONTEXT, TOOLS>): Promise<SingleToolExecutionOutcome> {
  const { tool, toolName, toolCallId, parsedInput, messages, signal } = input;
  const execute = tool.execute;
  if (typeof execute !== 'function') {
    input.settle(false);
    const message = `Tool "${toolName}" is not executable`;
    return {
      ok: false,
      error: new Error(message),
      wireOutput: { type: 'error-text', value: message },
    };
  }
  const hooks = resolveSingleToolHooks(input);
  const call = hooks.createCallContext({ toolName, toolCallId, messages, signal });

  let outcome: SingleToolExecutionOutcome;
  let succeeded = false;
  let emitFailed = false;
  try {
    if (input.waitAhead) {
      await input.waitAhead();
    }
    signal.throwIfAborted();
    const rawResult = await execute.call(tool, parsedInput, call);
    signal.throwIfAborted();
    const wasAsyncIterable = isAsyncIterable(rawResult);
    let finalValue: unknown = rawResult;
    if (wasAsyncIterable) {
      let last: unknown;
      for await (const chunk of rawResult) {
        signal.throwIfAborted();
        last = chunk;
        try {
          await hooks.onPreliminary(chunk);
        } catch (emitError) {
          emitFailed = true;
          throw emitError;
        }
      }
      signal.throwIfAborted();
      finalValue = last;
    }
    finalValue = finalizeAgentToolOutput(tool, finalValue, wasAsyncIterable);
    // Read once: a later turn replays `toModelOutput` from the record, so even a tool with its own
    // `toModelOutput` fails here when JSON cannot carry its output.
    const recorded = projectToolOutput(toolName, finalValue);
    const wireOutput = tool.toModelOutput
      ? projectModelOutput(
          toolName,
          await tool.toModelOutput({
            toolCallId,
            input: parsedInput,
            output: finalValue,
          }),
        )
      : defaultToolWireOutput(recorded);
    signal.throwIfAborted();
    succeeded = !isToolResultFailure(finalValue);
    // A later turn sends this again instead of presenting the JSON form of the output anew.
    const modelOutput = tool.toModelOutput ? recordedModelOutput(wireOutput) : undefined;
    outcome = {
      ok: true,
      output: finalValue,
      recorded,
      ...(modelOutput && { modelOutput }),
      wireOutput,
    };
  } catch (error) {
    if (
      emitFailed ||
      signal.aborted ||
      isToolExecutionControlError(error) ||
      hooks.isFatalError?.(error) === true
    ) {
      if (!emitFailed && isToolExecutionControlError(error)) {
        await hooks.onError(error);
      }
      throw error;
    }
    outcome = {
      ok: false,
      error,
      wireOutput: { type: 'error-text', value: safeToolErrorMessage(error) },
    };
  } finally {
    input.settle(succeeded);
  }

  signal.throwIfAborted();
  // Emit terminal tool-result / tool-error outside tool try/catch so store/CAS or caller onPart failures propagate.
  if (outcome.ok) {
    await hooks.onResult(outcome);
  } else {
    await hooks.onError(outcome.error);
  }
  return outcome;
}

/**
 * Phase 3 (standalone): evaluate `needsApproval` across every admitted executable call on
 * the step BEFORE Phase 4 launches any `execute()`, so a later approval-gated tool never
 * allows an earlier side-effecting tool in the same step to run first.
 */
export async function preflightStandaloneApprovals(input: {
  readonly validCalls: readonly {
    readonly raw: RawProviderToolCall;
    readonly toolName: string;
    readonly tool: AgentTool;
    readonly parsedInput: unknown;
  }[];
  readonly refusals: ReadonlyMap<string, Error> | undefined;
  readonly maxToolCallsPerStep: number | undefined;
  readonly messages: readonly AgentModelMessage[];
  readonly signal: AbortSignal;
}): Promise<void> {
  const { validCalls, refusals, maxToolCallsPerStep, messages, signal } = input;
  let admittedCount = 0;
  for (const entry of validCalls) {
    signal.throwIfAborted();
    if (refusals?.has(entry.raw.toolCallId)) continue;
    admittedCount += 1;
    if (maxToolCallsPerStep !== undefined && admittedCount > maxToolCallsPerStep) break;
    if (typeof entry.tool.execute !== 'function') continue;
    const decision = await evaluateToolApprovalPolicy({
      tool: entry.tool,
      toolName: entry.toolName,
      toolCallId: entry.raw.toolCallId,
      toolInput: entry.parsedInput,
      messages,
      abortSignal: signal,
      runtimeContext: undefined,
      toolApproval: undefined,
    });
    signal.throwIfAborted();
    if (decision.kind === 'user-approval') {
      throw new AgentToolApprovalError(
        `Tool "${entry.toolName}" requires approval, which is not supported in stateless completion; use createAgentRuntime`,
        { reason: 'approval-unsupported' },
      );
    }
    const inputPrompt = await evaluateToolNeedsInput({
      tool: entry.tool,
      toolName: entry.toolName,
      toolCallId: entry.raw.toolCallId,
      toolInput: entry.parsedInput,
      messages,
      abortSignal: signal,
    });
    signal.throwIfAborted();
    if (inputPrompt !== undefined) {
      throw new AgentToolInputError(
        `Tool "${entry.toolName}" requires user input, which is not supported in stateless completion; use createAgentRuntime`,
        { reason: 'input-unsupported' },
      );
    }
  }
}
