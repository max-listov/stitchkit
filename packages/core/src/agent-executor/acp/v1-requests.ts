import { type EngineTurnLiveness, holdEngineRequest } from '../engine-requests';
import type { InteractionReply } from '../executor-contract';
import {
  JSON_RPC_INTERNAL_ERROR,
  JSON_RPC_METHOD_NOT_FOUND,
  JsonRpcError,
  type JsonRpcValue,
} from '../json-rpc-peer';
import {
  invokeObserver,
  type ObserverErrorHandler,
  offerTurnDelta,
  reportObserverError,
} from '../session-primitives';
import type { ExecutorDelta } from '../vocabulary';
import {
  ACP_ELICITATION_CANCELLED,
  type AcpElicitationRequestEvent,
  buildAcpElicitationDeltaFields,
  type NormalizedAcpElicitationCapabilities,
  parseAcpElicitationRequest,
} from './v1-elicitation';
import type { AcpPermissionRequestEvent } from './v1-handlers';
import {
  ACP_CANCELLED,
  type AcpRequestDetail,
  acpCancelledAnswer,
  answerAcpSessionRequest,
  answerActiveAcpTurnRequest,
  buildAcpPermissionDeltaFields,
  type PendingExternalAcpRequest,
} from './v1-permission';
import { AcpPermissionRequestSchema } from './v1-protocol';
import type { AcpTurnSlot } from './v1-turn';

const MAX_EXTERNAL_PENDING_REQUESTS = 256;
const NO_ELICITATION: NormalizedAcpElicitationCapabilities = { form: false, url: false };

/** Subset of session handler state needed to route inbound ACP client requests. */
export interface AcpRequestHandlersState {
  externalPending: Map<string, PendingExternalAcpRequest>;
  liveness: EngineTurnLiveness;
  isOpened: () => boolean;
  getTurn: () => AcpTurnSlot | undefined;
  elicitation?: NormalizedAcpElicitationCapabilities;
  onPermissionRequest?: (event: AcpPermissionRequestEvent) => Promise<void> | void;
  permissionRequestDelivery?: 'external-only' | 'all';
  onElicitationRequest?: (event: AcpElicitationRequestEvent) => Promise<void> | void;
  elicitationRequestDelivery?: 'external-only' | 'all';
  onObserverError?: ObserverErrorHandler;
}

function hasPendingInteractionId(
  state: AcpRequestHandlersState,
  turn: AcpTurnSlot | undefined,
  interactionId: string,
): boolean {
  return (
    turn?.pending.has(interactionId) === true || state.externalPending.has(interactionId)
  );
}

function refuseUnknownRequest(
  turn: AcpTurnSlot | undefined,
  method: string,
  id: string | number,
): never {
  if (turn !== undefined) {
    offerTurnDelta(turn.channel, {
      type: 'error',
      turnId: turn.state.turnId,
      itemId: `unhandled-request:${id}`,
      raw: { source: 'acp', type: method },
      kind: 'unhandled',
      message: `ACP request ${method} is not known to this driver; refused`,
    });
  }
  throw new JsonRpcError(
    JSON_RPC_METHOD_NOT_FOUND,
    `${method} is not handled by this executor`,
  );
}

function holdExternalAcpRequest(
  state: AcpRequestHandlersState,
  turn: AcpTurnSlot | undefined,
  input: {
    readonly interactionId: string;
    readonly detail: AcpRequestDetail;
    readonly hook: 'onPermissionRequest' | 'onElicitationRequest';
    readonly label: string;
    readonly invoke: (
      respond: (reply: InteractionReply['reply']) => Promise<void>,
    ) => unknown;
  },
): Promise<JsonRpcValue> {
  if (state.externalPending.size >= MAX_EXTERNAL_PENDING_REQUESTS) {
    throw new JsonRpcError(
      JSON_RPC_INTERNAL_ERROR,
      `Too many pending external ACP ${input.label} requests (limit ${MAX_EXTERNAL_PENDING_REQUESTS})`,
    );
  }
  if (hasPendingInteractionId(state, turn, input.interactionId)) {
    throw new JsonRpcError(
      JSON_RPC_INTERNAL_ERROR,
      `Duplicate pending external ACP ${input.label} request ${input.interactionId}`,
    );
  }
  return new Promise<JsonRpcValue>((resolve, reject) => {
    const entry: PendingExternalAcpRequest = { detail: input.detail, resolve };
    state.externalPending.set(input.interactionId, entry);
    // A `JsonRpcError` is the observer's own refusal of the request, not its failure.
    const report = (error: unknown) => {
      if (!(error instanceof JsonRpcError)) {
        reportObserverError(state.onObserverError, input.hook, error);
      }
    };
    const onObserverFailure = (error: unknown) => {
      report(error);
      if (state.externalPending.get(input.interactionId) !== entry) return;
      state.externalPending.delete(input.interactionId);
      if (!state.liveness.isAlive()) return;
      // Forward explicit JsonRpcError refusals; isolate arbitrary host exceptions as a clean
      // cancellation so internal host errors never leak and the stdio agent is never left hanging.
      if (error instanceof JsonRpcError) reject(error);
      else resolve(acpCancelledAnswer(input.detail));
    };
    const respond = async (reply: InteractionReply['reply']) => {
      answerAcpSessionRequest({
        liveness: state.liveness,
        turn: undefined,
        externalPending: state.externalPending,
        expectedEntry: entry,
        interactionId: input.interactionId,
        reply,
      });
    };
    try {
      const outcome: unknown = input.invoke(respond);
      const thenable =
        typeof outcome === 'object' &&
        outcome !== null &&
        'then' in outcome &&
        typeof outcome.then === 'function';
      if (!state.liveness.isAlive()) {
        if (state.externalPending.get(input.interactionId) === entry) {
          state.externalPending.delete(input.interactionId);
        }
        if (thenable) void Promise.resolve(outcome).catch(report);
        return;
      }
      if (thenable) {
        void Promise.resolve(outcome).then(() => {
          if (
            !state.liveness.isAlive() &&
            state.externalPending.get(input.interactionId) === entry
          ) {
            state.externalPending.delete(input.interactionId);
          }
        }, onObserverFailure);
      }
    } catch (error) {
      onObserverFailure(error);
    }
  });
}

