/**
 * HTTP request helpers — header parsing, client identification, trace ids.
 * Pure `Request → value` functions; no framework state.
 */

import { randomHex } from './random-hex';
import { isUnsafeKey } from './safe-json';
import { isRecord } from './typed';

/** Compact, time-sortable id — base36 timestamp + a cryptographic suffix. */
export function generateTraceId(): string {
  return `${Date.now().toString(36)}-${randomHex(4)}`;
}

/**
 * Trace id for a request: a trusted inbound `x-request-id` / `x-trace-id`
 * header (set by the edge proxy) when present and sane, else a fresh one.
 * Shared by the router, the logger and any consumer that wants the same id.
 */
export function resolveTraceId(req: Request): string {
  const header = req.headers.get('x-request-id') ?? req.headers.get('x-trace-id');
  const trimmed = header?.trim();
  // Accept only a sane id — anything with CRLF or odd chars is rejected before
  // it is echoed into a response header or a log line (injection guard).
  if (trimmed && trimmed.length <= 128 && /^[\w.-]+$/.test(trimmed)) {
    return trimmed;
  }
  return generateTraceId();
}

/**
 * Resolve the real socket peer IP from the runtime — unspoofable, unlike a
 * header. On Bun the server resolves it (`server.requestIP`); on Node / Deno
 * the `srvx` adapter attaches `.ip` to the request. `undefined` when neither
 * is available (the bare `createHandler` fetch with no server).
 */
export function resolveSocketIp(req: Request, server: unknown): string | undefined {
  if (
    typeof server === 'object' &&
    server !== null &&
    'requestIP' in server &&
    typeof server.requestIP === 'function'
  ) {
    const addr: unknown = server.requestIP(req);
    if (isRecord(addr) && typeof addr.address === 'string' && addr.address) {
      return addr.address;
    }
  }
  // `srvx` (Node / Deno) attaches the client IP to the request object.
  if ('ip' in req && typeof req.ip === 'string' && req.ip) return req.ip;
  return undefined;
}

/** Options for `extractIp` / `getClientInfo`. */
export interface ClientIpOptions {
  /**
   * Honour `x-forwarded-for` from proxies you run. `trustedPeer` answers, for
   * one address, whether it is such a proxy: the real socket peer must be one
   * before the header is read at all, and the header is then walked **right to
   * left** — each hop a trusted proxy appended — until the first address that is
   * not a trusted proxy. That address is the client. The left end of the header
   * is whatever the client wrote and is never believed on its own.
   *
   * Default: unset — the header is ignored and the real socket peer is used.
   * `x-real-ip` is never read: it carries no chain to verify.
   */
  trustProxy?: { trustedPeer: (address: string) => boolean };
  /** The real socket peer IP — see `resolveSocketIp`. */
  socketIp?: string;
}

function extractIpAddress(value: string): string {
  return normalizeIpLiteral(value);
}

function isIpAddress(value: string): boolean {
  return parseIpv4(value) !== undefined || parseIpv6(value) !== undefined;
}

/**
 * The client IP for a request: the real socket peer (`socketIp`), or — when that
 * peer is a proxy `trustProxy.trustedPeer` accepts — the first untrusted
 * address of `x-forwarded-for` read from the right. Returns `''` when nothing is
 * known: no socket peer, or a forwarded hop that is not an IP address (an
 * address nobody can vouch for is not answered with a guess).
 */
export function extractIp(req: Request, options: ClientIpOptions = {}): string {
  const peer = extractIpAddress(options.socketIp ?? '');
  const policy = options.trustProxy;
  if (!policy || !peer || !policy.trustedPeer(peer)) return peer;
  const forwarded = req.headers.get('x-forwarded-for');
  if (!forwarded) return peer;
  const hops = forwarded.split(',').map(extractIpAddress);
  let client = peer;
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const hop = hops[index] ?? '';
    if (!isIpAddress(hop)) return '';
    client = hop;
    if (!policy.trustedPeer(hop)) return client;
  }
  // Every hop is a trusted proxy: the leftmost one is where the request entered.
  return client;
}

/**
 * The address `proxies` places from the right of `x-forwarded-for`: what the outermost of
 * that many proxies was called from. `''` when the chain is shorter than that or the entry
 * is not an IP address, because then the request did not come through all of them.
 */
export function forwardedClient(req: Request, proxies: number): string {
  const hops = req.headers.get('x-forwarded-for')?.split(',') ?? [];
  const client = extractIpAddress(hops.at(-proxies) ?? '');
  return hops.length >= proxies && isIpAddress(client) ? client : '';
}

