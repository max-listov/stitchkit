/**
 * Unified, bounded Telegram Bot API file download (`getFile` -> local disk or HTTPS).
 *
 * Calls `getFile` through `callTelegramBotApi`, reads directly from `createTelegramLocalFiles`
 * when configured (with optional `removeAfterRead`), or streams from
 * `<apiRoot>/file/bot<token>/<file_path>` enforcing `maxBytes` on `file_size`, `Content-Length`,
 * and streamed bytes while refusing redirects and redacting bot tokens from every error.
 */

import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { abortReason } from '../internal/abort-race';
import { readBoundedBody } from '../internal/bounded-body';
import { messageOf } from '../internal/error-message';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { TELEGRAM_CLOUD_API_ROOT } from './api-route';
import { callTelegramBotApi, redactTelegramBotToken } from './bot-api';
import type { TelegramLocalFiles } from './local-files';
import type { TelegramFetch } from './transport';

/** Default download byte ceiling (20 MiB — Telegram cloud Bot API download limit). */
export const DEFAULT_TELEGRAM_FILE_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;

/** Why {@link downloadTelegramBotFile} refused or failed to download a file. */
export type TelegramFileDownloadRefusal =
  | 'missing-file-path'
  | 'too-large'
  | 'redirect-refused'
  | 'http-error'
  | 'network-error';

/** Structured error thrown by {@link downloadTelegramBotFile}; never leaks the bot token. */
export class TelegramFileDownloadError extends Error {
  readonly reason: TelegramFileDownloadRefusal;
  readonly status?: number;
  readonly maxBytes?: number;
  readonly observedBytes?: number;

  constructor(
    reason: TelegramFileDownloadRefusal,
    details: {
      readonly detail?: string;
      readonly status?: number;
      readonly maxBytes?: number;
      readonly observedBytes?: number;
    } = {},
  ) {
    const extra = details.detail ? `: ${redactTelegramBotToken(details.detail)}` : '';
    const statusSuffix =
      details.status !== undefined && !details.detail ? ` (HTTP ${details.status})` : '';
    super(`Telegram file download failed (${reason})${statusSuffix}${extra}`);
    this.name = 'TelegramFileDownloadError';
    this.reason = reason;
    if (details.status !== undefined) this.status = details.status;
    if (details.maxBytes !== undefined) this.maxBytes = details.maxBytes;
    if (details.observedBytes !== undefined) this.observedBytes = details.observedBytes;
  }
}

/** Options for {@link downloadTelegramBotFile}. */
export interface DownloadTelegramBotFileOptions {
  readonly token: string;
  readonly fileId: string;
  /** Bot API server root that issued `fileId`. Default `'https://api.telegram.org'`. */
  readonly apiRoot?: string;
  /** Hard byte ceiling enforced on `file_size`, `Content-Length`, and streamed bytes. Default `20 MiB`. */
  readonly maxBytes?: number;
  /** Local Bot API files boundary (`createTelegramLocalFiles`); when set, reads from disk instead of HTTP. */
  readonly localFiles?: TelegramLocalFiles;
  /** Remove the local Bot API file after a successful disk read (applies only with `localFiles`). Default `false`. */
  readonly removeAfterRead?: boolean;
  readonly fetch?: TelegramFetch;
  readonly signal?: AbortSignal;
}

/** Downloaded file payload returned by {@link downloadTelegramBotFile}. */
export interface DownloadedTelegramBotFile {
  readonly fileId: string;
  readonly fileUniqueId?: string;
  readonly filePath: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly source: 'local-file' | 'http';
}

const TelegramFileMetaSchema = z
  .object({
    file_id: z.string().min(1).optional(),
    file_unique_id: z.string().min(1).optional(),
    file_size: z.number().int().nonnegative().optional(),
    file_path: z.string().min(1).optional(),
  })
  .loose();

function scrubToken(text: string, token: string): string {
  const masked = redactTelegramBotToken(token);
  const replacement = masked === token ? '[redacted]' : masked;
  return redactTelegramBotToken(text).replaceAll(token, replacement);
}

/**
 * Resolve `fileId` via `getFile` and return its bytes either from `localFiles`
 * or from `<apiRoot>/file/bot<token>/<file_path>`, enforcing `maxBytes`, refusing
 * redirects, and redacting the bot token on every error path.
 */
