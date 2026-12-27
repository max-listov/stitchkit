import type { SpendGateway } from '../spend/gateway';
import type {
  LiveSpeechSttEvent,
  LiveSpeechSttStream,
  LiveStreamWebSocket,
} from '../voice/live-stream-contract';
import {
  type DeepgramState,
  type DeepgramStreamCloseInfo,
  type DeepgramStreamTranscriptEvent,
  handleDeepgramFrame,
  settleDeepgramStream,
} from './deepgram-protocol';
import {
  closeWebSocketGracefully,
  createTranscriptPreserver,
  readHeaderCaseInsensitive,
  scrubProviderSecrets,
  secretValuesOf,
  stripAuthScheme,
  type TranscriptPreserver,
} from './stream-helpers';

/**
 * Accounted Deepgram live streaming STT WebSocket built over `SpendGateway.beginStream`.
 * Preserves recognized words across disconnects, names disconnect causes, and always settles
 * streaming spend on both clean close and abrupt failure.
 */

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 8_000;
const DEFAULT_KEEPALIVE_IDLE_MS = 6_000;
const DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS = 2_500;
const DEEPGRAM_LISTEN_PATH = '/v1/listen';

/** Active accounted Deepgram live STT socket. */
export interface DeepgramLiveSocket extends LiveSpeechSttStream {}

/** Parameters for opening one accounted Deepgram live STT stream. */
export interface OpenDeepgramStreamInput {
  readonly params: URLSearchParams;
  readonly onTranscript?: ((event: DeepgramStreamTranscriptEvent) => void) | undefined;
  readonly onUtteranceEnd?: (() => void) | undefined;
  readonly onEvent?: ((event: LiveSpeechSttEvent) => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
  readonly onClose?: ((info: DeepgramStreamCloseInfo) => void) | undefined;
}

/** Injectable WebSocket constructor used by {@link createDeepgramStreamOpener}. */
export type DeepgramWebSocketOpener = (
  url: string,
  protocols: readonly string[],
) => LiveStreamWebSocket;

/** Dependencies for {@link createDeepgramStreamOpener}. */
export interface DeepgramStreamFactoryDeps {
  /** Spend gateway configured with a Deepgram provider (default provider name `'deepgram'`). */
  readonly gateway: SpendGateway;
  /** Provider name registered on `gateway` (default `'deepgram'`). */
  readonly provider?: string | undefined;
  /** Optional custom WebSocket opener (for tests or alternate runtimes). */
  readonly openWebSocket?: DeepgramWebSocketOpener | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly keepAliveIntervalMs?: number | undefined;
  readonly keepAliveIdleMs?: number | undefined;
  readonly gracefulCloseTimeoutMs?: number | undefined;
}

function defaultOpenWebSocket(url: string, protocols: readonly string[]): WebSocket {
  return new WebSocket(url, [...protocols]);
}

function connectDeepgramSocket(
  ws: LiveStreamWebSocket,
  ctx: {
    readonly state: DeepgramState;
    readonly providerName: string;
    readonly secrets: readonly string[];
    readonly preserver: TranscriptPreserver;
    readonly input: OpenDeepgramStreamInput;
    readonly connectTimeoutMs: number;
    readonly keepAliveIntervalMs: number;
    readonly keepAliveIdleMs: number;
    readonly settleOnce: () => Promise<void>;
  },
): Promise<void> {
  const { state, providerName, secrets, preserver, input } = ctx;
  return new Promise<void>((resolve, reject) => {
    let opened = false;
    const timer = setTimeout(() => {
      if (opened) return;
      const reason = `Deepgram live stream connect timed out after ${ctx.connectTimeoutMs} ms`;
      const error = new Error(reason);
      state.streamError = error;
      state.disconnectReason = reason;
      state.isClosed = true;
      try {
        ws.close();
      } catch {
        // Socket never opened.
      }
      void ctx.settleOnce().finally(() => reject(error));
    }, ctx.connectTimeoutMs);

    ws.addEventListener('open', () => {
      opened = true;
      clearTimeout(timer);
      state.keepAliveTimer = setInterval(() => {
        if (state.isClosed || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - state.lastAudioSentMs >= ctx.keepAliveIdleMs) {
          try {
            ws.send(JSON.stringify({ type: 'KeepAlive' }));
          } catch {
            // Close handler settles.
          }
        }
      }, ctx.keepAliveIntervalMs);
      resolve();
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        handleDeepgramFrame(event.data, state, providerName, secrets, preserver, input);
      }
    });

    ws.addEventListener('error', () => {
      const reason = 'Deepgram live stream WebSocket error';
      const error = new Error(reason);
      state.streamError ??= error;
      state.disconnectReason ??= reason;
      if (!opened) {
        clearTimeout(timer);
        state.isClosed = true;
        void ctx.settleOnce().finally(() => reject(error));
        return;
      }
      input.onError?.(error);
      input.onEvent?.({
        kind: 'error',
        provider: providerName,
        error,
        reason,
        preservedText: preserver.text(),
      });
    });

    ws.addEventListener('close', (event) => {
      state.isClosed = true;
      if (!opened) {
        clearTimeout(timer);
        const reason = `Deepgram live stream closed before open (code ${event.code})`;
        const error = new Error(reason);
        state.streamError ??= error;
        state.disconnectReason ??= reason;
        void ctx.settleOnce().finally(() => reject(error));
        return;
      }
      if (event.code !== 1000 && event.code !== 1005 && !state.streamError) {
        const extra = scrubProviderSecrets(event.reason || '', secrets, 200);
        const reason = `Deepgram live stream closed unexpectedly (code ${event.code})${extra ? `: ${extra}` : ''}`;
        const error = new Error(reason);
        state.streamError = error;
        state.disconnectReason = reason;
        input.onError?.(error);
        input.onEvent?.({
          kind: 'error',
          provider: providerName,
          error,
          reason,
          preservedText: preserver.text(),
        });
      }
      void ctx.settleOnce();
    });
  });
}

