/**
 * Local-first Bot API route (`local -> cloud`) with TTL-cached liveness probes,
 * dynamic file limits, voice-waveform capability detection, and safe failover.
 *
 * Failover from a local Bot API server to the cloud happens ONLY before dispatch
 * (during the cached `getMe` probe) or on a provable `TelegramNotDispatchedError`
 * (ADR 0253). An uncertain mid-request failure is never replayed to cloud.
 * Update-bound methods (`getUpdates`, `deleteWebhook`, `getWebhookInfo`, `getFile`,
 * `answerCallbackQuery`) are explicitly pinned via `callUpdateBound` so `file_id`
 * and `callback_query_id` never cross servers.
 */

import { abortReason, raceAbort } from '../internal/abort-race';
import { assertTimerMs, withSignalDeadline } from '../internal/deadline';
import { messageOf } from '../internal/error-message';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { callTelegramBotApi, redactTelegramBotToken } from './bot-api';
import type { TelegramBotApiFile } from './bot-api-multipart';
import { isTelegramNotDispatchedError } from './not-dispatched';
import { createTelegramBotTransport, type TelegramFetch } from './transport';
import { readTelegramVoiceWaveformSupport } from './voice-waveform';

/** Default public Telegram Bot API root URL. */
export const TELEGRAM_CLOUD_API_ROOT = 'https://api.telegram.org';
/** Default upload size limit for a local `--local` Bot API server (2000 MiB). */
export const TELEGRAM_LOCAL_FILE_LIMIT_BYTES = 2000 * 1024 * 1024;
/** Default upload size limit for the public cloud Bot API server (50 MiB). */
export const TELEGRAM_CLOUD_FILE_LIMIT_BYTES = 50 * 1024 * 1024;

/**
 * Bot API methods whose state, cursors, `file_id`s, or callback IDs belong to the
 * specific Bot API server that produced the update and must never fail over.
 */
export const TELEGRAM_UPDATE_BOUND_METHODS = [
  'getUpdates',
  'deleteWebhook',
  'getWebhookInfo',
  'getFile',
  'answerCallbackQuery',
] as const;

/** Which Bot API server is selected or targeted. */
export type TelegramApiRouteTarget = 'local' | 'cloud';

/** One update-bound Bot API method that must be called against its owning server. */
export type TelegramUpdateBoundMethod = (typeof TELEGRAM_UPDATE_BOUND_METHODS)[number];

/** Current state snapshot of a {@link TelegramApiRoute}. */
export interface TelegramApiRouteState {
  readonly name: TelegramApiRouteTarget;
  readonly root: string;
  readonly fileLimitBytes: number;
  /** Redacted degradation reason when falling back from local to cloud; `null` when healthy or cloud-only. */
  readonly degraded: string | null;
  readonly supportsVoiceWaveform: boolean;
  readonly voiceWaveformVersion: number | null;
}

/** Configuration for {@link createTelegramApiRoute}. */
export interface TelegramApiRouteConfig {
  readonly token: string;
  /** Local Bot API root URL (e.g. `http://127.0.0.1:8081`), or `null` for cloud-only mode. */
  readonly localRoot: string | null;
  /** Cloud Bot API root URL. Default `'https://api.telegram.org'`. */
  readonly cloudRoot?: string;
  /** Maximum upload bytes advertised when routed to local. Default `2000 MiB`. */
  readonly localFileLimitBytes?: number;
  /** Maximum upload bytes advertised when routed to cloud. Default `50 MiB`. */
  readonly cloudFileLimitBytes?: number;
  /** Deadline in ms for local `getMe` liveness probes. Default `2000`. */
  readonly probeTimeoutMs?: number;
  /** Cache TTL in ms while local is healthy. Default `15000`. */
  readonly aliveMs?: number;
  /** Backoff TTL in ms before re-probing local after degradation. Default `30000`. */
  readonly retryMs?: number;
  /** Fetch transport used for probes and calls. Default: `createTelegramBotTransport()`. */
  readonly fetch?: TelegramFetch;
  /** Clock returning epoch milliseconds. Default `Date.now`. */
  readonly now?: () => number;
  /** Called whenever the route state transitions (target, degradation reason, or waveform support). */
  readonly onStateChange?: (
    next: TelegramApiRouteState,
    previous: TelegramApiRouteState,
  ) => void;
}

