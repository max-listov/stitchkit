import { z } from 'zod';
import type { AgentInputAnswer, AgentInputQuestion } from '../../agent-parts/input';
import type { AgentCacheControl } from '../../agent-parts/model';
import type { AgentToolSet } from '../../tools/agent-tools';
import type { AgentRuntimeEvent } from '../events';
import type {
  AgentRuntime,
  AgentRuntimeConfig,
  AgentRuntimeRunContext,
} from '../loop/runtime';
import type { AgentPromptBudget, AgentTokenCount } from '../prompt';
import { AgentModelDescriptorSchema, type AgentResolvedModel } from '../providers/models';
import type { AgentRun, AgentSnapshot } from '../schemas';
import {
  AgentInstructionFileSchema,
  AgentInstructionMissingSkillSchema,
  type AgentInstructionSnapshot,
  AgentOpenedSkillFileSchema,
  AgentSkillCatalogEntrySchema,
} from './harness-instructions';

/** Audit-safe instruction evidence carried on `AgentHarnessProfileEvent` (no file text). */
export const AgentHarnessAppliedInstructionsSchema = z
  .object({
    revision: z.string().min(1),
    rules: z.array(AgentInstructionFileSchema),
    catalog: z.array(AgentSkillCatalogEntrySchema),
    skipped: z.array(z.string().min(1)),
    opened: z.array(AgentOpenedSkillFileSchema),
    missing: z.array(AgentInstructionMissingSkillSchema),
  })
  .strict();

/** Audit-safe instruction metadata applied to a harness run. */
export type AgentHarnessAppliedInstructions = z.infer<
  typeof AgentHarnessAppliedInstructionsSchema
>;

/** Profile event emitted once per run with the resolved model, instruction evidence, and tools. */
export const AgentHarnessProfileEventSchema = z
  .object({
    schemaVersion: z.literal(1),
    type: z.literal('profile-applied'),
    conversationId: z.string().min(1),
    runId: z.string().min(1),
    model: AgentModelDescriptorSchema,
    instructions: AgentHarnessAppliedInstructionsSchema,
    toolNames: z.array(z.string().min(1)),
  })
  .strict();

/** Profile event delivered to `HeadlessAgentHarnessConfig.onProfile`. */
export type AgentHarnessProfileEvent = z.infer<typeof AgentHarnessProfileEventSchema>;

export interface HeadlessAgentModelResolver<CONTEXT> {
  preflight?(input: { context: CONTEXT; conversationId: string }): void | Promise<void>;
  resolve(input: {
    context: CONTEXT;
    conversationId: string;
    run: AgentRun;
    snapshot: AgentSnapshot;
  }): AgentResolvedModel | Promise<AgentResolvedModel>;
}

/** Run context delivered to `HeadlessAgentHarnessConfig.tools`, carrying the run's loaded instructions. */
export interface HeadlessAgentToolContext<CONTEXT>
  extends AgentRuntimeRunContext<CONTEXT> {
  readonly instructions: AgentInstructionSnapshot;
}

/** Per-run rules and skills loader plus app-owned framing for `createHeadlessAgentHarness`. */
export interface HeadlessAgentInstructionsConfig<CONTEXT> {
  /** Load the run's rules and skill catalog once at the start of the run. */
  load(input: {
    readonly context: CONTEXT;
    readonly signal: AbortSignal;
    readonly conversationId: string;
    readonly run: AgentRun;
  }): AgentInstructionSnapshot | Promise<AgentInstructionSnapshot>;
  /** App-owned stable text prepended ahead of loaded rules and the skill catalog. */
  preamble?(input: {
    readonly context: CONTEXT;
    readonly instructions: AgentInstructionSnapshot;
    readonly model: AgentResolvedModel;
  }): string | Promise<string>;
  /** App-owned per-step text appended after opened skills (e.g. gating on `instructions.opened()`). */
  stepInstructions?(input: {
    readonly context: CONTEXT;
    readonly instructions: AgentInstructionSnapshot;
    readonly stepNumber: number;
  }): string | Promise<string>;
  /** Cache breakpoint applied to the stable system block (`{ type: 'ephemeral' }` by default; `false` disables). */
  cacheControl?: AgentCacheControl | false;
  estimateTokens?(text: string): AgentTokenCount | Promise<AgentTokenCount>;
}

export interface HeadlessAgentHarnessConfig<
  CONTEXT,
  TOOLS extends AgentToolSet = AgentToolSet,
> extends Omit<AgentRuntimeConfig<CONTEXT, TOOLS>, 'models' | 'prompt' | 'tools'> {
  models: HeadlessAgentModelResolver<NoInfer<CONTEXT>>;
  /** Rules and skills loaded fresh once per run, restored across compaction, and updated between steps. */
  instructions?: HeadlessAgentInstructionsConfig<NoInfer<CONTEXT>>;
  tools(input: HeadlessAgentToolContext<NoInfer<CONTEXT>>): TOOLS | Promise<TOOLS>;
  promptBudget(input: {
    context: NoInfer<CONTEXT>;
    contextWindow: number;
  }): AgentPromptBudget | Promise<AgentPromptBudget>;
  /** Parent-owned children expose requests through pendingApprovals and pendingInputs only, not presentation events/snapshots. */
  blockingPresentation?: 'local' | 'parent';
  onProfile?(event: AgentHarnessProfileEvent): void | Promise<void>;
  onProfileError?(input: {
    event: AgentHarnessProfileEvent;
    error: unknown;
  }): void | Promise<void>;
  /**
   * Response-time authorization. It runs before a decision is written and may
   * reject a responder without dropping the pending request, so a later valid
   * responder can still answer. Absent means the signed request alone
   * authorizes the response, exactly as before. → ADR 0177
   */
  authorizeApprovalResponse?(
    input: AgentHarnessApprovalAuthorization,
  ):
    | AgentHarnessApprovalAuthorizationResult
    | Promise<AgentHarnessApprovalAuthorizationResult>;
  /**
   * Response-time authorization for structured user-input answers (`respondToInput` / `respond-input`).
   * Runs before prompt-question validation and before any durable write; returning `rejected` appends
   * an `input/response-rejected` audit event, throws `AgentHarnessInputRejectedError`, and leaves
   * the pending input request open for an authorized responder. → ADR 0351
   */
  authorizeInputResponse?(
    input: AgentHarnessInputAuthorization,
  ): AgentHarnessInputAuthorizationResult | Promise<AgentHarnessInputAuthorizationResult>;
}

