import type {
  AgentModelAssistantContentPart,
  AgentModelMessage,
  AgentModelProviderOptions,
  AgentModelToolContentPart,
} from '../../agent-parts/model';
import type { AgentProviderEnvelope } from '../../agent-parts/parts';
import { isRecord } from '../../internal/typed';
import { type AgentToolError, isAgentToolError } from '../../tools/agent-tool-error';
import type { AgentTool, AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentStepContentPart,
  AgentStepToolCall,
  AgentStepToolResult,
  AgentToolCallRepairFunction,
} from '../providers/models-driver-step';
import { envelopeToProviderOptions } from '../providers/provider-media';
import type { CompleteStreamPart } from './run-complete-types';
import type { AgentLoopEvent } from './run-loop-events';
import type {
  CallSlotResult,
  SingleToolExecutionHooks,
  SingleToolExecutionOutcome,
  StepExecutionCollector,
} from './run-tool-call';
import { type RawProviderToolCall, resolveToolCallInput } from './run-tool-call-input';
import { AgentToolSwitchedOffError, safeToolErrorMessage } from './run-tool-errors';
import type { SwitchedOffToolState } from './run-tool-switch-off';

export interface StepToolExecutionResult {
  readonly assistantParts: AgentModelAssistantContentPart[];
  readonly toolParts: AgentModelToolContentPart[];
  readonly stepContent: AgentStepContentPart[];
  readonly toolCalls: AgentStepToolCall[];
  readonly toolResults: AgentStepToolResult[];
  readonly clientToolCallCount: number;
  readonly settledClientToolCount: number;
}

export function emptyStepToolExecutionResult(): StepToolExecutionResult {
  return collectStepToolExecutionResult([], 0, 0);
}

export function collectStepToolExecutionResult(
  callSlots: readonly CallSlotResult[],
  clientToolCallCount: number,
  settledClientToolCount: number,
): StepToolExecutionResult {
  return {
    assistantParts: callSlots.flatMap((slot) => slot.assistantParts),
    toolParts: callSlots.flatMap((slot) => slot.toolParts),
    stepContent: callSlots.flatMap((slot) => slot.stepContent),
    toolCalls: callSlots.flatMap((slot) => slot.toolCalls),
    toolResults: callSlots.flatMap((slot) => slot.toolResults),
    clientToolCallCount,
    settledClientToolCount,
  };
}

/** Build `SingleToolExecutionHooks` adapting one standalone tool call to `StepToolEventSink`. */
export function createStandaloneToolHooks(
  sink: StepToolEventSink,
  toolCallId: string,
  toolName: string,
  parsedInput: unknown,
): SingleToolExecutionHooks {
  return {
    createCallContext: ({ toolCallId: id, messages, signal }) => ({
      toolCallId: id,
      messages,
      abortSignal: signal,
    }),
    onPreliminary: (chunk) =>
      sink.onToolResult({
        toolCallId,
        toolName,
        input: parsedInput,
        output: chunk,
        preliminary: true,
      }),
    onResult: ({ output }) =>
      sink.onToolResult({
        toolCallId,
        toolName,
        input: parsedInput,
        output,
        preliminary: false,
      }),
    onError: (error) =>
      sink.onToolError({ toolCallId, toolName, input: parsedInput, error }),
  };
}

/** Event adapter hiding `AgentLoopEvent` vs `CompleteStreamPart` differences from the step executor. */
export interface StepToolEventSink {
  onInvalidToolCall(input: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly wireInput: unknown;
    readonly parsedInput: unknown;
    readonly error: unknown;
    readonly provider?: AgentProviderEnvelope;
  }): Promise<void>;
  onValidToolCall(input: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: unknown;
    readonly provider?: AgentProviderEnvelope;
  }): Promise<void>;
  onToolResult(input: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: unknown;
    readonly output: unknown;
    readonly preliminary: boolean;
  }): Promise<void>;
  onToolError(input: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: unknown;
    readonly error: unknown;
  }): Promise<void>;
}

/** Event sink for durable `createAgentRuntime` steps emitting `AgentLoopEvent`. */
export function createDurableStepToolEventSink(
  emit: (event: AgentLoopEvent) => Promise<void>,
): StepToolEventSink {
  return {
    async onInvalidToolCall(call) {
      await emit({
        type: 'tool-call',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.wireInput,
        ...(call.provider !== undefined && { provider: call.provider }),
      });
      await emit({
        type: 'tool-error',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.parsedInput,
        error: call.error,
      });
    },
    onValidToolCall: (call) =>
      emit({
        type: 'tool-call',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        ...(call.provider !== undefined && { provider: call.provider }),
      }),
    onToolResult: (call) => emit({ type: 'tool-result', ...call }),
    onToolError: (call) => emit({ type: 'tool-error', ...call }),
  };
}

