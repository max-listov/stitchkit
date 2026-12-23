import type {
  AgentModelMessage,
  AgentModelToolContentPart,
} from '../../agent-parts/model';
import { isRecord } from '../../internal/typed';
import type { AgentTool, AgentToolSet } from '../../tools/agent-tools';
import type {
  AgentToolApprovalConfiguration,
  AgentToolApprovalDecision,
  AgentToolApprovalToolRule,
} from '../providers/models-driver-step';
import { verifyToolApprovalSignature } from './run-approval-signature';
import {
  indexToolInteractionHistory,
  revalidateContinuationToolInput,
} from './run-tool-continuation';

/** Machine reason code describing why a tool-approval check or continuation failed. */
export type AgentToolApprovalErrorReason =
  | 'invalid-signature'
  | 'call-not-found'
  | 'input-validation-failed'
  | 'input-mutated'
  | 'invalid-policy-decision'
  | 'approval-unsupported';

/** Base refusal for invalid or tampered tool-approval continuation records (runtime's own input). */
export class AgentToolApprovalError extends Error {
  readonly reason: AgentToolApprovalErrorReason;

  constructor(
    message: string,
    options?: {
      readonly reason?: AgentToolApprovalErrorReason;
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AgentToolApprovalError';
    this.reason = options?.reason ?? 'input-validation-failed';
  }
}

export class AgentInvalidToolApprovalSignatureError extends AgentToolApprovalError {
  constructor(approvalId: string, detail = 'Invalid or missing tool approval signature') {
    super(`${detail} for approval "${approvalId}"`, { reason: 'invalid-signature' });
    this.name = 'AgentInvalidToolApprovalSignatureError';
  }
}

export class AgentToolCallNotFoundForApprovalError extends AgentToolApprovalError {
  constructor(approvalId: string) {
    super(`Tool call not found for approval "${approvalId}"`, {
      reason: 'call-not-found',
    });
    this.name = 'AgentToolCallNotFoundForApprovalError';
  }
}

export interface NormalizedApprovalOutcome {
  readonly kind: 'execute' | 'approved' | 'denied' | 'user-approval';
  readonly reason?: string;
}

const APPROVAL_DECISION_TYPES = new Set<string>([
  'approved',
  'denied',
  'user-approval',
  'not-applicable',
]);

function isApprovalDecisionType(
  value: unknown,
): value is 'approved' | 'denied' | 'user-approval' | 'not-applicable' {
  return typeof value === 'string' && APPROVAL_DECISION_TYPES.has(value);
}

function normalizePolicyDecision(
  raw: unknown,
  toolName: string,
): {
  readonly type: 'approved' | 'denied' | 'user-approval' | 'not-applicable';
  readonly reason?: string;
} {
  if (raw === undefined) return { type: 'not-applicable' };
  if (isApprovalDecisionType(raw)) return { type: raw };
  if (
    isRecord(raw) &&
    isApprovalDecisionType(raw.type) &&
    (raw.reason === undefined || typeof raw.reason === 'string')
  ) {
    return { type: raw.type, ...(raw.reason !== undefined && { reason: raw.reason }) };
  }
  throw new AgentToolApprovalError(
    `Invalid tool approval policy decision for tool "${toolName}"`,
    { reason: 'invalid-policy-decision' },
  );
}

/** Evaluate `loop.toolApproval` (function or map) and fallback `tool.needsApproval`. */
export async function evaluateToolApprovalPolicy<
  TOOLS extends AgentToolSet,
  CONTEXT,
>(input: {
  tool: AgentTool;
  toolName: string;
  toolCallId: string;
  toolInput: unknown;
  providerExecuted?: boolean;
  messages: readonly AgentModelMessage[];
  abortSignal?: AbortSignal;
  runtimeContext: CONTEXT;
  toolApproval: AgentToolApprovalConfiguration<TOOLS, CONTEXT> | undefined;
}): Promise<NormalizedApprovalOutcome> {
  if (input.toolApproval !== undefined) {
    let raw: AgentToolApprovalDecision | undefined;
    if (typeof input.toolApproval === 'function') {
      raw = await input.toolApproval({
        toolCall: {
          toolCallId: input.toolCallId,
          toolName: input.toolName,
          input: input.toolInput,
          ...(input.providerExecuted !== undefined && {
            providerExecuted: input.providerExecuted,
          }),
        },
        messages: input.messages,
        runtimeContext: input.runtimeContext,
      });
    } else if (Object.hasOwn(input.toolApproval, input.toolName)) {
      const rules: Readonly<
        Record<string, AgentToolApprovalToolRule<CONTEXT, unknown> | undefined>
      > = input.toolApproval;
      const rule = rules[input.toolName];
      if (typeof rule === 'function') {
        raw = await rule(input.toolInput, {
          toolCallId: input.toolCallId,
          messages: input.messages,
          runtimeContext: input.runtimeContext,
        });
      } else if (rule !== undefined) {
        raw = rule;
      }
    }
    const normalized = normalizePolicyDecision(raw, input.toolName);
    if (normalized.type !== 'not-applicable') {
      return {
        kind: normalized.type,
        ...(normalized.reason !== undefined && { reason: normalized.reason }),
      };
    }
  }
  const needs = input.tool.needsApproval;
  if (needs !== undefined) {
    const required =
      typeof needs === 'function'
        ? await needs.call(input.tool, input.toolInput, {
            toolCallId: input.toolCallId,
            messages: input.messages,
            abortSignal: input.abortSignal,
          })
        : needs;
    if (required) return { kind: 'user-approval' };
  }
  return { kind: 'execute' };
}

export interface PendingApprovalContinuation {
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly approved: boolean;
  readonly reason?: string;
}

/**
 * Inspect the tail `role: 'tool'` message for unresolved `tool-approval-response` entries,
 * verify each against its matching `tool-approval-request`, signature and `tool-call`, and
 * return them in the assistant's original tool-call order along with their assistant message indices.
 */
export async function collectApprovalContinuationsWithIndices(input: {
  messages: readonly AgentModelMessage[];
  tools: AgentToolSet;
  secret: string | Uint8Array | undefined;
}): Promise<{
  readonly continuations: PendingApprovalContinuation[];
  readonly assistantIndices: ReadonlySet<number>;
}> {
  const last = input.messages.at(-1);
  if (last?.role !== 'tool') return { continuations: [], assistantIndices: new Set() };
  const responses: Extract<
    AgentModelToolContentPart,
    { type: 'tool-approval-response' }
  >[] = [];
  const seenApprovalIds = new Set<string>();
  for (const part of last.content) {
    if (part.type === 'tool-approval-response' && part.providerExecuted !== true) {
      if (seenApprovalIds.has(part.approvalId)) continue;
      seenApprovalIds.add(part.approvalId);
      responses.push(part);
    }
  }
  if (responses.length === 0) return { continuations: [], assistantIndices: new Set() };

  const { approvalRequests, isSettled } = indexToolInteractionHistory(input.messages);
  const seenCallOrders = new Set<number>();
  const assistantIndices = new Set<number>();
  const resolved: { item: PendingApprovalContinuation; order: number }[] = [];
  for (const response of responses) {
    const bound = approvalRequests.get(response.approvalId);
    if (!bound?.callEntry)
      throw new AgentToolCallNotFoundForApprovalError(response.approvalId);
    const { request, callEntry } = bound;
    if (isSettled(callEntry) || seenCallOrders.has(callEntry.order)) continue;
    seenCallOrders.add(callEntry.order);
    assistantIndices.add(callEntry.msgIndex);
    const call = callEntry.part;
    if (input.secret !== undefined) {
      const valid = await verifyToolApprovalSignature({
        secret: input.secret,
        approvalId: response.approvalId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        toolInput: call.input,
        signature: request.signature,
      });
      if (!valid) throw new AgentInvalidToolApprovalSignatureError(response.approvalId);
    }
    const validatedInput = response.approved
      ? await revalidateContinuationToolInput({
          tools: input.tools,
          toolName: call.toolName,
          rawInput: call.input,
          onValidationError: (cause) =>
            new AgentToolApprovalError(
              `Approved tool call "${call.toolName}" failed input validation`,
              { reason: 'input-validation-failed', cause },
            ),
          onMutationError: () =>
            new AgentToolApprovalError(
              `Approved tool call "${call.toolName}" input changed after validation`,
              { reason: 'input-mutated' },
            ),
        })
      : call.input;
    resolved.push({
      order: callEntry.order,
      item: {
        approvalId: response.approvalId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: validatedInput,
        approved: response.approved,
        ...(response.reason !== undefined && { reason: response.reason }),
      },
    });
  }
  resolved.sort((left, right) => left.order - right.order);
  return { continuations: resolved.map((entry) => entry.item), assistantIndices };
}

/**
 * Inspect the tail `role: 'tool'` message for unresolved `tool-approval-response` entries,
 * verify each against its matching `tool-approval-request`, signature and `tool-call`, and
 * return them in the assistant's original tool-call order.
 */
export async function collectApprovalContinuations(input: {
  messages: readonly AgentModelMessage[];
  tools: AgentToolSet;
  secret: string | Uint8Array | undefined;
}): Promise<PendingApprovalContinuation[]> {
  return (await collectApprovalContinuationsWithIndices(input)).continuations;
}
