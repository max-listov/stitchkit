import type { SpendGateway } from '../spend/gateway';
import type {
  LiveSpeechSttEvent,
  LiveSpeechSttStream,
  LiveStreamWebSocket,
} from '../voice/live-stream-contract';
import {
  buildScribeQuery,
  type ElevenLabsScribeCloseInfo,
  handleScribeRawFrame,
  type ScribeRuntimeState,
  settleScribeHandle,
} from './elevenlabs-scribe-helpers';
import {
  DEFAULT_ELEVENLABS_SCRIBE_MODEL,
  type ElevenLabsScribeAudioFormat,
  ElevenLabsScribeAudioFormatSchema,
  type ElevenLabsScribeCommitStrategy,
  ElevenLabsScribeCommitStrategySchema,
  type ElevenLabsScribeMessage,
  liveScribeKeyterms,
  normalizeScribeQueryLanguage,
} from './elevenlabs-scribe-protocol';
import {
  closeWebSocketGracefully,
  createTranscriptPreserver,
  encodeBase64Bytes,
  scrubProviderSecrets,
  secretValuesOf,
  type TranscriptPreserver,
} from './stream-helpers';

/**
 * Accounted ElevenLabs Scribe Realtime STT WebSocket built over `SpendGateway.beginStream`.
 * Authenticates via upgrade headers only (never in query parameters), preserves heard words
 * across abrupt disconnects, names disconnect reasons, and always settles streamed seconds.
 */

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS = 2_500;
const STREAM_PATH = '/v1/speech-to-text/realtime';
const SCRIBE_SAMPLE_RATE = 16_000;

/** Parameters for opening one accounted ElevenLabs Scribe Realtime STT stream. */
export interface OpenElevenLabsScribeInput {
  readonly model?: string | undefined;
  readonly audioFormat?: ElevenLabsScribeAudioFormat | undefined;
  readonly commitStrategy?: ElevenLabsScribeCommitStrategy | undefined;
  readonly includeTimestamps?: boolean | undefined;
  /** Optional explicit ISO 639-1/639-3 code; omitted for auto-detect (`undefined` / `'multi'`). */
  readonly languageCode?: string | undefined;
  /** Secondary languages permitted alongside `languageCode`. */
  readonly secondaryLanguages?: readonly string[] | undefined;
  /** Domain keyterms biasing recognition (deduplicated and capped to provider limits). */
  readonly keyterms?: readonly string[] | undefined;
  readonly onMessage?: ((message: ElevenLabsScribeMessage) => void) | undefined;
  readonly onEvent?: ((event: LiveSpeechSttEvent) => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
  readonly onClose?: ((info: ElevenLabsScribeCloseInfo) => void) | undefined;
}

/** Active accounted ElevenLabs Scribe Realtime STT socket. */
export interface ElevenLabsScribeSocket extends LiveSpeechSttStream {
  /** Alias for {@link LiveSpeechSttStream.sendPcm16}. */
  sendAudio(pcm16: Uint8Array): void;
  /** Alias for {@link LiveSpeechSttStream.finalize}. */
  commit(): void;
  onMessage(handler: (message: ElevenLabsScribeMessage) => void): () => void;
  onError(handler: (error: Error) => void): () => void;
  onClose(handler: (info: ElevenLabsScribeCloseInfo) => void): () => void;
}

/** Injectable WebSocket opener accepting upgrade headers. */
export type ElevenLabsScribeWebSocketOpener = (
  url: string,
  headers: Readonly<Record<string, string>>,
) => LiveStreamWebSocket;

/** Dependencies for {@link createElevenLabsScribeOpener}. */
export interface ElevenLabsScribeDeps {
  /** Spend gateway configured with an ElevenLabs provider (default provider name `'elevenlabs'`). */
  readonly gateway: SpendGateway;
  /** Provider name registered on `gateway` (default `'elevenlabs'`). */
  readonly provider?: string | undefined;
  readonly openWebSocket?: ElevenLabsScribeWebSocketOpener | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly gracefulCloseTimeoutMs?: number | undefined;
}

function defaultOpenScribeWebSocket(
  url: string,
  headers: Readonly<Record<string, string>>,
): WebSocket {
  return Reflect.construct(WebSocket, [url, { headers }]);
}

function connectScribeSocket(
  ws: LiveStreamWebSocket,
  ctx: {
    readonly state: ScribeRuntimeState;
    readonly providerName: string;
    readonly secrets: readonly string[];
    readonly preserver: TranscriptPreserver;
    readonly messageHandlers: ReadonlySet<(message: ElevenLabsScribeMessage) => void>;
    readonly onEvent?: ((event: LiveSpeechSttEvent) => void) | undefined;
    readonly connectTimeoutMs: number;
    readonly emitError: (error: Error, reason: string) => void;
    readonly settleOnce: () => Promise<void>;
  },
): Promise<void> {
  const { state, secrets, emitError } = ctx;
  return new Promise<void>((resolve, reject) => {
    let opened = false;
    const timer = setTimeout(() => {
      if (opened) return;
      const reason = `ElevenLabs Scribe connect timed out after ${ctx.connectTimeoutMs} ms`;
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
      resolve();
    });
    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') handleScribeRawFrame(event.data, ctx);
    });
    ws.addEventListener('error', () => {
      const reason = 'ElevenLabs Scribe WebSocket error';
      const error = new Error(reason);
      if (!opened) {
        clearTimeout(timer);
        state.streamError ??= error;
        state.disconnectReason ??= reason;
        state.isClosed = true;
        void ctx.settleOnce().finally(() => reject(state.streamError ?? error));
        return;
      }
      emitError(error, reason);
    });
    ws.addEventListener('close', (event) => {
      const closedByProvider = !state.isClosed;
      state.isClosed = true;
      if (!opened) {
        clearTimeout(timer);
        const reason = `ElevenLabs Scribe closed before open (code ${event.code})`;
        const error = new Error(reason);
        state.streamError ??= error;
        state.disconnectReason ??= reason;
        void ctx.settleOnce().finally(() => reject(state.streamError ?? error));
        return;
      }
      if (closedByProvider && state.streamError === null) {
        const detail = scrubProviderSecrets(
          [event.reason, state.lastNotice].filter(Boolean).join(' — '),
          secrets,
          300,
        );
        const reason = `ElevenLabs Scribe ended the stream (code ${event.code})${detail ? `: ${detail}` : ''}`;
        emitError(new Error(reason), reason);
      }
      void ctx.settleOnce();
    });
  });
}

