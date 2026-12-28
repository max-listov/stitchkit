/**
 * Zero-dependency MaxMind DB (MMDB v2) country reader.
 *
 * Reads both raw `.mmdb` and gzip-compressed `.mmdb.gz` buffers, supports IPv4 and IPv6 trees
 * with 24-, 28-, or 32-bit records, and bounds decompression size, pointer hops, and container
 * nesting so corrupt files fail cleanly without hanging or overflowing the stack.
 */
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { normalizeIpLiteral } from '../internal/request';
import { isUnsafeKey } from '../internal/safe-json';
import { isRecord } from '../internal/typed';
import { normalizeCountryCode } from './identity';

const METADATA_MARKER = new Uint8Array([
  0xab, 0xcd, 0xef, 0x4d, 0x61, 0x78, 0x4d, 0x69, 0x6e, 0x64, 0x2e, 0x63, 0x6f, 0x6d,
]);
const METADATA_MAX_SEARCH_BYTES = 128 * 1024;
const DATA_SEPARATOR_BYTES = 16;
const MAX_MMDB_BYTES = 64 * 1024 * 1024;
const MAX_DECODE_DEPTH = 16;
const MAX_POINTER_HOPS = 16;

const utf8Decoder = new TextDecoder('utf-8');

const MmdbMetadataSchema = z.object({
  node_count: z.number().int().positive(),
  record_size: z.union([z.literal(24), z.literal(28), z.literal(32)]),
  ip_version: z.union([z.literal(4), z.literal(6)]),
  database_type: z.string().min(1),
  build_epoch: z.union([z.number().int().nonnegative(), z.bigint()]),
});

/** Parsed header metadata of an MMDB v2 file. */
export interface MmdbMetadata {
  readonly nodeCount: number;
  readonly recordSize: 24 | 28 | 32;
  readonly ipVersion: 4 | 6;
  readonly databaseType: string;
  readonly buildEpoch: number;
}

/** Synchronous offline country lookup reader over an MMDB v2 buffer. */
export interface MmdbCountryReader {
  readonly metadata: MmdbMetadata;
  lookupRecord(ip: string): unknown;
  lookupCountry(ip: string): string | null;
}

function inflateMmdbBytes(input: Uint8Array): Uint8Array {
  if (input.byteLength >= 2 && input[0] === 0x1f && input[1] === 0x8b) {
    return new Uint8Array(gunzipSync(input, { maxOutputLength: MAX_MMDB_BYTES }));
  }
  if (input.byteLength > MAX_MMDB_BYTES) {
    throw new RangeError(`MMDB buffer exceeds maximum size of ${MAX_MMDB_BYTES} bytes`);
  }
  return input;
}