/** Client identity — IP + user-agent. The one place projects derive both. */
export function getClientInfo(
  req: Request,
  options: ClientIpOptions = {},
): {
  ipAddress?: string;
  userAgent?: string;
} {
  return {
    ipAddress: extractIp(req, options) || undefined,
    userAgent: req.headers.get('user-agent') ?? undefined,
  };
}

/** Raised when a URL query string carries a malformed percent-escape. */
export class MalformedQueryError extends URIError {
  constructor(
    message = 'Malformed percent-encoding in query string',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MalformedQueryError';
  }
}

function validateQueryEncoding(search: string): void {
  if (!search) return;
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (!raw) return;
  for (const pair of raw.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    try {
      decodeURIComponent(rawKey.replace(/\+/g, ' '));
      decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch (error) {
      if (error instanceof URIError) {
        throw new MalformedQueryError('Malformed percent-encoding in query string', {
          cause: error,
        });
      }
      throw error;
    }
  }
}

/** Flatten a URL query string — repeated keys collapse to arrays. */
export function parseQueryParams(url: URL): Record<string, string | string[]> {
  validateQueryEncoding(url.search);
  const query: Record<string, string | string[]> = {};
  try {
    for (const key of new Set(url.searchParams.keys())) {
      // `?__proto__=x` would pollute the prototype chain on assignment.
      if (isUnsafeKey(key)) continue;
      const values = url.searchParams.getAll(key);
      const [first] = values;
      query[key] = values.length === 1 && first !== undefined ? first : values;
    }
  } catch (error) {
    if (error instanceof URIError) {
      throw new MalformedQueryError('Malformed percent-encoding in query string', {
        cause: error,
      });
    }
    throw error;
  }
  return query;
}

/**
 * IPv4 ranges that are never a public peer, as `[network, prefix bits]`.
 *
 * The list is IANA's special-purpose registry, not a memory of the three
 * "private" blocks: the ones that get forgotten are the ones that matter.
 * Carrier-grade NAT (`100.64/10`) is a real client address that no route
 * reaches back, and `169.254/16` is what a host answers with when DHCP failed.
 */
const IPV4_RESERVED: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/** Dotted quad → 32-bit integer, or `undefined` when it is not one. */
function parseIpv4(value: string): number | undefined {
  const parts = value.split('.');
  if (parts.length !== 4) return undefined;
  let result = 0;
  for (const part of parts) {
    // A leading zero is read as octal by some resolvers and as decimal by
    // others, so `010.0.0.1` means two different hosts depending on who asks.
    // An address whose meaning depends on the reader is not one we affirm.
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    result = result * 256 + octet;
  }
  return result;
}

/** Full or compressed IPv6 → 16 bytes, or `undefined`. */
function parseIpv6(value: string): Uint8Array | undefined {
  // A zone index (`fe80::1%eth0`) names an interface, not a different address.
  const address = value.split('%')[0] ?? '';
  if (!address.includes(':')) return undefined;
  const halves = address.split('::');
  if (halves.length > 2) return undefined;
  const groups: number[] = [];
  const tail: number[] = [];
  const push = (into: number[], text: string, allowEmbeddedIpv4: boolean): boolean => {
    if (text === '') return true;
    const pieces = text.split(':');
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index] ?? '';
      if (piece.includes('.')) {
        // RFC 4291: an embedded dotted-quad IPv4 may appear only as the trailing 32 bits.
        if (!allowEmbeddedIpv4 || index !== pieces.length - 1) return false;
        const v4 = parseIpv4(piece);
        if (v4 === undefined) return false;
        into.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return false;
      into.push(Number.parseInt(piece, 16));
    }
    return true;
  };
  if (!push(groups, halves[0] ?? '', halves.length === 1)) return undefined;
  if (halves.length === 2 && !push(tail, halves[1] ?? '', true)) return undefined;
  const missing = 8 - groups.length - tail.length;
  // `::` must compress at least one all-zero 16-bit group.
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const words = [
    ...groups,
    ...Array<number>(halves.length === 2 ? missing : 0).fill(0),
    ...tail,
  ];
  if (words.length !== 8) return undefined;
  const bytes = new Uint8Array(16);
  words.forEach((word, index) => {
    bytes[index * 2] = (word >>> 8) & 0xff;
    bytes[index * 2 + 1] = word & 0xff;
  });
  return bytes;
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[], bits: number): boolean {
  for (let index = 0; index < bits; index += 1) {
    const byte = bytes[index >> 3] ?? 0;
    const against = prefix[index >> 3] ?? 0;
    const mask = 0x80 >> (index % 8);
    if ((byte & mask) !== (against & mask)) return false;
  }
  return true;
}

const IPV4_MAPPED_PREFIX: readonly number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];

