/**
 * Streaming HTTP/1.1 request framing and body pump for `createTelegramBotTransport`.
 *
 * Streams `FormData`, `Blob`, `ReadableStream`, and typed-array bodies straight onto the
 * connected socket with backpressure (`drain`) and exact `Content-Length` whenever known,
 * eliminating `request.arrayBuffer()` and whole-request `Buffer.concat` RAM buffering.
 */

import { randomBytes } from 'node:crypto';
import { raceAbort } from '../internal/abort-race';
import { isRecord } from '../internal/typed';
import { knownStreamByteLength } from './bot-api-multipart-stream';
import { TelegramNotDispatchedError } from './not-dispatched';

const CRLF = Buffer.from('\r\n', 'latin1');
const CHUNK_END = Buffer.from('0\r\n\r\n', 'latin1');
const TEXT_ENCODER = new TextEncoder();
const FRAMING_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
]);

export type TransportChunkWriter = (chunk: Uint8Array) => Promise<void>;

export interface PreparedTransportRequest {
  readonly head: Buffer;
  readonly streamBody: (
    write: TransportChunkWriter,
    signal: AbortSignal | undefined,
    isStopped: () => boolean,
  ) => Promise<void>;
  readonly cancel: () => Promise<void>;
}

function escapeFormDataParam(value: string): string {
  return value.replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll('"', '%22');
}

function isReadableByteStream(value: unknown): value is ReadableStream<Uint8Array> {
  return isRecord(value) && typeof value.getReader === 'function';
}

async function pumpReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  expectedLength: number | undefined,
  chunked: boolean,
  write: TransportChunkWriter,
  signal: AbortSignal | undefined,
  isStopped: () => boolean,
  firstChunk?: Uint8Array,
): Promise<void> {
  let written = 0;
  const emit = async (chunk: Uint8Array): Promise<void> => {
    if (chunk.byteLength === 0 || isStopped()) return;
    written += chunk.byteLength;
    if (expectedLength !== undefined && written > expectedLength) {
      throw new Error('Telegram request stream exceeded its declared Content-Length');
    }
    if (chunked) {
      await write(Buffer.from(`${chunk.byteLength.toString(16)}\r\n`, 'latin1'));
      await write(chunk);
      await write(CRLF);
    } else {
      await write(chunk);
    }
  };

  try {
    if (firstChunk !== undefined) await emit(firstChunk);
    for (;;) {
      if (isStopped()) return;
      const pending = reader.read();
      const next = await (signal ? raceAbort(pending, signal) : pending);
      if (isStopped()) return;
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) {
        throw new TypeError('Telegram request stream must yield Uint8Array chunks');
      }
      await emit(next.value);
    }
    if (isStopped()) return;
    if (expectedLength !== undefined && written !== expectedLength) {
      throw new Error(
        `Telegram request stream ended early (${written} of ${expectedLength} bytes)`,
      );
    }
    if (chunked) await write(CHUNK_END);
  } finally {
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released on runtime cancellation.
    }
  }
}

interface EncodedFormPart {
  readonly header: Uint8Array;
  readonly body: Uint8Array | Blob;
}

