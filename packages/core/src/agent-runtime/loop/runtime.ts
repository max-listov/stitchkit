import type { z } from 'zod';
import type { AgentGeneratedFile, AgentModelMessage } from '../../agent-parts/model';
import type { LocalStepDurability } from '../../durability/engine';
import { assertNonNegativeSafeInteger } from '../../internal/positive-integer';
import type { ToolGate } from '../../tools/access';
import type { AgentToolSet } from '../../tools/agent-tools';
import type { AgentRuntimeEvent, AgentRuntimePublisher } from '../events';
import type { AgentCompactionResult } from '../history/compaction';
import type { AgentHistoryProjectionOptions } from '../history/history';
import type { ModelInvocationTrace } from '../invocation-schema';
import type { ComposedAgentPrompt } from '../prompt';
import type {
  AgentTerminalAcceptanceDecision,
  AgentTerminalAcceptanceInput,
} from '../protocol';
import type { AgentModelDescriptor, AgentResolvedModel } from '../providers/models';
import type {
  AgentPrepareStepInput,
  AgentPrepareStepResult,
  AgentStepResult,
  AgentStepToolCallBatchHook,
  AgentToolApprovalConfiguration,
  AgentToolCallRepairFunction,
} from '../providers/models-driver-step';
import type { AgentProviderFailureReason } from '../providers/provider-failure';
import type { AgentRuntimeResult } from '../runtime-result';
import type {
  AgentAssistantPlaceholder,
  AgentJsonObjectSchema,
  AgentMessage,
  AgentMessagePart,
  AgentRun,
  AgentSnapshot,
  AgentUsage,
  AgentUsageValue,
} from '../schemas';
import type { AgentChildManager } from '../stores/children';
import type {
  AgentRecoverableDescriptor,
  AgentRuntimeStore,
  AgentStoreMutationResult,
} from '../stores/store';
import type { AgentHistoryEvidencePolicy } from '../terminal-status';
import type {
  AgentInputPolicy,
  AgentSessionCloseOptions,
  AgentSessionCloseResult,
  AgentStopReason,
} from './coordinator';
import type { ModelInvocationLedger } from './invocations';
import type { AgentObservability } from './observability';
import type { AgentQuietWindow } from './quiet-window';
import type { AgentRetryPolicy } from './retry-policy';
import type { AgentStepBarriers } from './run-step-barriers';
import type { AgentStepSpend } from './run-step-spend';
import type { AgentToolSwitchOffPolicy } from './run-tool-switch-off';
import { abandonAgentRun, closeAgentRuntime, interruptAgentRun } from './runtime-control';
import { recoverAgentRuns, resumeAgentRun } from './runtime-recovery';
import { createAgentRuntimeState } from './runtime-state';
import { submitAgentInput } from './runtime-submit';
import type { AnyAgentStateSlot } from './state-slots';

export interface AgentRuntimeProtocolInput<CONTEXT> {
  parseContext(input: unknown): CONTEXT;
  parseInputMetadata(input: unknown): z.infer<typeof AgentJsonObjectSchema>;
  parsePart(input: unknown): AgentMessagePart;
  acceptTerminal?(
    input: AgentTerminalAcceptanceInput,
  ): AgentTerminalAcceptanceDecision | Promise<AgentTerminalAcceptanceDecision>;
}

export interface AgentRuntimeInput {
  conversationId: string;
  idempotencyKey: string;
  context: unknown;
  parts: readonly AgentMessagePart[];
  metadata?: unknown;
  recordIds?: AgentRuntimeRecordIds;
  /** Tool-role input is reserved for durable approval or user-input continuations. */
  role?: 'user' | 'tool';
}

export interface AgentRuntimeRecordIds {
  inputMessageId: string;
  runId: string;
  assistantMessageId: string;
}

export interface AgentRuntimeAdmission {
  inputMessageId: string;
  runId: string;
  assistantMessageId: string;
  input: AgentMessage;
  run: AgentRun;
  assistant: AgentAssistantPlaceholder | AgentMessage;
  snapshotVersion: number;
}

