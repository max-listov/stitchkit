import { z } from 'zod';
import {
  AgentRecordIdSchema,
  type AgentStoreEventEnvelope,
  type AgentStoreEventPage,
  type AppendAgentStoreEvent,
  type ReadAgentStoreEvents,
} from '../../durability/events';
import {
  AgentMessageSchema,
  AgentRecordVersionSchema,
  type AgentRun,
  AgentRunOperationSchema,
  AgentRunSchema,
  type AgentSnapshot,
  AgentSnapshotSchema,
  AgentTerminalReasonSchema,
  AgentUsageSchema,
} from '../schemas';
import type {
  PurgeInvocationPayloadsInput,
  PurgeInvocationPayloadsResult,
} from '../schemas-invocation-payload';
import type {
  AgentConversationBranchPlan,
  AgentConversationBranchResult,
  BranchAgentConversationInput,
} from './branch-contract';
import type { AgentConversationPurgeInput, AgentConversationPurgeResult } from './purge';
import type { AgentRuntimeStoreCapabilities } from './store-capabilities';

export const AgentStoreConflictSchema = z.object({
  outcome: z.literal('conflict'),
  actualVersion: AgentRecordVersionSchema,
});
export const AgentStoreNotFoundSchema = z.object({ outcome: z.literal('not_found') });
export const AgentStoreAppliedSchema = z.object({
  outcome: z.literal('applied'),
  snapshot: AgentSnapshotSchema,
});
export const AgentStoreDuplicateSchema = z.object({
  outcome: z.literal('duplicate'),
  input: AgentMessageSchema,
  inputMessageId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  assistantMessageId: AgentRecordIdSchema,
  run: AgentRunSchema,
  assistant: AgentMessageSchema.optional(),
  snapshot: AgentSnapshotSchema,
});
export const AgentStoreMutationResultSchema = z.discriminatedUnion('outcome', [
  AgentStoreAppliedSchema,
  AgentStoreDuplicateSchema,
  AgentStoreConflictSchema,
  AgentStoreNotFoundSchema,
]);
export type AgentStoreMutationResult = z.infer<typeof AgentStoreMutationResultSchema>;

/**
 * One run, read without reading the conversation it belongs to.
 *
 * `loadSnapshot` was the only way to resolve a `runId`, and most of the runtime
 * only ever wanted the run: the fencing check that runs before **every tool
 * call** loaded every message in the conversation to compare two numbers. A
 * twenty-tool run in a five-thousand-message conversation read a hundred
 * thousand messages to learn nothing about any of them.
 *
 * `assistant` is the retained terminal message, so it is present exactly when
 * the run is terminal — which is when anything asks for it.
 */
export const AgentRunViewSchema = z.object({
  /** The conversation's version at the moment of the read. */
  snapshotVersion: AgentRecordVersionSchema,
  run: AgentRunSchema,
  assistant: AgentMessageSchema.optional(),
});

export type AgentRunView = z.infer<typeof AgentRunViewSchema>;

