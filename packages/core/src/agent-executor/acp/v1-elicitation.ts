import { z } from 'zod';
import { type InteractionReply, InteractionReplySchema } from '../executor-contract';
import {
  JSON_RPC_INVALID_PARAMS,
  JsonRpcError,
  JsonRpcRecordSchema,
  type JsonRpcValue,
} from '../json-rpc-peer';
import { nonEmptyString, safeJsonValue } from '../session-primitives';
import type { ExecutorDelta } from '../vocabulary';
import {
  AcpElicitationContentValueSchema,
  type AcpElicitationFormField,
  projectAcpElicitationFormFields,
} from './v1-elicitation-form';

/** The answer to an ACP `elicitation/create` request dismissed or interrupted without choosing. */
export const ACP_ELICITATION_CANCELLED: JsonRpcValue = { action: 'cancel' };

/**
 * Elicitation modes a client advertises in `initialize` (`clientCapabilities.elicitation`)
 * and accepts on `elicitation/create`. Passing `{}` is rejected because ACP requires each
 * supported mode to be explicit; set explicit booleans (`{ form: false }`) to disable.
 */
export const AcpElicitationCapabilitiesSchema = z.strictObject({
  form: z.boolean().optional(),
  url: z.boolean().optional(),
});
/** ACP v1 client elicitation capability toggles inferred from `AcpElicitationCapabilitiesSchema`. */
export type AcpElicitationCapabilities = z.infer<typeof AcpElicitationCapabilitiesSchema>;

/** Resolved elicitation capability flags for internal driver checks. */
export interface NormalizedAcpElicitationCapabilities {
  readonly form: boolean;
  readonly url: boolean;
}

/** Loose Zod schema for an ACP v1 `elicitation/create` form `requestedSchema` object. */
export const AcpElicitationFormSchemaSchema = z.looseObject({
  type: z.literal('object'),
  title: z.string().nullish(),
  description: z.string().nullish(),
  properties: z.record(z.string(), z.record(z.string(), z.json())).optional(),
  required: z.array(z.string()).nullish(),
  _meta: JsonRpcRecordSchema.nullish(),
});

const AcpElicitationScopeFields = {
  sessionId: z.string().min(1).optional(),
  toolCallId: z.string().min(1).nullish(),
  requestId: z.union([z.string().min(1), z.int()]).optional(),
  message: z.string(),
  _meta: JsonRpcRecordSchema.nullish(),
};

/** Loose Zod schema for ACP v1 `elicitation/create` request params (`form` or `url` mode). */
export const AcpElicitationRequestSchema = z
  .discriminatedUnion('mode', [
    z.looseObject({
      ...AcpElicitationScopeFields,
      mode: z.literal('form'),
      requestedSchema: AcpElicitationFormSchemaSchema,
    }),
    z.looseObject({
      ...AcpElicitationScopeFields,
      mode: z.literal('url'),
      elicitationId: z.string().min(1),
      url: z.string().min(1),
    }),
  ])
  .superRefine((value, ctx) => {
    const hasSession = value.sessionId !== undefined;
    const hasRequest = value.requestId !== undefined;
    if (hasSession === hasRequest) {
      ctx.addIssue({
        code: 'custom',
        message: 'elicitation/create must carry exactly one of sessionId or requestId',
      });
    }
    if (hasRequest && value.toolCallId !== undefined && value.toolCallId !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['toolCallId'],
        message:
          'toolCallId is only allowed on session-scoped elicitation/create requests',
      });
    }
  });
/** ACP v1 `elicitation/create` payload inferred from `AcpElicitationRequestSchema`. */
export type AcpElicitationRequest = z.infer<typeof AcpElicitationRequestSchema>;

/** Loose Zod schema for ACP v1 `elicitation/complete` notification params. */
export const AcpElicitationCompleteNotificationSchema = z.looseObject({
  elicitationId: z.string().min(1),
  _meta: JsonRpcRecordSchema.nullish(),
});

/** Strict Zod schema for the JSON-RPC result returned to an ACP v1 `elicitation/create` request. */
export const AcpElicitationAnswerSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('accept'),
    content: z.record(z.string(), AcpElicitationContentValueSchema).nullish(),
    _meta: JsonRpcRecordSchema.nullish(),
  }),
  z.strictObject({
    action: z.literal('decline'),
    _meta: JsonRpcRecordSchema.nullish(),
  }),
  z.strictObject({
    action: z.literal('cancel'),
    _meta: JsonRpcRecordSchema.nullish(),
  }),
]);
/** ACP v1 `elicitation/create` answer payload inferred from `AcpElicitationAnswerSchema`. */
export type AcpElicitationAnswer = z.infer<typeof AcpElicitationAnswerSchema>;

