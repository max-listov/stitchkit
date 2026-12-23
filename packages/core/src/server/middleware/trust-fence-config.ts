import type { StitchLogger } from '../../internal/logger';
import type { CapabilityWriteRule, TrustFenceConfig, TrustLane } from './trust-fence';

export interface Authority {
  /** WHATWG-normalised host, lowercased, IDN and IPv6 canonical. */
  readonly hostname: string;
  /** As written; `null` means "any port" for an entry, "unstated" for a request. */
  readonly port: string | null;
}

export interface CompiledCapabilityWriteRule {
  readonly index: number;
  readonly methods: ReadonlySet<string>;
  readonly match: (request: Request) => boolean;
}

/** Ports a URL of that scheme omits, so `example.com:443` and `example.com` compare equal. */
const DEFAULT_PORTS = new Set(['80', '443']);

const CAPABILITY_WRITE_METHODS: ReadonlySet<string> = new Set([
  'PUT',
  'POST',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);

/**
 * Read `host[:port]` through the URL parser.
 *
 * The port is split off first, by hand, because the parser *drops* a default
 * one: `new URL('http://example.com:80').host` is `example.com`, so a list entry
 * of `example.com:80` would silently widen to "any port" — a fence entry meaning
 * more than it says. Everything else — case, IDN, IPv6 brackets — is left to the
 * parser, which is the whole reason to use it.
 */
export function readAuthority(value: string): Authority | undefined {
  // A wildcard is refused rather than treated as a literal host. The URL
  // parser accepts `*` in a hostname, so `*.example.com` would parse, match
  // nothing, and leave the operator believing a subtree was trusted.
  if (value.includes('*')) return undefined;
  const match = /^(\[[^\]]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(value.trim());
  if (!match?.[1]) return undefined;
  const port = match[2] ?? null;
  if (port !== null) {
    const numeric = Number(port);
    if (numeric < 1 || numeric > 65_535) return undefined;
  }
  let url: URL;
  try {
    url = new URL(`http://${match[1]}`);
  } catch {
    return undefined;
  }
  // A parse that succeeded but consumed more than an authority — a path, a
  // query, credentials — means the caller wrote something that is not one.
  if (
    url.pathname !== '/' ||
    url.search !== '' ||
    url.username !== '' ||
    url.hostname === ''
  ) {
    return undefined;
  }
  return { hostname: url.hostname, port };
}

/** `null` and a default port are the same thing when comparing two authorities. */
export function comparablePort(port: string | null): string | null {
  return port === null || DEFAULT_PORTS.has(port) ? null : port;
}

export function parseAuthorities(
  entries: readonly string[],
  kind: 'trustedHosts' | 'trustedOrigins',
): Authority[] {
  const authorities: Authority[] = [];
  for (const entry of entries) {
    const authority = readAuthority(entry);
    if (!authority) {
      throw new Error(
        kind === 'trustedHosts'
          ? `[stitchkit] trust fence: "${entry}" is not an authority. An entry is \`host\` or \`host:port\` — no scheme, no path, no credentials, no wildcard. An entry that cannot be read back as a canonical authority is refused here rather than quietly matching nothing.`
          : `[stitchkit] trust fence: trustedOrigins entry "${entry}" is not an authority. An entry is \`host\` or \`host:port\` — no scheme, no path, no wildcard, the same form as trustedHosts.`,
      );
    }
    authorities.push(authority);
  }
  return authorities;
}

export function parseCapabilityWrites(
  raw: TrustFenceConfig['capabilityWrites'],
): readonly CompiledCapabilityWriteRule[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new TypeError(
      '[stitchkit] trust fence: `capabilityWrites` must be a non-empty array of `{ methods, match }` rules.',
    );
  }
  if (raw.length === 0) {
    throw new Error(
      '[stitchkit] trust fence: `capabilityWrites` cannot be empty; omit it when no cross-site write routes are declared.',
    );
  }
  const compiled: CompiledCapabilityWriteRule[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const rule: CapabilityWriteRule | undefined = raw[index];
    if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
      throw new TypeError(
        `[stitchkit] trust fence: \`capabilityWrites[${index}]\` must be an object \`{ methods, match }\`.`,
      );
    }
    const methodsValue: unknown = 'methods' in rule ? rule.methods : undefined;
    if (!Array.isArray(methodsValue) || methodsValue.length === 0) {
      throw new TypeError(
        `[stitchkit] trust fence: \`capabilityWrites[${index}].methods\` must be a non-empty array of uppercase HTTP methods.`,
      );
    }
    const methods = new Set<string>();
    for (const method of methodsValue) {
      if (method === 'GET' || method === 'HEAD') {
        throw new Error(
          `[stitchkit] trust fence: \`capabilityWrites[${index}].methods\` does not accept "${method}"; use \`publicReads\` for safe cross-site reads.`,
        );
      }
      if (typeof method !== 'string' || !CAPABILITY_WRITE_METHODS.has(method)) {
        throw new TypeError(
          `[stitchkit] trust fence: \`capabilityWrites[${index}].methods\` entry ${JSON.stringify(method)} is not allowed; expected one of PUT, POST, PATCH, DELETE, OPTIONS.`,
        );
      }
      methods.add(method);
    }
    const match = rule.match;
    if (typeof match !== 'function') {
      throw new TypeError(
        `[stitchkit] trust fence: \`capabilityWrites[${index}].match\` must be a function \`(request: Request) => boolean\`.`,
      );
    }
    compiled.push({ index, methods, match });
  }
  return compiled;
}

