/**
 * Browser-safe snapshot & part inspection helpers for pending approval and user-input
 * interactions, shared across `browser/control-view`, `harness/harness-interactions`,
 * `loop/*`, and `testing/run-assertions` (I8 single source of truth).
 */
import type { AgentInputQuestion } from '../agent-parts/input';
import type { AgentMessagePart } from '../agent-parts/parts';
import type { AgentSnapshot } from './schemas';

/** One unresolved `tool-approval-request` derived from a durable conversation snapshot. */
export interface SnapshotPendingApproval {
  readonly runId: string;
  readonly messageId: string;
  readonly approvalId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly signature?: string;
}

/** One unresolved `tool-input-request` derived from a durable conversation snapshot. */
export interface SnapshotPendingInput {
  readonly runId: string;
  readonly messageId: string;
  readonly inputId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly prompt: string;
  readonly questions?: AgentInputQuestion[];
  readonly requestedAt: string;
  readonly signature?: string;
}

/** Whether `parts` contains an unanswered `tool-approval-request` or `tool-input-request`. */
export function hasPendingInteractionParts(parts: readonly AgentMessagePart[]): boolean {
  const respondedApprovals = new Set<string>();
  const respondedInputs = new Set<string>();
  for (const part of parts) {
    if (part.type === 'tool-approval-response') respondedApprovals.add(part.approvalId);
    else if (part.type === 'tool-input-response') respondedInputs.add(part.inputId);
  }
  return parts.some(
    (part) =>
      (part.type === 'tool-approval-request' &&
        !respondedApprovals.has(part.approvalId)) ||
      (part.type === 'tool-input-request' && !respondedInputs.has(part.inputId)),
  );
}

/**
 * Scan a durable snapshot for every unanswered `tool-approval-request` attached to an
 * eligible assistant message with a matching `tool-call` and `runId`.
 */
export function scanSnapshotPendingApprovals(
  snapshot: AgentSnapshot | undefined,
): readonly SnapshotPendingApproval[] {
  if (!snapshot) return [];
  const responded = new Set<string>();
  for (const message of snapshot.messages) {
    if (message.role === 'user') continue;
    for (const part of message.parts) {
      if (part.type === 'tool-approval-response') responded.add(part.approvalId);
    }
  }
  const pending: SnapshotPendingApproval[] = [];
  for (const message of snapshot.messages) {
    if (
      message.role !== 'assistant' ||
      message.status === 'failed' ||
      message.status === 'superseded'
    ) {
      continue;
    }
    const calls = new Map<
      string,
      { readonly toolName: string; readonly input: unknown }
    >();
    for (const part of message.parts) {
      if (part.type === 'tool-call') {
        calls.set(part.callId, { toolName: part.toolName, input: part.input });
      }
    }
    for (const part of message.parts) {
      if (part.type !== 'tool-approval-request' || responded.has(part.approvalId))
        continue;
      const call = calls.get(part.callId);
      if (!call || !message.runId) continue;
      pending.push({
        runId: message.runId,
        messageId: message.id,
        approvalId: part.approvalId,
        callId: part.callId,
        toolName: call.toolName,
        input: call.input,
        ...(part.signature && { signature: part.signature }),
      });
    }
  }
  return pending;
}

/**
 * Scan a durable snapshot for every unanswered `tool-input-request` across eligible assistant
 * messages, resolving its `tool-call` cumulatively across prior messages (supporting tools
 * that combine `needsApproval` and `needsInput`).
 */
export function scanSnapshotPendingInputs(
  snapshot: AgentSnapshot | undefined,
): readonly SnapshotPendingInput[] {
  if (!snapshot) return [];
  const responded = new Set<string>();
  for (const message of snapshot.messages) {
    if (message.role === 'user') continue;
    for (const part of message.parts) {
      if (part.type === 'tool-input-response') responded.add(part.inputId);
    }
  }
  const priorCallsById = new Map<
    string,
    { readonly toolName: string; readonly input: unknown }
  >();
  const pending: SnapshotPendingInput[] = [];
  for (const message of snapshot.messages) {
    if (
      message.role !== 'assistant' ||
      message.status === 'failed' ||
      message.status === 'superseded'
    ) {
      continue;
    }
    const currentCalls = new Map<
      string,
      { readonly toolName: string; readonly input: unknown }
    >();
    for (const part of message.parts) {
      if (part.type === 'tool-call') {
        currentCalls.set(part.callId, { toolName: part.toolName, input: part.input });
      }
    }
    for (const part of message.parts) {
      if (part.type !== 'tool-input-request' || responded.has(part.inputId)) continue;
      const call = currentCalls.get(part.callId) ?? priorCallsById.get(part.callId);
      if (!call || !message.runId) continue;
      pending.push({
        runId: message.runId,
        messageId: message.id,
        inputId: part.inputId,
        callId: part.callId,
        toolName: call.toolName,
        input: call.input,
        prompt: part.prompt,
        ...(part.questions !== undefined && { questions: part.questions }),
        requestedAt: message.createdAt,
        ...(part.signature && { signature: part.signature }),
      });
    }
    for (const [id, entry] of currentCalls) priorCallsById.set(id, entry);
  }
  return pending;
}