export async function downloadTelegramBotFile(
  options: DownloadTelegramBotFileOptions,
): Promise<DownloadedTelegramBotFile> {
  if (typeof options.token !== 'string' || options.token.trim().length === 0) {
    throw new TypeError('[stitchkit] telegram file download: token must be non-empty');
  }
  if (typeof options.fileId !== 'string' || options.fileId.trim().length === 0) {
    throw new TypeError('[stitchkit] telegram file download: fileId must be non-empty');
  }
  const maxBytes = options.maxBytes ?? DEFAULT_TELEGRAM_FILE_DOWNLOAD_MAX_BYTES;
  assertPositiveSafeInteger('maxBytes', maxBytes, RangeError);
  if (options.signal?.aborted) throw abortReason(options.signal);

  const rawMeta = await callTelegramBotApi({
    token: options.token,
    method: 'getFile',
    params: { file_id: options.fileId },
    ...(options.apiRoot !== undefined && { apiRoot: options.apiRoot }),
    ...(options.fetch !== undefined && { fetch: options.fetch }),
    ...(options.signal !== undefined && { signal: options.signal }),
  });
  const meta = TelegramFileMetaSchema.parse(rawMeta);
  const filePath = meta.file_path;
  if (filePath === undefined) {
    throw new TelegramFileDownloadError('missing-file-path');
  }
  if (meta.file_size !== undefined && meta.file_size > maxBytes) {
    throw new TelegramFileDownloadError('too-large', {
      maxBytes,
      observedBytes: meta.file_size,
    });
  }

  if (options.localFiles !== undefined) {
    const resolvedPath = await options.localFiles.resolve(filePath);
    if (options.signal?.aborted) throw abortReason(options.signal);
    const info = await stat(resolvedPath);
    if (info.size > maxBytes) {
      throw new TelegramFileDownloadError('too-large', {
        maxBytes,
        observedBytes: info.size,
      });
    }
    const raw = await readFile(resolvedPath);
    if (raw.byteLength > maxBytes) {
      throw new TelegramFileDownloadError('too-large', {
        maxBytes,
        observedBytes: raw.byteLength,
      });
    }
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    if (options.removeAfterRead === true) {
      await options.localFiles.remove(filePath);
    }
    return {
      fileId: options.fileId,
      ...(meta.file_unique_id !== undefined && { fileUniqueId: meta.file_unique_id }),
      filePath,
      bytes,
      source: 'local-file',
    };
  }

  const root = (options.apiRoot ?? TELEGRAM_CLOUD_API_ROOT).replace(/\/+$/, '');
  const relativePath = filePath.replace(/^\/+/, '');
  const url = `${root}/file/bot${options.token}/${relativePath}`;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      method: 'GET',
      redirect: 'manual',
      ...(options.signal !== undefined && { signal: options.signal }),
    });
  } catch (error) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    throw new TelegramFileDownloadError('network-error', {
      detail: scrubToken(messageOf(error) || 'request failed', options.token),
    });
  }

  if (
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    void response.body?.cancel?.().catch(() => undefined);
    throw new TelegramFileDownloadError('redirect-refused', { status: response.status });
  }
  if (!response.ok) {
    void response.body?.cancel?.().catch(() => undefined);
    throw new TelegramFileDownloadError('http-error', { status: response.status });
  }

  const rawLength = response.headers.get('content-length')?.trim();
  if (rawLength !== undefined && /^\d+$/.test(rawLength)) {
    const declared = Number(rawLength);
    if (declared > maxBytes) {
      void response.body?.cancel?.().catch(() => undefined);
      throw new TelegramFileDownloadError('too-large', {
        maxBytes,
        observedBytes: declared,
      });
    }
  }

  const bytes = await readBoundedBody(response.body, {
    maxBytes,
    ...(options.signal !== undefined && { signal: options.signal }),
    limitError: (observedBytes) =>
      new TelegramFileDownloadError('too-large', { maxBytes, observedBytes }),
  });

  return {
    fileId: options.fileId,
    ...(meta.file_unique_id !== undefined && { fileUniqueId: meta.file_unique_id }),
    filePath,
    bytes,
    source: 'http',
  };
}