/** `elicitation/create` received from ACP (outside `startTurn()`, request-scoped, or also during `startTurn()` when `elicitationRequestDelivery` is `'all'`). */
export interface AcpElicitationRequestEvent {
  /** JSON-RPC request identifier as a string, also carried on `delta.interactionId`. */
  readonly interactionId: string;
  /** Session identifier carried on session-scoped requests; `undefined` on request-scoped requests. */
  readonly sessionId?: string | undefined;
  /** Request identifier carried on request-scoped requests; `undefined` on session-scoped requests. */
  readonly requestId?: string | number | undefined;
  /** Parsed ACP v1 `elicitation/create` request payload. */
  readonly request: AcpElicitationRequest;
  /** Projected form fields in numeric order with companion `_other` folding, when `mode === 'form'` and the schema is projectable. */
  readonly fields?: readonly AcpElicitationFormField[] | undefined;
  /** `true` when a driver-initiated `startTurn()` owned the session as this request arrived. */
  readonly duringActiveTurn: boolean;
  /** Normalized executor `request` delta (`kind: 'input'`) carrying elicitation metadata and schema. */
  readonly delta: Extract<ExecutorDelta, { type: 'request' }>;
  /** Answer this elicitation request once; rejects if the session is no longer alive, or throws `TypeError` if invalid or already resolved. */
  respond(reply: InteractionReply['reply']): Promise<void>;
}

/** `elicitation/complete` notification received from ACP when an out-of-band URL elicitation finishes. */
export interface AcpElicitationCompleteEvent {
  /** Opaque elicitation identifier matching the originating URL-mode `elicitation/create`. */
  readonly elicitationId: string;
  /** `true` when a driver-initiated `startTurn()` owned the session as this notification arrived. */
  readonly duringActiveTurn: boolean;
  /** Optional `_meta` object attached to the completion notification. */
  readonly meta?: Readonly<Record<string, JsonRpcValue>> | undefined;
}

/** Resolve optional `AcpElicitationCapabilities` into explicit booleans. */
export function normalizeAcpElicitationCapabilities(
  capabilities: AcpElicitationCapabilities | undefined,
): NormalizedAcpElicitationCapabilities {
  return {
    form: capabilities?.form === true,
    url: capabilities?.url === true,
  };
}

/** Build the wire `clientCapabilities.elicitation` object for `initialize`, or `undefined` when no mode is enabled. */
export function buildAcpElicitationClientCapabilities(
  capabilities: AcpElicitationCapabilities | undefined,
): Record<string, Record<string, never>> | undefined {
  const normalized = normalizeAcpElicitationCapabilities(capabilities);
  if (!normalized.form && !normalized.url) return undefined;
  return {
    ...(normalized.form && { form: {} }),
    ...(normalized.url && { url: {} }),
  };
}

/** Fail-closed validation of ACP elicitation driver options before spawning the agent. */
export function assertAcpElicitationOptions(config: {
  readonly elicitation?: AcpElicitationCapabilities | undefined;
  readonly onElicitationRequest?:
    | ((event: AcpElicitationRequestEvent) => Promise<void> | void)
    | undefined;
  readonly elicitationRequestDelivery?: 'external-only' | 'all' | undefined;
  readonly onElicitationComplete?:
    | ((event: AcpElicitationCompleteEvent) => void)
    | undefined;
}): void {
  if (config.elicitation !== undefined) {
    const parsed = AcpElicitationCapabilitiesSchema.parse(config.elicitation);
    if (parsed.form === undefined && parsed.url === undefined) {
      throw new TypeError(
        '[stitchkit] createAcpDriver: elicitation must specify form and/or url explicitly (empty {} advertises no modes in ACP v1)',
      );
    }
  }
  if (
    config.elicitationRequestDelivery !== undefined &&
    config.elicitationRequestDelivery !== 'external-only' &&
    config.elicitationRequestDelivery !== 'all'
  ) {
    throw new TypeError(
      `[stitchkit] createAcpDriver: elicitationRequestDelivery must be "external-only" or "all", received ${JSON.stringify(config.elicitationRequestDelivery)}`,
    );
  }
  if (
    config.elicitationRequestDelivery === 'all' &&
    config.onElicitationRequest === undefined
  ) {
    throw new TypeError(
      '[stitchkit] createAcpDriver: elicitationRequestDelivery "all" requires onElicitationRequest',
    );
  }
  const normalized = normalizeAcpElicitationCapabilities(config.elicitation);
  if (
    (config.onElicitationRequest !== undefined ||
      config.elicitationRequestDelivery !== undefined) &&
    !normalized.form &&
    !normalized.url
  ) {
    throw new TypeError(
      '[stitchkit] createAcpDriver: onElicitationRequest and elicitationRequestDelivery require elicitation.form or elicitation.url to be true',
    );
  }
  if (config.onElicitationComplete !== undefined && !normalized.url) {
    throw new TypeError(
      '[stitchkit] createAcpDriver: onElicitationComplete requires elicitation.url to be true',
    );
  }
}