function reportPredicateError(
  logger: StitchLogger | undefined,
  message: string,
  error: unknown,
): void {
  try {
    if (logger) {
      logger.error(message, error === undefined ? undefined : { error });
    } else {
      console.error(message, ...(error === undefined ? [] : [error]));
    }
  } catch {
    // A failing diagnostic sink must never bypass or break the fence.
  }
}

const STRICT_BEARER_HEADER = /^Bearer +\S+$/i;

/** Validate opt-in strict write-origin, non-browser bearer, and non-browser socket options. */
export function parseStrictOriginPolicy(config: TrustFenceConfig): {
  readonly strictWriteOrigin: boolean;
  readonly allowNonBrowserBearer:
    | boolean
    | ((request: Request, lane: TrustLane) => boolean);
  readonly allowNonBrowserSockets:
    | ((request: Request, lane: TrustLane) => boolean)
    | undefined;
} {
  if (
    config.strictWriteOrigin !== undefined &&
    typeof config.strictWriteOrigin !== 'boolean'
  ) {
    throw new TypeError(
      '[stitchkit] trust fence: `strictWriteOrigin` must be a boolean.',
    );
  }
  if (
    config.allowNonBrowserBearer !== undefined &&
    typeof config.allowNonBrowserBearer !== 'boolean' &&
    typeof config.allowNonBrowserBearer !== 'function'
  ) {
    throw new TypeError(
      '[stitchkit] trust fence: `allowNonBrowserBearer` must be a boolean or a function `(request: Request, lane: TrustLane) => boolean`.',
    );
  }
  if (
    config.allowNonBrowserSockets !== undefined &&
    typeof config.allowNonBrowserSockets !== 'function'
  ) {
    throw new TypeError(
      '[stitchkit] trust fence: `allowNonBrowserSockets` must be a function `(request: Request, lane: TrustLane) => boolean`.',
    );
  }
  const strictWriteOrigin = config.strictWriteOrigin ?? false;
  const allowNonBrowserBearer = config.allowNonBrowserBearer ?? false;
  const allowNonBrowserSockets = config.allowNonBrowserSockets;
  if (allowNonBrowserBearer !== false && !strictWriteOrigin) {
    throw new Error(
      '[stitchkit] trust fence: `allowNonBrowserBearer` requires `strictWriteOrigin: true`.',
    );
  }
  if (allowNonBrowserSockets !== undefined && !strictWriteOrigin) {
    throw new Error(
      '[stitchkit] trust fence: `allowNonBrowserSockets` requires `strictWriteOrigin: true`.',
    );
  }
  return { strictWriteOrigin, allowNonBrowserBearer, allowNonBrowserSockets };
}

/** True when strict-origin policy demands an explicit trusted `Origin` header. */
export function requiresStrictOrigin(request: Request, lane: TrustLane): boolean {
  if (lane === 'socket') return true;
  if (request.headers.get('upgrade') !== null) return true;
  return request.method !== 'GET' && request.method !== 'HEAD';
}

/** True when the request is on the Socket.IO lane or asks for an HTTP upgrade (e.g. WebSocket). */
export function isSocketUpgradeRequest(request: Request, lane: TrustLane): boolean {
  return lane === 'socket' || request.headers.get('upgrade') !== null;
}

/** True when all browser CSRF headers (`Origin`, `Sec-Fetch-Site`, `Cookie`) are strictly absent. */
export function hasNoBrowserSessionHeaders(request: Request): boolean {
  return (
    request.headers.get('origin') === null &&
    request.headers.get('sec-fetch-site') === null &&
    request.headers.get('cookie') === null
  );
}

/**
 * True only for a non-browser Bearer request: valid RFC 9110 §11.1 case-insensitive
 * `Authorization: Bearer <token>` with `Origin`, `Sec-Fetch-Site`, and `Cookie` all absent.
 */
export function isNonBrowserBearerRequest(request: Request): boolean {
  if (!hasNoBrowserSessionHeaders(request)) return false;
  const auth = request.headers.get('authorization');
  if (auth === null) return false;
  return STRICT_BEARER_HEADER.test(auth.trim());
}

export function evaluateFencePredicate(
  label: string,
  predicate: (request: Request, lane: TrustLane) => boolean,
  request: Request,
  logger: StitchLogger | undefined,
  lane: TrustLane = 'http',
): 'allow' | 'deny' | 'error' {
  try {
    const result: unknown = predicate(request, lane);
    if (result === true) return 'allow';
    if (result === false) return 'deny';
    if (
      (typeof result === 'object' || typeof result === 'function') &&
      result !== null &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      Promise.resolve(result).catch((error) => {
        reportPredicateError(
          logger,
          `[stitchkit] trust fence: async \`${label}\` predicate rejected`,
          error,
        );
      });
      reportPredicateError(
        logger,
        `[stitchkit] trust fence: \`${label}\` must be synchronous and return a boolean; got a thenable and failed closed`,
        undefined,
      );
    } else {
      reportPredicateError(
        logger,
        `[stitchkit] trust fence: \`${label}\` must return a boolean; got ${typeof result} and failed closed`,
        undefined,
      );
    }
    return 'error';
  } catch (error) {
    reportPredicateError(
      logger,
      `[stitchkit] trust fence: \`${label}\` predicate threw; failing closed`,
      error,
    );
    return 'error';
  }
}