function mappedIpv4Bytes(
  address: string,
): readonly [number, number, number, number] | undefined {
  if (!address || address.includes('%') || !address.includes(':')) return undefined;
  const bytes = parseIpv6(address);
  if (!bytes || !hasPrefix(bytes, IPV4_MAPPED_PREFIX, 96)) return undefined;
  return [bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0];
}

/**
 * True when `value` parses as an IPv6 literal inside IPv4-mapped `::ffff:0:0/96`
 * (without zone index). Internal helper shared by the outbound safe-fetch boundary.
 */
export function isIpv4MappedIpv6(value: string): boolean {
  return mappedIpv4Bytes(value.trim()) !== undefined;
}

/** Precomputed `[networkInt, mask]` pairs so hot-path public-IP checks avoid re-parsing CIDRs. */
const IPV4_RESERVED_MASKS: readonly (readonly [number, number])[] = IPV4_RESERVED.flatMap(
  ([network, bits]): (readonly [number, number])[] => {
    const base = parseIpv4(network);
    if (base === undefined) return [];
    // `>>> 0` keeps the shift unsigned: a /1..8 mask has the sign bit set,
    // and a signed compare would read `240.0.0.0/4` as negative.
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return [[(base & mask) >>> 0, mask]];
  },
);

function isPublicIpv4Int(v4: number): boolean {
  return !IPV4_RESERVED_MASKS.some(([base, mask]) => (v4 & mask) >>> 0 === base);
}

/**
 * Trim whitespace and unwrap RFC 4291 IPv4-mapped IPv6 literals (`::ffff:0:0/96`,
 * including hex forms like `::ffff:5db8:d822`) into canonical dotted-quad IPv4.
 * Non-mapped IPv6 and other inputs are returned trimmed as-is.
 */
export function normalizeIpLiteral(value: string): string {
  const address = value.trim();
  const mapped = mappedIpv4Bytes(address);
  return mapped ? `${mapped[0]}.${mapped[1]}.${mapped[2]}.${mapped[3]}` : address;
}

/**
 * Whether an address belongs to the public internet.
 *
 * The question behind it is always the same one: *may this address be handed to
 * something outside this process* — resolved against a third party, fetched
 * from, recorded as where a request came from. A loopback, a private LAN
 * address, a carrier-NAT address or a link-local one answer no, each for its
 * own reason, and none of them identifies a host anyone else can reach.
 *
 * **Anything it cannot parse is not public.** An empty string, a hostname, a
 * truncated address: the honest answer to "is this a public peer" is no, and a
 * function that returned `true` for a value it did not understand would be
 * safe-by-accident exactly until the first malformed header.
 *
 * IPv4-mapped IPv6 (`::ffff:10.0.0.1`) is judged as the IPv4 address it
 * carries — the mapping is notation, not a different host. Pair it with
 * `extractIp`, which produces the value this asks about.
 */
export function isPublicIp(value: string): boolean {
  const address = value.trim();
  if (!address) return false;
  // RFC 4007 zone-scoped IPv6 addresses (`fe80::1%eth0`, `2606:4700::1%eth0`)
  // are scoped to a local interface and are never globally routable.
  if (address.includes('%')) return false;

  const v4 = parseIpv4(address);
  if (v4 !== undefined) return isPublicIpv4Int(v4);

  const bytes = parseIpv6(address);
  if (!bytes) return false;
  // IPv4-mapped: the last four bytes are the real address and answer for it.
  if (hasPrefix(bytes, IPV4_MAPPED_PREFIX, 96)) {
    const b0 = bytes[12] ?? 0;
    const b1 = bytes[13] ?? 0;
    const b2 = bytes[14] ?? 0;
    const b3 = bytes[15] ?? 0;
    const mapped = (((b0 << 24) >>> 0) + (b1 << 16) + (b2 << 8) + b3) >>> 0;
    return isPublicIpv4Int(mapped);
  }
  // IPv6 states the rule the other way round: exactly one block, `2000::/3`, is
  // global unicast, and everything else — loopback, unique-local, link-local,
  // multicast, NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), the discard prefix —
  // is outside it by construction. Enumerating the exclusions the way IPv4
  // forces would be a list that ages; this one cannot miss a range that has not
  // been assigned yet.
  if (!hasPrefix(bytes, [0x20], 3)) return false;
  if (hasPrefix(bytes, [0x20, 0x01, 0x00, 0x00], 23)) return false; // IETF assignments
  if (hasPrefix(bytes, [0x20, 0x01, 0x0d, 0xb8], 32)) return false; // documentation
  if (hasPrefix(bytes, [0x20, 0x02], 16)) return false; // 6to4 (RFC 3056)
  if (hasPrefix(bytes, [0x3f, 0xff, 0x00], 20)) return false; // documentation (RFC 9637)
  return true;
}
