import {
  endEngineTurn,
  loseEngineTurn,
  type PendingEngineRequest,
} from '../engine-requests';
import { nonEmptyString } from '../session-primitives';
import type { ClaudeRuntimeEvent } from './events';
import { isClaudeRuntimeSystemSubtype, parseClaudeRuntimeEvent } from './events-wire';
import { type ClaudeRecord, ClaudeRecordSchema } from './protocol';
import {
  type ClaudeRecordRoute,
  type ClaudeRoutedTurn,
  routeClaudeRecord,
} from './record-router';
import {
  isEmptyTaskNotificationSuccess,
  isRootTurnStartRecord,
  lifecycleCloseDeltas,
  recordEchoedUuids,
} from './turn-attribution';

/** Maximum buffered root `task_notification` events kept between turns (I10). */
const MAX_PENDING_TASK_NOTIFICATIONS = 64;

/** Maximum pre-attribution frames held while waiting for a host turn's prompt UUID echo (I10). */
const MAX_HELD_FRAMES = 65_536;

/** Non-turn system subtypes that never start or attribute an autonomous turn. */
const QUIET_NON_TURN_SYSTEM = new Set(['hook_started', 'hook_response', 'status']);

type TaskNotificationEvent = Extract<
  ClaudeRuntimeEvent,
  { readonly type: 'task_notification' }
>;

/** Why Claude started a turn without a host `startTurn()` call. */
export type ClaudeAutonomousTurnReason = 'task-notification' | 'autonomous';

/** Turn slot coordinated across host turns, queued host turns, and Claude self-started turns. */
export interface ClaudeCoordinatedTurn<A, D> extends ClaudeRoutedTurn<A, D> {
  readonly origin: 'host' | 'autonomous';
  /** `false` for unobserved autonomous turns (channel closed immediately, requests denied). */
  readonly observed: boolean;
  attribution: 'pending' | 'confirmed';
  lifecycleQueued: boolean;
  lifecycleStarted: boolean;
  readonly heldFrames: unknown[];
}

/** Input passed when the coordinator opens a Claude self-started turn. */
export interface ClaudeAutonomousTurnOpenInput {
  readonly reason: ClaudeAutonomousTurnReason;
  readonly taskNotifications?: readonly TaskNotificationEvent[];
}

/** Route hooks passed per incoming record to {@link ClaudeTurnCoordinator.handleRecord}. */
export interface ClaudeCoordinatedRoute<A, D, T extends ClaudeCoordinatedTurn<A, D>>
  extends Omit<ClaudeRecordRoute<A, D, T>, 'turn' | 'clearTurn'> {
  /** Create a slot for a Claude self-started turn and return an optional observer notifier. */
  readonly openAutonomousTurn?: (input: ClaudeAutonomousTurnOpenInput) => {
    readonly slot: T;
    readonly notify?: () => void;
  };
}

/** Per-session Claude turn coordinator shared by `claude-sdk` and `claude` CLI drivers. */
export interface ClaudeTurnCoordinator<A, D, T extends ClaudeCoordinatedTurn<A, D>> {
  /** Whether a host turn, autonomous turn, or waiting host turn currently owns the session. */
  isBusy(): boolean;
  /** The turn currently receiving wire records (`undefined` when idle). */
  getActiveTurn(): T | undefined;
  /** Register a newly dispatched host turn before starting the query reader loop. */
  registerHostTurn(turn: T): void;
  /** Remove a host turn whose initial write threw before the engine saw it. */
  rollbackHostTurn(turn: T): void;
  /** Fail both the active turn and any waiting host turn on close, abort, or query exit. */
  settleAll(reason: unknown, answer: (request: PendingEngineRequest<A, D>) => A): void;
  /** Clear per-query echo and notification memory when a query process ends. */
  resetQueryState(): void;
  /** Route one wire record with UUID-based attribution and autonomous-turn promotion. */
  handleRecord(rawRecord: unknown, route: ClaudeCoordinatedRoute<A, D, T>): void;
}

interface CoordinatorState<A, D, T extends ClaudeCoordinatedTurn<A, D>> {
  activeTurn: T | undefined;
  queuedHostTurn: T | undefined;
  promptEchoMode: 'unknown' | 'early' | 'result-only';
  pendingTaskNotifications: TaskNotificationEvent[];
}

