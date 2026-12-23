/**
 * Multipart body construction for `callTelegramBotApi`.
 *
 * Kept separate from `bot-api.ts` so HTTP dispatch and response decoding stay concise while
 * every multipart invariant — plain-object boundaries, raw control-character rejection,
 * RFC 9110 media-type validation, nested binary refusal, key-collision checks and Bun/Node
 * filename parity — lives in one place.
 */

/**
 * One binary file part for a multipart Bot API call: a Web `Blob`/`File`,
 * or raw bytes with a filename and optional MIME type.
 */
export type TelegramBotApiFile =
  | Blob
  | {
      readonly bytes: Uint8Array;
      readonly filename: string;
      readonly contentType?: string;
    };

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

function appendParamField(
  form: FormData,
  method: string,
  key: string,
  value: unknown,
): void {
  if (typeof value === 'string') {
    form.append(key, value);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Telegram ${method}: params["${key}"] must be a finite number`);
    }
    form.append(key, String(value));
    return;
  }
  if (typeof value === 'boolean') {
    form.append(key, String(value));
    return;
  }
  if (isBinaryValue(value)) {
    throw new TypeError(
      `Telegram ${method}: binary value in params["${key}"] must be passed via files and attach://<name>`,
    );
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    const serialized = serializeJsonParam(method, key, value);
    if (serialized !== undefined) form.append(key, serialized);
    return;
  }
  throw new TypeError(`Telegram ${method}: unsupported multipart param "${key}"`);
}

function appendFilePart(
  form: FormData,
  method: string,
  key: string,
  file: unknown,
): void {
  if (file instanceof Blob) {
    if (file.type !== '') {
      validateMediaType(method, key, file.type);
    }
    if (typeof File === 'function' && file instanceof File) {
      const filename = validateFilename(method, key, file.name);
      form.append(key, file, filename);
      return;
    }
    // Explicit `'blob'` aligns Bun (which otherwise emits `filename=""`) with WHATWG / Node.
    form.append(key, file, 'blob');
    return;
  }
  if (
    !isPlainObject(file) ||
    !(file.bytes instanceof Uint8Array) ||
    typeof file.filename !== 'string'
  ) {
    throw new TypeError(
      `Telegram ${method}: files["${key}"] must be a Blob or { bytes: Uint8Array, filename: string, contentType?: string }`,
    );
  }
  const filename = validateFilename(method, key, file.filename);
  let contentType: string | undefined;
  if (file.contentType !== undefined) {
    if (typeof file.contentType !== 'string') {
      throw new TypeError(
        `Telegram ${method}: files["${key}"].contentType must be a string`,
      );
    }
    contentType = validateMediaType(method, key, file.contentType);
  }
  const copy = new Uint8Array(file.bytes.byteLength);
  copy.set(file.bytes);
  const blob =
    contentType !== undefined
      ? new Blob([copy], { type: contentType })
      : new Blob([copy]);
  form.append(key, blob, filename);
}

/**
 * Build a `FormData` body when `files` is provided and non-empty; return `undefined` to keep
 * the existing `application/json` request path when `files` is omitted or `{}`.
 */
export function buildTelegramMultipartBody(
  method: string,
  params: Readonly<Record<string, unknown>> | undefined,
  files: Readonly<Record<string, TelegramBotApiFile>> | undefined,
): FormData | undefined {
  if (files === undefined) return undefined;
  if (!isPlainObject(files)) {
    throw new TypeError(`Telegram ${method}: files must be a plain object`);
  }
  const fileEntries = Object.entries(files);
  if (fileEntries.length === 0) return undefined;
  if (params !== undefined && !isPlainObject(params)) {
    throw new TypeError(`Telegram ${method}: params must be a plain object`);
  }
  const form = new FormData();
  const paramKeys = new Set<string>();
  if (params !== undefined) {
    for (const [rawKey, value] of Object.entries(params)) {
      if (value === undefined) continue;
      const key = validatePartName(method, rawKey);
      appendParamField(form, method, key, value);
      paramKeys.add(key);
    }
  }
  for (const [rawKey, file] of fileEntries) {
    const key = validatePartName(method, rawKey);
    if (paramKeys.has(key)) {
      throw new TypeError(
        `Telegram ${method}: multipart field "${key}" cannot appear in both params and files`,
      );
    }
    appendFilePart(form, method, key, file);
  }
  return form;
}
