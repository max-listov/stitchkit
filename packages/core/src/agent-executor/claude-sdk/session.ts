import { randomUUID } from 'node:crypto';
import type { Options, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { abortReason, raceAbort } from '../../internal/abort-race';
import { newClaudeTurnState } from '../claude/classify';
import {
  type ClaudePendingPermissionDetail,
  claudeUserContent,
} from '../claude/protocol';
import { claudeTranscriptExists, claudeTranscriptPath } from '../claude/transcript';
import {
  createClaudeTurnCoordinator,
  initCoordinatedTurnFields,
} from '../claude/turn-coordinator';
import type { AgentEngineSession, AgentEngineTurn } from '../engine';
import type { PlanLimits } from '../hello';
import { imageTurnStarter } from '../image-input';
import { planLimitsReadFailed } from '../plan-limits';
import { engineEnvironment, engineProfile } from '../profile';
import {
  createTurnDeltaChannel,
  type SessionLiveness,
  sessionAbort,
  sessionLiveness,
} from '../session-primitives';
import { type ClaudeSdkFlagSettings, createClaudeSdkControls } from './controls';
import type {
  ClaudeSdkDriverConfig,
  ClaudeSdkOpenInput,
  ClaudeSdkSession,
} from './driver';
import {
  createSdkCanUseTool,
  type RunningQueryHandle,
  type SdkTurnCoordinator,
  type SdkTurnSlot,
  sdkTurnHandle,
  stoppedPermission,
} from './query-loop';
import { createSdkQueryManager } from './query-manager';
import { hasDelegationVerification, validateClaudeSdkOpenInput } from './query-options';
import { createSdkSteerTurn, isClaudeSdkUuid } from './steer';

/** How many times a turn re-launches a query that exited while the turn was being bound to it. */
const MAX_QUERY_RELAUNCHES = 3;

/** How long `close()` waits for spawned Claude Code processes: the SDK's grace, then the group stop. */
const ENGINE_EXIT_WAIT_MS = 10_000;

export async function waitForClaudeSdkEngineExits(
  exits: ReadonlySet<Promise<void>>,
): Promise<void> {
  if (exits.size === 0) return;
  await raceAbort(Promise.all(exits), AbortSignal.timeout(ENGINE_EXIT_WAIT_MS)).catch(
    () => {
      throw new Error(
        `Claude Code did not exit within ${ENGINE_EXIT_WAIT_MS} ms of closing the SDK session`,
      );
    },
  );
}

/** Build the `startTurn` dispatcher for one Claude SDK session, enforcing single-turn concurrency. */
function createSdkStartTurn(input: {
  config: ClaudeSdkDriverConfig;
  sessionId: string;
  signal: AbortSignal;
  liveness: SessionLiveness;
  coordinator: SdkTurnCoordinator;
  isStarting: () => boolean;
  setStarting: (value: boolean) => void;
  markResumable: () => void;
  ensureQuery: (startLoopImmediately: boolean) => Promise<RunningQueryHandle>;
  isRunning: (handle: RunningQueryHandle) => boolean;
}) {
  return imageTurnStarter<
    Parameters<AgentEngineSession['startTurn']>[0],
    AgentEngineTurn
  >({
    driverLabel: 'The Agent SDK driver',
    busyMessage: 'A turn is already running in this Claude session',
    imageOptions: input.config,
    signal: input.signal,
    check(turnInput) {
      input.liveness.ensureAlive();
      if (input.coordinator.isBusy() || input.isStarting())
        throw new Error('A turn is already running in this Claude session');
      if (!isClaudeSdkUuid(turnInput.clientId))
        throw new TypeError('The Agent SDK driver needs a UUID client id');
    },
    async dispatch(turnInput, parts) {
      const clientId = turnInput.clientId;
      if (!isClaudeSdkUuid(clientId))
        throw new TypeError('The Agent SDK driver needs a UUID client id');
      input.setStarting(true);
      let active: RunningQueryHandle;
      try {
        // Defer loop start until `turn` is registered so a query calling `canUseTool` on its first
        // step always sees the active turn.
        active = await input.ensureQuery(false);
        // An idle query can exit while this await is pending; its handle then reads no input.
        // Bind the turn only to the query that is running now.
        for (let attempt = 1; !input.isRunning(active); attempt += 1) {
          if (attempt > MAX_QUERY_RELAUNCHES)
            throw new Error(
              'The Claude SDK query kept exiting before the turn could start',
            );
          active = await input.ensureQuery(false);
        }
      } finally {
        input.setStarting(false);
      }
      input.liveness.ensureAlive();
      if (input.coordinator.isBusy())
        throw new Error('A turn is already running in this Claude session');
      const turn: SdkTurnSlot = {
        state: newClaudeTurnState(turnInput.turnId, clientId),
        channel: createTurnDeltaChannel(),
        pending: new Map(),
        settled: false,
        ...initCoordinatedTurnFields({ origin: 'host', observed: true }),
      };
      input.coordinator.registerHostTurn(turn);
      try {
        active.send({
          type: 'user',
          message: { role: 'user', content: claudeUserContent(parts) },
          parent_tool_use_id: null,
          uuid: clientId,
          session_id: input.sessionId,
        });
        input.markResumable();
        active.startLoop();
        return sdkTurnHandle(turn, active.query, input.liveness);
      } catch (error) {
        input.coordinator.rollbackHostTurn(turn);
        throw error;
      }
    },
  });
}

function recordSdkPlanLimitsFailure(
  limits: Map<string, PlanLimits>,
  profileId: string,
  error: unknown,
): void {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const boundedMessage =
    rawMessage.trim().length > 0 ? rawMessage.slice(0, 4096) : 'Plan limits read failed';
  limits.set(
    profileId,
    planLimitsReadFailed({
      previous: limits.get(profileId),
      error: boundedMessage,
      now: new Date(),
    }),
  );
}

async function eagerStartQueryIfRequired(input: {
  config: ClaudeSdkDriverConfig;
  ensureQuery: (startLoopImmediately: boolean) => Promise<RunningQueryHandle>;
  shutdown: (reason: unknown) => void;
  linked: ReturnType<typeof sessionAbort>;
  engineExits: ReadonlySet<Promise<void>>;
}): Promise<void> {
  if (
    !hasDelegationVerification(input.config.verifyDelegation) &&
    input.config.wrapCommand === undefined
  ) {
    return;
  }
  try {
    await input.ensureQuery(true);
  } catch (error) {
    input.shutdown(error);
    input.linked.abort();
    input.linked.release();
    await waitForClaudeSdkEngineExits(input.engineExits).catch(() => undefined);
    throw error;
  }
}

interface SdkSessionState {
  pendingResumeSessionAt: Options['resumeSessionAt'];
  pendingResumeDropsTurn: Options['resumeDropsTurn'];
  startingTurn: boolean;
  opened: boolean;
  providerPid: number | undefined;
  remoteControlAvailable: boolean | undefined;
  activeModel: string | undefined;
  activePermissionMode: NonNullable<Options['permissionMode']>;
  flagSettingsOverlay: ClaudeSdkFlagSettings | undefined;
  running: RunningQueryHandle | undefined;
  inFlightClose: (() => void) | undefined;
}

function shutdownSdkSession(
  state: SdkSessionState,
  liveness: SessionLiveness,
  coordinator: SdkTurnCoordinator,
  reason: unknown,
): void {
  if (liveness.lost !== undefined) return;
  liveness.markLost(reason);
  state.providerPid = undefined;
  state.remoteControlAvailable = undefined;
  coordinator.settleAll(reason, stoppedPermission('The session was closed'));
  coordinator.resetQueryState();
  const pendingClose = state.inFlightClose;
  state.inFlightClose = undefined;
  pendingClose?.();
  const active = state.running;
  state.running = undefined;
  active?.close();
}

/**
 * One Claude session over Agent SDK queries. A query lives until it breaks;
 * a broken one fails its turn (or clears its handle when idle), and the next
 * turn or control opens a new query that resumes the session with live model,
 * permissionMode and flag settings re-applied.
 */
export async function openClaudeSdkSession(
  config: ClaudeSdkDriverConfig,
  limits: Map<string, PlanLimits>,
  input: ClaudeSdkOpenInput,
): Promise<ClaudeSdkSession> {
  validateClaudeSdkOpenInput(input);
  const ambient = config.ambient ?? process.env;
  const profile = engineProfile('claude-sdk', input.profile, ambient);
  input.signal?.throwIfAborted();
  const env = engineEnvironment(profile, ambient);
  const sessionId = input.nativeThreadId ?? randomUUID();
  const transcript = claudeTranscriptPath({
    home: profile.home,
    cwd: input.cwd,
    sessionId,
  });
  const state: SdkSessionState = {
    pendingResumeSessionAt: input.resumeSessionAt,
    pendingResumeDropsTurn: input.resumeDropsTurn,
    startingTurn: false,
    opened: false,
    providerPid: undefined,
    remoteControlAvailable: undefined,
    activeModel: config.model,
    activePermissionMode: config.permissionMode ?? 'default',
    flagSettingsOverlay: undefined,
    running: undefined,
    inFlightClose: undefined,
  };
  const coordinator = createClaudeTurnCoordinator<
    PermissionResult,
    ClaudePendingPermissionDetail<Record<string, unknown>>,
    SdkTurnSlot
  >();
  const engineExits = new Set<Promise<void>>();

  const linked = sessionAbort(input.signal);
  const liveness = sessionLiveness({
    closedMessage: 'The Claude SDK session is closed',
    caller: input.signal,
    linked: linked.signal,
  });
  const isClosed = () => !liveness.isAlive();
  const ensureSessionAlive = () => liveness.ensureAlive();
  const shutdown = (reason: unknown) =>
    shutdownSdkSession(state, liveness, coordinator, reason);
  linked.signal.addEventListener('abort', () => shutdown(abortReason(linked.signal)), {
    once: true,
  });
  const canUseTool = createSdkCanUseTool({
    getTurn: () => coordinator.getActiveTurn(),
    isClosed,
    ...(config.onPermissionRequest !== undefined && {
      onPermissionRequest: config.onPermissionRequest,
    }),
    ...(config.onObserverError !== undefined && {
      onObserverError: config.onObserverError,
    }),
  });
  const ensureQuery = createSdkQueryManager({
    config,
    cwd: input.cwd,
    env,
    profileId: profile.profileId,
    limits,
    sessionId,
    signal: linked.signal,
    liveness,
    canUseTool,
    ...(input.onStartupPhase !== undefined && { onStartupPhase: input.onStartupPhase }),
    isOpened: () => state.opened,
    isClosed,
    ensureAlive: ensureSessionAlive,
    // Like the CLI, resume only a conversation Claude Code has written: a first query that died
    // before its transcript leaves nothing to resume, and resuming it would fail every later one.
    getResume: async () => ({
      resume:
        state.pendingResumeSessionAt !== undefined ||
        (await claudeTranscriptExists(transcript)),
      ...(state.pendingResumeSessionAt !== undefined && {
        resumeSessionAt: state.pendingResumeSessionAt,
      }),
      ...(state.pendingResumeDropsTurn !== undefined && {
        resumeDropsTurn: state.pendingResumeDropsTurn,
      }),
    }),
    getLiveConfig: () => ({
      activeModel: state.activeModel,
      activePermissionMode: state.activePermissionMode,
      flagSettingsOverlay: state.flagSettingsOverlay,
    }),
    coordinator,
    getRunning: () => state.running,
    setRunning: (handle) => {
      state.running = handle;
    },
    getInFlightClose: () => state.inFlightClose,
    setInFlightClose: (fn) => {
      state.inFlightClose = fn;
    },
    recordPid: (pid) => {
      state.providerPid = pid;
    },
    recordRemoteControlAvailable: (available) => {
      state.remoteControlAvailable = available;
    },
    onPidExit: (exitedPid) => {
      if (state.providerPid === exitedPid) state.providerPid = undefined;
    },
    trackExit: (exited) => {
      engineExits.add(exited);
      void exited.then(() => engineExits.delete(exited));
    },
  });

  await eagerStartQueryIfRequired({
    config,
    ensureQuery,
    shutdown,
    linked,
    engineExits,
  });

  const startTurn = createSdkStartTurn({
    config,
    sessionId,
    signal: linked.signal,
    liveness,
    coordinator,
    isStarting: () => state.startingTurn,
    setStarting: (value) => {
      state.startingTurn = value;
    },
    markResumable: () => {
      state.pendingResumeSessionAt = undefined;
      state.pendingResumeDropsTurn = undefined;
    },
    ensureQuery,
    isRunning: (handle) => state.running === handle,
  });

  const steerTurn = createSdkSteerTurn({
    imageOptions: config,
    sessionId,
    signal: linked.signal,
    liveness,
    getTurn: () => coordinator.getActiveTurn(),
    getRunning: () => state.running,
  });

  const controls = createClaudeSdkControls({
    signal: linked.signal,
    isClosed,
    ensureAlive: ensureSessionAlive,
    ensureQuery: () => ensureQuery(true),
    setActiveModel: (model) => {
      state.activeModel = model;
    },
    setActivePermissionMode: (mode) => {
      state.activePermissionMode = mode;
    },
    recordFlagSettings: (settings) => {
      state.flagSettingsOverlay = { ...state.flagSettingsOverlay, ...settings };
    },
    recordRemoteControlAvailable: (available) => {
      state.remoteControlAvailable = available;
    },
    recordPlanLimits: (next) => {
      limits.set(profile.profileId, next);
    },
    recordPlanLimitsFailure: (error) =>
      recordSdkPlanLimitsFailure(limits, profile.profileId, error),
  });

  state.opened = true;
  return {
    nativeThreadId: sessionId,
    get providerPid() {
      return state.providerPid;
    },
    get remoteControlAvailable() {
      return state.remoteControlAvailable;
    },
    startTurn,
    steerTurn,
    ...controls,
    async close() {
      liveness.markClosing();
      shutdown(new Error('The Claude SDK session is closed'));
      linked.abort();
      linked.release();
      // Stop and wait, like every engine: a process this driver spawned is gone when close
      // resolves. One the SDK spawned itself gives no handle to wait on.
      await waitForClaudeSdkEngineExits(engineExits);
    },
  };
}