export const AcceptInputAndAssignRunSchema = z.object({
  idempotencyKey: z.string().min(1),
  expectedVersion: AgentRecordVersionSchema.optional(),
  input: AgentMessageSchema,
  run: AgentRunSchema,
  coalesceIntoRunId: AgentRecordIdSchema.optional(),
});
export const AcquireAgentRunSchema = z.object({
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  expectedRevision: AgentRecordVersionSchema,
  ownerId: z.string().min(1),
});
export const CheckpointRunAssistantSchema = z.object({
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  expectedRevision: AgentRecordVersionSchema,
  ownerId: z.string().min(1),
  fencingToken: AgentRecordVersionSchema.optional(),
  assistant: AgentMessageSchema,
  /**
   * What the run has cost so far.
   *
   * Persisted at every checkpoint, not only at the terminal commit, because a
   * process that dies mid-stream never reaches the terminal commit — and the
   * figure it had counted lived only in an event its executor did not survive
   * to emit. A requeued attempt continues from the last checkpointed value.
   */
  usage: AgentUsageSchema.optional(),
});
export const RecordRunOperationSchema = z.object({
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  expectedRevision: AgentRecordVersionSchema,
  ownerId: z.string().min(1),
  fencingToken: AgentRecordVersionSchema.optional(),
  operation: AgentRunOperationSchema,
});
export const CommitRunTerminalSchema = z.object({
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  expectedRevision: AgentRecordVersionSchema,
  ownerId: z.string().min(1),
  fencingToken: AgentRecordVersionSchema.optional(),
  assistant: AgentMessageSchema,
  reason: AgentTerminalReasonSchema,
  policyName: z.string().min(1).optional(),
  /** What the run cost, persisted with its terminal record (→ ADR 0110). */
  usage: AgentUsageSchema.optional(),
  /**
   * Queued runs whose input this run took on and answered.
   *
   * They are terminalized with `terminalReason: 'absorbed'` **in this same
   * transaction**, and their inputs join this run's `inputMessageIds`. That
   * ordering is the whole design (→ ADR 0113): the 0.63.0 version committed the
   * absorption at a step boundary, before the answer existed, which left an
   * accepted input that no path could ever answer.
   *
   * Nothing durable happens until this call, so a run that crashes, is closed,
   * or is interrupted after taking an input on leaves an ordinary queued
   * successor — which every other policy already produces and recovery already
   * handles.
   *
   * Only a **completing** reason may carry this. An entry whose run is no
   * longer queued is dropped rather than failing the commit: the answer this
   * run produced is not held hostage to a successor's bookkeeping, and a
   * dropped entry simply runs on its own.
   */
  absorb: z
    .array(
      z.object({
        runId: AgentRecordIdSchema,
        inputMessageIds: z.array(AgentRecordIdSchema).min(1),
      }),
    )
    .min(1)
    .optional(),
});
export const RequestRunInterruptSchema = z.object({
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  expectedRevision: AgentRecordVersionSchema,
});
export const RecoverAgentRunSchema = z.object({
  conversationId: AgentRecordIdSchema,
  runId: AgentRecordIdSchema,
  expectedRevision: AgentRecordVersionSchema,
  action: z.enum(['requeue', 'abandon']),
  replaySafe: z.boolean().optional(),
});
export const ReplaceCompactedRangeSchema = z.object({
  conversationId: AgentRecordIdSchema,
  expectedVersion: AgentRecordVersionSchema,
  replacedMessageIds: z.array(AgentRecordIdSchema).min(1),
  summary: AgentMessageSchema,
});
/**
 * One keyed, once-only write of user instructions into durable history.
 *
 * User-role prompt sections are context, not framework policy (→ ADR 0178), so
 * they reach the model as ordinary user messages. This is the durable boundary
 * that makes "once" real: the caller names the seed with a stable key, and the
 * store records that the key was written. The record survives history
 * replacement and compaction, so clearing the conversation does not resurrect
 * text the caller never asked to seed twice.
 */
export const SeedConversationInputSchema = z.object({
  conversationId: AgentRecordIdSchema,
  seedKey: z.string().min(1),
  inputs: z.array(AgentMessageSchema).min(1),
  /**
   * Where the messages land. Absent or `'lead'`: user instructions ahead of the
   * whole conversation. `'after-settled'`: an exchange that already happened
   * without a model — committed user messages and completed assistant messages,
   * none owned by a run — after the settled history and ahead of the first
   * message of any run still active, so an active run's input and answer stay
   * adjacent. → ADR 0271
   */
  placement: z.enum(['lead', 'after-settled']).optional(),
});

export type AcceptInputAndAssignRun = z.infer<typeof AcceptInputAndAssignRunSchema>;
export type AcquireAgentRun = z.infer<typeof AcquireAgentRunSchema>;
export type CheckpointRunAssistant = z.infer<typeof CheckpointRunAssistantSchema>;
export type RecordRunOperation = z.infer<typeof RecordRunOperationSchema>;
export type CommitRunTerminal = z.infer<typeof CommitRunTerminalSchema>;
export type RequestRunInterrupt = z.infer<typeof RequestRunInterruptSchema>;
export type RecoverAgentRun = z.infer<typeof RecoverAgentRunSchema>;
export type ReplaceCompactedRange = z.infer<typeof ReplaceCompactedRangeSchema>;
export type SeedConversationInput = z.infer<typeof SeedConversationInputSchema>;

export const AgentRecoverableDescriptorSchema = z.object({
  conversationId: AgentRecordIdSchema,
  run: AgentRunSchema,
});

export const AgentRecoverablePageSchema = z.object({
  items: z.array(AgentRecoverableDescriptorSchema),
  nextCursor: z.string().min(1).optional(),
});

export type AgentRecoverableDescriptor = z.infer<typeof AgentRecoverableDescriptorSchema>;
export type AgentRecoverablePage = z.infer<typeof AgentRecoverablePageSchema>;