export interface AgentRuntimeRecoveryInput {
  conversationId: string;
  runId: string;
  context: unknown;
  conversationKey?: string;
}

export type AgentRuntimeRecoveryDecision =
  | { action: 'resume' }
  | { action: 'skip' }
  | { action: 'requeue'; replaySafe: true }
  | { action: 'abandon'; staleOwner: true };

export interface AgentRuntimeRecoverOptions<CONTEXT> {
  resolveContext(input: AgentRecoverableDescriptor): CONTEXT | Promise<CONTEXT>;
  decide?(
    input: AgentRecoverableDescriptor,
  ): AgentRuntimeRecoveryDecision | Promise<AgentRuntimeRecoveryDecision>;
  pageSize?: number;
  maxRuns?: number;
  signal?: AbortSignal;
}

export interface AgentRuntimeRecoveryOutcome {
  conversationId: string;
  runId: string;
  outcome: 'resumed' | 'requeued' | 'abandoned' | 'skipped' | 'failed';
  error?: unknown;
  /** Terminal execution result for work handed to the local coordinator. */
  result?: Promise<AgentRuntimeResult>;
}

export interface AgentRuntimeInterruptInput {
  conversationId: string;
  runId: string;
  conversationKey?: string;
}

/**
 * Operator evidence for terminalizing one run whose former executor is known
 * to be gone. The revision makes that evidence stale-safe: a run that moved
 * after the operator read it is not closed.
 */
export interface AgentRuntimeAbandonInput {
  conversationId: string;
  runId: string;
  expectedRevision: number;
  staleOwner: true;
}

/**
 * How full the model's context is, as the runtime knows it.
 *
 * The runtime is the only party that knows: the consumer counts what it sends,
 * the provider reports what it received, and neither sees both. Observed
 * consequence of not saying: a model ran to a hard context overflow without
 * changing its behaviour on a single step before it, because nothing had told
 * it there was a limit approaching.
 *
 * `usedTokens` is the **prompt size of the last completed step**, not the run's
 * cumulative usage: cumulative input tokens count every step's prompt again and
 * are several times the context fill. Before any step completes there is no
 * provider-reported number and the value is `unavailable` — which is a
 * different fact from zero, and is reported as one.
 *
 * No fraction is exposed. Dividing is one line at the point of rendering, and a
 * quotient of an estimated numerator would need its own provenance to be honest
 * about what it is. The output reserve is not here either: the runtime does not
 * choose it — the consumer's prompt budget does — and reporting a number this
 * layer does not own would be a second copy that can disagree.
 */
export interface AgentContextUsage {
  usedTokens: AgentUsageValue;
  contextWindow: number;
}

export interface AgentRuntimeRunContext<CONTEXT> {
  context: CONTEXT;
  run: AgentRun;
  signal: AbortSignal;
  toolFenceLifecycle: ToolGate;
  /**
   * Absent until a model is resolved for the run; then present on every step,
   * with `usedTokens.provenance === 'unavailable'` until the first step lands.
   */
  contextUsage?: AgentContextUsage;
  /**
   * Absent until a model is resolved for the run; carries the resolved model
   * descriptor and `AgentModelDriver`.
   */
  selectedModel?: AgentResolvedModel;
}

export type AgentRuntimePrepareStep<
  CONTEXT,
  TOOLS extends AgentToolSet = AgentToolSet,
> = (
  input: AgentPrepareStepInput<TOOLS> & AgentRuntimeRunContext<CONTEXT>,
) =>
  | AgentPrepareStepResult<TOOLS>
  | undefined
  | void
  | Promise<AgentPrepareStepResult<TOOLS> | undefined>
  | Promise<void>;

