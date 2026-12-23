import type { AgentMessagePart } from '../../agent-parts/parts';
import { abortReason } from '../../internal/abort-race';
import type { AgentEngineSession } from '../engine';
import type { InteractionReply } from '../executor-contract';
import type { JsonRpcValue } from '../json-rpc-peer';
import type { ExecutorProfileConfig } from '../profile';
import {
  invokeObserver,
  sessionAbort,
  sessionLiveness,
  stopConnection,
} from '../session-primitives';
import type { ExecutorStartupPhase } from '../vocabulary';
import {
  type AcpDriverConfig,
  assertAcpDriverOptions,
  connectAcp,
  resolveAcpSessionMeta,
} from './v1-connect';
import { normalizeAcpElicitationCapabilities } from './v1-elicitation';
import { createAcpHandlers } from './v1-handlers';
import {
  drainExternalAcpPending,
  flushDrainedAcpResponses,
  type PendingExternalAcpRequest,
} from './v1-permission';
import {
  type AcpConfigOption,
  type AcpInitializeResult,
  AcpMcpServerSchema,
} from './v1-protocol';
import {
  type AcpSessionState,
  buildAcpSession,
  openOrReopenAcpSession,
} from './v1-session-build';
import {
  applyAcpSessionSelections,
  mergeInitialAcpConfigOptions,
} from './v1-session-options';
import { settleAcpTurn } from './v1-turn';

/**
 * How tool approvals are enforced over ACP: `'agent-initiated'` means the driver answers
 * `session/request_permission` requests when the agent sends them, but cannot compel an agent
 * to ask before running tools and never synthesizes fake requests after `tool_call` updates.
 */
export type AcpApprovalEnforcement = 'agent-initiated';

