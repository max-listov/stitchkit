/**
 * Minimal spec-compliant MaxMind DB v2.0 binary writer for tests and benchmarks.
 *
 * Produces real `.mmdb` files opened directly by the optional `maxmind` peer so
 * tests can control `databaseType`, `buildEpoch`, `ipVersion`, and multi-generation
 * records for the same IP without checking in bespoke binary fixtures.
 *
 * Scope: writes non-overlapping CIDR entries (no `/0`, no nested more-specific
 * prefix overrides) with inline data records (no data-section pointer dedup).
 */

const METADATA_MARKER = new Uint8Array([
  0xab, 0xcd, 0xef, 0x4d, 0x61, 0x78, 0x4d, 0x69, 0x6e, 0x64, 0x2e, 0x63, 0x6f, 0x6d,
]);
const DATA_SEPARATOR_BYTES = 16;
const RECORD_SIZE = 32;

export type MmdbValue =
  | string
  | number
  | boolean
  | bigint
  | readonly MmdbValue[]
  | { readonly [key: string]: MmdbValue };

export interface MmdbEntry {
  /** CIDR prefix (`93.184.216.0/24` or `2001:4860:4860::/48`). */
  readonly cidr: string;
  readonly record: { readonly [key: string]: MmdbValue };
}

export interface MmdbBuildOptions {
  readonly databaseType: string;
  readonly buildEpochSeconds: number;
  readonly ipVersion?: 4 | 6;
  readonly languages?: readonly string[];
  readonly entries: readonly MmdbEntry[];
}

interface TrieNode {
  left?: TrieNode;
  right?: TrieNode;
  dataOffset?: number;
  index?: number;
}

function encodeControl(type: number, size: number, out: number[]): void {
  const isExtended = type >= 8;
  const baseType = isExtended ? 0 : type;
  const emitType = (sizeBits: number): void => {
    out.push((baseType << 5) | sizeBits);
    if (isExtended) out.push(type - 7);
  };
  if (size < 29) {
    emitType(size);
  } else if (size < 285) {
    emitType(29);
    out.push(size - 29);
  } else if (size < 65_821) {
    emitType(30);
    const v = size - 285;
    out.push((v >>> 8) & 0xff, v & 0xff);
  } else {
    emitType(31);
    const v = size - 65_821;
    out.push((v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  }
}

function encodeUint(type: 5 | 6, value: number, out: number[]): void {
  const bytes: number[] = [];
  let n = value >>> 0;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  encodeControl(type, bytes.length, out);
  for (const byte of bytes) out.push(byte);
}

function encodeUint64(value: bigint, out: number[]): void {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`MMDB uint64 out of range: ${value}`);
  }
  const bytes: number[] = [];
  let n = value;
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  encodeControl(9, bytes.length, out);
  for (const byte of bytes) out.push(byte);
}

const UTF8 = new TextEncoder();

function encodeValue(value: MmdbValue, out: number[]): void {
  if (typeof value === 'string') {
    const encoded = UTF8.encode(value);
    encodeControl(2, encoded.length, out);
    for (const byte of encoded) out.push(byte);
    return;
  }
  if (typeof value === 'boolean') {
    encodeControl(14, value ? 1 : 0, out);
    return;
  }
  if (typeof value === 'bigint') {
    encodeUint64(value, out);
    return;
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff) {
      encodeUint(6, value, out);
      return;
    }
    encodeControl(3, 8, out);
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, value, false);
    for (const byte of new Uint8Array(buf)) out.push(byte);
    return;
  }
  if (Array.isArray(value)) {
    encodeControl(11, value.length, out);
    for (const item of value) encodeValue(item, out);
    return;
  }
  const entries = Object.entries(value);
  encodeControl(7, entries.length, out);
  for (const [key, entryValue] of entries) {
    encodeValue(key, out);
    encodeValue(entryValue, out);
  }
}

