import {
  type AgentInputAnswer,
  AgentInputAnswerSchema,
  type AgentInputQuestion,
  type AgentToolInputPrompt,
  AgentToolInputPromptSchema,
  validateAgentInputAnswer,
} from '../../agent-parts/input';
import type {
  AgentModelMessage,
  AgentModelToolContentPart,
} from '../../agent-parts/model';
import { omitUndefinedProperties } from '../../internal/json-stringify';
import type { AgentTool, AgentToolSet } from '../../tools/agent-tools';
import {
  hashCanonicalJsonPayload,
  normalizePersistedToolInput,
  signHmacUtf8Payload,
  verifyHmacUtf8Payload,
} from './run-approval-signature';
import {
  indexToolInteractionHistory,
  revalidateContinuationToolInput,
} from './run-tool-continuation';

/** Machine reason code describing why a tool-input prompt or continuation failed. */
export type AgentToolInputErrorReason =
  | 'invalid-signature'
  | 'call-not-found'
  | 'input-validation-failed'
  | 'input-mutated'
  | 'answer-validation-failed'
  | 'input-unsupported';

/** Base refusal for invalid, unsupported, or tampered tool-input prompts and continuations. */
export class AgentToolInputError extends Error {
  readonly reason: AgentToolInputErrorReason;