/** Create an accounted Deepgram live STT stream opener backed by `SpendGateway.beginStream`. */
export function createDeepgramStreamOpener(deps: DeepgramStreamFactoryDeps) {
  const providerName = deps.provider ?? 'deepgram';
  const openWs = deps.openWebSocket ?? defaultOpenWebSocket;
  const connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const keepAliveIntervalMs = deps.keepAliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
  const keepAliveIdleMs = deps.keepAliveIdleMs ?? DEFAULT_KEEPALIVE_IDLE_MS;
  const gracefulCloseTimeoutMs =
    deps.gracefulCloseTimeoutMs ?? DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS;

  return async function openDeepgramStream(
    input: OpenDeepgramStreamInput,
  ): Promise<DeepgramLiveSocket> {
    const handle = await deps.gateway.beginStream(providerName, {
      path: DEEPGRAM_LISTEN_PATH,
    });
    const headers = await handle.headers();
    const secrets = secretValuesOf(headers);
    const token = stripAuthScheme(
      readHeaderCaseInsensitive(headers, 'authorization') ?? '',
    );
    const query = input.params.toString();
    const wsUrl = `${handle.webSocketOrigin}${DEEPGRAM_LISTEN_PATH}${query ? `?${query}` : ''}`;

    const preserver = createTranscriptPreserver();
    const state: DeepgramState = {
      requestId: null,
      maxAudioSec: 0,
      metadataDurationSec: null,
      isClosed: false,
      settled: false,
      streamError: null,
      disconnectReason: null,
      lastAudioSentMs: Date.now(),
      keepAliveTimer: null,
    };

    const { promise: closedDone, resolve: resolveClosed } = Promise.withResolvers<void>();
    const settleOnce = async (): Promise<void> => {
      if (state.settled) return;
      state.settled = true;
      if (state.keepAliveTimer !== null) {
        clearInterval(state.keepAliveTimer);
        state.keepAliveTimer = null;
      }
      const durationSec = await settleDeepgramStream(
        handle,
        providerName,
        state,
        secrets,
      );
      const preservedText = preserver.text();
      input.onClose?.({
        durationSec,
        requestId: state.requestId,
        reason: state.disconnectReason,
        preservedText,
      });
      input.onEvent?.({
        kind: 'close',
        provider: providerName,
        durationSec,
        providerRequestId: state.requestId,
        reason: state.disconnectReason,
        preservedText,
      });
      resolveClosed();
    };

    let ws: LiveStreamWebSocket;
    try {
      ws = openWs(wsUrl, token.length > 0 ? ['token', token] : []);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      state.streamError = error;
      state.disconnectReason = scrubProviderSecrets(error.message, secrets);
      await settleDeepgramStream(handle, providerName, state, secrets);
      throw error;
    }

    await connectDeepgramSocket(ws, {
      state,
      providerName,
      secrets,
      preserver,
      input,
      connectTimeoutMs,
      keepAliveIntervalMs,
      keepAliveIdleMs,
      settleOnce,
    });

    return {
      attemptId: handle.attemptId,
      get closed() {
        return state.isClosed;
      },
      get preservedText() {
        return preserver.text();
      },
      sendPcm16(pcm16: Uint8Array): void {
        if (
          state.isClosed ||
          ws.readyState !== WebSocket.OPEN ||
          pcm16.byteLength === 0
        ) {
          return;
        }
        state.lastAudioSentMs = Date.now();
        ws.send(pcm16.slice());
      },
      finalize(): void {
        if (state.isClosed || ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send(JSON.stringify({ type: 'Finalize' }));
        } catch {
          // Close handler settles.
        }
      },
      async close(): Promise<void> {
        if (state.isClosed) {
          await closedDone;
          return;
        }
        state.isClosed = true;
        if (state.keepAliveTimer !== null) {
          clearInterval(state.keepAliveTimer);
          state.keepAliveTimer = null;
        }
        await closeWebSocketGracefully(ws, closedDone, gracefulCloseTimeoutMs, () => {
          ws.send(JSON.stringify({ type: 'CloseStream' }));
        });
        await settleOnce();
      },
    };
  };
}