export interface HeadlessAgentHarness<CONTEXT> extends AgentRuntime<CONTEXT> {
  snapshot(conversationId: string): Promise<AgentSnapshot>;
  subscribe(listener: (event: AgentRuntimeEvent) => void | Promise<void>): () => void;
  pendingApprovals(
    conversationId: string,
  ): Promise<readonly AgentHarnessPendingApproval[]>;
  respondToApproval(
    input: AgentHarnessApprovalDecision<CONTEXT>,
  ): Promise<ReturnType<AgentRuntime<CONTEXT>['submit']>>;
  /** List unresolved durable `tool-input-request` entries awaiting user input in this conversation. */
  pendingInputs(conversationId: string): Promise<readonly AgentHarnessPendingInput[]>;
  /** Submit a validated user answer (or cancellation) for a pending `tool-input-request`. */
  respondToInput(
    input: AgentHarnessInputDecision<CONTEXT>,
  ): Promise<ReturnType<AgentRuntime<CONTEXT>['submit']>>;
}

export interface AgentHarnessPendingApproval {
  conversationId: string;
  runId: string;
  messageId: string;
  approvalId: string;
  callId: string;
  toolName: string;
  input: unknown;
  signature?: string;
}

export interface AgentHarnessApprovalDecision<_CONTEXT = unknown> {
  conversationId: string;
  approvalId: string;
  approved: boolean;
  reason?: string;
  context: unknown;
  metadata?: unknown;
}

/** One pending request as the response-time policy sees it. */
export interface AgentHarnessApprovalRequest {
  approvalId: string;
  callId: string;
  toolName: string;
  input: unknown;
}

export interface AgentHarnessApprovalAuthorization {
  /**
   * The identity the caller supplies for this decision. The harness does not
   * authenticate it — the application wires its verified session principal
   * here — but it is what the policy judges, never a field from the request body.
   */
  responder: unknown;
  conversationId: string;
  request: AgentHarnessApprovalRequest;
  approved: boolean;
}

/**
 * A response-time decision. `rejected` judges the responder, not the approval:
 * the request stays pending and another responder may still answer it.
 */
export type AgentHarnessApprovalAuthorizationResult =
  | { status: 'allowed' }
  | { status: 'rejected'; reason: string };

/**
 * The response-time policy refused this responder. The pending request is left
 * in place, so a different responder may still answer it. → ADR 0177
 */
export class AgentHarnessApprovalRejectedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Approval response rejected: ${reason}`);
    this.name = 'AgentHarnessApprovalRejectedError';
    this.reason = reason;
  }
}

/**
 * The response-time policy refused this input responder. The pending input request
 * stays in place so an authorized responder can still answer it. → ADR 0351
 */
export class AgentHarnessInputRejectedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Input response rejected: ${reason}`);
    this.name = 'AgentHarnessInputRejectedError';
    this.reason = reason;
  }
}

/** One unresolved structured user-input request in a conversation snapshot. */
export interface AgentHarnessPendingInput {
  conversationId: string;
  runId: string;
  messageId: string;
  inputId: string;
  callId: string;
  toolName: string;
  input: unknown;
  prompt: string;
  questions?: readonly AgentInputQuestion[];
  requestedAt: string;
  signature?: string;
}

/** Answer decision submitted to `HeadlessAgentHarness.respondToInput`. */
export interface AgentHarnessInputDecision<_CONTEXT = unknown> {
  conversationId: string;
  inputId: string;
  answer: AgentInputAnswer;
  context: unknown;
  metadata?: unknown;
}

/** Pending user-input request descriptor handed to `authorizeInputResponse`. */
export interface AgentHarnessInputRequest {
  inputId: string;
  callId: string;
  toolName: string;
  input: unknown;
  prompt: string;
  questions?: readonly AgentInputQuestion[];
}

/** Input handed to `HeadlessAgentHarnessConfig.authorizeInputResponse`. */
export interface AgentHarnessInputAuthorization {
  /** Verified responder principal supplied by the host/transport (never raw browser body). */
  responder: unknown;
  conversationId: string;
  request: AgentHarnessInputRequest;
  answer: AgentInputAnswer;
}

/** Result of `HeadlessAgentHarnessConfig.authorizeInputResponse`. */
export type AgentHarnessInputAuthorizationResult =
  | { status: 'allowed' }
  | { status: 'rejected'; reason: string };

export interface HarnessPromptProfile {
  conversationId: string;
  model: AgentResolvedModel;
  instructions: AgentHarnessAppliedInstructions;
}

export interface HarnessPendingProfile {
  prompt?: HarnessPromptProfile;
  toolNames?: readonly string[];
  emitting?: Promise<void>;
}