function prepareFormDataBody(form: FormData): {
  readonly contentType: string;
  readonly contentLength: number;
  readonly streamBody: PreparedTransportRequest['streamBody'];
} {
  const boundary = `----stitchkit-tg-${randomBytes(16).toString('hex')}`;
  const closing = TEXT_ENCODER.encode(`--${boundary}--\r\n`);
  const parts: EncodedFormPart[] = [];
  let contentLength = closing.byteLength;

  form.forEach((entryValue, name) => {
    const escapedName = escapeFormDataParam(name);
    if (typeof entryValue === 'string') {
      const header = TEXT_ENCODER.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"\r\n\r\n`,
      );
      const body = TEXT_ENCODER.encode(entryValue);
      contentLength += header.byteLength + body.byteLength + CRLF.byteLength;
      parts.push({ header, body });
      return;
    }
    const blob: Blob = entryValue;
    const filename =
      typeof File === 'function' && blob instanceof File
        ? escapeFormDataParam(blob.name)
        : 'blob';
    const contentType = blob.type || 'application/octet-stream';
    const header = TEXT_ENCODER.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    );
    contentLength += header.byteLength + blob.size + CRLF.byteLength;
    parts.push({ header, body: blob });
  });

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength,
    async streamBody(write, signal, isStopped) {
      for (const part of parts) {
        if (isStopped()) return;
        await write(part.header);
        if (part.body instanceof Uint8Array) {
          if (part.body.byteLength > 0) await write(part.body);
        } else {
          await pumpReader(
            part.body.stream().getReader(),
            part.body.size,
            false,
            write,
            signal,
            isStopped,
          );
        }
        if (isStopped()) return;
        await write(CRLF);
      }
      if (!isStopped()) await write(closing);
    },
  };
}

function formatHttpHead(
  method: string,
  url: URL,
  headers: readonly [string, string][],
  framing:
    | { readonly kind: 'fixed'; readonly length: number }
    | { readonly kind: 'chunked' },
): Buffer {
  const lines = [
    `${method} ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${url.host}`,
    ...headers.map(([name, value]) => `${name}: ${value}`),
    framing.kind === 'fixed'
      ? `Content-Length: ${framing.length}`
      : 'Transfer-Encoding: chunked',
    'Connection: close',
    '',
    '',
  ];
  return Buffer.from(lines.join('\r\n'), 'latin1');
}

function headerEntriesWithDefaultType(
  rawHeaders: HeadersInit | undefined,
  defaultType?: string,
  overrideType?: string,
): [string, string][] {
  const parsed = new Headers(rawHeaders);
  const entries: [string, string][] = [];
  let hasContentType = false;
  for (const [name, value] of parsed.entries()) {
    if (FRAMING_HEADERS.has(name)) continue;
    if (name === 'content-type') {
      if (overrideType !== undefined) continue;
      hasContentType = true;
    }
    entries.push([name, value]);
  }
  if (overrideType !== undefined) {
    entries.push(['content-type', overrideType]);
  } else if (!hasContentType && defaultType !== undefined && defaultType !== '') {
    entries.push(['content-type', defaultType]);
  }
  return entries;
}

async function prepareStreamRequest(
  method: string,
  url: URL,
  headers: readonly [string, string][],
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<PreparedTransportRequest> {
  const knownLength = knownStreamByteLength(body);
  if (knownLength !== undefined) {
    let consumed = false;
    return {
      head: formatHttpHead(method, url, headers, { kind: 'fixed', length: knownLength }),
      streamBody: async (write, streamSignal, isStopped) => {
        consumed = true;
        await pumpReader(
          body.getReader(),
          knownLength,
          false,
          write,
          streamSignal,
          isStopped,
        );
      },
      cancel: async () => {
        if (!consumed) await body.cancel().catch(() => undefined);
      },
    };
  }

  // Unknown-length caller stream: pull the first chunk before connecting so an abort or
  // failing stream rejects cleanly before dispatch while still streaming chunked bytes.
  const reader = body.getReader();
  let first: Awaited<ReturnType<typeof reader.read>>;
  try {
    const pending = reader.read();
    first = await (signal ? raceAbort(pending, signal) : pending);
    if (!first.done && !(first.value instanceof Uint8Array)) {
      throw new TypeError('Telegram request stream must yield Uint8Array chunks');
    }
  } catch (cause) {
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Ignore if already released.
    }
    signal?.throwIfAborted();
    throw new TelegramNotDispatchedError(
      'request',
      'Telegram request body could not be read',
      { cause },
    );
  }

  if (first.done) {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if already released.
    }
    return {
      head: formatHttpHead(method, url, headers, { kind: 'fixed', length: 0 }),
      streamBody: async () => undefined,
      cancel: async () => undefined,
    };
  }

  let consumed = false;
  const firstChunk = first.value;
  return {
    head: formatHttpHead(method, url, headers, { kind: 'chunked' }),
    streamBody: async (write, streamSignal, isStopped) => {
      consumed = true;
      await pumpReader(
        reader,
        undefined,
        true,
        write,
        streamSignal,
        isStopped,
        firstChunk,
      );
    },
    cancel: async () => {
      if (!consumed) {
        await reader.cancel().catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {
          // Ignore if already released.
        }
      }
    },
  };
}

