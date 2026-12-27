/**
 * The contract between the one loop of model steps (`run-step-loop.ts`) and its two entries:
 * the state it carries, the call it hands over, and the {@link StepLoopPort} each entry
 * implements — standalone in `run-complete-port.ts`, the runtime in `run-model-steps.ts`.
 */
import type { AgentInstructions, AgentModelMessage } from '../../agent-parts/model';
import type { AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentModelDriver,
  AgentModelFinishReason,
  AgentModelFunctionToolSpec,
  AgentModelRequest,
  AgentModelStreamPart,
  AgentModelToolSpec,
  AgentStepTimings,
} from '../providers/models-driver';
import type {
  AgentPrepareStepInput,
  AgentPrepareStepResult,
  AgentStepResult,
  AgentToolCallRepairFunction,
} from '../providers/models-driver-step';
import type { AgentProviderFailure } from '../providers/provider-failure';
import type { AgentUsage } from '../schemas';
import type { ConsumedStepStream } from './provider-stream-segments';
import type { AgentRetryPolicy } from './retry-policy';
import type { ContinuationOutcome } from './run-step-prepare';
import type { HeldStepTextSegmentOverride } from './run-stream-step-text';
import type { StepToolExecutionMode } from './run-tool-executor';
import type { StepToolExecutionResult } from './run-tool-slots';
import type {
  AgentToolSwitchOffPolicy,
  ToolSwitchOffTracker,
} from './run-tool-switch-off';

/**
 * How long a provider stream may produce nothing before the call ends as `timeout`, when the
 * caller set nothing — the same in the runtime and in standalone completions. Without it a
 * provider that stops sending holds the caller forever; `null` turns the deadline off.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** The idle deadline a caller's `idleTimeoutMs` stands for: the default, a value, or none. */
export function resolveIdleTimeoutMs(
  declared: number | null | undefined,
): number | undefined {
  return declared === null ? undefined : (declared ?? DEFAULT_IDLE_TIMEOUT_MS);
}

/** The model a step ran on, as its records name it. */
export interface StepModel {
  readonly modelId: string;
  readonly provider: string;
}

/** One provider call of one step, as the loop hands it to the port. */
export interface StepCall {
  readonly stepNumber: number;
  readonly attempt: number;
  readonly callId: string;
  readonly driver: AgentModelDriver;
  readonly request: AgentModelRequest;
  readonly stepModel: StepModel;
  /** The loop's retry decision for a failure the stream reports in-band; `true` means drain and retry. */
  readonly retryOnFailure: (error: unknown) => Promise<boolean>;
}

/** What one provider call ended in. */
export type StepCallOutcome =
  | {
      readonly kind: 'finished';
      readonly consumed: ConsumedStepStream;
      readonly stepStartedAt: number;
      readonly responseFinishedAt: number;
    }
  /** An in-band failure the port did not record; the loop decides on a retry. */
  | { readonly kind: 'failed'; readonly error: unknown; readonly usage?: AgentUsage }
  /** An in-band failure `retryOnFailure` accepted; the stream was drained. */
  | { readonly kind: 'retrying'; readonly usage?: AgentUsage }
  /** The port ended the run itself (an abort or a recorded terminal error). */
  | { readonly kind: 'ended' };

/** A discarded call, as `onAttemptDiscarded` and the port's records describe it. */
export interface DiscardedStepCall {
  readonly attempt: number;
  readonly model?: StepModel;
  readonly error: unknown;
  readonly failure: AgentProviderFailure;
  readonly usage?: AgentUsage;
}

/** What the loop carries from step to step. */
export interface StepLoopState {
  currentMessages: AgentModelMessage[];
  responseMessages: AgentModelMessage[];
  steps: AgentStepResult[];
  /** Usage of recorded steps. */
  stepUsage: AgentUsage | undefined;
  /** Usage of discarded calls. */
  discardedUsage: AgentUsage | undefined;
  lastFinishReason: AgentModelFinishReason;
  carriedInstructions: AgentInstructions;
  continuationInstructions: AgentInstructions | undefined;
  /** The spare that answered after a failover; later steps stay with it. */
  committedDriver?: AgentModelDriver | undefined;
  /** Per-answer consecutive failure tracker when `switchOffTool` is configured. */
  toolSwitchOff?: ToolSwitchOffTracker | undefined;
}

/** The finished step the port publishes. */
export interface RecordedStep {
  readonly stepNumber: number;
  readonly stepResult: AgentStepResult;
  readonly resolvedResponseId: string;
  readonly consumed: ConsumedStepStream;
  readonly finishPart: Extract<AgentModelStreamPart, { type: 'finish' }>;
  readonly timings: AgentStepTimings;
  readonly stepUsage: AgentUsage;
}