/** Per-call options for {@link TelegramApiRoute.call} and {@link TelegramApiRoute.callUpdateBound}. */
export interface TelegramApiRouteCallOptions {
  readonly params?: Readonly<Record<string, unknown>>;
  readonly files?: Readonly<Record<string, TelegramBotApiFile>>;
  /** Optional per-call response timeout in milliseconds forwarded to `callTelegramBotApi`. */
  readonly responseTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Result of an outbound {@link TelegramApiRoute.call}, paired with the route that handled it. */
export interface TelegramApiRouteCallResult {
  readonly result: unknown;
  readonly route: TelegramApiRouteState;
}

/** Local-first Bot API route handle returned by {@link createTelegramApiRoute}. */
export interface TelegramApiRoute {
  /** Return the current cached state without triggering a probe. */
  state(): TelegramApiRouteState;
  /** Return the active route, probing local `getMe` if the TTL has elapsed. */
  resolve(signal?: AbortSignal): Promise<TelegramApiRouteState>;
  /** Mark local degraded immediately for `retryMs` and return the degraded cloud state. */
  markLocalDegraded(reason: string): TelegramApiRouteState;
  /**
   * Call an outbound Bot API method on the resolved route. Fails over `local -> cloud`
   * ONLY on `TelegramNotDispatchedError`; rejects update-bound methods with `TypeError`.
   */
  call(
    method: string,
    options?: TelegramApiRouteCallOptions,
  ): Promise<TelegramApiRouteCallResult>;
  /**
   * Call an update-bound method against the explicitly named server (`'local'` or `'cloud'`)
   * without failover.
   */
  callUpdateBound(
    target: TelegramApiRouteTarget,
    method: TelegramUpdateBoundMethod,
    options?: TelegramApiRouteCallOptions,
  ): Promise<unknown>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_ALIVE_MS = 15_000;
const DEFAULT_RETRY_MS = 30_000;
const UPDATE_BOUND_SET = new Set<string>(TELEGRAM_UPDATE_BOUND_METHODS);

function normalizeApiRoot(name: string, raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`[stitchkit] telegram api route: ${name} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(
      `[stitchkit] telegram api route: ${name} must use http: or https:`,
    );
  }
  return raw.replace(/\/+$/, '');
}

function sameRouteState(a: TelegramApiRouteState, b: TelegramApiRouteState): boolean {
  return (
    a.name === b.name &&
    a.root === b.root &&
    a.fileLimitBytes === b.fileLimitBytes &&
    a.degraded === b.degraded &&
    a.supportsVoiceWaveform === b.supportsVoiceWaveform &&
    a.voiceWaveformVersion === b.voiceWaveformVersion
  );
}

/**
 * Create a local-first Bot API route with TTL-cached `getMe` liveness checks,
 * voice-waveform capability detection, safe pre-dispatch / `TelegramNotDispatchedError`
 * failover to cloud, and explicit pinning for update-bound methods.
 */
export function createTelegramApiRoute(config: TelegramApiRouteConfig): TelegramApiRoute {
  if (typeof config.token !== 'string' || config.token.trim().length === 0) {
    throw new TypeError(
      '[stitchkit] telegram api route: token must be a non-empty string',
    );
  }
  const localRoot =
    config.localRoot === null ? null : normalizeApiRoot('localRoot', config.localRoot);
  const cloudRoot = normalizeApiRoot(
    'cloudRoot',
    config.cloudRoot ?? TELEGRAM_CLOUD_API_ROOT,
  );
  const localFileLimitBytes =
    config.localFileLimitBytes ?? TELEGRAM_LOCAL_FILE_LIMIT_BYTES;
  const cloudFileLimitBytes =
    config.cloudFileLimitBytes ?? TELEGRAM_CLOUD_FILE_LIMIT_BYTES;
  const probeTimeoutMs = config.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const aliveMs = config.aliveMs ?? DEFAULT_ALIVE_MS;
  const retryMs = config.retryMs ?? DEFAULT_RETRY_MS;

  assertPositiveSafeInteger('localFileLimitBytes', localFileLimitBytes, RangeError);
  assertPositiveSafeInteger('cloudFileLimitBytes', cloudFileLimitBytes, RangeError);
  assertTimerMs('probeTimeoutMs', probeTimeoutMs);
  assertTimerMs('aliveMs', aliveMs);
  assertTimerMs('retryMs', retryMs);

  const now = config.now ?? Date.now;
  const transport = config.fetch ?? createTelegramBotTransport();
  const redact = (text: string): string =>
    redactTelegramBotToken(text).replaceAll(
      config.token,
      redactTelegramBotToken(config.token),
    );

  const cloudState = (degraded: string | null): TelegramApiRouteState => ({
    name: 'cloud',
    root: cloudRoot,
    fileLimitBytes: cloudFileLimitBytes,
    degraded,
    supportsVoiceWaveform: false,
    voiceWaveformVersion: null,
  });

  let current: TelegramApiRouteState = cloudState(null);
  let checked = localRoot === null;
  let expiresAt = localRoot === null ? Number.POSITIVE_INFINITY : 0;
  let activeProbe: Promise<TelegramApiRouteState> | undefined;

  const updateState = (
    next: TelegramApiRouteState,
    ttlMs: number,
  ): TelegramApiRouteState => {
    const previous = current;
    current = next;
    checked = true;
    expiresAt = now() + ttlMs;
    if (!sameRouteState(next, previous)) {
      config.onStateChange?.(next, previous);
    }
    return current;
  };

  const markLocalDegraded = (reason: string): TelegramApiRouteState => {
    if (localRoot === null) return current;
    const cleanReason = redact(reason.trim() || 'local Bot API unavailable');
    return updateState(cloudState(cleanReason), retryMs);
  };

  const probeLocal = async (): Promise<TelegramApiRouteState> => {
    if (localRoot === null) return current;
    try {
      const me = await withSignalDeadline(
        probeTimeoutMs,
        undefined,
        () => new Error(`local Bot API probe timed out after ${probeTimeoutMs}ms`),
        (probeSignal) =>
          callTelegramBotApi({
            token: config.token,
            method: 'getMe',
            apiRoot: localRoot,
            fetch: transport,
            signal: probeSignal,
          }),
      );
      const waveform = readTelegramVoiceWaveformSupport(me);
      return updateState(
        {
          name: 'local',
          root: localRoot,
          fileLimitBytes: localFileLimitBytes,
          degraded: null,
          supportsVoiceWaveform: waveform.supported,
          voiceWaveformVersion: waveform.version,
        },
        aliveMs,
      );
    } catch (error) {
      return markLocalDegraded(messageOf(error) || 'local Bot API probe failed');
    }
  };

  const resolve = async (signal?: AbortSignal): Promise<TelegramApiRouteState> => {
    if (signal?.aborted) throw abortReason(signal);
    if (localRoot === null) return current;
    if (checked && now() < expiresAt) return current;
    if (activeProbe === undefined) {
      const run = probeLocal().finally(() => {
        if (activeProbe === run) activeProbe = undefined;
      });
      activeProbe = run;
    }
    return signal === undefined ? activeProbe : raceAbort(activeProbe, signal);
  };

  return {
    state: () => current,
    resolve,
    markLocalDegraded,
    async call(method, options) {
      if (UPDATE_BOUND_SET.has(method)) {
        throw new TypeError(
          `[stitchkit] telegram api route: "${method}" is update-bound and must use callUpdateBound(target, method, options)`,
        );
      }
      if (options?.signal?.aborted) throw abortReason(options.signal);
      const route = await resolve(options?.signal);
      try {
        const result = await callTelegramBotApi({
          token: config.token,
          method,
          ...(options?.params !== undefined && { params: options.params }),
          ...(options?.files !== undefined && { files: options.files }),
          apiRoot: route.root,
          fetch: transport,
          ...(options?.responseTimeoutMs !== undefined && {
            responseTimeoutMs: options.responseTimeoutMs,
          }),
          ...(options?.signal !== undefined && { signal: options.signal }),
        });
        return { result, route };
      } catch (error) {
        if (route.name === 'local' && isTelegramNotDispatchedError(error)) {
          const fallback = markLocalDegraded(error.message);
          const result = await callTelegramBotApi({
            token: config.token,
            method,
            ...(options?.params !== undefined && { params: options.params }),
            ...(options?.files !== undefined && { files: options.files }),
            apiRoot: fallback.root,
            fetch: transport,
            ...(options?.responseTimeoutMs !== undefined && {
              responseTimeoutMs: options.responseTimeoutMs,
            }),
            ...(options?.signal !== undefined && { signal: options.signal }),
          });
          return { result, route: fallback };
        }
        throw error;
      }
    },
    async callUpdateBound(target, method, options) {
      if (options?.signal?.aborted) throw abortReason(options.signal);
      if (target === 'local' && localRoot === null) {
        throw new TypeError(
          '[stitchkit] telegram api route: cannot call local update-bound method when localRoot is null',
        );
      }
      const apiRoot = target === 'local' ? (localRoot ?? cloudRoot) : cloudRoot;
      return callTelegramBotApi({
        token: config.token,
        method,
        ...(options?.params !== undefined && { params: options.params }),
        ...(options?.files !== undefined && { files: options.files }),
        apiRoot,
        fetch: transport,
        ...(options?.responseTimeoutMs !== undefined && {
          responseTimeoutMs: options.responseTimeoutMs,
        }),
        ...(options?.signal !== undefined && { signal: options.signal }),
      });
    },
  };
}
