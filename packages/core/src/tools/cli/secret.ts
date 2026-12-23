/**
 * Secret reading primitives for CLI commands: interactive no-echo terminal
 * prompts, piped stdin reading, and permission-checked secret files (`0600`).
 *
 * Keeps secrets out of shell history and `ps` output (where `--token <secret>`
 * leaks credentials to every local user). Node- and Bun-portable, peer-free.
 */
import { AppError } from '../../contract/errors';
import {
  decodeUtf8Strict,
  RegularFileError,
  readRegularFileSync,
} from '../../files/regular-file';
import { utf8ByteLength } from '../../internal/bounded-body';
import { errnoOf } from '../../internal/errno';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';

const DEFAULT_MAX_SECRET_BYTES = 4096;
const utf8Encoder = new TextEncoder();

function concatBytes(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** Minimal readable stream contract accepted by {@link readSecret} (satisfied by `process.stdin` and Node streams). */
export interface SecretInputStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  on(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  off(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  off(event: 'end', listener: () => void): unknown;
  off(event: 'error', listener: (error: unknown) => void): unknown;
  off(event: 'close', listener: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/** Options for {@link readSecret}. */
export interface ReadSecretOptions {
  /** Prompt written to `output` (default `stderr`) only when `input` is a TTY. */
  readonly prompt?: string;
  /** Maximum UTF-8 byte length of the secret. Positive safe integer. Default `4096`. */
  readonly maxBytes?: number;
  /** Abort reading and restore terminal mode immediately (`REQUEST_ABORTED`, exit 130). */
  readonly signal?: AbortSignal;
  /** Input stream to read from. Default `process.stdin`. */
  readonly input?: SecretInputStream;
  /** Prompt/newline sink used only on a TTY. Default `process.stderr.write`. */
  readonly output?: (text: string) => void;
}

/** Options for {@link readSecretFile}. */
export interface ReadSecretFileOptions {
  /** Maximum UTF-8 byte length of the secret (excluding one trailing newline). Default `4096`. */
  readonly maxBytes?: number;
}

function abortedSecretError(message: string): AppError {
  return new AppError('REQUEST_ABORTED', {
    status: 499,
    message,
    retryable: false,
  });
}

function validationSecretError(message: string): AppError {
  return new AppError('VALIDATION_ERROR', {
    status: 400,
    message,
    retryable: false,
  });
}

function stripSingleTrailingNewline(value: string): string {
  if (value.endsWith('\r\n')) return value.slice(0, -2);
  if (value.endsWith('\n') || value.endsWith('\r')) return value.slice(0, -1);
  return value;
}

function readSecretFromTty(
  input: SecretInputStream,
  output: (text: string) => void,
  prompt: string | undefined,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  const setRawMode = input.setRawMode;
  if (typeof setRawMode !== 'function') {
    return Promise.reject(
      new AppError('BAD_REQUEST', {
        status: 400,
        message: 'Interactive terminal does not support raw mode without echo',
        retryable: false,
      }),
    );
  }

  return new Promise<string>((resolve, reject) => {
    const wasRaw = Boolean(input.isRaw);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chars: string[] = [];
    let byteCount = 0;
    let escapeState: 'none' | 'esc' | 'csi' | 'ss3' | 'osc' | 'osc-esc' = 'none';
    let finished = false;
    let rawModeActive = false;

    const safeWrite = (text: string) => {
      try {
        output(text);
      } catch {
        // Ignore broken output sinks so the promise always settles cleanly.
      }
    };

    const restoreRaw = () => {
      if (!rawModeActive) return;
      rawModeActive = false;
      try {
        input.setRawMode?.(wasRaw);
      } catch {
        // Ignore teardown errors if the stream already closed.
      }
    };

    const cleanup = () => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onClose);
      input.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      process.off('exit', restoreRaw);
      restoreRaw();
      input.pause();
    };

    const fail = (error: unknown, writeNewline = false) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (writeNewline) safeWrite('\n');
      reject(error);
    };

    const complete = () => {
      if (finished) return;
      finished = true;
      let tail = '';
      try {
        tail = decoder.decode();
      } catch {
        cleanup();
        safeWrite('\n');
        reject(validationSecretError('Secret input must be valid UTF-8'));
        return;
      }
      if (tail.length > 0) {
        const tailBytes = utf8ByteLength(tail);
        if (byteCount + tailBytes > maxBytes) {
          cleanup();
          safeWrite('\n');
          reject(validationSecretError(`Secret exceeds ${maxBytes}-byte limit`));
          return;
        }
        chars.push(...tail);
        byteCount += tailBytes;
      }
      cleanup();
      safeWrite('\n');
      const secret = chars.join('');
      if (secret.length === 0) {
        reject(validationSecretError('Secret cannot be empty'));
        return;
      }
      resolve(secret);
    };

    const onAbort = () => fail(abortedSecretError('Secret input aborted'), true);
    const onError = (error: unknown) => fail(error, true);
    const onEnd = () => complete();
    const onClose = () => {
      if (chars.length > 0) complete();
      else fail(abortedSecretError('Secret input stream closed'), true);
    };

    const onData = (chunk: Uint8Array | string) => {
      if (finished) return;
      let text: string;
      try {
        text =
          typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      } catch {
        fail(validationSecretError('Secret input must be valid UTF-8'), true);
        return;
      }
      for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        // Ctrl-C always aborts immediately, even mid-escape sequence.
        if (code === 0x03) {
          fail(abortedSecretError('Secret input cancelled'), true);
          return;
        }
        if (escapeState === 'osc-esc') {
          escapeState = ch === '\\' || code === 0x07 ? 'none' : 'osc';
          continue;
        }
        if (escapeState === 'osc') {
          if (code === 0x07) escapeState = 'none';
          else if (code === 0x1b) escapeState = 'osc-esc';
          continue;
        }
        if (escapeState === 'ss3') {
          escapeState = 'none';
          if (code !== 0x04 && ch !== '\r' && ch !== '\n') continue;
        }
        if (escapeState === 'esc') {
          if (ch === '[') {
            escapeState = 'csi';
            continue;
          }
          if (ch === 'O') {
            escapeState = 'ss3';
            continue;
          }
          if (ch === ']') {
            escapeState = 'osc';
            continue;
          }
          escapeState = 'none';
          if (code !== 0x04 && ch !== '\r' && ch !== '\n') continue;
        }
        if (escapeState === 'csi') {
          if (code >= 0x20 && code <= 0x3f) continue;
          escapeState = 'none';
          if (code >= 0x40 && code <= 0x7e) continue;
        }
        if (code === 0x1b) {
          escapeState = 'esc';
          continue;
        }
        if (code === 0x04 || ch === '\r' || ch === '\n') {
          complete();
          return;
        }
        if (code === 0x7f || code === 0x08) {
          const popped = chars.pop();
          if (popped !== undefined) byteCount -= utf8ByteLength(popped);
          continue;
        }
        if (code < 0x20 && ch !== '\t') continue;
        const added = utf8ByteLength(ch);
        if (byteCount + added > maxBytes) {
          fail(validationSecretError(`Secret exceeds ${maxBytes}-byte limit`), true);
          return;
        }
        chars.push(ch);
        byteCount += added;
      }
    };

    try {
      setRawMode.call(input, true);
      rawModeActive = true;
    } catch (error) {
      fail(error);
      return;
    }
    process.once('exit', restoreRaw);
    signal?.addEventListener('abort', onAbort, { once: true });
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onClose);
    input.on('error', onError);
    input.resume();
    if (prompt !== undefined && prompt.length > 0) safeWrite(prompt);
  });
}