/** Validate incoming `elicitation/create` params and enforce that the requested mode was advertised. */
export function parseAcpElicitationRequest(
  params: unknown,
  advertised: NormalizedAcpElicitationCapabilities,
): AcpElicitationRequest {
  const parsed = AcpElicitationRequestSchema.safeParse(params);
  if (!parsed.success) {
    throw new JsonRpcError(
      JSON_RPC_INVALID_PARAMS,
      `Invalid ACP elicitation/create parameters: ${parsed.error.message}`,
    );
  }
  const asked = parsed.data;
  if (asked.mode === 'form' && !advertised.form) {
    throw new JsonRpcError(
      JSON_RPC_INVALID_PARAMS,
      "ACP elicitation mode 'form' was not advertised by this client",
    );
  }
  if (asked.mode === 'url' && !advertised.url) {
    throw new JsonRpcError(
      JSON_RPC_INVALID_PARAMS,
      "ACP elicitation mode 'url' was not advertised by this client",
    );
  }
  return asked;
}

/** Build the normalized `request` delta fields (`kind: 'input'`) and projected form fields for one `elicitation/create`. */
export function buildAcpElicitationDeltaFields(asked: AcpElicitationRequest): {
  readonly fields?: readonly AcpElicitationFormField[];
  readonly deltaFields: {
    readonly callId?: string;
    readonly prompt: string;
    readonly input: JsonRpcValue;
  };
} {
  const callId =
    nonEmptyString(asked.toolCallId) ??
    (asked.mode === 'url' ? nonEmptyString(asked.elicitationId) : undefined);
  const fields =
    asked.mode === 'form'
      ? projectAcpElicitationFormFields(asked.requestedSchema)
      : undefined;
  const payload: Record<string, unknown> = {
    mode: asked.mode,
    message: asked.message,
    ...(asked.sessionId !== undefined && { sessionId: asked.sessionId }),
    ...(asked.toolCallId !== undefined &&
      asked.toolCallId !== null && {
        toolCallId: asked.toolCallId,
      }),
    ...(asked.requestId !== undefined && { requestId: asked.requestId }),
    ...(asked._meta !== undefined && asked._meta !== null && { _meta: asked._meta }),
  };
  if (asked.mode === 'form') {
    payload.requestedSchema = asked.requestedSchema;
    if (fields !== undefined) payload.fields = fields;
  } else {
    payload.elicitationId = asked.elicitationId;
    payload.url = asked.url;
  }
  return {
    ...(fields !== undefined && { fields }),
    deltaFields: {
      ...(callId !== undefined && { callId }),
      prompt: asked.message,
      input: safeJsonValue(payload),
    },
  };
}

/**
 * Validate and build the ACP v1 JSON-RPC response payload for one held `elicitation/create`
 * request. All fail-closed checks run before any pending map entry is consumed.
 */
export function buildAcpElicitationAnswer(
  detail: { readonly mode: 'form' | 'url' },
  rawReply: InteractionReply['reply'],
): JsonRpcValue {
  const reply = InteractionReplySchema.shape.reply.parse(rawReply);
  if (reply.kind === 'approve') {
    throw new TypeError(
      'An ACP elicitation request is answered with input or deny, not approve',
    );
  }
  if (reply.kind === 'deny') {
    if (reply.interrupt === true) {
      throw new TypeError(
        'The ACP driver does not support turn-cancelling denials; call interrupt() instead',
      );
    }
    return { action: 'decline' };
  }
  const parsed = AcpElicitationAnswerSchema.safeParse(reply.value);
  if (!parsed.success) {
    throw new TypeError(
      'An ACP elicitation input reply must carry { action: "accept" | "decline" | "cancel", content?, _meta? }',
      { cause: parsed.error },
    );
  }
  const answer = parsed.data;
  if (
    detail.mode === 'url' &&
    answer.action === 'accept' &&
    answer.content !== undefined &&
    answer.content !== null
  ) {
    throw new TypeError(
      'An ACP URL elicitation accept reply must not carry form content',
    );
  }
  return {
    action: answer.action,
    ...(answer.action === 'accept' &&
      answer.content !== undefined &&
      answer.content !== null && { content: answer.content }),
    ...(answer._meta !== undefined && answer._meta !== null && { _meta: answer._meta }),
  };
}
