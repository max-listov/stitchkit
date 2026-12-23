/**
 * The HTTP/1.1 wire format the Bun socket lane speaks, as pure functions over
 * bytes: the request it writes, the response head it reads, and the body
 * framing — `Content-Length`, read-to-close or chunked with trailers — decoded
 * one step at a time. No socket and no stream here, so each framing rule can be
 * driven by a test byte by byte.
 */

/** A body never leaves the decoder in pieces larger than this. */
export const MAX_BODY_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_HEADER_BYTES = 1_024;
const COMPACT_THRESHOLD = 32;
const CRLF = new Uint8Array([13, 10]);
const CRLFCRLF = new Uint8Array([13, 10, 13, 10]);
const EMPTY_BYTES = new Uint8Array(0);
const BODYLESS_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH']);
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const ASCII_DECODER = new TextDecoder('ascii', { fatal: true });

export function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return new Uint8Array(right);
  const combined = new Uint8Array(left.byteLength + right.byteLength);
  combined.set(left);
  combined.set(right, left.byteLength);
  return combined;
}

function indexOfInChunk(
  chunk: Uint8Array,
  needle: Uint8Array,
  fromOffset: number,
): number {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).indexOf(
      needle,
      fromOffset,
    );
  }
  const limit = chunk.byteLength - needle.byteLength;
  outer: for (let index = fromOffset; index <= limit; index += 1) {
    for (let offset = 0; offset < needle.byteLength; offset += 1) {
      if (chunk[index + offset] !== needle[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

function toNeedle(sequence: readonly number[] | Uint8Array): Uint8Array {
  return sequence instanceof Uint8Array ? sequence : new Uint8Array(sequence);
}

/**
 * The bytes received and not yet consumed, stored as a queue of owned `Uint8Array` chunks
 * so appending and consuming run in O(N) total time without pinning external slabs or leaking
 * adjacent header bytes through shared backing buffers.
 */
export class WireBuffer {
  private chunks: Uint8Array[] = [];
  private headIndex = 0;
  private headOffset = 0;
  private totalBytes = 0;

  get byteLength(): number {
    return this.totalBytes;
  }

  append(data: Uint8Array): void {
    if (data.byteLength === 0) return;
    // Always copy through `new Uint8Array(data)`: a socket may reuse its read buffer,
    // and `Buffer#slice` returns a view rather than a fresh allocation.
    this.chunks.push(new Uint8Array(data));
    this.totalBytes += data.byteLength;
  }

  skip(count: number): void {
    const toSkip = Math.min(count, this.totalBytes);
    if (toSkip > 0) this.consume(toSkip);
  }

  take(count: number): Uint8Array {
    const toTake = Math.min(count, this.totalBytes);
    if (toTake <= 0) return new Uint8Array(0);
    const first = this.chunks[this.headIndex];
    if (!first) return new Uint8Array(0);
    const available = first.byteLength - this.headOffset;
    // Whole unshared chunk: hand ownership directly with zero extra copy.
    if (this.headOffset === 0 && toTake === available) {
      this.chunks[this.headIndex] = EMPTY_BYTES;
      this.headIndex += 1;
      this.totalBytes -= toTake;
      this.compact();
      return first;
    }
    if (toTake <= available) {
      const out = first.slice(this.headOffset, this.headOffset + toTake);
      this.consume(toTake);
      return out;
    }
    const out = new Uint8Array(toTake);
    this.consume(toTake, out);
    return out;
  }

  private consume(count: number, target?: Uint8Array): void {
    let remaining = count;
    let written = 0;
    while (remaining > 0) {
      const chunk = this.chunks[this.headIndex];
      if (!chunk) break;
      const avail = chunk.byteLength - this.headOffset;
      const piece = Math.min(avail, remaining);
      if (target)
        target.set(chunk.subarray(this.headOffset, this.headOffset + piece), written);
      written += piece;
      remaining -= piece;
      this.headOffset += piece;
      if (this.headOffset === chunk.byteLength) {
        this.chunks[this.headIndex] = EMPTY_BYTES;
        this.headIndex += 1;
        this.headOffset = 0;
      }
    }
    this.totalBytes -= count - remaining;
    this.compact();
  }

  indexOf(sequence: readonly number[] | Uint8Array): number {
    const seqLen = sequence.length;
    if (seqLen === 0) return 0;
    if (this.totalBytes < seqLen) return -1;
    const needle = toNeedle(sequence);
    const firstByte = needle[0];
    let basePos = 0;
    for (let chunkIdx = this.headIndex; chunkIdx < this.chunks.length; chunkIdx += 1) {
      const chunk = this.chunks[chunkIdx];
      if (!chunk) continue;
      const start = chunkIdx === this.headIndex ? this.headOffset : 0;
      const avail = chunk.byteLength - start;
      if (avail >= seqLen) {
        const found = indexOfInChunk(chunk, needle, start);
        if (found !== -1) return basePos + (found - start);
      }
      if (seqLen > 1 && chunkIdx + 1 < this.chunks.length) {
        const tailStart = Math.max(start, chunk.byteLength - (seqLen - 1));
        for (let pos = tailStart; pos < chunk.byteLength; pos += 1) {
          if (chunk[pos] !== firstByte) continue;
          if (this.matchesAt(chunkIdx, pos, needle)) return basePos + (pos - start);
        }
      }
      basePos += avail;
    }
    return -1;
  }

  startsWith(sequence: readonly number[] | Uint8Array): boolean {
    if (sequence.length === 0) return true;
    if (this.totalBytes < sequence.length) return false;
    return this.matchesAt(this.headIndex, this.headOffset, toNeedle(sequence));
  }

  private matchesAt(
    startChunkIdx: number,
    startOffset: number,
    needle: Uint8Array,
  ): boolean {
    let chunkIdx = startChunkIdx;
    let offset = startOffset;
    for (let i = 0; i < needle.byteLength; i += 1) {
      while (chunkIdx < this.chunks.length) {
        const chunk = this.chunks[chunkIdx];
        if (chunk && offset < chunk.byteLength) break;
        chunkIdx += 1;
        offset = 0;
      }
      const chunk = this.chunks[chunkIdx];
      if (!chunk || chunk[offset] !== needle[i]) return false;
      offset += 1;
    }
    return true;
  }

  private compact(): void {
    if (this.headIndex >= this.chunks.length) {
      this.chunks.length = 0;
      this.headIndex = 0;
      this.headOffset = 0;
    } else if (this.headIndex >= COMPACT_THRESHOLD) {
      this.chunks = this.chunks.slice(this.headIndex);
      this.headIndex = 0;
    }
  }
}

function parseHeaderTokens(raw: string | null): string[] {
  if (raw === null) return [];
  return raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
}

/** Whether the caller's request headers explicitly ask to close the connection. */
export function requestClosesConnection(request: Request): boolean {
  return parseHeaderTokens(request.headers.get('connection')).includes('close');
}

export function requestBytes(
  request: Request,
  body: Uint8Array | undefined,
  options?: { readonly keepAlive?: boolean },
): Uint8Array {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  const wantsClose = options?.keepAlive === false || requestClosesConnection(request);
  headers.set('host', url.host);
  headers.set('connection', wantsClose ? 'close' : 'keep-alive');
  headers.set('accept-encoding', 'identity');
  headers.delete('transfer-encoding');
  headers.delete('content-length');
  if (body !== undefined) headers.set('content-length', String(body.byteLength));
  else if (BODYLESS_WRITE_METHODS.has(request.method)) headers.set('content-length', '0');
  const lines = [`${request.method} ${url.pathname}${url.search} HTTP/1.1`];
  for (const [name, value] of headers) lines.push(`${name}: ${value}`);
  const head = UTF8_ENCODER.encode(`${lines.join('\r\n')}\r\n\r\n`);
  return body === undefined ? head : concatBytes(head, body);
}

function parseContentLength(headers: Headers): number | undefined {
  const raw = headers.get('content-length');
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error('Unix response has an invalid Content-Length');
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error('Unix response Content-Length is not a safe integer');
  }
  return value;
}

function parseKeepAliveHeader(raw: string | null): {
  keepAliveTimeoutMs?: number;
  keepAliveMax?: number;
} {
  if (raw === null) return {};
  let keepAliveTimeoutMs: number | undefined;
  let keepAliveMax: number | undefined;
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (key === 'timeout' && /^\d+(?:\.\d+)?$/.test(val)) {
      const seconds = Number(val);
      if (Number.isFinite(seconds) && seconds >= 0)
        keepAliveTimeoutMs = Math.floor(seconds * 1_000);
    } else if (key === 'max' && /^\d+$/.test(val)) {
      const max = Number(val);
      if (Number.isSafeInteger(max)) keepAliveMax = max;
    }
  }
  return {
    ...(keepAliveTimeoutMs !== undefined && { keepAliveTimeoutMs }),
    ...(keepAliveMax !== undefined && { keepAliveMax }),
  };
}

export type ResponseHead = {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly contentLength: number | undefined;
  readonly chunked: boolean;
  readonly keepAlive: boolean;
  readonly keepAliveTimeoutMs?: number;
  readonly keepAliveMax?: number;
};

export type HeadStep =
  | { readonly kind: 'more' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'malformed'; readonly error: unknown }
  | ({ readonly kind: 'head' } & ResponseHead);

/** Read the status line and headers off the wire, once they are all there. */
export function readResponseHead(wire: WireBuffer, maxHeaderBytes: number): HeadStep {
  const headerEnd = wire.indexOf(CRLFCRLF);
  if (headerEnd < 0) {
    return wire.byteLength > maxHeaderBytes ? { kind: 'too-large' } : { kind: 'more' };
  }
  if (headerEnd + 4 > maxHeaderBytes) return { kind: 'too-large' };
  let text: string;
  try {
    text = UTF8_DECODER.decode(wire.take(headerEnd));
  } catch (error) {
    return { kind: 'malformed', error };
  }
  wire.skip(4);
  const lines = text.split('\r\n');
  const statusLine = lines.shift() ?? '';
  const matched = /^HTTP\/1\.([01]) (\d{3})(?: (.*))?$/.exec(statusLine);
  if (!matched) {
    return {
      kind: 'malformed',
      error: new Error('Unix response has an invalid HTTP status line'),
    };
  }
  const httpMinor = matched[1];
  const status = Number(matched[2]);
  if (status < 100 || status > 599 || status === 101) {
    return {
      kind: 'malformed',
      error: new Error(`Unix response has an unsupported HTTP status ${status}`),
    };
  }
  const headers = new Headers();
  let contentLength: number | undefined;
  let chunked = false;
  try {
    for (const line of lines) {
      const separator = line.indexOf(':');
      if (separator <= 0) throw new Error('Unix response has an invalid header line');
      headers.append(line.slice(0, separator), line.slice(separator + 1).trim());
    }
    contentLength = parseContentLength(headers);
    const rawTe = headers.get('transfer-encoding');
    if (rawTe !== null) {
      const teTokens = parseHeaderTokens(rawTe);
      if (teTokens.length !== 1 || teTokens[0] !== 'chunked') {
        throw new Error('Unix response has an unsupported Transfer-Encoding');
      }
      if (contentLength !== undefined) {
        throw new Error(
          'Unix response must not combine Transfer-Encoding and Content-Length',
        );
      }
      chunked = true;
    }
  } catch (error) {
    return { kind: 'malformed', error };
  }
  const connTokens = parseHeaderTokens(headers.get('connection'));
  const hasClose = connTokens.includes('close');
  const { keepAliveTimeoutMs, keepAliveMax } = parseKeepAliveHeader(
    headers.get('keep-alive'),
  );
  const keepAlive =
    !hasClose &&
    (httpMinor === '1' || connTokens.includes('keep-alive')) &&
    (keepAliveMax === undefined || keepAliveMax > 1);
  return {
    kind: 'head',
    status,
    statusText: matched[3] ?? '',
    headers,
    contentLength,
    chunked,
    keepAlive,
    ...(keepAliveTimeoutMs !== undefined && { keepAliveTimeoutMs }),
    ...(keepAliveMax !== undefined && { keepAliveMax }),
  };
}

export type BodyStep =
  | { readonly kind: 'data'; readonly value: Uint8Array }
  | { readonly kind: 'complete' }
  | { readonly kind: 'more' }
  | { readonly kind: 'trailers-too-large' }
  | { readonly kind: 'malformed'; readonly error: Error };

const malformed = (message: string): BodyStep => ({
  kind: 'malformed',
  error: new Error(message),
});

/**
 * Body framing, one step per call: at most one piece of data, or the answer
 * that the body is complete, needs more bytes, or is malformed.
 *
 * The framing state moves BEFORE a piece is returned. The caller enqueues it
 * into a stream whose `enqueue` may synchronously pull again, and a re-entrant
 * step must not read the chunk's CRLF delimiter as body bytes.
 */
export class BodyDecoder {
  private chunkRemaining: number | undefined;
  private expectChunkCrlf = false;
  private trailers = false;

  constructor(
    private readonly chunked: boolean,
    private remainingLength: number | undefined,
    private readonly maxHeaderBytes: number,
  ) {}

  next(wire: WireBuffer, peerEnded: boolean): BodyStep {
    return this.chunked
      ? this.nextChunked(wire, peerEnded)
      : this.nextPlain(wire, peerEnded);
  }

  private nextPlain(wire: WireBuffer, peerEnded: boolean): BodyStep {
    if (this.remainingLength === 0) return { kind: 'complete' };
    if (wire.byteLength > 0) {
      const permitted = this.remainingLength ?? wire.byteLength;
      const bytes = Math.min(permitted, wire.byteLength, MAX_BODY_CHUNK_BYTES);
      if (this.remainingLength !== undefined) this.remainingLength -= bytes;
      return { kind: 'data', value: wire.take(bytes) };
    }
    if (!peerEnded) return { kind: 'more' };
    return this.remainingLength !== undefined && this.remainingLength > 0
      ? malformed('Unix response ended before Content-Length bytes arrived')
      : { kind: 'complete' };
  }

  /** Whether a plain body has delivered every declared byte. */
  get plainComplete(): boolean {
    return !this.chunked && this.remainingLength === 0;
  }

  private nextChunked(wire: WireBuffer, peerEnded: boolean): BodyStep {
    for (;;) {
      if (this.trailers) return this.readTrailers(wire, peerEnded);
      if (this.expectChunkCrlf) {
        if (wire.byteLength < 2) {
          return peerEnded
            ? malformed('Unix chunked response ended before chunk delimiter')
            : { kind: 'more' };
        }
        if (!wire.startsWith(CRLF)) {
          return malformed('Unix chunked response has an invalid chunk delimiter');
        }
        wire.skip(2);
        this.expectChunkCrlf = false;
      }
      if (this.chunkRemaining === undefined) {
        const header = this.readChunkHeader(wire, peerEnded);
        if (header !== undefined) return header;
        if (this.trailers) continue;
      }
      const remaining = this.chunkRemaining ?? 0;
      if (wire.byteLength === 0) {
        return peerEnded
          ? malformed('Unix chunked response ended inside a chunk')
          : { kind: 'more' };
      }
      const bytes = Math.min(remaining, wire.byteLength, MAX_BODY_CHUNK_BYTES);
      const value = wire.take(bytes);
      this.chunkRemaining = remaining - bytes;
      if (this.chunkRemaining === 0) {
        this.chunkRemaining = undefined;
        this.expectChunkCrlf = true;
      }
      return { kind: 'data', value };
    }
  }

  /** Read one chunk-size line; `undefined` when it was read and the chunk can proceed. */
  private readChunkHeader(wire: WireBuffer, peerEnded: boolean): BodyStep | undefined {
    const lineEnd = wire.indexOf(CRLF);
    if (lineEnd < 0) {
      if (wire.byteLength > MAX_CHUNK_HEADER_BYTES)
        return malformed('Unix chunk header is too large');
      return peerEnded
        ? malformed('Unix chunked response ended inside chunk header')
        : { kind: 'more' };
    }
    if (lineEnd > MAX_CHUNK_HEADER_BYTES)
      return malformed('Unix chunk header is too large');
    const headerBytes = wire.take(lineEnd);
    for (let i = 0; i < headerBytes.byteLength; i += 1) {
      const byte = headerBytes[i] ?? 0;
      if (byte >= 0x80 || (byte < 0x20 && byte !== 0x09)) {
        return malformed('Unix chunked response has an invalid chunk header byte');
      }
    }
    let line: string;
    try {
      line = ASCII_DECODER.decode(headerBytes);
    } catch {
      return malformed('Unix chunked response has an invalid chunk header byte');
    }
    wire.skip(2);
    const sizeText = line.split(';', 1)[0] ?? '';
    if (!/^[0-9a-f]+[ \t]*$/i.test(sizeText)) {
      return malformed('Unix chunked response has an invalid chunk size');
    }
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isSafeInteger(size))
      return malformed('Unix chunk size is not a safe integer');
    if (size === 0) this.trailers = true;
    else this.chunkRemaining = size;
    return undefined;
  }

  private readTrailers(wire: WireBuffer, peerEnded: boolean): BodyStep {
    if (wire.byteLength >= 2 && wire.startsWith(CRLF)) {
      wire.skip(2);
      return { kind: 'complete' };
    }
    const trailerEnd = wire.indexOf(CRLFCRLF);
    if (trailerEnd < 0) {
      if (wire.byteLength > this.maxHeaderBytes) return { kind: 'trailers-too-large' };
      return peerEnded
        ? malformed('Unix chunked response ended inside trailers')
        : { kind: 'more' };
    }
    if (trailerEnd + 4 > this.maxHeaderBytes) return { kind: 'trailers-too-large' };
    wire.skip(trailerEnd + 4);
    return { kind: 'complete' };
  }
}
