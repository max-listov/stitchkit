import {
  AgentInputAnswerSchema,
  AgentToolInputPromptSchema,
  validateAgentInputAnswer,
} from '../../agent-parts/input';
import { omitUndefinedProperties } from '../../internal/json-stringify';
import type { AgentToolSet } from '../../tools/agent-tools';
import { comparableApprovalJson } from '../loop/run-approval-signature';
import type { AgentRuntime } from '../loop/runtime';
import type { AgentSnapshot } from '../schemas';
import {
  scanSnapshotPendingApprovals,
  scanSnapshotPendingInputs,
} from '../schemas-pending-interactions';
import {
  type AgentHarnessApprovalDecision,
  AgentHarnessApprovalRejectedError,
  type AgentHarnessInputDecision,
  AgentHarnessInputRejectedError,
  type AgentHarnessPendingApproval,
  type AgentHarnessPendingInput,
  type HeadlessAgentHarnessConfig,
} from './harness-contract';

/** Every approval request in the conversation that no response has answered yet. */
export function listPendingApprovals(
  snapshot: AgentSnapshot,
  conversationId: string,
): readonly AgentHarnessPendingApproval[] {
  return scanSnapshotPendingApprovals(snapshot).map((entry) => ({
    conversationId,
    runId: entry.runId,
    messageId: entry.messageId,
    approvalId: entry.approvalId,
    callId: entry.callId,
    toolName: entry.toolName,
    input: entry.input,
    ...(entry.signature !== undefined && { signature: entry.signature }),
  }));
}

/**
 * Every unresolved `tool-input-request` across eligible assistant messages, resolving its
 * `tool-call` cumulatively across prior messages (for tools combining `needsApproval` + `needsInput`).
 */
export function listPendingInputs(
  snapshot: AgentSnapshot,
  conversationId: string,
): readonly AgentHarnessPendingInput[] {
  return scanSnapshotPendingInputs(snapshot).map((entry) => ({
    conversationId,
    runId: entry.runId,
    messageId: entry.messageId,
    inputId: entry.inputId,
    callId: entry.callId,
    toolName: entry.toolName,
    input: entry.input,
    prompt: entry.prompt,
    ...(entry.questions !== undefined && { questions: entry.questions }),
    requestedAt: entry.requestedAt,
    ...(entry.signature !== undefined && { signature: entry.signature }),
  }));
}

async function authorizeApprovalResponder<CONTEXT, TOOLS extends AgentToolSet>(
  config: HeadlessAgentHarnessConfig<CONTEXT, TOOLS>,
  input: AgentHarnessApprovalDecision<CONTEXT>,
  request: AgentHarnessPendingApproval,
): Promise<void> {
  if (!config.authorizeApprovalResponse) return;
  const authorization = await config.authorizeApprovalResponse({
    responder: input.context,
    conversationId: input.conversationId,
    request: {
      approvalId: request.approvalId,
      callId: request.callId,
      toolName: request.toolName,
      input: request.input,
    },
    approved: input.approved,
  });
  if (authorization.status !== 'rejected') return;
  await config.store.appendEvent({
    conversationId: input.conversationId,
    kind: 'approval/response-rejected',
    payload: {
      approvalId: request.approvalId,
      callId: request.callId,
      toolName: request.toolName,
      reason: authorization.reason,
    },
  });
  throw new AgentHarnessApprovalRejectedError(authorization.reason);
}

async function authorizeInputResponder<CONTEXT, TOOLS extends AgentToolSet>(
  config: HeadlessAgentHarnessConfig<CONTEXT, TOOLS>,
  input: AgentHarnessInputDecision<CONTEXT>,
  request: AgentHarnessPendingInput,
  answer: AgentHarnessInputDecision<CONTEXT>['answer'],
): Promise<void> {
  if (!config.authorizeInputResponse) return;
  const authorization = await config.authorizeInputResponse({
    responder: input.context,
    conversationId: input.conversationId,
    request: {
      inputId: request.inputId,
      callId: request.callId,
      toolName: request.toolName,
      input: request.input,
      prompt: request.prompt,
      ...(request.questions !== undefined && { questions: request.questions }),
    },
    answer,
  });
  if (authorization.status !== 'rejected') return;
  await config.store.appendEvent({
    conversationId: input.conversationId,
    kind: 'input/response-rejected',
    payload: {
      inputId: request.inputId,
      callId: request.callId,
      toolName: request.toolName,
      reason: authorization.reason,
    },
  });
  throw new AgentHarnessInputRejectedError(authorization.reason);
}