function handleAcpPermissionRequest(
  state: AcpRequestHandlersState,
  turn: AcpTurnSlot | undefined,
  params: JsonRpcValue | undefined,
  interactionId: string,
): Promise<JsonRpcValue> {
  if (turn !== undefined) {
    if (hasPendingInteractionId(state, turn, interactionId)) {
      throw new JsonRpcError(
        JSON_RPC_INTERNAL_ERROR,
        `Duplicate pending ACP permission request ${interactionId}`,
      );
    }
    const asked = AcpPermissionRequestSchema.parse(params);
    const delta: Extract<ExecutorDelta, { type: 'request' }> = {
      type: 'request',
      turnId: turn.state.turnId,
      itemId: `request:${interactionId}`,
      raw: { source: 'acp', type: 'session/request_permission' },
      interactionId,
      kind: 'approval',
      ...buildAcpPermissionDeltaFields(asked),
    };
    const promise = new Promise<JsonRpcValue>((resolve) => {
      holdEngineRequest(turn, {
        interactionId,
        detail: { method: 'session/request_permission', options: asked.options },
        answeredBy: { source: 'acp', type: 'session/request_permission' },
        delta: () => delta,
        refusal: ACP_CANCELLED,
        resolve,
      });
    });
    if (
      state.permissionRequestDelivery === 'all' &&
      state.onPermissionRequest !== undefined &&
      turn.pending.has(interactionId) &&
      state.liveness.isAlive()
    ) {
      const observer = state.onPermissionRequest;
      invokeObserver(state.onObserverError, 'onPermissionRequest', () =>
        observer({
          interactionId,
          sessionId: asked.sessionId,
          request: asked,
          duringActiveTurn: true,
          delta,
          async respond(reply) {
            answerActiveAcpTurnRequest(turn, state.liveness, interactionId, reply);
          },
        }),
      );
    }
    return promise;
  }
  const observer = state.onPermissionRequest;
  if (observer === undefined || !state.isOpened()) {
    throw new JsonRpcError(
      JSON_RPC_METHOD_NOT_FOUND,
      'session/request_permission is not handled by this executor',
    );
  }
  const asked = AcpPermissionRequestSchema.parse(params);
  const delta: Extract<ExecutorDelta, { type: 'request' }> = {
    type: 'request',
    turnId: 'external',
    itemId: `request:${interactionId}`,
    raw: { source: 'acp', type: 'session/request_permission' },
    interactionId,
    kind: 'approval',
    ...buildAcpPermissionDeltaFields(asked),
  };
  return holdExternalAcpRequest(state, undefined, {
    interactionId,
    detail: { method: 'session/request_permission', options: asked.options },
    hook: 'onPermissionRequest',
    label: 'permission',
    invoke: (respond) =>
      observer({
        interactionId,
        sessionId: asked.sessionId,
        request: asked,
        duringActiveTurn: false,
        delta,
        respond,
      }),
  });
}

