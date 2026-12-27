/**
 * One Bot API call over `fetch`, with no bot library.
 *
 * The operator channel and the broadcast send outside any update handler — from
 * a script, a schedule, a failure observer — where a whole grammY instance is
 * more than the job needs. What they need is one request whose refusal keeps
 * Telegram's own structured answer, because `classifyTelegramSendFailure`
 * reads `error_code` and `parameters.retry_after` before it ever reads prose.
 */

import { abortReason, raceAbort } from '../internal/abort-race';
import { assertTimerMs, withSignalDeadline } from '../internal/deadline';
import { BOT_TOKEN_SECRET, SECRET_MASK } from '../internal/secret-shapes';
import { isRecord } from '../internal/typed';
import {
  prepareTelegramMultipartBody,
  type TelegramBotApiFile,
} from './bot-api-multipart';
import { isTelegramNotDispatchedError } from './not-dispatched';
import {
  invokeTelegramBotTransport,
  isTelegramBotTransport,
  type TelegramFetch,
} from './transport';

/**
 * The secret half of a bot token — what follows the bot's numeric id and the
 * colon. The id stays readable: it is the bot's public user id, and the only
 * thing in a masked line that tells which bot failed.
 *
 * For masking, not for validation. `redact` and every logger built on it mask
 * it already; `redactTelegramBotToken` masks it in a string of your own.
 */
// alias: the public name of the pattern the redactor owns.
export const TELEGRAM_BOT_TOKEN_PATTERN: RegExp = BOT_TOKEN_SECRET;

/** Every bot token in `text` with its secret half masked: `123456:[redacted]`. */
export function redactTelegramBotToken(text: string): string {
  return text.replace(new RegExp(BOT_TOKEN_SECRET.source, 'g'), SECRET_MASK);
}

const DEFAULT_API_ROOT = 'https://api.telegram.org';

/** Telegram refused the call. Carries its answer as fields, never the token. */
export class TelegramBotApiError extends Error {
  readonly method: string;
  readonly error_code: number;
  readonly description: string;
  readonly parameters: {
    readonly retry_after?: number;
    readonly migrate_to_chat_id?: number;
  };

  constructor(
    method: string,
    answer: {
      error_code: number;
      description: string;
      parameters?: TelegramBotApiError['parameters'];
    },
  ) {
    super(`Telegram ${method} failed: ${answer.error_code} ${answer.description}`);
    this.name = 'TelegramBotApiError';
    this.method = method;
    this.error_code = answer.error_code;
    this.description = answer.description;
    this.parameters = answer.parameters ?? {};
  }
}

export interface TelegramBotApiCall {
  readonly token: string;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
  /**
   * Optional binary file parts sent as `multipart/form-data`. Keys are either
   * direct Bot API file field names (e.g. `photo`, `document`) or attachment
   * names referenced by `attach://<key>` inside `params` (e.g. `sendMediaGroup`).
   * Omitted or empty keeps the `application/json` request path.
   */
  readonly files?: Readonly<Record<string, TelegramBotApiFile>>;
  /** A local Bot API server, e.g. `http://127.0.0.1:8081`. Default: Telegram's. */
  readonly apiRoot?: string;
  /**
   * Optional per-call response timeout in milliseconds. Overrides the transport's
   * `responseTimeoutMs` when using `createTelegramBotTransport()` (including longer
   * timeouts for large media uploads or long-polling `getUpdates`), and bounds
   * external `fetch` calls with an abort deadline.
   */
  readonly responseTimeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Default: the global `fetch`. `createTelegramBotTransport()` separates a request that never
   * left (`TelegramNotDispatchedError`, safe to repeat) from one whose outcome is unknown.
   */
  readonly fetch?: TelegramFetch;
}

function numberField(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined;
}

function buildRequestInit(
  multipart: Awaited<ReturnType<typeof prepareTelegramMultipartBody>>,
  params: Readonly<Record<string, unknown>> | undefined,
  signal: AbortSignal | undefined,
): RequestInit {
  if (multipart === undefined) {
    return {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params ?? {}),
      ...(signal && { signal }),
    };
  }
  if (multipart.kind === 'form-data') {
    return {
      method: 'POST',
      body: multipart.body,
      ...(signal && { signal }),
    };
  }
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: {
      'content-type': multipart.contentType,
      'content-length': String(multipart.contentLength),
    },
    body: multipart.body,
    duplex: 'half',
    ...(signal && { signal }),
  };
  return init;
}

