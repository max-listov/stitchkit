/**
 * Multipart body construction and validation for `callTelegramBotApi`.
 *
 * Kept separate from `bot-api.ts` so HTTP dispatch and response decoding stay concise while
 * every multipart invariant — plain-object boundaries, raw control-character rejection,
 * RFC 9110 media-type validation, nested binary refusal, key-collision checks, Bun/Node
 * filename parity, and O(1)-RAM disk file streaming — lives in one place.
 */

import {
  openStreamMultipart,
  type StreamedMultipartBody,
  type ValidatedFilePart,
} from './bot-api-multipart-stream';

/**
 * One binary file part for a multipart Bot API call: a Web `Blob`/`File`,
 * raw bytes with a filename, or a local disk path streamed without buffering into RAM.
 */
export type TelegramBotApiFile =
  | Blob
  | {
      readonly bytes: Uint8Array;
      readonly filename: string;
      readonly contentType?: string;
    }
  | {
      readonly path: string;
      readonly filename: string;
      readonly contentType?: string;
    };

/** Prepared multipart request body ready for `fetch` or `createTelegramBotTransport`. */
export type PreparedTelegramMultipartBody =
  | {
      readonly kind: 'form-data';
      readonly body: FormData;
      readonly dispose: () => Promise<void>;
    }
  | StreamedMultipartBody;

/** RFC 9110 §8.3.1 media-type (`type/subtype` with optional `name=token|"quoted"` parameters, ASCII SP only). */
const MEDIA_TYPE_PATTERN =
  /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+(?: *; *[!#$%&'*+\-.^_`|~0-9A-Za-z]+=(?:[!#$%&'*+\-.^_`|~0-9A-Za-z]+|"(?:[ \x21\x23-\x5B\x5D-\x7E]|\\[ \x21-\x7E])*"))*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isBinaryValue(value: unknown): boolean {
  return (
    value instanceof Blob ||
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)
  );
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validatePartName(method: string, name: string): string {
  if (
    hasControlChar(name) ||
    name.includes('"') ||
    name.includes('\\') ||
    name.trim() !== name ||
    name.length === 0
  ) {
    throw new TypeError(
      `Telegram ${method}: multipart field name must be non-empty and free of surrounding whitespace, quotes, backslashes, or control characters`,
    );
  }
  return name;
}

function validateFilename(method: string, key: string, filename: string): string {
  if (
    hasControlChar(filename) ||
    filename.includes('"') ||
    filename.includes('\\') ||
    filename.includes('/')
  ) {
    throw new TypeError(
      `Telegram ${method}: files["${key}"] filename must be free of path separators, quotes, or control characters`,
    );
  }
  const trimmed = filename.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`Telegram ${method}: files["${key}"] filename must not be empty`);
  }
  return trimmed;
}

function validateMediaType(method: string, key: string, contentType: string): string {
  if (hasControlChar(contentType)) {
    throw new TypeError(
      `Telegram ${method}: files["${key}"] contentType must not contain control characters`,
    );
  }
  if (!MEDIA_TYPE_PATTERN.test(contentType)) {
    throw new TypeError(
      `Telegram ${method}: files["${key}"] contentType must be a valid MIME media type`,
    );
  }
  return contentType;
}

function validateFilePath(method: string, key: string, filePath: string): string {
  if (filePath.includes('\0') || filePath.trim().length === 0) {
    throw new TypeError(
      `Telegram ${method}: files["${key}"] path must be a non-empty file path without NUL bytes`,
    );
  }
  return filePath;
}

function serializeJsonParam(
  method: string,
  key: string,
  value: unknown,
): string | undefined {
  return JSON.stringify(
    value,
    function (this: unknown, property: string, current: unknown) {
      // Inspect the pre-`toJSON` value so `Buffer` (whose `toJSON` runs before the replacer)
      // is still rejected instead of turning into `{"type":"Buffer","data":[...]}`.
      const raw: unknown =
        property === ''
          ? value
          : typeof this === 'object' && this !== null
            ? Reflect.get(this, property)
            : current;
      if (isBinaryValue(raw) || isBinaryValue(current)) {
        throw new TypeError(
          `Telegram ${method}: binary value in params["${key}"] must be passed via files and attach://<name>`,
        );
      }
      if (
        (typeof raw === 'number' && !Number.isFinite(raw)) ||
        (typeof current === 'number' && !Number.isFinite(current))
      ) {
        throw new TypeError(
          `Telegram ${method}: params["${key}"] contains a non-finite number`,
        );
      }
      return current;
    },
  );
}

function formatParamField(
  method: string,
  key: string,
  value: unknown,
): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Telegram ${method}: params["${key}"] must be a finite number`);
    }
    return String(value);
  }
  if (typeof value === 'boolean') return String(value);
  if (isBinaryValue(value)) {
    throw new TypeError(
      `Telegram ${method}: binary value in params["${key}"] must be passed via files and attach://<name>`,
    );
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    return serializeJsonParam(method, key, value);
  }
  throw new TypeError(`Telegram ${method}: unsupported multipart param "${key}"`);
}