/** Initialize the coordination metadata fields on a freshly created host or autonomous slot. */
export function initCoordinatedTurnFields(input: {
  readonly origin: 'host' | 'autonomous';
  readonly observed: boolean;
}): Pick<
  ClaudeCoordinatedTurn<never, never>,
  | 'origin'
  | 'observed'
  | 'attribution'
  | 'lifecycleQueued'
  | 'lifecycleStarted'
  | 'heldFrames'
> {
  return {
    origin: input.origin,
    observed: input.observed,
    attribution: input.origin === 'autonomous' ? 'confirmed' : 'pending',
    lifecycleQueued: false,
    lifecycleStarted: false,
    heldFrames: [],
  };
}

function promoteQueuedIfIdle<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
): void {
  if (state.activeTurn !== undefined || state.queuedHostTurn === undefined) return;
  state.activeTurn = state.queuedHostTurn;
  state.queuedHostTurn = undefined;
  if (state.activeTurn.lifecycleStarted) {
    state.activeTurn.attribution = 'confirmed';
  }
}

function routeTo<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
  target: T | undefined,
  rawRecord: unknown,
  route: ClaudeCoordinatedRoute<A, D, T>,
): void {
  routeClaudeRecord(rawRecord, {
    ...route,
    turn: target,
    clearTurn(endedTurn) {
      if (endedTurn !== undefined && state.activeTurn === endedTurn) {
        state.activeTurn = undefined;
        promoteQueuedIfIdle(state);
      }
    },
  });
}

function confirmActiveHostTurn<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
  route: ClaudeCoordinatedRoute<A, D, T>,
): void {
  const host = state.activeTurn;
  if (host === undefined || host.attribution === 'confirmed') return;
  host.attribution = 'confirmed';
  const held = host.heldFrames.splice(0);
  for (const frame of held) {
    routeTo(state, state.activeTurn, frame, route);
  }
}

function openAutonomous<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
  route: ClaudeCoordinatedRoute<A, D, T>,
  resultOriginKind?: string,
): T | undefined {
  if (route.openAutonomousTurn === undefined) return undefined;
  const hadNotifications = state.pendingTaskNotifications.length > 0;
  const notifications = hadNotifications
    ? state.pendingTaskNotifications.splice(0)
    : undefined;
  const reason: ClaudeAutonomousTurnReason =
    hadNotifications || resultOriginKind === 'task-notification'
      ? 'task-notification'
      : 'autonomous';
  const opened = route.openAutonomousTurn({
    reason,
    ...(notifications !== undefined && { taskNotifications: notifications }),
  });
  state.activeTurn = opened.slot;
  opened.notify?.();
  return opened.slot;
}

function demotePendingHostForAutonomous<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
  route: ClaudeCoordinatedRoute<A, D, T>,
  resultOriginKind?: string,
): void {
  const pendingHost = state.activeTurn;
  if (pendingHost === undefined || pendingHost.origin !== 'host') return;
  const held = pendingHost.heldFrames.splice(0);
  state.queuedHostTurn = pendingHost;
  state.activeTurn = undefined;
  const autonomous = openAutonomous(state, route, resultOriginKind);
  for (const frame of held) {
    if (autonomous !== undefined) routeTo(state, autonomous, frame, route);
  }
}

function closeTurnByLifecycle<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
  target: T,
  lifecycleState: 'cancelled' | 'completed',
  route: ClaudeCoordinatedRoute<A, D, T>,
): void {
  const { outcome, deltas } = lifecycleCloseDeltas(
    target.state.turnId,
    lifecycleState,
    target.state.interruptRequested,
  );
  route.onEnd?.(target, { kind: 'end', deltas, outcome });
  endEngineTurn(target, route.ended, deltas);
  if (state.activeTurn === target) {
    state.activeTurn = undefined;
    promoteQueuedIfIdle(state);
  } else if (state.queuedHostTurn === target) {
    state.queuedHostTurn = undefined;
  }
}