function findMetadataMarker(bytes: Uint8Array): number {
  const start = Math.max(0, bytes.byteLength - METADATA_MAX_SEARCH_BYTES);
  const lastPossible = bytes.byteLength - METADATA_MARKER.byteLength;
  for (let offset = lastPossible; offset >= start; offset -= 1) {
    let matched = true;
    for (let index = 0; index < METADATA_MARKER.byteLength; index += 1) {
      if (bytes[offset + index] !== METADATA_MARKER[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return offset;
  }
  throw new Error('Invalid MMDB database: metadata marker not found');
}

function requireBounds(bytes: Uint8Array, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > bytes.byteLength) {
    throw new Error('Invalid MMDB database: unexpected end of data section');
  }
}

function readUnsignedInt(bytes: Uint8Array, offset: number, size: number): number {
  requireBounds(bytes, offset, size);
  let value = 0;
  for (let index = 0; index < size; index += 1) {
    value = value * 256 + (bytes[offset + index] ?? 0);
  }
  return value;
}

function readBigUnsignedInt(
  bytes: Uint8Array,
  offset: number,
  size: number,
): number | bigint {
  requireBounds(bytes, offset, size);
  let value = 0n;
  for (let index = 0; index < size; index += 1) {
    value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  }
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

function readPointerTarget(
  bytes: Uint8Array,
  view: DataView,
  ctrl: number,
  offset: number,
): { readonly target: number; readonly nextOffset: number } {
  const pointerSize = (ctrl >>> 3) & 0x03;
  const value = ctrl & 0x07;
  if (pointerSize === 0) {
    requireBounds(bytes, offset, 1);
    return { target: (value << 8) | (bytes[offset] ?? 0), nextOffset: offset + 1 };
  }
  if (pointerSize === 1) {
    requireBounds(bytes, offset, 2);
    const raw = (value << 16) | ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
    return { target: raw + 2048, nextOffset: offset + 2 };
  }
  if (pointerSize === 2) {
    requireBounds(bytes, offset, 3);
    const raw =
      ((value << 24) |
        ((bytes[offset] ?? 0) << 16) |
        ((bytes[offset + 1] ?? 0) << 8) |
        (bytes[offset + 2] ?? 0)) >>>
      0;
    return { target: raw + 526_336, nextOffset: offset + 3 };
  }
  requireBounds(bytes, offset, 4);
  return { target: view.getUint32(offset, false), nextOffset: offset + 4 };
}

function decodeSize(
  bytes: Uint8Array,
  rawSize: number,
  offset: number,
): { readonly size: number; readonly nextOffset: number } {
  if (rawSize < 29) return { size: rawSize, nextOffset: offset };
  if (rawSize === 29) {
    requireBounds(bytes, offset, 1);
    return { size: 29 + (bytes[offset] ?? 0), nextOffset: offset + 1 };
  }
  if (rawSize === 30) {
    requireBounds(bytes, offset, 2);
    const extra = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
    return { size: 285 + extra, nextOffset: offset + 2 };
  }
  requireBounds(bytes, offset, 3);
  const extra =
    ((bytes[offset] ?? 0) << 16) |
    ((bytes[offset + 1] ?? 0) << 8) |
    (bytes[offset + 2] ?? 0);
  return { size: 65_821 + extra, nextOffset: offset + 3 };
}

function decodeDataValue(
  bytes: Uint8Array,
  view: DataView,
  dataBase: number,
  offset: number,
  depth: number,
  pointerHops: number,
): { readonly value: unknown; readonly nextOffset: number } {
  if (depth > MAX_DECODE_DEPTH) {
    throw new Error('Invalid MMDB database: data nesting exceeds depth limit');
  }
  requireBounds(bytes, offset, 1);
  const ctrl = bytes[offset] ?? 0;
  let cursor = offset + 1;
  let type = ctrl >>> 5;
  const rawSize = ctrl & 0x1f;

  if (type === 1) {
    if (pointerHops >= MAX_POINTER_HOPS) {
      throw new Error('Invalid MMDB database: pointer chain exceeds hop limit');
    }
    const { target, nextOffset } = readPointerTarget(bytes, view, ctrl, cursor);
    const deref = decodeDataValue(
      bytes,
      view,
      dataBase,
      dataBase + target,
      depth,
      pointerHops + 1,
    );
    return { value: deref.value, nextOffset };
  }

  if (type === 0) {
    requireBounds(bytes, cursor, 1);
    type = 7 + (bytes[cursor] ?? 0);
    cursor += 1;
  }

  if (type === 14) {
    return { value: rawSize !== 0, nextOffset: cursor };
  }

  const { size, nextOffset: payloadOffset } = decodeSize(bytes, rawSize, cursor);
  cursor = payloadOffset;

  switch (type) {
    case 2: {
      requireBounds(bytes, cursor, size);
      return {
        value: utf8Decoder.decode(bytes.subarray(cursor, cursor + size)),
        nextOffset: cursor + size,
      };
    }
    case 3: {
      if (size !== 8) throw new Error(`Invalid MMDB double length: ${size}`);
      requireBounds(bytes, cursor, 8);
      return { value: view.getFloat64(cursor, false), nextOffset: cursor + 8 };
    }
    case 4: {
      requireBounds(bytes, cursor, size);
      return { value: bytes.slice(cursor, cursor + size), nextOffset: cursor + size };
    }
    case 5:
    case 6: {
      if (size > 4) throw new Error(`Invalid MMDB unsigned integer length: ${size}`);
      return { value: readUnsignedInt(bytes, cursor, size), nextOffset: cursor + size };
    }
    case 7: {
      const record: Record<string, unknown> = {};
      for (let index = 0; index < size; index += 1) {
        const keyResult = decodeDataValue(bytes, view, dataBase, cursor, depth + 1, 0);
        cursor = keyResult.nextOffset;
        const valResult = decodeDataValue(bytes, view, dataBase, cursor, depth + 1, 0);
        cursor = valResult.nextOffset;
        if (typeof keyResult.value === 'string' && !isUnsafeKey(keyResult.value)) {
          record[keyResult.value] = valResult.value;
        }
      }
      return { value: record, nextOffset: cursor };
    }
    case 8: {
      if (size > 4) throw new Error(`Invalid MMDB int32 length: ${size}`);
      requireBounds(bytes, cursor, size);
      const value =
        size === 4 ? view.getInt32(cursor, false) : readUnsignedInt(bytes, cursor, size);
      return { value, nextOffset: cursor + size };
    }
    case 9:
    case 10: {
      if (size > 16) throw new Error(`Invalid MMDB big integer length: ${size}`);
      return {
        value: readBigUnsignedInt(bytes, cursor, size),
        nextOffset: cursor + size,
      };
    }
    case 11: {
      const items: unknown[] = [];
      for (let index = 0; index < size; index += 1) {
        const item = decodeDataValue(bytes, view, dataBase, cursor, depth + 1, 0);
        items.push(item.value);
        cursor = item.nextOffset;
      }
      return { value: items, nextOffset: cursor };
    }
    case 15: {
      if (size !== 4) throw new Error(`Invalid MMDB float length: ${size}`);
      requireBounds(bytes, cursor, 4);
      return { value: view.getFloat32(cursor, false), nextOffset: cursor + 4 };
    }
    default:
      throw new Error(`Unsupported MMDB data type: ${type}`);
  }
}

function parseIpv4Bytes(value: string): Uint8Array | undefined {
  const parts = value.split('.');
  if (parts.length !== 4) return undefined;
  const out = new Uint8Array(4);
  for (let index = 0; index < 4; index += 1) {
    const part = parts[index] ?? '';
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    out[index] = octet;
  }
  return out;
}

function parseIpv6Bytes(value: string): Uint8Array | undefined {
  if (!value.includes(':') || value.includes('%')) return undefined;
  const halves = value.split('::');
  if (halves.length > 2) return undefined;
  const head: number[] = [];
  const tail: number[] = [];
  const parsePart = (into: number[], text: string, allowIpv4: boolean): boolean => {
    if (text === '') return true;
    const pieces = text.split(':');
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index] ?? '';
      if (piece.includes('.')) {
        if (!allowIpv4 || index !== pieces.length - 1) return false;
        const v4 = parseIpv4Bytes(piece);
        if (!v4) return false;
        into.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return false;
      into.push(Number.parseInt(piece, 16));
    }
    return true;
  };
  if (!parsePart(head, halves[0] ?? '', halves.length === 1)) return undefined;
  if (halves.length === 2 && !parsePart(tail, halves[1] ?? '', true)) return undefined;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const out = new Uint8Array(16);
  const words = [
    ...head,
    ...Array<number>(halves.length === 2 ? missing : 0).fill(0),
    ...tail,
  ];
  for (let index = 0; index < 8; index += 1) {
    const word = words[index] ?? 0;
    out[index * 2] = (word >>> 8) & 0xff;
    out[index * 2 + 1] = word & 0xff;
  }
  return out;
}

function extractCountryFromRecord(record: unknown): string | null {
  if (!isRecord(record)) return null;
  const direct = normalizeCountryCode(record.country_code);
  if (direct !== null) return direct;
  if (isRecord(record.country)) {
    const nested = normalizeCountryCode(record.country.iso_code);
    if (nested !== null) return nested;
  }
  return null;
}

/** Open a raw or gzip-compressed MMDB v2 country database buffer synchronously. */
export function openMmdbCountryReader(rawInput: Uint8Array): MmdbCountryReader {
  const bytes = inflateMmdbBytes(rawInput);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const markerOffset = findMetadataMarker(bytes);
  const metadataStart = markerOffset + METADATA_MARKER.byteLength;
  const metadataRaw = decodeDataValue(
    bytes,
    view,
    metadataStart,
    metadataStart,
    0,
    0,
  ).value;
  const parsed = MmdbMetadataSchema.safeParse(metadataRaw);
  if (!parsed.success) {
    throw new Error(`Invalid MMDB metadata: ${parsed.error.message}`);
  }
  const {
    node_count: nodeCount,
    record_size: recordSize,
    ip_version: ipVersion,
    database_type: databaseType,
    build_epoch: buildEpochRaw,
  } = parsed.data;
  const nodeByteSize = (recordSize * 2) / 8;
  const searchTreeSize = nodeCount * nodeByteSize;
  const dataSectionStart = searchTreeSize + DATA_SEPARATOR_BYTES;
  if (dataSectionStart > markerOffset) {
    throw new Error('Invalid MMDB database: search tree overlaps metadata');
  }

  const readNodeRecord = (node: number, bit: number): number => {
    const off = node * nodeByteSize;
    if (recordSize === 24) {
      const base = bit === 0 ? off : off + 3;
      return (
        ((bytes[base] ?? 0) << 16) |
        ((bytes[base + 1] ?? 0) << 8) |
        (bytes[base + 2] ?? 0)
      );
    }
    if (recordSize === 28) {
      const mid = bytes[off + 3] ?? 0;
      if (bit === 0) {
        return (
          (((mid >>> 4) << 24) |
            ((bytes[off] ?? 0) << 16) |
            ((bytes[off + 1] ?? 0) << 8) |
            (bytes[off + 2] ?? 0)) >>>
          0
        );
      }
      return (
        (((mid & 0x0f) << 24) |
          ((bytes[off + 4] ?? 0) << 16) |
          ((bytes[off + 5] ?? 0) << 8) |
          (bytes[off + 6] ?? 0)) >>>
        0
      );
    }
    return view.getUint32(bit === 0 ? off : off + 4, false);
  };

  let ipv4StartNode = 0;
  if (ipVersion === 6) {
    for (let bit = 0; bit < 96 && ipv4StartNode < nodeCount; bit += 1) {
      ipv4StartNode = readNodeRecord(ipv4StartNode, 0);
    }
  }

  const metadata: MmdbMetadata = Object.freeze({
    nodeCount,
    recordSize,
    ipVersion,
    databaseType,
    buildEpoch: Number(buildEpochRaw),
  });

  const lookupRecord = (ip: string): unknown => {
    const normalized = normalizeIpLiteral(ip);
    if (!normalized || normalized.includes('%')) return null;
    const v4 = parseIpv4Bytes(normalized);
    let ipBytes: Uint8Array | undefined = v4;
    let node = v4 ? ipv4StartNode : 0;
    if (!ipBytes) {
      if (ipVersion === 4) return null;
      ipBytes = parseIpv6Bytes(normalized);
      if (!ipBytes) return null;
    }
    const bitCount = ipBytes.byteLength * 8;
    for (let index = 0; index < bitCount && node < nodeCount; index += 1) {
      const byte = ipBytes[index >> 3] ?? 0;
      const bit = (byte >>> (7 - (index & 7))) & 1;
      node = readNodeRecord(node, bit);
    }
    if (node <= nodeCount) return null;
    const dataOffset = node - nodeCount - DATA_SEPARATOR_BYTES + dataSectionStart;
    return decodeDataValue(bytes, view, dataSectionStart, dataOffset, 0, 0).value;
  };

  return {
    metadata,
    lookupRecord,
    lookupCountry(ip: string): string | null {
      return extractCountryFromRecord(lookupRecord(ip));
    },
  };
}