function validateFilePart(method: string, key: string, file: unknown): ValidatedFilePart {
  if (file instanceof Blob) {
    if (file.type !== '') {
      validateMediaType(method, key, file.type);
    }
    const filename =
      typeof File === 'function' && file instanceof File
        ? validateFilename(method, key, file.name)
        : // Explicit `'blob'` aligns Bun (which otherwise emits `filename=""`) with WHATWG / Node.
          'blob';
    return {
      kind: 'blob',
      key,
      blob: file,
      filename,
      contentType: file.type || 'application/octet-stream',
    };
  }
  if (!isPlainObject(file) || typeof file.filename !== 'string') {
    throw new TypeError(
      `Telegram ${method}: files["${key}"] must be a Blob, { bytes: Uint8Array, filename: string, contentType?: string }, or { path: string, filename: string, contentType?: string }`,
    );
  }
  const hasBytes = file.bytes !== undefined;
  const hasPath = file.path !== undefined;
  if (hasBytes && hasPath) {
    throw new TypeError(
      `Telegram ${method}: files["${key}"] cannot specify both bytes and path`,
    );
  }
  let contentType: string | undefined;
  if (file.contentType !== undefined) {
    if (typeof file.contentType !== 'string') {
      throw new TypeError(
        `Telegram ${method}: files["${key}"].contentType must be a string`,
      );
    }
    contentType = validateMediaType(method, key, file.contentType);
  }
  if (hasPath) {
    if (typeof file.path !== 'string') {
      throw new TypeError(`Telegram ${method}: files["${key}"].path must be a string`);
    }
    return {
      kind: 'path',
      key,
      path: validateFilePath(method, key, file.path),
      filename: validateFilename(method, key, file.filename),
      contentType,
    };
  }
  if (!(file.bytes instanceof Uint8Array)) {
    throw new TypeError(
      `Telegram ${method}: files["${key}"] must be a Blob, { bytes: Uint8Array, filename: string, contentType?: string }, or { path: string, filename: string, contentType?: string }`,
    );
  }
  const filename = validateFilename(method, key, file.filename);
  const copy = new Uint8Array(file.bytes.byteLength);
  copy.set(file.bytes);
  return { kind: 'bytes', key, bytes: copy, filename, contentType };
}

/**
 * Prepare a multipart body when `files` is provided and non-empty; return `undefined` to keep
 * the `application/json` request path when `files` is omitted or `{}`.
 *
 * Uses `FormData` when all file parts are in-memory `Blob`/`Uint8Array` (preserving existing
 * `RequestInit.body instanceof FormData` callers), and switches to an O(1)-RAM exact-length
 * `ReadableStream` when any file part references a disk `{ path }`.
 */
export async function prepareTelegramMultipartBody(
  method: string,
  params: Readonly<Record<string, unknown>> | undefined,
  files: Readonly<Record<string, TelegramBotApiFile>> | undefined,
): Promise<PreparedTelegramMultipartBody | undefined> {
  if (files === undefined) return undefined;
  if (!isPlainObject(files)) {
    throw new TypeError(`Telegram ${method}: files must be a plain object`);
  }
  const fileEntries = Object.entries(files);
  if (fileEntries.length === 0) return undefined;
  if (params !== undefined && !isPlainObject(params)) {
    throw new TypeError(`Telegram ${method}: params must be a plain object`);
  }

  const textParts: { readonly key: string; readonly value: string }[] = [];
  const paramKeys = new Set<string>();
  if (params !== undefined) {
    for (const [rawKey, value] of Object.entries(params)) {
      if (value === undefined) continue;
      const key = validatePartName(method, rawKey);
      const formatted = formatParamField(method, key, value);
      if (formatted !== undefined) textParts.push({ key, value: formatted });
      paramKeys.add(key);
    }
  }

  const validatedFiles: ValidatedFilePart[] = [];
  let hasDiskPath = false;
  for (const [rawKey, file] of fileEntries) {
    const key = validatePartName(method, rawKey);
    if (paramKeys.has(key)) {
      throw new TypeError(
        `Telegram ${method}: multipart field "${key}" cannot appear in both params and files`,
      );
    }
    const validated = validateFilePart(method, key, file);
    if (validated.kind === 'path') hasDiskPath = true;
    validatedFiles.push(validated);
  }

  if (!hasDiskPath) {
    const form = new FormData();
    for (const { key, value } of textParts) form.append(key, value);
    for (const part of validatedFiles) {
      if (part.kind === 'blob') {
        form.append(part.key, part.blob, part.filename);
      } else if (part.kind === 'bytes') {
        const blob =
          part.contentType !== undefined
            ? new Blob([part.bytes], { type: part.contentType })
            : new Blob([part.bytes]);
        form.append(part.key, blob, part.filename);
      }
    }
    return { kind: 'form-data', body: form, dispose: async () => undefined };
  }

  return openStreamMultipart(method, textParts, validatedFiles);
}