export interface AgentRuntimeConfig<CONTEXT, TOOLS extends AgentToolSet = AgentToolSet> {
  protocol: AgentRuntimeProtocolInput<CONTEXT>;
  store: AgentRuntimeStore;
  /** Opt into shared completion/agent receipts using this same store. */
  invocations?: {
    ledger: ModelInvocationLedger;
    trace(input: {
      context: NoInfer<CONTEXT>;
      conversationId: string;
      run: AgentRun;
    }): ModelInvocationTrace | Promise<ModelInvocationTrace>;
  };
  /** Tool-call durability; the host retains process placement and cross-process run leases. */
  durability?:
    | true
    | ((input: {
        store: AgentRuntimeStore;
        conversationId: string;
        runId: string;
        toolName: string;
        toolCallId: string;
        signal?: AbortSignal;
      }) => LocalStepDurability);
  models: {
    preflight?(input: {
      context: NoInfer<CONTEXT>;
      conversationId: string;
    }): void | Promise<void>;
    resolve(input: {
      context: NoInfer<CONTEXT>;
      conversationId: string;
      run: AgentRun;
      snapshot: AgentSnapshot;
    }): AgentResolvedModel | Promise<AgentResolvedModel>;
  };
  prompt(input: {
    context: NoInfer<CONTEXT>;
    signal: AbortSignal;
    event: 'session.started' | 'turn.started';
    model: AgentResolvedModel;
    snapshot: AgentSnapshot;
  }): ComposedAgentPrompt | Promise<ComposedAgentPrompt>;
  tools(input: AgentRuntimeRunContext<NoInfer<CONTEXT>>): TOOLS | Promise<TOOLS>;
  runs?: {
    key?(input: AgentRuntimeInput): string;
    inputPolicy?: AgentInputPolicy | ((input: AgentRuntimeInput) => AgentInputPolicy);
    coalescePending?: boolean;
    /**
     * Optional quiet window before starting a queued run. Returning `{ quietMs, maxMs }` holds
     * execution (never durable recording) so follow-up human messages for the same conversation
     * join the same run via `coalesceIntoRunId`. Returning `undefined` starts immediately.
     */
    quietWindow?(input: AgentRuntimeInput): AgentQuietWindow | undefined;
  };
  loop?: {
    maxSteps?: number;
    checkpointEveryEvents?: number;
    /**
     * How long the provider stream may produce nothing before the run is ended
     * as `timeout`. Default 60 000; `null` disables it.
     * Starts at the provider-call boundary and pauses during local tool execution.
     * Preparation and approval waiting are outside this clock; tool deadlines are host-owned.
     *
     * There used to be no default, so a hung provider held the conversation's
     * lane forever — the guide states the consequence itself ("a hung
     * predecessor blocks the lane") without saying that the out-of-the-box
     * setting is the one that produces it. `maxSteps` bounds steps, not a
     * single stalled one.
     */
    idleTimeoutMs?: number | null;
    /**
     * Hard wall-clock deadline for the entire run, in milliseconds. Unlike `idleTimeoutMs`,
     * this clock never pauses during tool execution or resets on provider output.
     * Omit or pass `null` to disable.
     */
    maxDurationMs?: number | null;
    /**
     * Prepare each provider step. Throw `AgentContextOverflowError` when the
     * application can prove the assembled step exceeds the model budget.
     */
    prepareStep?: AgentRuntimePrepareStep<NoInfer<CONTEXT>, NoInfer<TOOLS>>;
    /** First-class hook to rewrite an inactive, unknown or invalid tool call before execution. */
    repairToolCall?: AgentToolCallRepairFunction;
    /** Switch off a single tool for the rest of the answer after consecutive identical failures. */
    switchOffTool?: AgentToolSwitchOffPolicy;
    stopPolicies?: readonly AgentRuntimeStopPolicy<NoInfer<CONTEXT>>[];
    toolApproval?: AgentToolApprovalConfiguration<NoInfer<TOOLS>, NoInfer<CONTEXT>>;
    /** Enables WebCrypto HMAC-SHA256 binding between approval request and exact tool call/input. */
    toolApprovalSecret?: string | Uint8Array;
    /**
     * Enables WebCrypto HMAC-SHA256 binding between `tool-input-request` and the exact tool call,
     * input, prompt, and questions. Defaults to `toolApprovalSecret` when omitted.
     */
    toolInputSecret?: string | Uint8Array;
    /** Retry provider stream failures only before any tool call in that attempt. */
    retry?: AgentRetryPolicy;
    /** Guards on each model step: call count, call order by entity, reasoning, text after tools. */
    stepBarriers?: AgentStepBarriers;
    /** Maximum terminal continuations allowed when `protocol.acceptTerminal` returns `continue`. Default 3. */
    maxContinuations?: number;
    /** Whole-step policy hook invoked once all tool calls on a step are parsed and validated. */
    beforeStepToolCalls?: AgentStepToolCallBatchHook<NoInfer<CONTEXT>>;
    /** Invoked when a provider attempt is discarded for retry, with its failure and any billed usage. */
    onAttemptDiscarded?(input: {
      readonly attempt: number;
      readonly model?: { readonly provider: string; readonly modelId: string };
      readonly reason: AgentProviderFailureReason;
      /** What the attempt failed with, for your log; an `AgentProviderError` names status and request. */
      readonly error: unknown;
      readonly usage?: AgentUsage;
    }): void | Promise<void>;
    /** Invoked when a provider announces the start of a streamed tool-call input block. */
    onToolInputStart?(input: {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly providerExecuted?: boolean;
    }): void | Promise<void>;
  };
  history?: {
    compact?(input: {
      conversationId: string;
      store: AgentRuntimeStore;
      signal: AbortSignal;
      context: NoInfer<CONTEXT>;
      model: AgentModelDescriptor;
      tools: NoInfer<TOOLS>;
    }): AgentCompactionResult | Promise<AgentCompactionResult>;
    project?(
      messages: readonly AgentMessage[],
      context: { readonly tools: NoInfer<TOOLS> },
    ): AgentModelMessage[] | Promise<AgentModelMessage[]>;
    resolveFile?: AgentHistoryProjectionOptions['resolveFile'];
    resolveToolModelOutput?: AgentHistoryProjectionOptions['resolveToolModelOutput'];
    unresolvedFile?: AgentHistoryProjectionOptions['unresolvedFile'];
    interruptedAssistant?: AgentHistoryProjectionOptions['interruptedAssistant'];
    evidencePolicy?: AgentHistoryEvidencePolicy;
  };
  /** Durable state injected on every provider request, including after compaction. */
  stateSlots?: readonly AnyAgentStateSlot[];
  /**
   * Children of a conversation stop when their parent's run does.
   *
   * Given, the executor calls `stopChildren` after a run of the parent
   * conversation is interrupted, cancelled, timed out or shut down — after
   * the parent's terminal is durable, so the cascade can never undo it.
   */
  children?: Pick<AgentChildManager, 'stopChildren'>;
  publish?: AgentRuntimePublisher;
  onPublishError?(input: {
    event: AgentRuntimeEvent;
    error: unknown;
  }): void | Promise<void>;
  /**
   * Observe each billed step (model step, abandoned retry attempt, or
   * compaction) after its ledger record is written. Awaited up to
   * `stepSpendTimeoutMs` (default 5 000 ms): the run does not go on to its
   * next step, or retry a discarded attempt, until this settles, so a slow
   * hook adds its time to every step. Throws and timeouts never fail the run
   * and are reported through `onStepSpendError` and `observe`.
   */
  onStepSpend?(
    input: AgentStepSpend & AgentRuntimeRunContext<NoInfer<CONTEXT>>,
  ): void | Promise<void>;
  /**
   * Diagnostic callback invoked when `onStepSpend` throws or exceeds its timeout. Awaited
   * up to the same `stepSpendTimeoutMs`; a throw or timeout of its own is carried on the
   * `step-finished` event as `reportFailed`.
   */
  onStepSpendError?(input: {
    spend: AgentStepSpend;
    error: unknown;
  }): void | Promise<void>;
  /** Maximum milliseconds to await `onStepSpend` before detaching. Default 5 000 ms. */
  stepSpendTimeoutMs?: number;
  observe?: AgentObservability;
  persistGeneratedFile?(
    file: AgentGeneratedFile,
  ):
    | { reference: string; filename?: string }
    | Promise<{ reference: string; filename?: string }>;
  generateId?: () => string;
  now?: () => Date;
}

