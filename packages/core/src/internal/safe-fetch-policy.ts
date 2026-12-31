/**
 * Host, IP, DNS-lookup, allowlist and header policies for {@link createSafeFetch}.
 *
 * Node/Bun server-only (`node:dns/promises`, `node:net`) — never import from a
 * browser-safe entrypoint.
 */
import { abortReason, raceAbort } from './abort-race';
import { nodeDns, nodeNet } from './node-builtins';
import { isIpv4MappedIpv6 as isMappedV6, isPublicIp } from './request';
import { SafeFetchError } from './safe-fetch-error';

/** Custom DNS resolver returning every IP literal (`IPv4` or `IPv6`) for `hostname`. */
export type SafeFetchLookup = (hostname: string) => Promise<readonly string[]>;

/** Validated IP address and family to pin one HTTP/HTTPS hop against. */
export interface ResolvedPinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** A host that is digits/dots-only or `0x…` is a numeric IP in disguise. */
const NUMERIC_HOST = /^(0x[0-9a-f]+|[0-9.]+)$/i;

/** Headers kept across cross-origin redirects; every other caller header is irreversibly dropped. */
const SAFE_CROSS_ORIGIN_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'user-agent',
]);

/** Hop-by-hop or framing headers a caller must never smuggle into a pinned socket. */
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'transfer-encoding',
  'upgrade',
]);

interface AllowlistEntry {
  readonly host: string;
  readonly port: string | undefined;
}

export type ParsedPrivateHostAllowlist =
  | { readonly mode: 'none' }
  | { readonly mode: 'all' }
  | { readonly mode: 'list'; readonly entries: readonly AllowlistEntry[] };

/** Default Node DNS resolver returning all A/AAAA records without ambient IPv4-mapping. */
const defaultSafeFetchLookup: SafeFetchLookup = async (hostname) => {
  const records = await nodeDns().lookup(hostname, { all: true });
  const list = Array.isArray(records) ? records : [records];
  return list.map((record) => record.address);
};

/** Remove optional IPv6 square brackets (`[::1]` → `::1`). */
export function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** True unless the literal belongs to the globally routable unicast Internet (delegates to `isPublicIp`). */
export function isPrivateIp(ip: string): boolean {
  return !isPublicIp(stripIpv6Brackets(ip));
}

/** True when `address` (optionally bracketed) falls in IPv4-mapped `::ffff:0:0/96`. */
export function isIpv4MappedIpv6(address: string): boolean {
  return isMappedV6(stripIpv6Brackets(address));
}

/** Normalize a DNS hostname by removing at most one trailing dot and rejecting empty labels. */
function normalizeHostname(raw: string): string | null {
  const lower = stripIpv6Brackets(raw).toLowerCase();
  if (!lower) return null;
  if (nodeNet().isIP(lower) !== 0) return lower;
  const trimmed = lower.endsWith('.') ? lower.slice(0, -1) : lower;
  if (
    !trimmed ||
    trimmed.endsWith('.') ||
    trimmed.startsWith('.') ||
    trimmed.includes('..')
  ) {
    return null;
  }
  return trimmed;
}