/** Input to {@link AcpDriver.open}, extending {@link AgentEngineDriver.open} with per-session overrides. */
export interface AcpOpenInput {
  readonly profile: ExecutorProfileConfig;
  readonly cwd: string;
  /** Resume or load this native session; a fresh one is started without it. */
  readonly nativeThreadId?: string | undefined;
  /** Per-session model override (overrides {@link AcpDriverConfig.model}). */
  readonly model?: string | undefined;
  /** Per-session thought level override (overrides {@link AcpDriverConfig.thoughtLevel}). */
  readonly thoughtLevel?: string | undefined;
  /** Per-session mode override (overrides {@link AcpDriverConfig.mode}). */
  readonly mode?: string | undefined;
  /** Optional observer invoked with startup phases (`spawning`, `initializing`) during open. */
  readonly onStartupPhase?: ((phase: ExecutorStartupPhase) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Input to {@link AcpSession.steerTurn} when `steerMode` is `'prompt'`. */
export interface AcpSteerTurnInput {
  readonly input: readonly AgentMessagePart[];
}

/** A session with what ACP says about it besides turns: its PID, settings, title, commands, steering, and post-settle replies. */
export interface AcpSession extends AgentEngineSession {
  /** OS process id of the active spawned ACP child, or `undefined` once the session has exited or closed. */
  readonly providerPid: number | undefined;
  /** Always `'agent-initiated'`: whether a tool pauses for host approval is decided by the agent. */
  readonly approvalEnforcement: AcpApprovalEnforcement;
  /**
   * What this session's agent process answered to `initialize`, as `probeCapabilities` returns it:
   * `agentCapabilities.promptCapabilities` says what the agent itself declares (images, audio),
   * where `driver.capabilities` says what the driver can send.
   */
  readonly initialized: AcpInitializeResult;
  /** The agent's settings as last reported: on open, on a change, and on `config_option_update`. */
  readonly configOptions: readonly AcpConfigOption[];
  /** The title the agent gave the session, once it did. */
  readonly title: string | undefined;
  /** The slash commands the agent offers, by name. */
  readonly commands: readonly string[];
  /** Optional `_meta` object returned by the agent in its `session/new`, `session/resume`, or `session/load` response. */
  readonly sessionMeta?: Readonly<Record<string, JsonRpcValue>>;
  /** Change one setting; the agent answers with every option, which may have narrowed. */
  setConfigOption(configId: string, value: string): Promise<readonly AcpConfigOption[]>;
  /** Answer a pending permission or elicitation request from either the active turn or an external observer event. */
  respond(interactionId: string, reply: InteractionReply['reply']): Promise<void>;
  /**
   * Steer the currently running turn with an additional `session/prompt` generation when
   * `steerMode` is `'prompt'`. Throws `TypeError` when `steerMode` is `'none'` (default). It
   * resolves once the prompt is sent: an agent that refuses it while an earlier prompt runs is told
   * on the turn as a non-terminal `error` delta (`itemId` `steer-refused:<generation>`), and the
   * turn stays with that earlier prompt.
   */
  steerTurn(input: AcpSteerTurnInput): Promise<{ readonly turnId: string }>;
}

export async function openAcpSession(
  config: AcpDriverConfig,
  input: AcpOpenInput,
): Promise<AcpSession> {
  assertAcpDriverOptions(config);
  const mcpServers = (config.mcpServers ?? []).map((server) =>
    AcpMcpServerSchema.parse(server),
  );
  const linked = sessionAbort(input.signal);
  const externalPending = new Map<string, PendingExternalAcpRequest>();
  const state: AcpSessionState = {
    current: undefined,
    opened: false,
    livePid: undefined,
    pidNotified: false,
    configOptions: [],
    sawConfigOptionUpdate: false,
    title: undefined,
    commands: [],
  };
  let connected: Awaited<ReturnType<typeof connectAcp>>;
  const liveness = sessionLiveness({
    closedMessage: 'The ACP session is closing',
    caller: input.signal,
    linked: linked.signal,
  });
  const recordPid = (pid: number | undefined) => {
    if (pid === undefined || !liveness.isAlive()) return;
    state.livePid = pid;
    if (!state.pidNotified && config.onProviderPid !== undefined) {
      state.pidNotified = true;
      invokeObserver(config.onObserverError, 'onProviderPid', () =>
        config.onProviderPid?.(pid),
      );
    }
  };
  try {
    connected = await connectAcp(config, input.profile, input.cwd, linked.signal, {
      ...createAcpHandlers({
        externalPending,
        liveness,
        isOpened: () => state.opened,
        getTurn: () => state.current,
        onSessionMeta(meta) {
          if (meta.configOptions !== undefined) {
            state.configOptions = meta.configOptions;
            state.sawConfigOptionUpdate = true;
          }
          if (meta.title !== undefined) state.title = meta.title;
          if (meta.commands !== undefined) state.commands = meta.commands;
        },
        ...(config.transformUpdate !== undefined && {
          transformUpdate: config.transformUpdate,
        }),
        ...(config.onUpdate !== undefined && { onUpdate: config.onUpdate }),
        ...(config.onPermissionRequest !== undefined && {
          onPermissionRequest: config.onPermissionRequest,
        }),
        ...(config.permissionRequestDelivery !== undefined && {
          permissionRequestDelivery: config.permissionRequestDelivery,
        }),
        elicitation: normalizeAcpElicitationCapabilities(config.elicitation),
        ...(config.onElicitationRequest !== undefined && {
          onElicitationRequest: config.onElicitationRequest,
        }),
        ...(config.elicitationRequestDelivery !== undefined && {
          elicitationRequestDelivery: config.elicitationRequestDelivery,
        }),
        ...(config.onElicitationComplete !== undefined && {
          onElicitationComplete: config.onElicitationComplete,
        }),
        ...(config.onObserverError !== undefined && {
          onObserverError: config.onObserverError,
        }),
        closingGracefully: () => liveness.closingGracefully,
        onEnd(error) {
          const { abortedByCaller } = liveness;
          const shouldNotify = state.opened && !liveness.closing && !abortedByCaller;
          if (!liveness.closing && !abortedByCaller) liveness.markLost(error);
          state.livePid = undefined;
          const turn = state.current;
          state.current = undefined;
          externalPending.clear();
          settleAcpTurn(
            turn,
            abortedByCaller && input.signal !== undefined
              ? abortReason(input.signal)
              : error,
            !abortedByCaller,
          );
          // The session is over: nothing follows the caller's signal any more.
          linked.abort();
          if (shouldNotify)
            invokeObserver(config.onObserverError, 'onDisconnect', () =>
              config.onDisconnect?.(error),
            );
        },
      }),
      onProviderPid: recordPid,
      ...(input.onStartupPhase !== undefined && { onStartupPhase: input.onStartupPhase }),
    });
    if (state.livePid === undefined && liveness.isAlive()) {
      recordPid((await connected.engine.pidReady) ?? connected.engine.pid);
    }
  } catch (error) {
    externalPending.clear();
    linked.release();
    throw error;
  }
  const { peer, initialized } = connected;
  const stop = async (primary?: { error: unknown }) => {
    const terminated = liveness.terminated() !== undefined;
    if (!terminated) liveness.markClosing();
    state.livePid = undefined;
    if (terminated) {
      externalPending.clear();
    } else if (drainExternalAcpPending(externalPending)) {
      await flushDrainedAcpResponses(connected.engine, linked.signal);
    }
    linked.abort();
    try {
      await stopConnection(connected, primary);
    } finally {
      linked.release();
    }
  };
  try {
    const meta = resolveAcpSessionMeta(config.sessionMeta, initialized);
    const openedSession = await openOrReopenAcpSession({
      connected,
      cwd: input.cwd,
      nativeThreadId: input.nativeThreadId,
      mcpServers,
      meta,
      signal: linked.signal,
      onBeforeFallback() {
        state.configOptions = [];
        state.sawConfigOptionUpdate = false;
        state.title = undefined;
        state.commands = [];
      },
    });
    const sessionId = openedSession.sessionId;
    state.configOptions = mergeInitialAcpConfigOptions(
      state.configOptions,
      openedSession.configOptions,
      state.sawConfigOptionUpdate,
    );
    const desiredModel = input.model ?? config.model;
    const desiredThoughtLevel = input.thoughtLevel ?? config.thoughtLevel;
    const desiredMode = input.mode ?? config.mode;
    state.configOptions = await applyAcpSessionSelections({
      peer,
      sessionId,
      configOptions: state.configOptions,
      models: openedSession.models,
      signal: linked.signal,
      ...(desiredModel !== undefined && { model: desiredModel }),
      ...(desiredThoughtLevel !== undefined && { thoughtLevel: desiredThoughtLevel }),
      ...(desiredMode !== undefined && { mode: desiredMode }),
    });
    return buildAcpSession({
      config,
      connected,
      sessionId,
      sessionMeta: openedSession.sessionMeta,
      liveness,
      linked,
      externalPending,
      state,
      stop,
    });
  } catch (error) {
    await stop({ error });
    throw error;
  }
}