/**
 * A rule that ends the run at a step boundary. `when` sees the steps so far and the
 * same run context `prepareStep` sees, so a rule that depends on its run reads it
 * here instead of keeping a map of its own keyed by run.
 */
export interface AgentRuntimeStopPolicy<CONTEXT = unknown> {
  name: string;
  when: (
    input: {
      readonly steps: readonly AgentStepResult[];
    } & AgentRuntimeRunContext<CONTEXT>,
  ) => boolean | Promise<boolean>;
}

export interface AgentRuntime<CONTEXT = unknown> {
  submit(input: AgentRuntimeInput): {
    accepted: Promise<void>;
    admission: Promise<AgentRuntimeAdmission>;
    result: Promise<AgentRuntimeResult>;
  };
  resume(input: AgentRuntimeRecoveryInput): {
    accepted: Promise<void>;
    result: Promise<AgentRuntimeResult>;
  };
  interrupt(input: AgentRuntimeInterruptInput): Promise<AgentStoreMutationResult>;
  abandon(input: AgentRuntimeAbandonInput): Promise<AgentStoreMutationResult>;
  recover(
    options: AgentRuntimeRecoverOptions<CONTEXT>,
  ): Promise<readonly AgentRuntimeRecoveryOutcome[]>;
  stop(conversationKey: string, reason?: AgentStopReason): boolean;
  /**
   * Stop accepting local work and wind down what is running.
   *
   * The result says what happened rather than implying it: `settled` when every
   * in-flight run finished, `timedOut` with `remaining` when the force budget
   * expired first. Only omitting `forceTimeoutMs` guarantees no run is still in
   * flight on return — naming one is a decision to stop waiting.
   */
  close(options?: AgentSessionCloseOptions): Promise<AgentSessionCloseResult>;
}