function handleLifecycleRecord<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
  record: Extract<ClaudeRecord, { type: 'command_lifecycle' }>,
  rawRecord: unknown,
  route: ClaudeCoordinatedRoute<A, D, T>,
): void {
  const cmdUuid = nonEmptyString(record.command_uuid);
  if (cmdUuid !== undefined) state.promptEchoMode = 'early';

  const active = state.activeTurn;
  if (
    cmdUuid !== undefined &&
    active !== undefined &&
    active.origin === 'host' &&
    cmdUuid === active.state.initialClientId
  ) {
    if (record.state === 'queued') {
      active.lifecycleQueued = true;
      if (active.attribution === 'pending' && active.heldFrames.length > 0) {
        demotePendingHostForAutonomous(state, route);
      }
    } else if (record.state === 'started') {
      active.lifecycleStarted = true;
      confirmActiveHostTurn(state, route);
    } else if (
      record.state === 'cancelled' &&
      active.attribution === 'pending' &&
      !active.settled
    ) {
      closeTurnByLifecycle(state, active, 'cancelled', route);
    } else if (
      record.state === 'completed' &&
      active.attribution === 'pending' &&
      !active.lifecycleStarted &&
      !active.settled
    ) {
      closeTurnByLifecycle(state, active, 'completed', route);
    }
    return;
  }

  const queued = state.queuedHostTurn;
  if (
    cmdUuid !== undefined &&
    queued !== undefined &&
    cmdUuid === queued.state.initialClientId
  ) {
    if (record.state === 'queued') {
      queued.lifecycleQueued = true;
    } else if (record.state === 'started') {
      queued.lifecycleStarted = true;
      promoteQueuedIfIdle(state);
    } else if (record.state === 'cancelled' && !queued.settled) {
      closeTurnByLifecycle(state, queued, 'cancelled', route);
    } else if (
      record.state === 'completed' &&
      !queued.lifecycleStarted &&
      !queued.settled
    ) {
      closeTurnByLifecycle(state, queued, 'completed', route);
    }
    return;
  }

  routeTo(state, state.activeTurn, rawRecord, route);
}

function handlePendingHostRecord<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
  record: ClaudeRecord,
  rawRecord: unknown,
  route: ClaudeCoordinatedRoute<A, D, T>,
): void {
  const host = state.activeTurn;
  if (host === undefined) return;
  const clientId = host.state.initialClientId;
  const echoed = recordEchoedUuids(record);

  if (clientId !== undefined && echoed.includes(clientId)) {
    if (record.type !== 'result') {
      state.promptEchoMode = 'early';
    } else if (state.promptEchoMode === 'unknown') {
      state.promptEchoMode = 'result-only';
    }
    confirmActiveHostTurn(state, route);
    routeTo(state, state.activeTurn, rawRecord, route);
    return;
  }

  const echoedMatchesSteer = echoed.some((id) => host.state.pendingSteers.has(id));
  const foreignUuid = clientId !== undefined && echoed.length > 0 && !echoedMatchesSteer;
  const rootFrameWhileQueued =
    host.lifecycleQueued && !host.lifecycleStarted && isRootTurnStartRecord(record);
  const nonHumanResult =
    record.type === 'result' &&
    record.origin?.kind !== undefined &&
    record.origin.kind !== 'human';
  const unattributedQueuedResult =
    record.type === 'result' &&
    state.promptEchoMode === 'early' &&
    host.lifecycleQueued &&
    !host.lifecycleStarted &&
    echoed.length === 0;

  if (foreignUuid || rootFrameWhileQueued || nonHumanResult || unattributedQueuedResult) {
    const originKind = record.type === 'result' ? record.origin?.kind : undefined;
    demotePendingHostForAutonomous(state, route, originKind);
    if (state.activeTurn !== undefined) {
      routeTo(state, state.activeTurn, rawRecord, route);
    }
    return;
  }

  if (
    state.promptEchoMode === 'early' &&
    isRootTurnStartRecord(record) &&
    record.type !== 'result'
  ) {
    if (host.heldFrames.length < MAX_HELD_FRAMES) {
      host.heldFrames.push(rawRecord);
      return;
    }
    confirmActiveHostTurn(state, route);
  } else if (host.heldFrames.length > 0 && record.type === 'result') {
    confirmActiveHostTurn(state, route);
  }

  routeTo(state, state.activeTurn, rawRecord, route);
}

