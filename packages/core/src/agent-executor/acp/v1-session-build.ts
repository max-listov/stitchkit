/**
 * One ACP session as the driver holds it: the state a session keeps, its `close`, the
 * open-or-reopen exchange with the agent, and the `AcpSession` built over them.
 * `openAcpSession` in `v1-session.ts` validates the input and drives them.
 */
import type { z } from 'zod';
import { DEFAULT_MAX_IMAGE_BYTES } from '../image-input';
import {
  JSON_RPC_LOCAL_TIMEOUT,
  JsonRpcError,
  type JsonRpcValue,
} from '../json-rpc-peer';
import type { SessionLiveness, sessionAbort } from '../session-primitives';
import {
  type AcpConnection,
  type AcpDriverConfig,
  acpCan,
  closeRequestTimeoutMs,
  type connectAcp,
  extractAcpSessionMeta,
  type resolveAcpSessionMeta,
} from './v1-connect';
import {
  answerAcpSessionRequest,
  drainExternalAcpPending,
  flushDrainedAcpResponses,
  type PendingExternalAcpRequest,
} from './v1-permission';
import {
  type AcpConfigOption,
  type AcpMcpServerSchema,
  AcpNewSessionResultSchema,
  AcpSessionStateSchema,
} from './v1-protocol';
import type { AcpSession } from './v1-session';
import { setAcpConfigOption } from './v1-session-options';
import { type AcpTurnSlot, createAcpTurnControls, settleAcpTurn } from './v1-turn';

export interface AcpSessionState {
  current: AcpTurnSlot | undefined;
  opened: boolean;
  livePid: number | undefined;
  pidNotified: boolean;
  configOptions: readonly AcpConfigOption[];
  sawConfigOptionUpdate: boolean;
  title: string | undefined;
  commands: readonly string[];
}

function createAcpSessionClose(input: {
  readonly config: AcpDriverConfig;
  readonly connected: Awaited<ReturnType<typeof connectAcp>>;
  readonly sessionId: string;
  readonly liveness: SessionLiveness;
  readonly linked: ReturnType<typeof sessionAbort>;
  readonly externalPending: Map<string, PendingExternalAcpRequest>;
  readonly state: AcpSessionState;
  readonly stop: (primary?: { error: unknown }) => Promise<void>;
}): () => Promise<void> {
  const { state, liveness, linked, externalPending } = input;
  let closePromise: Promise<void> | undefined;
  return () => {
    if (closePromise !== undefined) return closePromise;
    closePromise = (async () => {
      const terminated = liveness.terminated();
      const alreadyTerminated = terminated !== undefined;
      const closeReason =
        terminated === undefined
          ? new Error('The ACP session is closing')
          : terminated.reason;
      if (!alreadyTerminated) liveness.markClosing();
      const turn = state.current;
      state.current = undefined;
      const hadPending =
        !alreadyTerminated && ((turn?.pending.size ?? 0) > 0 || externalPending.size > 0);
      settleAcpTurn(turn, closeReason, !alreadyTerminated);
      if (alreadyTerminated) externalPending.clear();
      else drainExternalAcpPending(externalPending);
      if (!alreadyTerminated && acpCan(input.connected, 'close')) {
        await input.connected.peer
          .request(
            'session/close',
            { sessionId: input.sessionId },
            { timeoutMs: closeRequestTimeoutMs(input.config), signal: linked.signal },
          )
          .catch(() => undefined);
      } else if (hadPending) {
        await flushDrainedAcpResponses(input.connected.engine, linked.signal);
      }
      await input.stop();
    })();
    return closePromise;
  };
}