function readSecretFromPipe(
  input: SecretInputStream,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    // Allow 2 extra bytes for a single trailing CRLF before enforcing maxBytes.
    const wireLimit = maxBytes + 2;
    let finished = false;

    const cleanup = () => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onClose);
      input.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      input.pause();
    };

    const fail = (error: unknown) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(error);
    };

    const onAbort = () => fail(abortedSecretError('Secret input aborted'));
    const onError = (error: unknown) => fail(error);
    const onClose = () => {
      if (totalBytes > 0) onEnd();
      else fail(abortedSecretError('Secret input stream closed'));
    };

    const onData = (chunk: Uint8Array | string) => {
      if (finished) return;
      const buf = typeof chunk === 'string' ? utf8Encoder.encode(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > wireLimit) {
        fail(validationSecretError(`Secret exceeds ${maxBytes}-byte limit`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (finished) return;
      finished = true;
      cleanup();
      let text: string;
      try {
        text = decodeUtf8Strict(concatBytes(chunks, totalBytes));
      } catch {
        reject(validationSecretError('Secret input must be valid UTF-8'));
        return;
      }
      const secret = stripSingleTrailingNewline(text);
      if (utf8ByteLength(secret) > maxBytes) {
        reject(validationSecretError(`Secret exceeds ${maxBytes}-byte limit`));
        return;
      }
      if (secret.length === 0) {
        reject(validationSecretError('Secret cannot be empty'));
        return;
      }
      resolve(secret);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onClose);
    input.on('error', onError);
    input.resume();
  });
}