function createScribeSocketFacade(ctx: {
  readonly attemptId: string;
  readonly ws: LiveStreamWebSocket;
  readonly state: ScribeRuntimeState;
  readonly preserver: TranscriptPreserver;
  readonly messageHandlers: Set<(message: ElevenLabsScribeMessage) => void>;
  readonly errorHandlers: Set<(error: Error) => void>;
  readonly closeHandlers: Set<(info: ElevenLabsScribeCloseInfo) => void>;
  readonly closedDone: Promise<void>;
  readonly gracefulCloseTimeoutMs: number;
  readonly settleOnce: () => Promise<void>;
}): ElevenLabsScribeSocket {
  const { ws, state } = ctx;
  const sendPcm16 = (pcm16: Uint8Array): void => {
    if (state.isClosed || ws.readyState !== WebSocket.OPEN || pcm16.byteLength === 0) {
      return;
    }
    try {
      ws.send(
        JSON.stringify({
          message_type: 'input_audio_chunk',
          audio_base_64: encodeBase64Bytes(pcm16),
          commit: false,
          sample_rate: SCRIBE_SAMPLE_RATE,
        }),
      );
      state.audioBytesSent += pcm16.byteLength;
    } catch {
      // Close handler settles.
    }
  };
  const commit = (): void => {
    if (state.isClosed || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(
        JSON.stringify({
          message_type: 'input_audio_chunk',
          audio_base_64: '',
          commit: true,
          sample_rate: SCRIBE_SAMPLE_RATE,
        }),
      );
    } catch {
      // Close handler settles.
    }
  };
  return {
    attemptId: ctx.attemptId,
    get closed() {
      return state.isClosed;
    },
    get preservedText() {
      return ctx.preserver.text();
    },
    sendPcm16,
    sendAudio: sendPcm16,
    finalize: commit,
    commit,
    onMessage(handler) {
      ctx.messageHandlers.add(handler);
      return () => {
        ctx.messageHandlers.delete(handler);
      };
    },
    onError(handler) {
      ctx.errorHandlers.add(handler);
      return () => {
        ctx.errorHandlers.delete(handler);
      };
    },
    onClose(handler) {
      if (state.settledInfo !== null) {
        handler(state.settledInfo);
        return () => undefined;
      }
      ctx.closeHandlers.add(handler);
      return () => {
        ctx.closeHandlers.delete(handler);
      };
    },
    async close(): Promise<void> {
      if (state.isClosed) {
        await ctx.closedDone;
        return;
      }
      state.isClosed = true;
      await closeWebSocketGracefully(
        ws,
        ctx.closedDone,
        ctx.gracefulCloseTimeoutMs,
        () => {
          ws.close(1000);
        },
      );
      await ctx.settleOnce();
    },
  };
}