export async function submitHarnessApprovalResponse<CONTEXT, TOOLS extends AgentToolSet>(
  config: HeadlessAgentHarnessConfig<CONTEXT, TOOLS>,
  runtime: AgentRuntime<CONTEXT>,
  input: AgentHarnessApprovalDecision<CONTEXT>,
): Promise<ReturnType<AgentRuntime<CONTEXT>['submit']>> {
  const snapshot = await config.store.loadSnapshot(input.conversationId);
  const matching = listPendingApprovals(snapshot, input.conversationId).filter(
    (approval) => approval.approvalId === input.approvalId,
  );
  if (matching.length !== 1 || !matching[0]) {
    throw new Error('Approval request is missing, stale or already answered');
  }
  await authorizeApprovalResponder(config, input, matching[0]);
  const ticket = runtime.submit({
    conversationId: input.conversationId,
    idempotencyKey: `tool-approval:${input.approvalId}`,
    context: input.context,
    role: 'tool',
    ...(input.metadata !== undefined && { metadata: input.metadata }),
    parts: [
      {
        type: 'tool-approval-response',
        approvalId: input.approvalId,
        approved: input.approved,
        ...(input.reason && { reason: input.reason }),
      },
    ],
  });
  const checkedAdmission = ticket.admission.then(async (admission) => {
    const response = admission.input.parts.find(
      (part) => part.type === 'tool-approval-response',
    );
    if (
      !response ||
      response.approvalId !== input.approvalId ||
      response.approved !== input.approved ||
      response.reason !== input.reason
    ) {
      throw new Error('Approval decision conflicts with the durable decision');
    }
    return admission;
  });
  void checkedAdmission.catch(() => undefined);
  return { ...ticket, admission: checkedAdmission };
}

/**
 * Authorize, validate, and durably submit a user-input response using canonical key
 * `tool-input:${input.inputId}` so concurrent or duplicate replies cannot double-execute.
 */
export async function submitHarnessInputResponse<CONTEXT, TOOLS extends AgentToolSet>(
  config: HeadlessAgentHarnessConfig<CONTEXT, TOOLS>,
  runtime: AgentRuntime<CONTEXT>,
  input: AgentHarnessInputDecision<CONTEXT>,
): Promise<ReturnType<AgentRuntime<CONTEXT>['submit']>> {
  const snapshot = await config.store.loadSnapshot(input.conversationId);
  const matching = listPendingInputs(snapshot, input.conversationId).filter(
    (item) => item.inputId === input.inputId,
  );
  if (matching.length !== 1 || !matching[0]) {
    throw new Error('Input request is missing, stale or already answered');
  }
  const request = matching[0];
  const parsedAnswer = AgentInputAnswerSchema.parse(
    omitUndefinedProperties(input.answer),
  );
  // Authorize BEFORE prompt-question validation (I12: authorize before work).
  await authorizeInputResponder(config, input, request, parsedAnswer);
  const parsedPrompt = AgentToolInputPromptSchema.parse(
    omitUndefinedProperties({
      prompt: request.prompt,
      ...(request.questions !== undefined && { questions: request.questions }),
    }),
  );
  const verdict = validateAgentInputAnswer(parsedPrompt, parsedAnswer);
  if (!verdict.ok) {
    throw new Error(verdict.message);
  }
  const ticket = runtime.submit({
    conversationId: input.conversationId,
    idempotencyKey: `tool-input:${input.inputId}`,
    context: input.context,
    role: 'tool',
    ...(input.metadata !== undefined && { metadata: input.metadata }),
    parts: [
      {
        type: 'tool-input-response',
        inputId: input.inputId,
        answer: parsedAnswer,
      },
    ],
  });
  const expectedCanonical = comparableApprovalJson(parsedAnswer);
  const checkedAdmission = ticket.admission.then(async (admission) => {
    const response = admission.input.parts.find(
      (part) => part.type === 'tool-input-response',
    );
    if (
      !response ||
      response.inputId !== input.inputId ||
      comparableApprovalJson(omitUndefinedProperties(response.answer)) !==
        expectedCanonical
    ) {
      throw new Error('Input response conflicts with the durable response');
    }
    return admission;
  });
  void checkedAdmission.catch(() => undefined);
  return { ...ticket, admission: checkedAdmission };
}