/** Event sink for stateless `completeText` / `streamComplete` / `completeObject` steps. */
export function createStandaloneStepToolEventSink(
  onPart:
    | ((part: CompleteStreamPart, waitSignal?: AbortSignal) => void | Promise<void>)
    | undefined,
  waitSignal: AbortSignal,
): StepToolEventSink {
  const emitPart = async (part: CompleteStreamPart): Promise<void> => {
    await onPart?.(part, waitSignal);
  };
  return {
    async onInvalidToolCall(call) {
      await emitPart({
        type: 'tool-call',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.parsedInput,
        invalid: true,
        error: call.error,
        ...(call.provider !== undefined && { provider: call.provider }),
      });
      await emitPart({
        type: 'tool-error',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.parsedInput,
        error: call.error,
      });
    },
    onValidToolCall: (call) =>
      emitPart({
        type: 'tool-call',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        ...(call.provider !== undefined && { provider: call.provider }),
      }),
    onToolResult: (call) =>
      emitPart({
        type: 'tool-result',
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: call.input,
        result: call.output,
        preliminary: call.preliminary,
        providerExecuted: false,
      }),
    onToolError: (call) => emitPart({ type: 'tool-error', ...call }),
  };
}

export interface ParsedClientCall {
  readonly index: number;
  readonly raw: RawProviderToolCall;
  readonly toolName: string;
  readonly tool: AgentTool;
  readonly parsedInput: unknown;
  readonly providerOptions: AgentModelProviderOptions | undefined;
  readonly callRecord: AgentStepToolCall;
}

export interface InvalidClientCall {
  readonly index: number;
  readonly raw: RawProviderToolCall;
  readonly kind: 'unknown-tool' | 'invalid-input';
  readonly toolName: string;
  readonly parsedInput: unknown;
  readonly error: unknown;
  readonly providerOptions: AgentModelProviderOptions | undefined;
}

/** Phase 1: parse, validate, and repair every client tool call without side-effect emissions. */
export async function parseStepClientCalls<TOOLS extends AgentToolSet>(input: {
  readonly clientCalls: readonly RawProviderToolCall[];
  readonly tools: TOOLS;
  readonly activeTools: readonly string[];
  readonly messages: readonly AgentModelMessage[];
  readonly repairToolCall: AgentToolCallRepairFunction | undefined;
  readonly signal: AbortSignal;
  readonly skipIndices?: ReadonlySet<number>;
}): Promise<{ validCalls: ParsedClientCall[]; invalidCalls: InvalidClientCall[] }> {
  const {
    clientCalls,
    tools,
    activeTools,
    messages,
    repairToolCall,
    signal,
    skipIndices,
  } = input;
  const validCalls: ParsedClientCall[] = [];
  const invalidCalls: InvalidClientCall[] = [];
  for (const [index, raw] of clientCalls.entries()) {
    signal.throwIfAborted();
    if (skipIndices?.has(index)) continue;
    const resolved = await resolveToolCallInput({
      raw,
      tools,
      activeTools,
      messages,
      repairToolCall,
    });
    signal.throwIfAborted();
    const providerOptions = envelopeToProviderOptions(raw.provider);
    if (!resolved.ok) {
      invalidCalls.push({
        index,
        raw,
        kind: resolved.kind,
        toolName: resolved.toolName,
        parsedInput: resolved.parsedInput,
        error: resolved.error,
        providerOptions,
      });
      continue;
    }
    validCalls.push({
      index,
      raw,
      toolName: resolved.toolName,
      tool: resolved.tool,
      parsedInput: resolved.parsedInput,
      providerOptions,
      callRecord: {
        type: 'tool-call',
        toolCallId: raw.toolCallId,
        toolName: resolved.toolName,
        input: resolved.parsedInput,
      },
    });
  }
  return { validCalls, invalidCalls };
}

/** Record an unresolvable or schema-invalid tool call into its deterministic call slot and emit. */
export async function recordInvalidToolCall(input: {
  readonly entry: InvalidClientCall;
  readonly callSlot: CallSlotResult;
  readonly collector: StepExecutionCollector;
  readonly sink: StepToolEventSink;
}): Promise<void> {
  const { entry, callSlot, collector, sink } = input;
  const { raw, kind, toolName, parsedInput, error, providerOptions } = entry;
  const wireInput =
    kind === 'invalid-input' ? {} : isRecord(parsedInput) ? parsedInput : {};
  const callRecord: AgentStepToolCall = {
    type: 'tool-call',
    toolCallId: raw.toolCallId,
    toolName,
    input: parsedInput,
    invalid: true,
    error,
  };
  callSlot.toolCalls.push(callRecord);
  callSlot.stepContent.push(callRecord, {
    type: 'tool-error',
    toolCallId: raw.toolCallId,
    toolName,
    input: parsedInput,
    error,
  });
  callSlot.assistantParts.push({
    type: 'tool-call',
    toolCallId: raw.toolCallId,
    toolName,
    input: wireInput,
    ...(providerOptions && { providerOptions }),
  });
  callSlot.toolParts.push({
    type: 'tool-result',
    toolCallId: raw.toolCallId,
    toolName,
    output: { type: 'error-text', value: safeToolErrorMessage(error) },
  });
  await sink.onInvalidToolCall({
    toolCallId: raw.toolCallId,
    toolName,
    wireInput,
    parsedInput,
    error,
    ...(raw.provider !== undefined && { provider: raw.provider }),
  });
  collector.settledClientToolCount += 1;
}