/** Everything the two entries do differently around the one loop. */
export interface StepLoopPort<CONTEXT, TOOLS extends AgentToolSet> {
  readonly tools: TOOLS | undefined;
  readonly baseDriver: AgentModelDriver;
  readonly initialMessages: readonly AgentModelMessage[];
  readonly initialInstructions: AgentInstructions;
  readonly signal: AbortSignal;
  readonly repairToolCall: AgentToolCallRepairFunction | undefined;
  readonly switchOffTool?: AgentToolSwitchOffPolicy;
  readonly retry: AgentRetryPolicy | undefined;
  /** Spare drivers tried in order while {@link StepLoopPort.canTakeOver} allows it. */
  readonly fallbackDrivers?: readonly AgentModelDriver[];
  readonly onAttemptDiscarded?: (input: {
    readonly attempt: number;
    readonly model?: StepModel;
    readonly reason: AgentProviderFailure['reason'];
    readonly error: unknown;
    readonly usage?: AgentUsage;
  }) => void | Promise<void>;
  readonly toolMode: StepToolExecutionMode<CONTEXT, TOOLS>;
  startStep(): Promise<void>;
  prepareStep(
    input: AgentPrepareStepInput<TOOLS>,
  ): Promise<AgentPrepareStepResult<TOOLS> | undefined>;
  takeInjectedMessages(): Promise<AgentModelMessage[]>;
  stepModel(driver: AgentModelDriver): StepModel;
  newCallId(): string;
  /** Admit and record one call before it is sent; returns the driver that sends it. */
  openCall(input: {
    readonly stepNumber: number;
    readonly attempt: number;
    readonly callId: string;
    readonly stepModel: StepModel;
    readonly driver: AgentModelDriver;
    readonly instructions: AgentInstructions;
    readonly messages: readonly AgentModelMessage[];
  }): Promise<AgentModelDriver>;
  buildRequest(input: {
    readonly prepared: AgentPrepareStepResult<TOOLS> | undefined;
    readonly instructions: AgentInstructions;
    readonly messages: readonly AgentModelMessage[];
    readonly specs: readonly AgentModelToolSpec[];
    readonly deferredSpecs: readonly AgentModelFunctionToolSpec[];
    readonly callId: string;
    readonly stepNumber: number;
  }): AgentModelRequest;
  streamCall(call: StepCall): Promise<StepCallOutcome>;
  /** Whether the call in flight already carried a provider-executed tool call or a tool result. */
  callInvokedTool(): boolean;
  /** Whether a spare may still take this step over: `false` once a reader has part of the answer. */
  canTakeOver?(stepNumber: number): boolean;
  /** Whether this failure is one a spare model can help with. */
  canFallbackOnError?(error: unknown): boolean;
  /** Why the text a model finished with is not the answer asked for; read while a spare is left. */
  refuseAnswer?(answer: {
    readonly consumed: ConsumedStepStream;
    readonly finishPart: Extract<AgentModelStreamPart, { type: 'finish' }>;
    readonly steps: readonly AgentStepResult[];
  }): Error | undefined;
  /** A call that ended without `finish`: the port ends the run, or throws the cut. */
  missingFinish(consumed: ConsumedStepStream, driver: AgentModelDriver): Promise<'ended'>;
  decideRetry(input: {
    readonly error: unknown;
    readonly attempt: number;
    readonly failure: AgentProviderFailure;
    readonly elapsedMs: number;
  }): Promise<{ readonly retry: boolean; readonly delayMs: number }>;
  /** Withdraw what the discarded call left (before `onAttemptDiscarded`). */
  discardCall(call: DiscardedStepCall): Promise<void>;
  /** Tell readers the discarded call's output is withdrawn (after `onAttemptDiscarded`, before the pause). */
  announceDiscard(call: DiscardedStepCall): Promise<void>;
  /** Tell readers the next call starts (after the pause; not when the run stopped during it). */
  announceRetry(call: DiscardedStepCall): Promise<void>;
  /** The error a refused retry ends in; `usage` is every recorded step and call so far. */
  refuseRetry(input: {
    readonly error: unknown;
    readonly attempts: readonly DiscardedStepCall[];
    readonly usage: AgentUsage | undefined;
  }): unknown;
  stepTextOverrides(input: {
    readonly finishPart: Extract<AgentModelStreamPart, { type: 'finish' }>;
    readonly consumed: ConsumedStepStream;
    readonly toolExecution: StepToolExecutionResult;
  }): Promise<readonly HeldStepTextSegmentOverride[] | undefined>;
  finishStep(step: RecordedStep): Promise<void>;
  /** Whether a stop rule ends the loop after a step that could continue. */
  shouldStop(steps: readonly AgentStepResult[]): Promise<boolean>;
  /** What follows the last step: stop, or a continuation message. */
  afterLastStep(state: StepLoopState): Promise<ContinuationOutcome>;
}

/** How the loop ended: every step ran, or the port ended the run itself. */
export type StepLoopEnd = 'completed' | 'ended';