export async function openOrReopenAcpSession(input: {
  connected: AcpConnection;
  cwd: string;
  nativeThreadId: string | undefined;
  mcpServers: z.infer<typeof AcpMcpServerSchema>[];
  meta: ReturnType<typeof resolveAcpSessionMeta>;
  signal: AbortSignal;
  onBeforeFallback: () => void;
}): Promise<{
  readonly sessionId: string;
  readonly configOptions: readonly AcpConfigOption[] | null | undefined;
  readonly models: z.infer<typeof AcpSessionStateSchema>['models'];
  readonly sessionMeta: Readonly<Record<string, JsonRpcValue>> | undefined;
}> {
  const { connected, cwd, nativeThreadId, mcpServers, meta, signal, onBeforeFallback } =
    input;
  if (nativeThreadId === undefined) {
    const created = AcpNewSessionResultSchema.parse(
      await connected.peer.request(
        'session/new',
        { cwd, mcpServers, ...(meta !== undefined && { _meta: meta }) },
        { signal },
      ),
    );
    return {
      sessionId: created.sessionId,
      configOptions: created.configOptions,
      models: created.models,
      sessionMeta: extractAcpSessionMeta(created._meta),
    };
  }
  const reopen = async (method: 'session/resume' | 'session/load') =>
    AcpSessionStateSchema.parse(
      (await connected.peer.request(
        method,
        {
          sessionId: nativeThreadId,
          cwd,
          mcpServers,
          ...(meta !== undefined && { _meta: meta }),
        },
        { signal },
      )) ?? {},
    );
  let reopened: z.infer<typeof AcpSessionStateSchema>;
  // `resume` reopens without replaying the history; `load` replays it.
  if (acpCan(connected, 'resume')) {
    try {
      reopened = await reopen('session/resume');
    } catch (resumeError) {
      if (
        !(resumeError instanceof JsonRpcError) ||
        resumeError.code === JSON_RPC_LOCAL_TIMEOUT ||
        signal.aborted ||
        !acpCan(connected, 'load')
      ) {
        throw resumeError;
      }
      onBeforeFallback();
      try {
        reopened = await reopen('session/load');
      } catch (loadError) {
        if (!signal.aborted && loadError instanceof JsonRpcError) {
          throw new JsonRpcError(
            loadError.code,
            `ACP session/resume failed (${resumeError.message}) and fallback session/load also failed (${loadError.message})`,
            loadError.data,
            { cause: loadError },
          );
        }
        throw loadError;
      }
    }
  } else {
    reopened = await reopen('session/load');
  }
  return {
    sessionId: nativeThreadId,
    configOptions: reopened.configOptions,
    models: reopened.models,
    sessionMeta: extractAcpSessionMeta(reopened._meta),
  };
}

export function buildAcpSession(input: {
  readonly config: AcpDriverConfig;
  readonly connected: Awaited<ReturnType<typeof connectAcp>>;
  readonly sessionId: string;
  readonly sessionMeta: Readonly<Record<string, JsonRpcValue>> | undefined;
  readonly liveness: SessionLiveness;
  readonly linked: ReturnType<typeof sessionAbort>;
  readonly externalPending: Map<string, PendingExternalAcpRequest>;
  readonly state: AcpSessionState;
  readonly stop: (primary?: { error: unknown }) => Promise<void>;
}): AcpSession {
  const {
    config,
    connected,
    sessionId,
    sessionMeta,
    liveness,
    linked,
    externalPending,
    state,
    stop,
  } = input;
  const { peer, initialized } = connected;
  const limits = {
    images: initialized.agentCapabilities?.promptCapabilities?.image === true,
    maxImageBytes: config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
    ...(config.resolveFile && { resolveFile: config.resolveFile }),
  };
  const turnControls = createAcpTurnControls({
    config,
    peer,
    sessionId,
    limits,
    liveness,
    getTurn: () => state.current,
    setTurn: (turn) => {
      state.current = turn;
    },
  });
  const close = createAcpSessionClose({
    config,
    connected,
    sessionId,
    liveness,
    linked,
    externalPending,
    state,
    stop,
  });
  liveness.ensureAlive();
  state.opened = true;
  return {
    nativeThreadId: sessionId,
    get providerPid() {
      return liveness.isAlive() ? state.livePid : undefined;
    },
    approvalEnforcement: 'agent-initiated',
    initialized,
    get configOptions() {
      return state.configOptions;
    },
    get title() {
      return state.title;
    },
    get commands() {
      return state.commands;
    },
    ...(sessionMeta !== undefined && { sessionMeta }),
    async setConfigOption(configId, value) {
      liveness.ensureAlive();
      state.configOptions = await setAcpConfigOption(
        peer,
        sessionId,
        state.configOptions,
        configId,
        value,
        linked.signal,
      );
      return state.configOptions;
    },
    async respond(interactionId, reply) {
      answerAcpSessionRequest({
        liveness,
        turn: state.current,
        externalPending,
        interactionId,
        reply,
      });
    },
    ...turnControls,
    close,
  };
}