function parseIpv4Bytes(address: string): number[] {
  const parts = address.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address in MMDB fixture: ${address}`);
  }
  return parts;
}

function parseIpv6Bytes(address: string): number[] {
  const halves = address.split('::');
  if (halves.length > 2 || address.includes('.')) {
    throw new Error(`Invalid IPv6 address in MMDB fixture: ${address}`);
  }
  const leftText = halves[0] ?? '';
  const rightText = halves[1] ?? '';
  const left = leftText ? leftText.split(':').map((h) => Number.parseInt(h, 16)) : [];
  const right = rightText ? rightText.split(':').map((h) => Number.parseInt(h, 16)) : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0 || (halves.length === 2 && fill < 1)) {
    throw new Error(`Invalid IPv6 compression in MMDB fixture: ${address}`);
  }
  const words = [...left, ...Array<number>(fill).fill(0), ...right];
  if (
    words.length !== 8 ||
    words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff)
  ) {
    throw new Error(`Invalid IPv6 address in MMDB fixture: ${address}`);
  }
  const bytes: number[] = [];
  for (const word of words) bytes.push((word >>> 8) & 0xff, word & 0xff);
  return bytes;
}

function parseCidr(cidr: string, ipVersion: 4 | 6): { bits: number[]; prefix: number } {
  const [rawIp = '', rawPrefix] = cidr.split('/');
  const isV6 = rawIp.includes(':');
  if (isV6 && ipVersion === 4) {
    throw new Error(`Cannot insert IPv6 CIDR ${cidr} into an IPv4-only MMDB`);
  }
  const ipBytes = isV6 ? parseIpv6Bytes(rawIp) : parseIpv4Bytes(rawIp);
  const defaultPrefix = isV6 ? 128 : 32;
  const parsedPrefix =
    rawPrefix === undefined ? defaultPrefix : Number.parseInt(rawPrefix, 10);
  if (
    !Number.isInteger(parsedPrefix) ||
    parsedPrefix < 1 ||
    parsedPrefix > defaultPrefix
  ) {
    throw new Error(`Invalid CIDR prefix in MMDB fixture: ${cidr}`);
  }
  const fullBytes =
    !isV6 && ipVersion === 6 ? [...new Array<number>(12).fill(0), ...ipBytes] : ipBytes;
  const prefix = !isV6 && ipVersion === 6 ? 96 + parsedPrefix : parsedPrefix;
  const bits: number[] = [];
  for (let i = 0; i < prefix; i += 1) {
    const byte = fullBytes[i >> 3] ?? 0;
    bits.push((byte >>> (7 - (i & 7))) & 1);
  }
  return { bits, prefix };
}

function insertTrie(root: TrieNode, bits: readonly number[], dataOffset: number): void {
  let node = root;
  for (const bit of bits) {
    if (bit === 0) {
      node.left ??= {};
      node = node.left;
    } else {
      node.right ??= {};
      node = node.right;
    }
  }
  node.dataOffset = dataOffset;
}

function encodeMetadata(options: {
  databaseType: string;
  buildEpochSeconds: number;
  ipVersion: 4 | 6;
  languages: readonly string[];
  nodeCount: number;
}): number[] {
  const out: number[] = [];
  const fields: [string, () => void][] = [
    ['binary_format_major_version', () => encodeUint(5, 2, out)],
    ['binary_format_minor_version', () => encodeUint(5, 0, out)],
    [
      'build_epoch',
      () => encodeUint64(BigInt(Math.trunc(options.buildEpochSeconds)), out),
    ],
    ['database_type', () => encodeValue(options.databaseType, out)],
    [
      'description',
      () => encodeValue({ en: `${options.databaseType} test database` }, out),
    ],
    ['ip_version', () => encodeUint(5, options.ipVersion, out)],
    ['languages', () => encodeValue(options.languages, out)],
    ['node_count', () => encodeUint(6, options.nodeCount, out)],
    ['record_size', () => encodeUint(5, RECORD_SIZE, out)],
  ];
  encodeControl(7, fields.length, out);
  for (const [key, emit] of fields) {
    encodeValue(key, out);
    emit();
  }
  return out;
}

/** Build a valid MaxMind DB v2.0 buffer readable by `maxmind.open()`. */
export function buildTestMmdb(options: MmdbBuildOptions): Uint8Array {
  const ipVersion = options.ipVersion ?? 6;
  const root: TrieNode = {};
  const dataSection: number[] = [];

  for (const entry of options.entries) {
    const offset = dataSection.length;
    encodeValue(entry.record, dataSection);
    const { bits } = parseCidr(entry.cidr, ipVersion);
    insertTrie(root, bits, offset);
  }

  // Assign indices to all internal trie nodes (breadth-first starting at root 0).
  const internalNodes: TrieNode[] = [];
  const queue: TrieNode[] = [root];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node || node.dataOffset !== undefined) continue;
    node.index = internalNodes.length;
    internalNodes.push(node);
    if (node.left && node.left.dataOffset === undefined) queue.push(node.left);
    if (node.right && node.right.dataOffset === undefined) queue.push(node.right);
  }
  // Ensure at least one node so empty databases still serialize a valid tree.
  if (internalNodes.length === 0) {
    root.index = 0;
    internalNodes.push(root);
  }

  const nodeCount = internalNodes.length;
  const treeBytes = new Uint8Array(nodeCount * 8);
  const treeView = new DataView(treeBytes.buffer);
  const pointerOf = (child: TrieNode | undefined): number => {
    if (!child) return nodeCount;
    if (child.dataOffset !== undefined)
      return nodeCount + DATA_SEPARATOR_BYTES + child.dataOffset;
    return child.index ?? nodeCount;
  };
  for (const node of internalNodes) {
    const byteOffset = (node.index ?? 0) * 8;
    treeView.setUint32(byteOffset, pointerOf(node.left), false);
    treeView.setUint32(byteOffset + 4, pointerOf(node.right), false);
  }

  const metadataBytes = encodeMetadata({
    databaseType: options.databaseType,
    buildEpochSeconds: options.buildEpochSeconds,
    ipVersion,
    languages: options.languages ?? ['en'],
    nodeCount,
  });

  const total =
    treeBytes.length +
    DATA_SEPARATOR_BYTES +
    dataSection.length +
    METADATA_MARKER.length +
    metadataBytes.length;
  const output = new Uint8Array(total);
  let cursor = 0;
  output.set(treeBytes, cursor);
  cursor += treeBytes.length + DATA_SEPARATOR_BYTES;
  output.set(dataSection, cursor);
  cursor += dataSection.length;
  output.set(METADATA_MARKER, cursor);
  cursor += METADATA_MARKER.length;
  output.set(metadataBytes, cursor);
  return output;
}