/**
 * Read a secret from the terminal without echo (raw mode, always restored in
 * `finally`) or from piped stdin when `input` is not a TTY.
 *
 * Prompts are written strictly to `stderr` (or `options.output`) so `stdout`
 * stays reserved for structured CLI output. Ctrl-C and `signal` abort throw
 * `REQUEST_ABORTED` (CLI exit code `130`); empty or oversized input throws
 * `VALIDATION_ERROR`.
 */
export async function readSecret(options: ReadSecretOptions = {}): Promise<string> {
  assertPositiveSafeInteger('readSecret maxBytes', options.maxBytes);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SECRET_BYTES;
  if (options.signal?.aborted) {
    throw abortedSecretError('Secret input aborted');
  }
  const input: SecretInputStream = options.input ?? process.stdin;
  const output =
    options.output ??
    ((text: string) => {
      process.stderr.write(text);
    });
  if (input.isTTY === true) {
    return readSecretFromTty(input, output, options.prompt, maxBytes, options.signal);
  }
  return readSecretFromPipe(input, maxBytes, options.signal);
}

/**
 * Read a UTF-8 secret from a regular file that is readable only by its owner
 * (`mode & 0o077 === 0`, i.e. `0600` or stricter), refusing symlinks and FIFOs
 * via `readRegularFileSync` (`O_NOFOLLOW | O_NONBLOCK`).
 *
 * Strips at most one trailing `\n` or `\r\n`, refuses empty or oversized files
 * with `VALIDATION_ERROR`, refuses group/world-accessible files with
 * `FORBIDDEN` and a `chmod 600` hint, and maps missing files to `NOT_FOUND`.
 */
export function readSecretFile(
  path: string,
  options: ReadSecretFileOptions = {},
): string {
  assertPositiveSafeInteger('readSecretFile maxBytes', options.maxBytes);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SECRET_BYTES;
  let bytes: Uint8Array;
  try {
    bytes = readRegularFileSync(path, {
      limit: maxBytes + 2,
      noFollow: true,
      accept: (info) => (Number(info.mode) & 0o077) === 0,
    });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') {
      throw new AppError('NOT_FOUND', {
        status: 404,
        message: `Secret file not found: ${path}`,
        retryable: false,
        cause: error,
      });
    }
    if (error instanceof RegularFileError) {
      if (error.reason === 'rejected') {
        throw new AppError('FORBIDDEN', {
          status: 403,
          message: `Secret file "${path}" is accessible to group or others`,
          hint: `Run "chmod 600 ${path}" and try again.`,
          retryable: false,
          cause: error,
        });
      }
      if (error.reason === 'symbolic-link' || error.reason === 'not-regular') {
        throw new AppError('FILE_NOT_REGULAR', {
          status: 422,
          message: error.message,
          retryable: false,
          cause: error,
        });
      }
      if (error.reason === 'too-large') {
        throw new AppError('VALIDATION_ERROR', {
          status: 400,
          message: `Secret exceeds ${maxBytes}-byte limit`,
          retryable: false,
          cause: error,
        });
      }
    }
    throw error;
  }

  let decoded: string;
  try {
    decoded = decodeUtf8Strict(bytes);
  } catch (error) {
    throw new AppError('VALIDATION_ERROR', {
      status: 400,
      message: 'Secret file must be valid UTF-8',
      retryable: false,
      cause: error,
    });
  }
  const secret = stripSingleTrailingNewline(decoded);
  if (utf8ByteLength(secret) > maxBytes) {
    throw validationSecretError(`Secret exceeds ${maxBytes}-byte limit`);
  }
  if (secret.length === 0) {
    throw validationSecretError('Secret file is empty');
  }
  return secret;
}