function handleSystemRecord<A, D, T extends ClaudeCoordinatedTurn<A, D>>(
  state: CoordinatorState<A, D, T>,
  record: Extract<ClaudeRecord, { type: 'system' }>,
  rawRecord: unknown,
  route: ClaudeCoordinatedRoute<A, D, T>,
): boolean {
  if (record.subtype === 'init') {
    routeTo(state, state.activeTurn, rawRecord, route);
    return true;
  }
  if (isClaudeRuntimeSystemSubtype(record.subtype)) {
    if (record.subtype === 'task_notification' && record.owned_by_subagent !== true) {
      const event = parseClaudeRuntimeEvent(record);
      if (
        event?.type === 'task_notification' &&
        state.pendingTaskNotifications.length < MAX_PENDING_TASK_NOTIFICATIONS
      ) {
        state.pendingTaskNotifications.push(event);
      }
    }
    routeTo(state, state.activeTurn, rawRecord, route);
    return true;
  }
  if (QUIET_NON_TURN_SYSTEM.has(record.subtype)) return true;
  if (record.subtype === 'thinking_tokens') {
    const active = state.activeTurn;
    if (active?.origin === 'host' && active.attribution === 'pending') {
      const echoed = recordEchoedUuids(record);
      const clientId = active.state.initialClientId;
      if (clientId !== undefined && echoed.includes(clientId)) {
        state.promptEchoMode = 'early';
        confirmActiveHostTurn(state, route);
      } else if (clientId !== undefined && echoed.length > 0) {
        state.promptEchoMode = 'early';
        demotePendingHostForAutonomous(state, route);
      }
    }
    return true;
  }
  return false;
}

/**
 * Coordinate host turns and Claude self-started turns on one session stream.
 * Matches host turns by client prompt UUID (`command_lifecycle`, replay `user.uuid`,
 * `user_message_uuid` / `user_message_uuids`) rather than arrival order so autonomous
 * background wakes neither vanish between turns nor hijack a racing `startTurn()`.
 */
export function createClaudeTurnCoordinator<
  A,
  D,
  T extends ClaudeCoordinatedTurn<A, D>,
>(): ClaudeTurnCoordinator<A, D, T> {
  const state: CoordinatorState<A, D, T> = {
    activeTurn: undefined,
    queuedHostTurn: undefined,
    promptEchoMode: 'unknown',
    pendingTaskNotifications: [],
  };

  return {
    isBusy: () => state.activeTurn !== undefined || state.queuedHostTurn !== undefined,
    getActiveTurn: () => state.activeTurn,
    registerHostTurn(turn) {
      state.activeTurn = turn;
    },
    rollbackHostTurn(turn) {
      if (state.activeTurn === turn) state.activeTurn = undefined;
      if (state.queuedHostTurn === turn) state.queuedHostTurn = undefined;
    },
    settleAll(reason, answer) {
      const primary = state.activeTurn;
      const waiting = state.queuedHostTurn;
      state.activeTurn = undefined;
      state.queuedHostTurn = undefined;
      loseEngineTurn(primary, answer, reason);
      loseEngineTurn(waiting, answer, reason);
    },
    resetQueryState() {
      state.promptEchoMode = 'unknown';
      state.pendingTaskNotifications = [];
    },
    handleRecord(rawRecord, route) {
      const parsed = ClaudeRecordSchema.safeParse(rawRecord);
      if (!parsed.success) {
        routeTo(state, state.activeTurn, rawRecord, route);
        return;
      }
      const record = parsed.data;
      if (record.type === 'rate_limit_event' || record.type === 'tool_progress') {
        routeTo(state, state.activeTurn, rawRecord, route);
        return;
      }
      if (record.type === 'control_response') return;
      if (
        record.type === 'system' &&
        handleSystemRecord(state, record, rawRecord, route)
      ) {
        return;
      }
      if (isEmptyTaskNotificationSuccess(record)) return;
      if (record.type === 'command_lifecycle') {
        handleLifecycleRecord(state, record, rawRecord, route);
        return;
      }
      if (record.type === 'user' && record.isReplay === true) {
        const replayUuid = nonEmptyString(record.uuid);
        if (replayUuid !== undefined) {
          state.promptEchoMode = 'early';
          if (
            state.activeTurn?.origin === 'host' &&
            state.activeTurn.attribution === 'pending' &&
            state.activeTurn.state.initialClientId === replayUuid
          ) {
            confirmActiveHostTurn(state, route);
          }
        }
        return;
      }
      if (state.activeTurn === undefined) {
        if (!isRootTurnStartRecord(record)) return;
        const originKind = record.type === 'result' ? record.origin?.kind : undefined;
        const opened = openAutonomous(state, route, originKind);
        if (opened !== undefined) routeTo(state, opened, rawRecord, route);
        return;
      }
      if (
        state.activeTurn.origin === 'host' &&
        state.activeTurn.attribution === 'pending'
      ) {
        handlePendingHostRecord(state, record, rawRecord, route);
        return;
      }
      routeTo(state, state.activeTurn, rawRecord, route);
    },
  };
}