/** Create an accounted ElevenLabs Scribe Realtime STT opener backed by `SpendGateway.beginStream`. */
export function createElevenLabsScribeOpener(deps: ElevenLabsScribeDeps) {
  const providerName = deps.provider ?? 'elevenlabs';
  const openWs = deps.openWebSocket ?? defaultOpenScribeWebSocket;
  const connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const gracefulCloseTimeoutMs =
    deps.gracefulCloseTimeoutMs ?? DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS;

  return async function openElevenLabsScribe(
    input: OpenElevenLabsScribeInput = {},
  ): Promise<ElevenLabsScribeSocket> {
    const model = input.model?.trim() || DEFAULT_ELEVENLABS_SCRIBE_MODEL;
    const audioFormat = ElevenLabsScribeAudioFormatSchema.parse(
      input.audioFormat ?? 'pcm_16000',
    );
    const commitStrategy = ElevenLabsScribeCommitStrategySchema.parse(
      input.commitStrategy ?? 'manual',
    );
    const includeTimestamps = input.includeTimestamps ?? true;
    const queryLanguage = normalizeScribeQueryLanguage(input.languageCode);
    const keyterms = liveScribeKeyterms(input.keyterms);

    const handle = await deps.gateway.beginStream(providerName, { path: STREAM_PATH });
    const headers = await handle.headers();
    const secrets = secretValuesOf(headers);
    const query = buildScribeQuery({
      model,
      audioFormat,
      commitStrategy,
      includeTimestamps,
      queryLanguage,
      secondaryLanguages: input.secondaryLanguages,
      keyterms,
    });
    const url = `${handle.webSocketOrigin}${STREAM_PATH}?${query.toString()}`;

    const messageHandlers = new Set<(message: ElevenLabsScribeMessage) => void>();
    const errorHandlers = new Set<(error: Error) => void>();
    const closeHandlers = new Set<(info: ElevenLabsScribeCloseInfo) => void>();
    if (input.onMessage) messageHandlers.add(input.onMessage);
    if (input.onError) errorHandlers.add(input.onError);
    if (input.onClose) closeHandlers.add(input.onClose);

    const preserver = createTranscriptPreserver();
    const state: ScribeRuntimeState = {
      sessionId: null,
      audioBytesSent: 0,
      isClosed: false,
      settlePromise: null,
      settledInfo: null,
      streamError: null,
      disconnectReason: null,
      lastNotice: null,
    };
    const { promise: closedDone, resolve: resolveClosed } = Promise.withResolvers<void>();

    const emitError = (error: Error, reason: string): void => {
      state.streamError ??= error;
      state.disconnectReason ??= reason;
      for (const handler of errorHandlers) handler(error);
      input.onEvent?.({
        kind: 'error',
        provider: providerName,
        error,
        reason,
        preservedText: preserver.text(),
      });
    };

    const settleOnce = (): Promise<void> => {
      if (state.settlePromise !== null) return state.settlePromise;
      state.settlePromise = (async () => {
        const durationSec = await settleScribeHandle(
          handle,
          providerName,
          state,
          secrets,
        );
        const preservedText = preserver.text();
        state.settledInfo = {
          durationSec,
          sessionId: state.sessionId,
          reason: state.disconnectReason,
          preservedText,
        };
        for (const handler of closeHandlers) handler(state.settledInfo);
        input.onEvent?.({
          kind: 'close',
          provider: providerName,
          durationSec,
          providerRequestId: state.sessionId,
          reason: state.disconnectReason,
          preservedText,
        });
        resolveClosed();
      })();
      return state.settlePromise;
    };

    let ws: LiveStreamWebSocket;
    try {
      ws = openWs(url, headers);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      state.streamError = error;
      state.disconnectReason = scrubProviderSecrets(error.message, secrets);
      await settleScribeHandle(handle, providerName, state, secrets);
      throw error;
    }

    await connectScribeSocket(ws, {
      state,
      providerName,
      secrets,
      preserver,
      messageHandlers,
      onEvent: input.onEvent,
      connectTimeoutMs,
      emitError,
      settleOnce,
    });

    return createScribeSocketFacade({
      attemptId: handle.attemptId,
      ws,
      state,
      preserver,
      messageHandlers,
      errorHandlers,
      closeHandlers,
      closedDone,
      gracefulCloseTimeoutMs,
      settleOnce,
    });
  };
}