/** Record a validated tool call start into its deterministic call slot and emit. */
export async function recordValidatedCallStart(
  entry: ParsedClientCall,
  callSlot: CallSlotResult,
  sink: StepToolEventSink,
): Promise<void> {
  callSlot.toolCalls.push(entry.callRecord);
  callSlot.stepContent.push(entry.callRecord);
  callSlot.assistantParts.push({
    type: 'tool-call',
    toolCallId: entry.raw.toolCallId,
    toolName: entry.toolName,
    input: entry.parsedInput,
    ...(entry.providerOptions && { providerOptions: entry.providerOptions }),
  });
  await sink.onValidToolCall({
    toolCallId: entry.raw.toolCallId,
    toolName: entry.toolName,
    input: entry.parsedInput,
    ...(entry.raw.provider !== undefined && { provider: entry.raw.provider }),
  });
}

/** Record a call to an already switched-off tool without parsing, repairing, or executing it. */
export async function recordSwitchedOffToolCall(input: {
  readonly raw: RawProviderToolCall;
  readonly switchedOff: SwitchedOffToolState;
  readonly callSlot: CallSlotResult;
  readonly collector: StepExecutionCollector;
  readonly sink: StepToolEventSink;
}): Promise<void> {
  const { raw, switchedOff, callSlot, collector, sink } = input;
  let wireInput: unknown = {};
  try {
    const parsed: unknown = JSON.parse(raw.input);
    if (isRecord(parsed)) wireInput = parsed;
  } catch {
    // Malformed arguments on a switched-off tool stay `{}` so the call fails cleanly.
  }
  const providerOptions = envelopeToProviderOptions(raw.provider);
  const callRecord: AgentStepToolCall = {
    type: 'tool-call',
    toolCallId: raw.toolCallId,
    toolName: raw.toolName,
    input: wireInput,
  };
  callSlot.toolCalls.push(callRecord);
  callSlot.stepContent.push(callRecord);
  callSlot.assistantParts.push({
    type: 'tool-call',
    toolCallId: raw.toolCallId,
    toolName: raw.toolName,
    input: wireInput,
    ...(providerOptions && { providerOptions }),
  });
  await sink.onValidToolCall({
    toolCallId: raw.toolCallId,
    toolName: raw.toolName,
    input: wireInput,
    ...(raw.provider !== undefined && { provider: raw.provider }),
  });
  await recordRefusedToolCall({
    callId: raw.toolCallId,
    toolName: raw.toolName,
    parsedInput: wireInput,
    refusal: new AgentToolSwitchedOffError(raw.toolName, switchedOff),
    callSlot,
    collector,
    sink,
  });
}

/** Record a batch-hook or step-limit refusal with safe error redaction and emit. */
export async function recordRefusedToolCall(input: {
  readonly callId: string;
  readonly toolName: string;
  readonly parsedInput: unknown;
  readonly refusal: AgentToolError | Error;
  readonly callSlot: CallSlotResult;
  readonly collector: StepExecutionCollector;
  readonly sink: StepToolEventSink;
}): Promise<void> {
  const { callId, toolName, parsedInput, refusal, callSlot, collector, sink } = input;
  const wireMessage = safeToolErrorMessage(refusal);
  const safeError =
    isAgentToolError(refusal) || refusal instanceof AgentToolSwitchedOffError
      ? refusal
      : new Error(wireMessage, { cause: refusal });
  await sink.onToolError({
    toolCallId: callId,
    toolName,
    input: parsedInput,
    error: safeError,
  });
  callSlot.stepContent.push({
    type: 'tool-error',
    toolCallId: callId,
    toolName,
    input: parsedInput,
    error: safeError,
  });
  callSlot.toolParts.push({
    type: 'tool-result',
    toolCallId: callId,
    toolName,
    output: { type: 'error-text', value: wireMessage },
  });
  collector.settledClientToolCount += 1;
}

/** Record one settled `runSingleToolExecution` outcome into its deterministic call slot. */
export function recordToolExecutionOutcome(input: {
  readonly callId: string;
  readonly toolName: string;
  readonly parsedInput: unknown;
  readonly outcome: SingleToolExecutionOutcome;
  readonly callSlot: CallSlotResult;
  readonly collector: StepExecutionCollector;
}): void {
  const { callId, toolName, parsedInput, outcome, callSlot, collector } = input;
  collector.settledClientToolCount += 1;
  if (outcome.ok) {
    const resultRecord: AgentStepToolResult = {
      type: 'tool-result',
      toolCallId: callId,
      toolName,
      input: parsedInput,
      output: outcome.output,
    };
    callSlot.toolResults.push(resultRecord);
    callSlot.stepContent.push(resultRecord);
  } else {
    callSlot.stepContent.push({
      type: 'tool-error',
      toolCallId: callId,
      toolName,
      input: parsedInput,
      error: outcome.error,
    });
  }
  callSlot.toolParts.push({
    type: 'tool-result',
    toolCallId: callId,
    toolName,
    output: outcome.wireOutput,
  });
}