/**
 * Inspect `init` and return an HTTP/1.1 head plus a streaming body writer without buffering
 * files or streams into RAM. Any error before the first byte leaves is wrapped in
 * `TelegramNotDispatchedError('request', ...)`.
 */
export async function prepareTransportRequest(
  url: URL,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<PreparedTransportRequest> {
  const method = (init.method ?? 'GET').toUpperCase();
  const body = init.body;
  const noopCancel = async () => undefined;

  if (body === undefined || body === null) {
    const headers = headerEntriesWithDefaultType(init.headers);
    return {
      head: formatHttpHead(method, url, headers, { kind: 'fixed', length: 0 }),
      streamBody: async () => undefined,
      cancel: noopCancel,
    };
  }

  if (typeof body === 'string') {
    const bytes = TEXT_ENCODER.encode(body);
    const headers = headerEntriesWithDefaultType(
      init.headers,
      'text/plain;charset=UTF-8',
    );
    return {
      head: formatHttpHead(method, url, headers, {
        kind: 'fixed',
        length: bytes.byteLength,
      }),
      streamBody: async (write, _signal, isStopped) => {
        if (!isStopped() && bytes.byteLength > 0) await write(bytes);
      },
      cancel: noopCancel,
    };
  }

  if (body instanceof URLSearchParams) {
    const bytes = TEXT_ENCODER.encode(body.toString());
    const headers = headerEntriesWithDefaultType(
      init.headers,
      'application/x-www-form-urlencoded;charset=UTF-8',
    );
    return {
      head: formatHttpHead(method, url, headers, {
        kind: 'fixed',
        length: bytes.byteLength,
      }),
      streamBody: async (write, _signal, isStopped) => {
        if (!isStopped() && bytes.byteLength > 0) await write(bytes);
      },
      cancel: noopCancel,
    };
  }

  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes =
      body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    const headers = headerEntriesWithDefaultType(init.headers);
    return {
      head: formatHttpHead(method, url, headers, {
        kind: 'fixed',
        length: bytes.byteLength,
      }),
      streamBody: async (write, _signal, isStopped) => {
        if (!isStopped() && bytes.byteLength > 0) await write(bytes);
      },
      cancel: noopCancel,
    };
  }

  if (body instanceof FormData) {
    const prepared = prepareFormDataBody(body);
    const headers = headerEntriesWithDefaultType(
      init.headers,
      undefined,
      prepared.contentType,
    );
    return {
      head: formatHttpHead(method, url, headers, {
        kind: 'fixed',
        length: prepared.contentLength,
      }),
      streamBody: prepared.streamBody,
      cancel: noopCancel,
    };
  }

  if (body instanceof Blob) {
    const headers = headerEntriesWithDefaultType(init.headers, body.type || undefined);
    return {
      head: formatHttpHead(method, url, headers, { kind: 'fixed', length: body.size }),
      streamBody: async (write, streamSignal, isStopped) => {
        await pumpReader(
          body.stream().getReader(),
          body.size,
          false,
          write,
          streamSignal,
          isStopped,
        );
      },
      cancel: noopCancel,
    };
  }

  if (isReadableByteStream(body)) {
    const headers = headerEntriesWithDefaultType(init.headers);
    return prepareStreamRequest(method, url, headers, body, signal);
  }

  throw new TelegramNotDispatchedError(
    'request',
    'Telegram request body could not be read',
  );
}
