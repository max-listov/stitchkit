import { leaveEngineRequestUnanswered } from '../engine-requests';
import type { InteractionReply } from '../executor-contract';
import {
  JSON_RPC_METHOD_NOT_FOUND,
  JsonRpcError,
  type JsonRpcValue,
} from '../json-rpc-peer';
import {
  invokeObserver,
  offerTurnDelta,
  reportObserverError,
} from '../session-primitives';
import type { ExecutorDelta } from '../vocabulary';
import {
  ACP_ELICITATION_CANCELLED,
  type AcpElicitationCompleteEvent,
  AcpElicitationCompleteNotificationSchema,
} from './v1-elicitation';
import { type AcpUpdateTrack, mapAcpUpdate } from './v1-map';
import { ACP_CANCELLED } from './v1-permission';
import {
  type AcpConfigOption,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
  AcpSessionUpdateSchema,
  AcpUpdateNotificationSchema,
} from './v1-protocol';
import { type AcpRequestHandlersState, handleAcpRequest } from './v1-requests';
import type { AcpTurnSlot } from './v1-turn';

/** Optional hook normalizing, expanding, or dropping one incoming `session/update` before mapping. */
export type AcpTransformUpdate = (
  update: AcpSessionUpdate,
) => AcpSessionUpdate | readonly AcpSessionUpdate[] | null | undefined;

/** `session/update` notification observed on an open ACP session (during or after `startTurn()`). */
export interface AcpUpdateEvent {
  /** Session identifier carried on the notification. */
  readonly sessionId: string;
  /** The normalized ACP `session/update` payload (after `transformUpdate`, if configured). */
  readonly update: AcpSessionUpdate;
  /** `true` when a driver-initiated `startTurn()` owned the session as this update arrived. */
  readonly duringActiveTurn: boolean;
  /** Normalized executor deltas produced for this update. */
  readonly deltas: readonly ExecutorDelta[];
}

/** `session/request_permission` received from ACP (outside `startTurn()`, or also during `startTurn()` when `permissionRequestDelivery` is `'all'`). */
export interface AcpPermissionRequestEvent {
  /** JSON-RPC request identifier as a string, also carried on `delta.interactionId`. */
  readonly interactionId: string;
  /** Session identifier carried on the permission request. */
  readonly sessionId: string;
  /** Parsed ACP permission request payload including `toolCall` and full `options`. */
  readonly request: AcpPermissionRequest;
  /** `true` when a driver-initiated `startTurn()` owned the session as this request arrived. */
  readonly duringActiveTurn: boolean;
  /** Normalized executor `request` delta preserving tool input and option metadata. */
  readonly delta: Extract<ExecutorDelta, { type: 'request' }>;
  /** Answer this permission request once; rejects if the session is no longer alive, or throws `TypeError` if invalid or already resolved. */
  respond(reply: InteractionReply['reply']): Promise<void>;
}

interface AcpHandlersState extends AcpRequestHandlersState {
  onSessionMeta: (meta: {
    configOptions?: readonly AcpConfigOption[];
    title?: string;
    commands?: readonly string[];
  }) => void;
  transformUpdate?: AcpTransformUpdate;
  onUpdate?: (event: AcpUpdateEvent) => void;
  onElicitationComplete?: (event: AcpElicitationCompleteEvent) => void;
  /**
   * `true` while `close()` waits for the agent's `session/close`: the agent is still read, so a
   * request it sends then is refused. After an abort or a lost connection nothing is written.
   */
  closingGracefully?: () => boolean;
  onEnd: (error: Error) => void;
}

export function normalizeTransformedUpdates(
  raw: AcpSessionUpdate,
  transform: AcpTransformUpdate | undefined,
): readonly AcpSessionUpdate[] {
  if (transform === undefined) return [raw];
  const result = transform(raw);
  if (result === null || result === undefined) return [];
  if (Array.isArray(result)) {
    return result.map((entry) => AcpSessionUpdateSchema.parse(entry));
  }
  return [AcpSessionUpdateSchema.parse(result)];
}

function emitUnhandledNotification(
  turn: AcpTurnSlot | undefined,
  method: string,
  message: string,
): void {
  if (turn === undefined) return;
  turn.chunk += 1;
  offerTurnDelta(turn.channel, {
    type: 'error',
    turnId: turn.state.turnId,
    itemId: `unhandled:${method}:${turn.chunk}`,
    raw: { source: 'acp', type: method },
    kind: 'unhandled',
    message,
  });
}