/** Eagerly validate and snapshot `allowPrivateHosts` (`false` | `true` | `host` / `host:port` list). */
export function parseAllowPrivateHosts(
  input: boolean | readonly string[] | undefined,
): ParsedPrivateHostAllowlist {
  if (input === undefined || input === false) return { mode: 'none' };
  if (input === true) return { mode: 'all' };
  if (!Array.isArray(input)) {
    throw new TypeError(
      'allowPrivateHosts must be a boolean or an array of host entries',
    );
  }
  const entries: AllowlistEntry[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') {
      throw new TypeError('allowPrivateHosts entries must be strings');
    }
    if (
      raw.length === 0 ||
      /\s/.test(raw) ||
      raw.includes('://') ||
      raw.includes('/') ||
      raw.includes('?') ||
      raw.includes('#') ||
      raw.includes('@') ||
      raw.includes('*') ||
      raw.includes('%')
    ) {
      throw new TypeError(`Invalid allowPrivateHosts entry ${JSON.stringify(raw)}`);
    }
    const candidate = nodeNet().isIP(raw) === 6 ? `http://[${raw}]/` : `http://${raw}/`;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new TypeError(`Invalid allowPrivateHosts entry ${JSON.stringify(raw)}`);
    }
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      throw new TypeError(`Invalid allowPrivateHosts entry ${JSON.stringify(raw)}`);
    }
    const host = normalizeHostname(parsed.hostname);
    if (!host) {
      throw new TypeError(`Invalid allowPrivateHosts entry ${JSON.stringify(raw)}`);
    }
    const bracketedPort = raw.startsWith('[')
      ? raw.slice(raw.indexOf(']') + 1)
      : undefined;
    const explicitPort =
      bracketedPort !== undefined
        ? bracketedPort.startsWith(':')
          ? bracketedPort.slice(1)
          : undefined
        : nodeNet().isIP(raw) === 6
          ? undefined
          : raw.includes(':')
            ? raw.slice(raw.lastIndexOf(':') + 1)
            : undefined;
    if (explicitPort !== undefined) {
      if (!/^\d+$/.test(explicitPort)) {
        throw new TypeError(
          `Invalid port in allowPrivateHosts entry ${JSON.stringify(raw)}`,
        );
      }
      const portNum = Number(explicitPort);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) {
        throw new TypeError(
          `Invalid port in allowPrivateHosts entry ${JSON.stringify(raw)}`,
        );
      }
    }
    entries.push({
      host,
      port: explicitPort !== undefined ? String(Number(explicitPort)) : undefined,
    });
  }
  return { mode: 'list', entries };
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

/** True when `url` matches an entry in a host-list `allowPrivateHosts` (never by resolved IP). */
function matchesAllowPrivateHost(
  url: URL,
  allowlist: ParsedPrivateHostAllowlist,
): boolean {
  if (allowlist.mode !== 'list') return false;
  const host = normalizeHostname(url.hostname);
  if (!host) return false;
  const port = effectivePort(url);
  return allowlist.entries.some(
    (entry) => entry.host === host && (entry.port === undefined || entry.port === port),
  );
}

function assertAllowedSchemeAndCredentials(
  url: URL,
  requireHttps: boolean,
  hasRawAuthorityAt: boolean,
): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeFetchError(
      'disallowed-scheme',
      `refusing to fetch a non-http(s) URL (${url.protocol})`,
    );
  }
  if (requireHttps && url.protocol !== 'https:') {
    throw new SafeFetchError('https-required', 'URL and every redirect must use https');
  }
  if (url.username || url.password || hasRawAuthorityAt) {
    throw new SafeFetchError(
      'credentials-not-allowed',
      'refusing to fetch a URL that carries credentials',
    );
  }
}

function validateLookupAddress(raw: unknown): ResolvedPinnedAddress {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw !== raw.trim() ||
    raw.includes('%')
  ) {
    throw new SafeFetchError('dns-invalid', 'DNS lookup returned an invalid IP address');
  }
  const family = nodeNet().isIP(raw);
  if (family !== 4 && family !== 6) {
    throw new SafeFetchError('dns-invalid', 'DNS lookup returned a non-IP address');
  }
  return { address: raw, family };
}