/**
 * Call one Bot API method and return its `result`.
 *
 * A refusal throws `TelegramBotApiError`; a request that never left throws the
 * transport's `TelegramNotDispatchedError` unchanged; any other transport failure
 * throws an error whose message names the method and never the URL, since the URL
 * holds the token.
 */
export async function callTelegramBotApi(call: TelegramBotApiCall): Promise<unknown> {
  if (call.signal?.aborted) throw abortReason(call.signal);
  assertTimerMs('responseTimeoutMs', call.responseTimeoutMs);

  const multipart = await prepareTelegramMultipartBody(
    call.method,
    call.params,
    call.files,
  );
  const root = (call.apiRoot ?? DEFAULT_API_ROOT).replace(/\/+$/, '');
  const url = `${root}/bot${call.token}/${call.method}`;
  const fetchFn = call.fetch ?? fetch;

  const dispatch = async (
    signal: AbortSignal | undefined,
    timeoutError?: Error,
  ): Promise<unknown> => {
    const requestInit = buildRequestInit(multipart, call.params, signal);
    let response: Response;
    try {
      const transportCall = invokeTelegramBotTransport(
        fetchFn,
        url,
        requestInit,
        call.responseTimeoutMs !== undefined
          ? { responseTimeoutMs: call.responseTimeoutMs }
          : undefined,
      );
      const pending = transportCall ?? fetchFn(url, requestInit);
      response = await (timeoutError !== undefined && signal !== undefined
        ? raceAbort(pending, signal)
        : pending);
    } catch (error) {
      if (call.signal?.aborted) throw abortReason(call.signal);
      if (timeoutError !== undefined && error === timeoutError) throw timeoutError;
      if (
        timeoutError !== undefined &&
        signal?.aborted &&
        signal.reason === timeoutError
      ) {
        throw timeoutError;
      }
      // Its message names no URL; it is what tells a sender the request never left.
      if (isTelegramNotDispatchedError(error)) throw error;
      const kind = error instanceof Error ? error.name : 'Error';
      throw new Error(`Telegram ${call.method} request failed (${kind})`);
    }
    let answer: unknown;
    try {
      const pendingJson = response.json();
      answer = await (timeoutError !== undefined && signal !== undefined
        ? raceAbort(pendingJson, signal)
        : pendingJson);
    } catch (error) {
      if (call.signal?.aborted) throw abortReason(call.signal);
      if (
        timeoutError !== undefined &&
        (error === timeoutError || (signal?.aborted && signal.reason === timeoutError))
      ) {
        throw timeoutError;
      }
      throw new TelegramBotApiError(call.method, {
        error_code: response.status,
        description: 'response was not JSON',
      });
    }
    if (isRecord(answer) && answer.ok === true) return answer.result;
    const parameters = isRecord(answer) ? answer.parameters : undefined;
    const retryAfter = numberField(parameters, 'retry_after');
    const migrateTo = numberField(parameters, 'migrate_to_chat_id');
    throw new TelegramBotApiError(call.method, {
      error_code: numberField(answer, 'error_code') ?? response.status,
      description:
        isRecord(answer) && typeof answer.description === 'string'
          ? answer.description
          : 'no description',
      parameters: {
        ...(retryAfter !== undefined && { retry_after: retryAfter }),
        ...(migrateTo !== undefined && { migrate_to_chat_id: migrateTo }),
      },
    });
  };

  try {
    if (call.responseTimeoutMs !== undefined && !isTelegramBotTransport(fetchFn)) {
      const timeoutError = new Error(
        `Telegram ${call.method} timed out after ${call.responseTimeoutMs} ms`,
      );
      return await withSignalDeadline(
        call.responseTimeoutMs,
        call.signal,
        () => timeoutError,
        (deadlineSignal) => dispatch(deadlineSignal, timeoutError),
      );
    }
    return await dispatch(call.signal);
  } finally {
    await multipart?.dispose();
  }
}