/**
 * The runtime is wiring: its state is built once, and each entry point is a
 * phase in its own module taking that state — submission (`runtime-submit`),
 * recovery (`runtime-recovery`), and run control and close (`runtime-control`).
 */
/**
 * Refuse a composition that cannot run a single turn, when it is made.
 *
 * The types require these members, but a runtime composed in JavaScript, or one whose types were
 * never checked before `bun run`, reaches the first run without them — and the run ended
 * `runtime_failure` with nothing on the caller's side to say which member was missing.
 */
function assertRuntimeComposition<CONTEXT, TOOLS extends AgentToolSet>(
  config: AgentRuntimeConfig<CONTEXT, TOOLS>,
): void {
  const missing = [
    typeof config.protocol === 'object' && config.protocol !== null
      ? undefined
      : 'protocol',
    typeof config.store === 'object' && config.store !== null ? undefined : 'store',
    typeof config.models?.resolve === 'function' ? undefined : 'models.resolve',
    typeof config.prompt === 'function' ? undefined : 'prompt',
    typeof config.tools === 'function' ? undefined : 'tools',
  ].filter((name) => name !== undefined);
  if (missing.length > 0) {
    throw new TypeError(`createAgentRuntime: missing ${missing.join(', ')}`);
  }
}

export function createAgentRuntime<CONTEXT, TOOLS extends AgentToolSet>(
  config: AgentRuntimeConfig<CONTEXT, TOOLS>,
): AgentRuntime<CONTEXT> {
  assertRuntimeComposition(config);
  assertNonNegativeSafeInteger(
    'loop.maxContinuations',
    config.loop?.maxContinuations,
    RangeError,
  );
  const state = createAgentRuntimeState(config);
  return {
    submit: (rawInput) => submitAgentInput(state, rawInput),
    resume: (rawInput) => resumeAgentRun(state, rawInput),
    interrupt: (input) => interruptAgentRun(state, input),
    abandon: (input) => abandonAgentRun(state, input),
    recover: (options) => recoverAgentRuns(state, options),
    stop: (conversationKey, reason) => {
      state.quietWindows.closeKey(conversationKey);
      return state.coordinator.stop(conversationKey, reason);
    },
    close: (options = {}) => closeAgentRuntime(state, options),
  };
}
