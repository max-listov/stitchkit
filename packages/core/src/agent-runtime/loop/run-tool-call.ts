import type {
  AgentModelAssistantContentPart,
  AgentModelMessage,
  AgentModelToolContentPart,
  AgentToolModelOutput,
} from '../../agent-parts/model';
import type { AgentProviderEnvelope } from '../../agent-parts/parts';
import type { LocalStepDurability } from '../../durability/contract';
import { createLocalStepDurability } from '../../durability/engine';
import { isAsyncIterable } from '../../internal/typed';
import { isAgentToolError } from '../../tools/agent-tool-error';
import {
  type AgentTool,
  type AgentToolCall,
  type AgentToolSet,
  finalizeAgentToolOutput,
} from '../../tools/agent-tools';
import { isToolExecutionControlError } from '../../tools/execute';
import type {
  AgentStepContentPart,
  AgentStepToolCall,
  AgentStepToolResult,
  AgentToolCallRepairFunction,
} from '../providers/models-driver-step';
import { isToolResultFailure } from '../providers/provider-failure';
import { jsonValue } from '../runtime-internals';
import { AgentToolApprovalError, evaluateToolApprovalPolicy } from './run-approval';
import type { RunExecution } from './run-execution-state';
import { failureThisRuntimeOwns } from './run-failure';
import type { AgentLoopEvent } from './run-loop-events';
import { AgentInvalidToolInputError, AgentUnknownToolError } from './run-tool-errors';
import { createToolProgressReporter } from './run-tool-progress';

export interface RawProviderToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: string;
  readonly providerExecuted?: boolean;
  readonly dynamic?: boolean;
  readonly provider?: AgentProviderEnvelope;
}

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

/** Model-safe wire error text: echoes only typed tool/validation errors, never raw internal throws. */
export function safeToolErrorMessage(error: unknown): string {
  if (
    isAgentToolError(error) ||
    error instanceof AgentUnknownToolError ||
    error instanceof AgentInvalidToolInputError
  ) {
    return error.message;
  }
  return 'Tool execution failed';
}

function parseJsonArgs(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: unknown } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (error) {
    return { ok: false, error };
  }
}

export function defaultToolWireOutput(output: unknown): AgentToolModelOutput {
  if (typeof output === 'string') return { type: 'text', value: output };
  return { type: 'json', value: jsonValue(output ?? null) };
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

export async function resolveToolCallInput(input: {
  raw: RawProviderToolCall;
  tools: AgentToolSet;
  activeTools: readonly string[];
  messages: readonly AgentModelMessage[];
  repairToolCall: AgentToolCallRepairFunction | undefined;
}): Promise<
  | { ok: true; toolName: string; tool: AgentTool; parsedInput: unknown }
  | {
      ok: false;
      kind: 'unknown-tool' | 'invalid-input';
      toolName: string;
      parsedInput: unknown;
      error: AgentUnknownToolError | AgentInvalidToolInputError;
    }
> {
  const activeSet = new Set(input.activeTools);
  const attemptResolve = async (
    name: string,
    rawArgs: string,
  ): Promise<
    | { ok: true; toolName: string; tool: AgentTool; parsedInput: unknown }
    | {
        ok: false;
        kind: 'unknown-tool' | 'invalid-input';
        toolName: string;
        parsedInput: unknown;
        error: AgentUnknownToolError | AgentInvalidToolInputError;
      }
  > => {
    const tool =
      activeSet.has(name) && Object.hasOwn(input.tools, name) ? input.tools[name] : undefined;
    if (!tool) {
      return {
        ok: false,
        kind: 'unknown-tool',
        toolName: name,
        parsedInput: rawArgs,
        error: new AgentUnknownToolError(name, { activeTools: input.activeTools }),
      };
    }
    const json = parseJsonArgs(rawArgs);
    if (!json.ok) {
      return {
        ok: false,
        kind: 'invalid-input',
        toolName: name,
        parsedInput: rawArgs,
        error: new AgentInvalidToolInputError(name, {
          reason: 'invalid-json',
          cause: json.error,
        }),
      };
    }
    if (tool.parseInput) {
      const checked = await tool.parseInput(json.value);
      if (!checked.ok) {
        return {
          ok: false,
          kind: 'invalid-input',
          toolName: name,
          parsedInput: json.value,
          error: new AgentInvalidToolInputError(name, {
            reason: 'validation-failed',
            cause: checked.error,
          }),
        };
      }
      return { ok: true, toolName: name, tool, parsedInput: checked.value };
    }
    return { ok: true, toolName: name, tool, parsedInput: json.value };
  };

  const first = await attemptResolve(input.raw.toolName, input.raw.input);
  if (first.ok || !input.repairToolCall) return first;
  const repaired = await input.repairToolCall({
    toolCall: {
      toolCallId: input.raw.toolCallId,
      toolName: input.raw.toolName,
      input: input.raw.input,
    },
    activeTools: input.activeTools,
    tools: input.tools,
    messages: input.messages,
    error: { kind: first.kind, toolName: first.toolName, cause: first.error },
  });
  if (!repaired) return first;
  // Repaired calls remain bound by `activeTools` so a repair hook cannot bypass inactive-tool fencing.
  return attemptResolve(repaired.toolName, repaired.input);
}

export type SingleToolExecutionOutcome =
  | { readonly ok: true; readonly output: unknown; readonly wireOutput: AgentToolModelOutput }
  | { readonly ok: false; readonly error: unknown; readonly wireOutput: AgentToolModelOutput };

export interface SingleToolExecutionHooks {
  readonly createCallContext: (input: {
    readonly toolName: string;
    readonly toolCallId: string;
    readonly messages: readonly AgentModelMessage[];
    readonly signal: AbortSignal;
  }) => AgentToolCall;
  readonly isFatalError?: (error: unknown) => boolean;
  readonly onPreliminary: (chunk: unknown) => Promise<void>;
  readonly onResult: (output: unknown) => Promise<void>;
  readonly onError: (error: unknown) => Promise<void>;
}

interface SingleToolExecutionBaseInput {
  readonly tool: AgentTool;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly parsedInput: unknown;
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
  const { execution, toolName, toolCallId, parsedInput, emit } = input;
  return {
    createCallContext: ({ messages, signal }) => {
      const durability = buildToolDurability(execution, toolName, toolCallId, signal);
      return {
        toolCallId,
        messages,
        abortSignal: signal,
        ...(durability !== undefined && { durability }),
        reportProgress: createToolProgressReporter(execution, toolName, toolCallId, signal),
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
    onResult: (output) =>
      emit({
        type: 'tool-result',
        toolCallId,
        toolName,
        input: parsedInput,
        output,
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
    const wireOutput = tool.toModelOutput
      ? await tool.toModelOutput({ toolCallId, input: parsedInput, output: finalValue })
      : defaultToolWireOutput(finalValue);
    signal.throwIfAborted();
    succeeded = !isToolResultFailure(finalValue);
    outcome = { ok: true, output: finalValue, wireOutput };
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
    await hooks.onResult(outcome.output);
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
  }
}