/** Resolve and validate one hop, enforcing scheme, credentials, monotonic allowlist ratchet, and DNS pinning. */
export async function resolveHopAddress(input: {
  readonly url: URL;
  readonly hasRawAuthorityAt?: boolean;
  readonly allowlist: ParsedPrivateHostAllowlist;
  readonly allowlistEligible: boolean;
  readonly requireHttps: boolean;
  readonly signal: AbortSignal | undefined;
  readonly lookup: SafeFetchLookup | undefined;
}): Promise<{
  readonly resolved: ResolvedPinnedAddress;
  readonly nextAllowlistEligible: boolean;
}> {
  const {
    url,
    hasRawAuthorityAt = false,
    allowlist,
    allowlistEligible,
    requireHttps,
    signal,
    lookup,
  } = input;
  assertAllowedSchemeAndCredentials(url, requireHttps, hasRawAuthorityAt);

  const bareHost = stripIpv6Brackets(url.hostname);
  if (!bareHost) {
    throw new SafeFetchError('invalid-url', 'refusing to fetch a URL with no host');
  }

  const hostAllowlisted = matchesAllowPrivateHost(url, allowlist);
  if (allowlist.mode === 'list' && hostAllowlisted && !allowlistEligible) {
    throw new SafeFetchError(
      'redirect-pivot',
      'refusing redirect from a non-allowlisted host to an allowlisted private host',
    );
  }
  const nextAllowlistEligible = allowlist.mode === 'list' ? hostAllowlisted : false;
  const allowPrivateThisHop =
    allowlist.mode === 'all' ||
    (allowlist.mode === 'list' && allowlistEligible && hostAllowlisted);

  if (signal?.aborted) throw abortReason(signal);

  const ipFamily = nodeNet().isIP(bareHost);
  if (ipFamily === 4 || ipFamily === 6) {
    if (!allowPrivateThisHop && (isIpv4MappedIpv6(bareHost) || !isPublicIp(bareHost))) {
      throw new SafeFetchError('private-address', 'refusing to fetch a private address');
    }
    return {
      resolved: { address: bareHost, family: ipFamily },
      nextAllowlistEligible,
    };
  }

  const normalized = normalizeHostname(bareHost);
  if (!normalized) {
    throw new SafeFetchError(
      'invalid-url',
      'refusing to fetch a URL with a malformed hostname',
    );
  }

  if (!allowPrivateThisHop) {
    if (NUMERIC_HOST.test(normalized)) {
      throw new SafeFetchError(
        'private-address',
        'refusing to fetch a non-canonical numeric host',
      );
    }
    if (
      normalized === 'localhost' ||
      normalized.endsWith('.localhost') ||
      normalized.endsWith('.local') ||
      normalized.endsWith('.internal')
    ) {
      throw new SafeFetchError('private-address', 'refusing to fetch an internal host');
    }
  }

  const pending = (lookup ?? defaultSafeFetchLookup)(normalized);
  const rawRecords = signal ? await raceAbort(pending, signal) : await pending;
  if (!Array.isArray(rawRecords) || rawRecords.length === 0) {
    throw new SafeFetchError('dns-empty', 'hostname resolved to no addresses');
  }
  const validated: ResolvedPinnedAddress[] = [];
  for (const raw of rawRecords) {
    const entry = validateLookupAddress(raw);
    if (
      !allowPrivateThisHop &&
      (isIpv4MappedIpv6(entry.address) || !isPublicIp(entry.address))
    ) {
      throw new SafeFetchError(
        'private-address',
        'refusing to fetch a host that resolves to a private address',
      );
    }
    validated.push(entry);
  }
  const first = validated[0];
  if (!first) {
    throw new SafeFetchError('dns-empty', 'hostname resolved to no addresses');
  }
  return { resolved: first, nextAllowlistEligible };
}

/** Irreversibly strip sensitive and origin-bound headers when following a cross-origin redirect. */
export function stripCrossOriginHeaders(headers: Headers): void {
  const keys = [...headers.keys()];
  for (const key of keys) {
    if (!SAFE_CROSS_ORIGIN_HEADERS.has(key.toLowerCase())) {
      headers.delete(key);
    }
  }
}

/** Build sanitized wire headers for one pinned hop, overriding `Host` and stripping framing headers. */
export function buildPinnedHeaders(
  source: Headers,
  url: URL,
  options: { readonly bodyLength?: number; readonly decompress: boolean },
): Record<string, string> {
  const out: Record<string, string> = {};
  source.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(lower)) return;
    out[lower] = value;
  });
  if (!('accept' in out)) out.accept = '*/*';
  if (!('accept-encoding' in out) && !('range' in out)) {
    out['accept-encoding'] = options.decompress ? 'gzip, deflate, br' : 'identity';
  }
  if (options.bodyLength !== undefined) {
    out['content-length'] = String(options.bodyLength);
  }
  // Pinned `Host` always belongs to the guard, never to a caller header.
  out.host = url.host;
  return out;
}