  constructor(
    message: string,
    options?: {
      readonly reason?: AgentToolInputErrorReason;
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AgentToolInputError';
    this.reason = options?.reason ?? 'input-validation-failed';
  }
}

/** Resolve the effective HMAC secret for tool-input requests (`toolInputSecret ?? toolApprovalSecret`). */
export function resolveToolInputSecret(loop?: {
  readonly toolInputSecret?: string | Uint8Array;
  readonly toolApprovalSecret?: string | Uint8Array;
}): { readonly secret: string | Uint8Array; readonly optionName: string } | undefined {
  if (loop?.toolInputSecret !== undefined) {
    return { secret: loop.toolInputSecret, optionName: 'loop.toolInputSecret' };
  }
  if (loop?.toolApprovalSecret !== undefined) {
    return { secret: loop.toolApprovalSecret, optionName: 'loop.toolApprovalSecret' };
  }
  return undefined;
}

function normalizedPromptForHmac(
  prompt: string,
  questions?: readonly AgentInputQuestion[],
) {
  return normalizePersistedToolInput({
    prompt,
    ...(questions !== undefined && { questions }),
  });
}

async function toolInputHmacPayload(input: {
  readonly inputId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly prompt: string;
  readonly questions?: readonly AgentInputQuestion[];
}): Promise<string> {
  const [inputHash, promptHash] = await Promise.all([
    hashCanonicalJsonPayload(normalizePersistedToolInput(input.toolInput)),
    hashCanonicalJsonPayload(normalizedPromptForHmac(input.prompt, input.questions)),
  ]);
  return JSON.stringify([
    'stitchkit-tool-input-v1',
    input.inputId,
    input.toolCallId,
    input.toolName,
    inputHash,
    promptHash,
  ]);
}

/** Sign one `tool-input-request` with domain-separated WebCrypto HMAC-SHA256 over normalized JSON. */
export async function signToolInput(input: {
  readonly secret: string | Uint8Array;
  readonly optionName?: string;
  readonly inputId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly prompt: string;
  readonly questions?: readonly AgentInputQuestion[];
}): Promise<string> {
  const payload = await toolInputHmacPayload(input);
  return signHmacUtf8Payload(input.secret, payload, input.optionName);
}

/** Constant-time HMAC-SHA256 verification of one persisted `tool-input-request`. */
export async function verifyToolInputSignature(input: {
  readonly secret: string | Uint8Array;
  readonly optionName?: string;
  readonly inputId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly prompt: string;
  readonly questions?: readonly AgentInputQuestion[];
  readonly signature: string | undefined;
}): Promise<boolean> {
  const payload = await toolInputHmacPayload(input);
  return verifyHmacUtf8Payload(input.secret, payload, input.signature, input.optionName);
}

/** Evaluate `tool.needsInput` and eagerly validate any returned prompt against `AgentToolInputPromptSchema`. */
export async function evaluateToolNeedsInput(input: {
  readonly tool: AgentTool;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly toolInput: unknown;
  readonly messages: readonly AgentModelMessage[];
  readonly abortSignal?: AbortSignal;
}): Promise<AgentToolInputPrompt | undefined> {
  if (!input.tool.needsInput) return undefined;
  const raw = await input.tool.needsInput.call(input.tool, input.toolInput, {
    toolCallId: input.toolCallId,
    messages: input.messages,
    abortSignal: input.abortSignal,
  });
  if (raw === undefined) return undefined;
  const parsed = AgentToolInputPromptSchema.safeParse(omitUndefinedProperties(raw));
  if (!parsed.success) {
    throw new AgentToolInputError(
      `Tool "${input.toolName}" returned an invalid user-input prompt`,
      { reason: 'input-validation-failed', cause: parsed.error },
    );
  }
  return parsed.data;
}

export interface PendingInputContinuation {
  readonly inputId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly answer: AgentInputAnswer;
}

/**
 * Inspect the tail `role: 'tool'` message for unresolved `tool-input-response` entries,
 * verify HMAC signatures, prompt schemas, answer validity, and unmutated tool inputs, and
 * return continuations in the assistant's original tool-call order.
 */
export async function collectInputContinuations(input: {
  readonly messages: readonly AgentModelMessage[];
  readonly tools: AgentToolSet;
  readonly secret:
    | { readonly secret: string | Uint8Array; readonly optionName: string }
    | undefined;
}): Promise<{
  readonly continuations: PendingInputContinuation[];
  readonly assistantIndices: ReadonlySet<number>;
}> {
  const last = input.messages.at(-1);
  if (last?.role !== 'tool') return { continuations: [], assistantIndices: new Set() };
  const responses: Extract<AgentModelToolContentPart, { type: 'tool-input-response' }>[] =
    [];
  const seenInputIds = new Set<string>();
  for (const part of last.content) {
    if (part.type === 'tool-input-response') {
      if (seenInputIds.has(part.inputId)) continue;
      seenInputIds.add(part.inputId);
      responses.push(part);
    }
  }
  if (responses.length === 0) return { continuations: [], assistantIndices: new Set() };

  const { inputRequests, isSettled } = indexToolInteractionHistory(input.messages);
  const seenCallOrders = new Set<number>();
  const assistantIndices = new Set<number>();
  const resolved: Array<{ item: PendingInputContinuation; order: number }> = [];

  for (const response of responses) {
    const bound = inputRequests.get(response.inputId);
    if (!bound?.callEntry) {
      throw new AgentToolInputError(
        `Tool call not found for input "${response.inputId}"`,
        {
          reason: 'call-not-found',
        },
      );
    }
    const { request, callEntry } = bound;
    if (isSettled(callEntry) || seenCallOrders.has(callEntry.order)) continue;
    seenCallOrders.add(callEntry.order);
    assistantIndices.add(callEntry.msgIndex);
    const call = callEntry.part;

    // Verify HMAC signature BEFORE branching on `answer.cancelled`.
    if (input.secret !== undefined) {
      const valid = await verifyToolInputSignature({
        secret: input.secret.secret,
        optionName: input.secret.optionName,
        inputId: response.inputId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        toolInput: call.input,
        prompt: request.prompt,
        ...(request.questions !== undefined && { questions: request.questions }),
        signature: request.signature,
      });
      if (!valid) {
        throw new AgentToolInputError(
          `Invalid or missing tool input signature for input "${response.inputId}"`,
          { reason: 'invalid-signature' },
        );
      }
    }

    const parsedPrompt = AgentToolInputPromptSchema.safeParse(
      omitUndefinedProperties({
        prompt: request.prompt,
        ...(request.questions !== undefined && { questions: request.questions }),
      }),
    );
    if (!parsedPrompt.success) {
      throw new AgentToolInputError(
        `Persisted input prompt for "${response.inputId}" is invalid`,
        { reason: 'input-validation-failed', cause: parsedPrompt.error },
      );
    }
    const parsedAnswer = AgentInputAnswerSchema.safeParse(
      omitUndefinedProperties(response.answer),
    );
    if (!parsedAnswer.success) {
      throw new AgentToolInputError(
        `Submitted input answer for "${response.inputId}" is invalid`,
        { reason: 'answer-validation-failed', cause: parsedAnswer.error },
      );
    }
    const verdict = validateAgentInputAnswer(parsedPrompt.data, parsedAnswer.data);
    if (!verdict.ok) {
      throw new AgentToolInputError(verdict.message, {
        reason: 'answer-validation-failed',
      });
    }

    const validatedInput =
      parsedAnswer.data.cancelled !== true
        ? await revalidateContinuationToolInput({
            tools: input.tools,
            toolName: call.toolName,
            rawInput: call.input,
            onValidationError: (cause) =>
              new AgentToolInputError(
                `Input-resumed tool call "${call.toolName}" failed input validation`,
                { reason: 'input-validation-failed', cause },
              ),
            onMutationError: () =>
              new AgentToolInputError(
                `Input-resumed tool call "${call.toolName}" input changed after validation`,
                { reason: 'input-mutated' },
              ),
          })
        : call.input;

    resolved.push({
      order: callEntry.order,
      item: {
        inputId: response.inputId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: validatedInput,
        answer: parsedAnswer.data,
      },
    });
  }
  resolved.sort((left, right) => left.order - right.order);
  return { continuations: resolved.map((entry) => entry.item), assistantIndices };
}
