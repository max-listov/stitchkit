/**
 * O(1)-RAM exact-length `ReadableStream` builder for multipart Bot API calls containing
 * disk-backed `{ path, filename, contentType? }` file parts.
 */

import { randomBytes } from 'node:crypto';
import { type FileHandle, open } from 'node:fs/promises';

/** Known exact byte lengths of internal streaming request bodies so `transport.ts` sets `Content-Length`. */
const KNOWN_STREAM_LENGTHS = new WeakMap<ReadableStream<Uint8Array>, number>();

/** Exact byte length of an internal multipart stream, when known. */
export function knownStreamByteLength(
  stream: ReadableStream<Uint8Array>,
): number | undefined {
  return KNOWN_STREAM_LENGTHS.get(stream);
}

const DISK_STREAM_CHUNK_BYTES = 64 * 1024;
const CRLF = new Uint8Array([0x0d, 0x0a]);
const TEXT_ENCODER = new TextEncoder();

export type ValidatedFilePart =
  | {
      readonly kind: 'blob';
      readonly key: string;
      readonly blob: Blob;
      readonly filename: string;
      readonly contentType: string;
    }
  | {
      readonly kind: 'bytes';
      readonly key: string;
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly filename: string;
      readonly contentType: string | undefined;
    }
  | {
      readonly kind: 'path';
      readonly key: string;
      readonly path: string;
      readonly filename: string;
      readonly contentType: string | undefined;
    };

type OpenedStreamPart =
  | { readonly kind: 'bytes'; readonly header: Uint8Array; readonly bytes: Uint8Array }
  | { readonly kind: 'blob'; readonly header: Uint8Array; readonly blob: Blob }
  | {
      readonly kind: 'file';
      readonly key: string;
      readonly header: Uint8Array;
      readonly handle: FileHandle;
      readonly size: number;
    };

export interface StreamedMultipartBody {
  readonly kind: 'stream';
  readonly body: ReadableStream<Uint8Array>;
  readonly contentType: string;
  readonly contentLength: number;
  readonly dispose: () => Promise<void>;
}

async function closeHandles(handles: readonly FileHandle[]): Promise<void> {
  await Promise.all(handles.map((handle) => handle.close().catch(() => undefined)));
}

async function* streamBlobChecked(
  method: string,
  blob: Blob,
): AsyncGenerator<Uint8Array> {
  const reader = blob.stream().getReader();
  let readBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      readBytes += value.byteLength;
      if (readBytes > blob.size) {
        throw new Error(
          `Telegram ${method}: blob size changed while streaming multipart body`,
        );
      }
      if (value.byteLength > 0) yield value;
    }
    if (readBytes !== blob.size) {
      throw new Error(
        `Telegram ${method}: blob was truncated while streaming multipart body`,
      );
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function* streamFileHandleChecked(
  method: string,
  key: string,
  handle: FileHandle,
  size: number,
): AsyncGenerator<Uint8Array> {
  let position = 0;
  while (position < size) {
    const want = Math.min(DISK_STREAM_CHUNK_BYTES, size - position);
    const buffer = new Uint8Array(want);
    const { bytesRead } = await handle.read(buffer, 0, want, position);
    if (bytesRead === 0) {
      throw new Error(
        `Telegram ${method}: files["${key}"] was truncated while streaming`,
      );
    }
    position += bytesRead;
    yield bytesRead === want ? buffer : buffer.subarray(0, bytesRead);
  }
}

/**
 * Open all `{ path }` parts (verifying each is a regular file and reading its exact size via
 * `fstat`) and return an exact-length pull-driven `ReadableStream` plus idempotent `dispose()`.
 */
export async function openStreamMultipart(
  method: string,
  textParts: readonly { readonly key: string; readonly value: string }[],
  validatedFiles: readonly ValidatedFilePart[],
): Promise<StreamedMultipartBody> {
  const handles: FileHandle[] = [];
  const openedParts: OpenedStreamPart[] = [];
  try {
    for (const part of validatedFiles) {
      const contentType = part.contentType ?? 'application/octet-stream';
      const header = TEXT_ENCODER.encode(
        `Content-Disposition: form-data; name="${part.key}"; filename="${part.filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
      );
      if (part.kind === 'bytes') {
        openedParts.push({ kind: 'bytes', header, bytes: part.bytes });
      } else if (part.kind === 'blob') {
        openedParts.push({ kind: 'blob', header, blob: part.blob });
      } else {
        let handle: FileHandle;
        try {
          handle = await open(part.path, 'r');
        } catch (cause) {
          throw new Error(
            `Telegram ${method}: could not open files["${part.key}"] for streaming`,
            { cause },
          );
        }
        handles.push(handle);
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new TypeError(
            `Telegram ${method}: files["${part.key}"] path must point to a regular file`,
          );
        }
        openedParts.push({
          kind: 'file',
          key: part.key,
          header,
          handle,
          size: info.size,
        });
      }
    }
  } catch (error) {
    await closeHandles(handles);
    throw error;
  }

  const boundary = `----stitchkit-tg-${randomBytes(16).toString('hex')}`;
  const closing = TEXT_ENCODER.encode(`--${boundary}--\r\n`);
  const encodedTextParts = textParts.map(({ key, value }) =>
    TEXT_ENCODER.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
    ),
  );
  const fileParts = openedParts.map((part) => {
    const prefix = TEXT_ENCODER.encode(`--${boundary}\r\n`);
    const header = new Uint8Array(prefix.byteLength + part.header.byteLength);
    header.set(prefix, 0);
    header.set(part.header, prefix.byteLength);
    return { ...part, header };
  });

  let contentLength = closing.byteLength;
  for (const chunk of encodedTextParts) contentLength += chunk.byteLength;
  for (const part of fileParts) {
    contentLength += part.header.byteLength + CRLF.byteLength;
    if (part.kind === 'bytes') contentLength += part.bytes.byteLength;
    else if (part.kind === 'blob') contentLength += part.blob.size;
    else contentLength += part.size;
  }

  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await closeHandles(handles);
  };

  async function* generateChunks(): AsyncGenerator<Uint8Array> {
    try {
      for (const chunk of encodedTextParts) yield chunk;
      for (const part of fileParts) {
        yield part.header;
        if (part.kind === 'bytes') {
          if (part.bytes.byteLength > 0) yield part.bytes;
        } else if (part.kind === 'blob') {
          yield* streamBlobChecked(method, part.blob);
        } else {
          yield* streamFileHandleChecked(method, part.key, part.handle, part.size);
        }
        yield CRLF;
      }
      yield closing;
    } finally {
      await dispose();
    }
  }

  const iterator = generateChunks();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel() {
      await iterator.return(undefined).catch(() => undefined);
      await dispose();
    },
  });
  KNOWN_STREAM_LENGTHS.set(body, contentLength);
  return {
    kind: 'stream',
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength,
    dispose,
  };
}
