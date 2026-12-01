import type {
  AgentModelAssistantContentPart,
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
import { comparableApprovalJson, verifyToolApprovalSignature } from './run-approval-signature';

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
    super(`Tool call not found for approval "${approvalId}"`, { reason: 'call-not-found' });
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
export async function evaluateToolApprovalPolicy<TOOLS extends AgentToolSet, CONTEXT>(input: {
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

interface IndexedApprovalCall {
  readonly part: Extract<AgentModelAssistantContentPart, { type: 'tool-call' }>;
  readonly order: number;
  readonly msgIndex: number;
}

function appendMsgIndex(map: Map<string, number[]>, key: string, msgIndex: number): void {
  const indices = map.get(key);
  if (!indices) map.set(key, [msgIndex]);
  else if (indices.at(-1) !== msgIndex) indices.push(msgIndex);
}

function indexApprovalHistory(messages: readonly AgentModelMessage[]) {
  const priorCallsById = new Map<string, IndexedApprovalCall>();
  const callMsgIndices = new Map<string, number[]>();
  const resultMsgIndices = new Map<string, number[]>();
  const boundRequests = new Map<
    string,
    {
      readonly request: Extract<
        AgentModelAssistantContentPart,
        { type: 'tool-approval-request' }
      >;
      readonly callEntry: IndexedApprovalCall | undefined;
    }
  >();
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

    // Pass 1: collect this message's tool-calls before binding its approval requests.
    const messageCallsById = new Map<string, IndexedApprovalCall>();
    for (const part of message.content) {
      if (part.type !== 'tool-call') continue;
      messageCallsById.set(part.toolCallId, { part, order, msgIndex });
      order += 1;
      appendMsgIndex(callMsgIndices, part.toolCallId, msgIndex);
    }
    // Pass 2: bind each approval request to its same-message call or the latest prior call.
    for (const part of message.content) {
      if (part.type !== 'tool-approval-request' || boundRequests.has(part.approvalId)) {
        continue;
      }
      const callEntry =
        messageCallsById.get(part.toolCallId) ?? priorCallsById.get(part.toolCallId);
      boundRequests.set(part.approvalId, { request: part, callEntry });
    }
    for (const [id, entry] of messageCallsById) priorCallsById.set(id, entry);
  }

  const isSettled = (callEntry: IndexedApprovalCall): boolean => {
    const resultIndices = resultMsgIndices.get(callEntry.part.toolCallId);
    if (!resultIndices) return false;
    const nextReuse =
      callMsgIndices.get(callEntry.part.toolCallId)?.find((idx) => idx > callEntry.msgIndex) ??
      Number.POSITIVE_INFINITY;
    return resultIndices.some((idx) => callEntry.msgIndex < idx && idx < nextReuse);
  };
  return { boundRequests, isSettled };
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
  const last = input.messages.at(-1);
  if (last?.role !== 'tool') return [];
  const responses: Extract<AgentModelToolContentPart, { type: 'tool-approval-response' }>[] =
    [];
  const seenApprovalIds = new Set<string>();
  for (const part of last.content) {
    if (part.type === 'tool-approval-response' && part.providerExecuted !== true) {
      if (seenApprovalIds.has(part.approvalId)) continue;
      seenApprovalIds.add(part.approvalId);
      responses.push(part);
    }
  }
  if (responses.length === 0) return [];

  const { boundRequests, isSettled } = indexApprovalHistory(input.messages);
  const seenCallOrders = new Set<number>();
  const resolved: { item: PendingApprovalContinuation; order: number }[] = [];
  for (const response of responses) {
    const bound = boundRequests.get(response.approvalId);
    if (!bound?.callEntry)
      throw new AgentToolCallNotFoundForApprovalError(response.approvalId);
    const { request, callEntry } = bound;
    if (isSettled(callEntry) || seenCallOrders.has(callEntry.order)) continue;
    seenCallOrders.add(callEntry.order);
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
    let validatedInput: unknown = call.input;
    if (response.approved) {
      const tool = Object.hasOwn(input.tools, call.toolName)
        ? input.tools[call.toolName]
        : undefined;
      if (tool?.parseInput) {
        const invalid = (cause: unknown) =>
          new AgentToolApprovalError(
            `Approved tool call "${call.toolName}" failed input validation`,
            { reason: 'input-validation-failed', cause },
          );
        let parsed: Awaited<ReturnType<NonNullable<AgentTool['parseInput']>>>;
        try {
          parsed = await tool.parseInput(structuredClone(call.input));
        } catch (error) {
          throw invalid(error);
        }
        if (!parsed.ok) throw invalid(parsed.error);
        if (comparableApprovalJson(parsed.value) !== comparableApprovalJson(call.input)) {
          throw new AgentToolApprovalError(
            `Approved tool call "${call.toolName}" input changed after validation`,
            { reason: 'input-mutated' },
          );
        }
        validatedInput = parsed.value;
      }
    }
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
  return resolved.map((entry) => entry.item);
}