function handleAcpElicitationRequest(
  state: AcpRequestHandlersState,
  turn: AcpTurnSlot | undefined,
  params: JsonRpcValue | undefined,
  id: string | number,
  interactionId: string,
): Promise<JsonRpcValue> {
  const advertised = state.elicitation ?? NO_ELICITATION;
  if (!advertised.form && !advertised.url) {
    refuseUnknownRequest(turn, 'elicitation/create', id);
  }
  const asked = parseAcpElicitationRequest(params, advertised);
  const { fields, deltaFields } = buildAcpElicitationDeltaFields(asked);
  const detail: AcpRequestDetail = { method: 'elicitation/create', mode: asked.mode };

  // Request-scoped elicitations are outside any session turn (including pre-open auth/setup) and
  // always route to `onElicitationRequest` without waiting for `isOpened()`.
  if (asked.requestId !== undefined) {
    const observer = state.onElicitationRequest;
    if (observer === undefined) {
      throw new JsonRpcError(
        JSON_RPC_METHOD_NOT_FOUND,
        'elicitation/create is not handled without onElicitationRequest for request-scoped requests',
      );
    }
    const delta: Extract<ExecutorDelta, { type: 'request' }> = {
      type: 'request',
      turnId: 'external',
      itemId: `request:${interactionId}`,
      raw: { source: 'acp', type: 'elicitation/create' },
      interactionId,
      kind: 'input',
      ...deltaFields,
    };
    return holdExternalAcpRequest(state, turn, {
      interactionId,
      detail,
      hook: 'onElicitationRequest',
      label: 'elicitation',
      invoke: (respond) =>
        observer({
          interactionId,
          requestId: asked.requestId,
          request: asked,
          ...(fields !== undefined && { fields }),
          duringActiveTurn: turn !== undefined,
          delta,
          respond,
        }),
    });
  }

  if (turn !== undefined) {
    if (hasPendingInteractionId(state, turn, interactionId)) {
      throw new JsonRpcError(
        JSON_RPC_INTERNAL_ERROR,
        `Duplicate pending ACP elicitation request ${interactionId}`,
      );
    }
    const delta: Extract<ExecutorDelta, { type: 'request' }> = {
      type: 'request',
      turnId: turn.state.turnId,
      itemId: `request:${interactionId}`,
      raw: { source: 'acp', type: 'elicitation/create' },
      interactionId,
      kind: 'input',
      ...deltaFields,
    };
    const promise = new Promise<JsonRpcValue>((resolve) => {
      holdEngineRequest(turn, {
        interactionId,
        detail,
        answeredBy: { source: 'acp', type: 'elicitation/create' },
        delta: () => delta,
        refusal: ACP_ELICITATION_CANCELLED,
        resolve,
      });
    });
    if (
      state.elicitationRequestDelivery === 'all' &&
      state.onElicitationRequest !== undefined &&
      turn.pending.has(interactionId) &&
      state.liveness.isAlive()
    ) {
      const observer = state.onElicitationRequest;
      invokeObserver(state.onObserverError, 'onElicitationRequest', () =>
        observer({
          interactionId,
          ...(asked.sessionId !== undefined && { sessionId: asked.sessionId }),
          request: asked,
          ...(fields !== undefined && { fields }),
          duringActiveTurn: true,
          delta,
          async respond(reply) {
            answerActiveAcpTurnRequest(turn, state.liveness, interactionId, reply);
          },
        }),
      );
    }
    return promise;
  }

  const observer = state.onElicitationRequest;
  if (observer === undefined || !state.isOpened()) {
    throw new JsonRpcError(
      JSON_RPC_METHOD_NOT_FOUND,
      'elicitation/create is not handled by this executor',
    );
  }
  const delta: Extract<ExecutorDelta, { type: 'request' }> = {
    type: 'request',
    turnId: 'external',
    itemId: `request:${interactionId}`,
    raw: { source: 'acp', type: 'elicitation/create' },
    interactionId,
    kind: 'input',
    ...deltaFields,
  };
  return holdExternalAcpRequest(state, undefined, {
    interactionId,
    detail,
    hook: 'onElicitationRequest',
    label: 'elicitation',
    invoke: (respond) =>
      observer({
        interactionId,
        ...(asked.sessionId !== undefined && { sessionId: asked.sessionId }),
        request: asked,
        ...(fields !== undefined && { fields }),
        duringActiveTurn: false,
        delta,
        respond,
      }),
  });
}

/** Dispatch one inbound ACP client JSON-RPC request (`session/request_permission` or `elicitation/create`). */
export function handleAcpRequest(
  state: AcpRequestHandlersState,
  method: string,
  params: JsonRpcValue | undefined,
  id: string | number,
): Promise<JsonRpcValue> {
  const turn = state.getTurn();
  const interactionId = String(id);
  if (method === 'session/request_permission') {
    return handleAcpPermissionRequest(state, turn, params, interactionId);
  }
  if (method === 'elicitation/create') {
    return handleAcpElicitationRequest(state, turn, params, id, interactionId);
  }
  refuseUnknownRequest(turn, method, id);
}