function handleAcpElicitationCompleteNotification(
  state: AcpHandlersState,
  turn: AcpTurnSlot | undefined,
  params: JsonRpcValue | undefined,
): void {
  if (state.elicitation?.url !== true) {
    emitUnhandledNotification(
      turn,
      'elicitation/complete',
      'ACP notification elicitation/complete arrived without url elicitation capability',
    );
    return;
  }
  const parsed = AcpElicitationCompleteNotificationSchema.safeParse(params);
  if (!parsed.success) {
    emitUnhandledNotification(
      turn,
      'elicitation/complete',
      `ACP elicitation/complete did not match schema: ${parsed.error.message}`,
    );
    return;
  }
  if (state.onElicitationComplete === undefined || !state.liveness.isAlive()) return;
  const event: AcpElicitationCompleteEvent = {
    elicitationId: parsed.data.elicitationId,
    duringActiveTurn: turn !== undefined,
    ...(parsed.data._meta !== undefined &&
      parsed.data._meta !== null && { meta: parsed.data._meta }),
  };
  invokeObserver(state.onObserverError, 'onElicitationComplete', () =>
    state.onElicitationComplete?.(event),
  );
}

function handleAcpNotification(
  state: AcpHandlersState,
  externalState: { chunk: number; track: AcpUpdateTrack },
  method: string,
  params: JsonRpcValue | undefined,
): void {
  const turn = state.getTurn();
  if (method === 'elicitation/complete') {
    handleAcpElicitationCompleteNotification(state, turn, params);
    return;
  }
  if (method !== 'session/update') {
    emitUnhandledNotification(
      turn,
      method,
      `ACP notification ${method} is not known to this driver`,
    );
    return;
  }
  const parsed = AcpUpdateNotificationSchema.safeParse(params);
  if (!parsed.success) {
    emitUnhandledNotification(
      turn,
      method,
      `ACP update did not match schema: ${parsed.error.message}`,
    );
    return;
  }
  let updates: readonly AcpSessionUpdate[];
  try {
    updates = normalizeTransformedUpdates(parsed.data.update, state.transformUpdate);
  } catch (error) {
    reportObserverError(state.onObserverError, 'transformUpdate', error);
    if (!state.liveness.isAlive()) return;
    emitUnhandledNotification(
      turn,
      method,
      `ACP transformUpdate failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  const opened = state.isOpened();
  for (const update of updates) {
    if (!state.liveness.isAlive()) return;
    state.onSessionMeta({
      ...(update.configOptions !== undefined && { configOptions: update.configOptions }),
      ...(update.sessionUpdate === 'session_info_update' &&
        typeof update.title === 'string' && { title: update.title }),
      ...(update.availableCommands !== undefined && {
        commands: update.availableCommands.map((command) => command.name),
      }),
    });
    let deltas: readonly ExecutorDelta[] = [];
    if (turn !== undefined) {
      turn.chunk += 1;
      deltas = mapAcpUpdate(update, turn.state.turnId, turn.chunk, turn.track);
      for (const delta of deltas) offerTurnDelta(turn.channel, delta);
    } else if (opened && state.onUpdate !== undefined) {
      externalState.chunk += 1;
      deltas = mapAcpUpdate(update, 'external', externalState.chunk, externalState.track);
    }
    if (opened && state.onUpdate !== undefined) {
      const event: AcpUpdateEvent = {
        sessionId: parsed.data.sessionId,
        update,
        duringActiveTurn: turn !== undefined,
        deltas,
      };
      invokeObserver(state.onObserverError, 'onUpdate', () => state.onUpdate?.(event));
    }
  }
}

/** Create JSON-RPC notification, permission/elicitation request, and disconnect handlers for an ACP session. */
export function createAcpHandlers(state: AcpHandlersState) {
  const externalState: { chunk: number; track: AcpUpdateTrack } = {
    chunk: 0,
    track: { segment: 0, toolNames: new Map() },
  };
  const elicitationEnabled =
    state.elicitation?.form === true || state.elicitation?.url === true;
  const answerClosedRequest = (method: string): Promise<JsonRpcValue> => {
    if (state.closingGracefully?.() !== true) return leaveEngineRequestUnanswered();
    if (method === 'session/request_permission') return Promise.resolve(ACP_CANCELLED);
    if (method === 'elicitation/create' && elicitationEnabled) {
      return Promise.resolve(ACP_ELICITATION_CANCELLED);
    }
    return Promise.reject(
      new JsonRpcError(
        JSON_RPC_METHOD_NOT_FOUND,
        `${method} is not handled by this executor`,
      ),
    );
  };
  return {
    onNotification: (method: string, params: JsonRpcValue | undefined) => {
      if (!state.liveness.isAlive()) return;
      handleAcpNotification(state, externalState, method, params);
    },
    onRequest: (
      method: string,
      params: JsonRpcValue | undefined,
      id: string | number,
    ) => {
      if (!state.liveness.isAlive()) return answerClosedRequest(method);
      return handleAcpRequest(state, method, params, id);
    },
    onEnd: state.onEnd,
  };
}