export interface AgentRuntimeStore {
  /**
   * What the driver under the store implements beyond the required contract, as
   * `createAgentRuntimeStore` reads it. Optional for a hand-written store the
   * runtime is given; the conformance kit requires it and compares it with the
   * adapter's declaration.
   */
  readonly capabilities?: Readonly<AgentRuntimeStoreCapabilities>;
  /** Atomic independent identity from a settled prefix or validated archive. */
  branchConversation?(
    input: BranchAgentConversationInput,
  ): Promise<AgentConversationBranchResult>;
  /**
   * What `branchConversation` would refuse for the same input, and which
   * attachments it needs declared, without writing anything.
   */
  planConversationBranch?(
    input: BranchAgentConversationInput,
  ): Promise<AgentConversationBranchPlan>;
  /** Optional atomic deletion. Active runs refuse deletion; purged IDs cannot be reused. */
  purgeConversation?(
    input: AgentConversationPurgeInput,
  ): Promise<AgentConversationPurgeResult>;
  /**
   * Redact encrypted `provider/payload` bodies older than `input.before`, keeping
   * invocation receipts (`artifactId`, `sha256`, `bytes`, `expiredAt`) intact and
   * updating full-text search indexes in the same transaction.
   */
  purgeExpiredPayloads?(
    input: PurgeInvocationPayloadsInput,
  ): Promise<PurgeInvocationPayloadsResult>;
  /**
   * The whole conversation — every message and every run.
   *
   * Unbounded by construction, and the only read that is. Ask for it when you
   * need the conversation: composing a prompt, or compacting. To resolve a
   * `runId`, or to ask what is in flight, use `loadRun` / `listActiveRuns` —
   * they read one record and are the calls the runtime itself uses. See
   * "Reading a conversation" in the agent-runtime guide for what this costs and
   * what bounds it.
   */
  loadSnapshot(conversationId: string): Promise<AgentSnapshot>;
  /** One run by id. `undefined` if this conversation has no such run. */
  loadRun(input: {
    conversationId: string;
    runId: string;
  }): Promise<AgentRunView | undefined>;
  /**
   * Every run of this conversation that has not reached a terminal state, in
   * the same causal order as `AgentSnapshot.runs`.
   *
   * Started runs follow durable execution sequence. Queued `interrupt-next`
   * runs precede ordinary queued runs, preserving FIFO inside each class.
   * Recovery relies on that fact: identifiers are identities, never positions.
   */
  listActiveRuns(conversationId: string): Promise<readonly AgentRun[]>;
  acceptInputAndAssignRun(
    input: AcceptInputAndAssignRun,
  ): Promise<AgentStoreMutationResult>;
  acquireRun(input: AcquireAgentRun): Promise<AgentStoreMutationResult>;
  checkpointRunAssistant(
    input: CheckpointRunAssistant,
  ): Promise<AgentStoreMutationResult>;
  /** Durably replace the run's latest observable model/compaction operation. */
  recordRunOperation(input: RecordRunOperation): Promise<AgentStoreMutationResult>;
  requestRunInterrupt(input: RequestRunInterrupt): Promise<AgentStoreMutationResult>;
  recoverRun(input: RecoverAgentRun): Promise<AgentStoreMutationResult>;
  commitRunTerminal(input: CommitRunTerminal): Promise<AgentStoreMutationResult>;
  replaceCompactedRange(input: ReplaceCompactedRange): Promise<AgentStoreMutationResult>;
  /**
   * Write history no run owns exactly once per key: user instructions ahead of
   * the conversation, or (`placement: 'after-settled'`) an exchange completed
   * without a model after its settled history.
   *
   * The messages become ordinary history (no run owns them), so they
   * appear in `snapshot().messages`, compaction may summarize them, and a
   * history replacement removes them. A subsequent call with the same
   * `seedKey` is a no-op even after that removal, because "already seeded" is
   * recorded beside the history rather than inferred from it. → ADR 0178
   */
  seedConversationInput(input: SeedConversationInput): Promise<AgentStoreMutationResult>;
  /**
   * One bounded page of recoverable runs.
   *
   * Bounded is the whole point (→ ADR 0101): recovery must not depend on
   * loading every recoverable conversation into memory to start. The driver
   * member of the same name has the same shape, so an adapter implements this
   * once at whichever level it plugs in.
   */
  scanRecoverable(input: {
    cursor?: string;
    limit: number;
  }): Promise<AgentRecoverablePage>;
  /** Append one declared non-transition fact without creating a second history store. */
  appendEvent(input: AppendAgentStoreEvent): Promise<AgentStoreEventEnvelope>;
  /** Optional atomic once-only admission. Required by model invocation receipts. */
  appendEventOnce?(
    input: AppendAgentStoreEvent,
    key: string,
  ): Promise<{
    outcome: 'applied' | 'duplicate';
    event: AgentStoreEventEnvelope;
  }>;
  /** The event `appendEventOnce` wrote for this kind and key — one lookup, not a log scan. */
  findEventOnce?(input: {
    conversationId: string;
    kind: string;
    key: string;
  }): Promise<AgentStoreEventEnvelope | undefined>;
  /** Read one bounded ordered slice of the canonical conversation event log. */
  readEvents(input: ReadAgentStoreEvents): Promise<AgentStoreEventPage>;
  /** Deterministic canonical archive bytes for one conversation's durable event log. */
  exportConversation(conversationId: string): Promise<Uint8Array>;
  /** Restore a canonical archive into an empty conversation event log. */
  importConversation(
    bytes: Uint8Array,
  ): Promise<{ conversationId: string; events: number }>;
}
