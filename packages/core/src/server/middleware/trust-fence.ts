/**
 * A trust fence by authority, not by port.
 *
 * A server bound to a private network is reachable by anything that can resolve
 * a name to its address — which is what makes DNS rebinding work: a page served
 * from an attacker's origin re-resolves that name to `127.0.0.1` and then talks
 * to the local server *same-origin*, so CORS never enters the picture and no
 * preflight is ever sent. The only thing that separates that request from a
 * legitimate one is the authority it addressed, and the only way to use it is to
 * compare it against a list of authorities that were expected.
 *
 * This is not CORS and does not replace it. CORS tells a browser what a *page*
 * may read across origins; the fence tells the server which authority it agreed
 * to answer on. A server can want both, and a server that only sets CORS is
 * unfenced against the attack above.
 *
 * ## What it fences, and what it does not
 *
 * Two lanes, because the framework has two and they do not share an entry:
 *
 * - **HTTP** — `hooks.onRequest`, which runs before routing, so a refusal costs
 *   no dispatch, no handler and no auth rule.
 * - **Socket.IO** — `allowRequest`, the engine's own admission policy. This is
 *   not a nicety: `/socket.io/*` never reaches `hooks.onRequest` on either
 *   runtime. On Bun the fetch handler answers it before the contract handler
 *   exists; on Node `socket.attach` gives the upgrade to Socket.IO directly. A
 *   fence installed only in `hooks` leaves every socket lane open, which is the
 *   half a live application actually pushes data over.
 *
 * Two things it deliberately does not do:
 *
 * - **It does not gate operations.** "Only from this machine" is a property of
 *   an operation, and operations are known after routing, not before it. Express
 *   it as an auth rule over `ctx.ipAddress` — {@link isLoopbackAddress} is here
 *   for exactly that — so it composes with every other rule and commits in the
 *   same transaction instead of becoming a second, invisible authorization
 *   registry.
 * - **It does not re-check an open connection.** Both lanes check at admission.
 *   A WebSocket that passed stays open on its own terms.
 *
 * One more asymmetry worth knowing: with `cors` configured, an `OPTIONS`
 * preflight is answered before `onRequest`, so the fence does not see it. That
 * preflight carries no operation and no body, and the attack this fence is for
 * never sends one — but a reader should know the fence's HTTP lane starts at the
 * request, not at its preflight.
 *
 * → ADR 0151.
 */
import type { StitchLogger } from '../../internal/logger';
import type { SocketIORequestPolicy } from '../socket-io-config';
import type { LifecycleHooks } from '../types';
import {
  type Authority,
  comparablePort,
  evaluateFencePredicate,
  hasNoBrowserSessionHeaders,
  isNonBrowserBearerRequest,
  isSocketUpgradeRequest,
  parseAuthorities,
  parseCapabilityWrites,
  parseStrictOriginPolicy,
  readAuthority,
  requiresStrictOrigin,
} from './trust-fence-config';

/** Which admission point refused. */
export type TrustLane = 'http' | 'socket';

export type TrustRefusalReason =
  /** No `Host` header at all — nothing to compare, so nothing to trust. */
  | 'missing-host'
  /** A `Host` that is not in the list, or is not a readable authority. */
  | 'untrusted-host'
  /** An `Origin` that disagrees with the `Host` it was sent to. */
  | 'origin-mismatch'
  /** Missing or opaque (`'null'`) `Origin` on a write or socket upgrade when `strictWriteOrigin` is enabled. */
  | 'missing-origin'
  /** The browser said this request came from another site. */
  | 'cross-site';

export interface TrustRefusal {
  readonly reason: TrustRefusalReason;
  readonly lane: TrustLane;
  /** Exactly what arrived, for the log — `null` when the header was absent. */
  readonly host: string | null;
  readonly origin: string | null;
  readonly site: string | null;
}

/** HTTP methods that may be declared on a capability-bearing write rule. */
export type CapabilityWriteMethod = 'PUT' | 'POST' | 'PATCH' | 'DELETE' | 'OPTIONS';

/** One cross-site capability-bearing HTTP write rule for {@link TrustFenceConfig.capabilityWrites}. */
export interface CapabilityWriteRule {
  /** Exact uppercase HTTP methods admitted when `match(request)` returns strictly `true`. */
  readonly methods: readonly [CapabilityWriteMethod, ...CapabilityWriteMethod[]];
  /** Synchronous predicate returning strictly `true` for capability-URL routes; fails closed on error or non-boolean. */
  readonly match: (request: Request) => boolean;
}

export interface TrustFenceConfig {
  /**
   * The authorities this server answers on: `host` or `host:port`.
   *
   * An entry without a port trusts that host on **any** port; with a port, only
   * that one. Compared after WHATWG normalisation on both sides, so
   * `LOCALHOST`, `localhost` and an IDN and its punycode are one entry — and
   * comparison is exact, never a prefix or a pattern. A port alone is not an
   * authority: matching by port is what leaves a server open to every host that
   * resolves to it, which is the arrangement this exists to replace.
   *
   * There is no implicit loopback entry. Trusting `localhost` because it looks
   * harmless would be the fence widening itself for a case nobody wrote down;
   * list it when you want it.
   */
  readonly trustedHosts: readonly string[];
  /**
   * Origins allowed to address this server from a different authority.
   *
   * Same entry format as {@link trustedHosts} — `host` or `host:port`, compared
   * against the `Origin`'s authority. Absent, only an `Origin` that matches the
   * `Host` is accepted, which is the safe default and also refuses the most
   * ordinary arrangement there is: a UI dev server on one port talking to an API
   * on the next. That is the case this exists for.
   *
   * Worth knowing what the `Origin` check is and is not for, because the
   * question comes up the moment it refuses something. It is **not** what stops
   * DNS rebinding: that attack is same-origin by construction — the page believes
   * it *is* the target authority — so it sends a matching `Origin` or none at
   * all, and {@link trustedHosts} is what refuses it. What the `Origin` check
   * stops is a plain cross-origin request from a page that never needs to read
   * the reply: CORS governs whether a response can be *read*, never whether the
   * request is *sent*, so a state-changing endpoint is reachable without it.
   * That is why the answer here is a declared list rather than dropping the
   * check.
   */
  readonly trustedOrigins?: readonly string[];
  /**
   * Optional predicate marking safe public read routes that may be requested
   * cross-site on the HTTP lane without triggering `cross-site` or
   * `origin-mismatch` refusals.
   *
   * Applied strictly **after** `trustedHosts` (`missing-host` /
   * `untrusted-host` are never bypassed), **only** on `lane === 'http'`,
   * **only** for exact `'GET'` or `'HEAD'` requests with no `Upgrade` header,
   * and **only** when the request would otherwise be refused for `cross-site`
   * or `origin-mismatch`. The Socket.IO lane (`allowRequest` / `'socket'`),
   * WebSocket upgrades, `OPTIONS`, and every state-changing method never call
   * or honour this predicate.
   *
   * Must be synchronous and return strictly `true` to admit; any thrown error,
   * non-boolean value, or thenable fails closed to the normal 403 refusal and
   * logs an error via `logger.error` (or `console.error`). Note that this only
   * admits safe reads past the trust fence — it does not add CORS headers or
   * exempt `OPTIONS` preflights.
   */
  readonly publicReads?: (request: Request) => boolean;
  /**
   * Optional list of HTTP write/preflight rules for routes whose URL itself carries
   * a short-lived capability grant (for example a signed upload URL requested from a
   * cross-site WebView with `Origin: null` or a foreign origin).
   *
   * Enforces the same fail-closed boundaries as {@link publicReads}: checked strictly
   * **after** `trustedHosts` (`missing-host` and `untrusted-host` are never bypassed),
   * **only** on `lane === 'http'`, **only** when no `Upgrade` header is present, and
   * **only** for the exact uppercase HTTP methods listed in each rule's `methods`.
   * The Socket.IO lane (`allowRequest` / `'socket'`), WebSocket upgrades, and undeclared
   * methods never call or honour these rules. Each `match` predicate must be synchronous
   * and return strictly `true`; any throw, non-boolean, or thenable logs via
   * `logger.error` (or `console.error`) and fails closed immediately to 403.
   *
   * Note that this does **not** emit CORS headers (`Access-Control-Allow-*`), and when
   * global `cors` is configured on `createHandler` / `createServer`, `OPTIONS` preflights
   * are answered before `hooks.onRequest`; declaring `'OPTIONS'` applies when using
   * route-scoped CORS without global `cors` or calling `fence.check` before the handler.
   */
  readonly capabilityWrites?: readonly [CapabilityWriteRule, ...CapabilityWriteRule[]];
  /**
   * Require a trusted `Origin` header on state-changing HTTP requests (any method
   * other than `GET`/`HEAD`), WebSocket upgrades, and the Socket.IO lane.
   *
   * Missing `Origin` and `Origin: null` are refused with `'missing-origin'`
   * unless admitted by {@link capabilityWrites} or {@link allowNonBrowserBearer}.
   */
  readonly strictWriteOrigin?: boolean;
  /**
   * When {@link strictWriteOrigin} is enabled, admit non-browser clients carrying
   * `Authorization: Bearer <token>` (case-insensitive per RFC 9110 §11.1) strictly
   * when `Origin`, `Sec-Fetch-Site`, and `Cookie` headers are all absent.
   *
   * Pass `true` to allow on every route/lane, or a synchronous predicate
   * `(request: Request, lane: TrustLane) => boolean` to scope bearer admission
   * (for example excluding interactive `/api/auth/*` routes or cookie-only `/ws`).
   * Any throw, non-boolean, or thenable logs via `logger.error` (or `console.error`)
   * and fails closed to 403.
   *
   * Preserves `trustedHosts` first and never inspects peer IP addresses (ADR 0151).
   * Presence of `Origin`, `Sec-Fetch-Site`, or `Cookie` always enforces full browser CSRF checks.
   */
  readonly allowNonBrowserBearer?:
    | boolean
    | ((request: Request, lane: TrustLane) => boolean);
  /**
   * When {@link strictWriteOrigin} is enabled, optional synchronous predicate
   * `(request: Request, lane: TrustLane) => boolean` admitting non-browser
   * WebSocket upgrades or Socket.IO connections that authenticate without a
   * browser `Origin` (for example HMAC-authenticated peer relays).
   *
   * Enforces fail-closed boundaries: checked strictly **after** `trustedHosts`,
   * **only** on WebSocket upgrades (`Upgrade` header present) or `lane === 'socket'`,
   * and **only** when `Origin`, `Sec-Fetch-Site`, and `Cookie` are all strictly absent.
   * Any throw, non-boolean, or thenable logs via `logger.error` (or `console.error`)
   * and fails closed to 403.
   */
  readonly allowNonBrowserSockets?: (request: Request, lane: TrustLane) => boolean;
  /** Called on every refusal, before the 403 is written. */
  readonly onRefused?: (refusal: TrustRefusal) => void;
  /** Refusals are logged at `warn` when a logger is supplied. */
  readonly logger?: StitchLogger;
}

export interface TrustFence {
  /**
   * Compose into the server's hooks — `composeLifecycleHooks(fence.hooks, …)`.
   *
   * Order matters and the fence has to be first: `composeLifecycleHooks` stops
   * at the first hook that answers, so a fence placed after a hook that returns
   * a `Response` never runs for those requests.
   */
  readonly hooks: Pick<LifecycleHooks, 'onRequest'>;
  /** Pass as `socket.allowRequest` — the Socket.IO lane's only admission point. */
  readonly allowRequest: SocketIORequestPolicy;
  /** The decision itself: the refusal, or `undefined` when the request is trusted. */
  check(request: Request, lane: TrustLane): TrustRefusal | undefined;
}

/**
 * Whether an address is this machine talking to itself.
 *
 * For the auth rule that a privileged operation belongs to — `scope`-gated over
 * `ctx.ipAddress` — not for the fence, which compares authorities. An empty
 * string is what `extractIp` returns when the runtime could not tell it, and
 * "not known" is answered `false` here: an unknown peer is not a local one.
 *
 * Behind a reverse proxy on the same host the socket peer of **every** request is
 * loopback. Without `trustProxy` resolving the visitor from `x-forwarded-for`,
 * a rule built on this admits the whole internet through that proxy.
 */
export function isLoopbackAddress(address: string): boolean {
  if (address === '') return false;
  const bare = address.replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
  if (bare === '::1') return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  return octets?.[1] === '127';
}

export function createTrustFence(config: TrustFenceConfig): TrustFence {
  if (config.trustedHosts.length === 0) {
    throw new Error(
      '[stitchkit] trust fence: `trustedHosts` cannot be empty — a fence that trusts nothing refuses every request, which is never what a running server wants. List the authorities this server answers on.',
    );
  }
  const trusted = parseAuthorities(config.trustedHosts, 'trustedHosts');
  const trustedOrigins = parseAuthorities(config.trustedOrigins ?? [], 'trustedOrigins');
  if (config.publicReads !== undefined && typeof config.publicReads !== 'function') {
    throw new TypeError(
      '[stitchkit] trust fence: `publicReads` must be a function `(request: Request) => boolean`.',
    );
  }
  const publicReads = config.publicReads;
  const capabilityWrites = parseCapabilityWrites(config.capabilityWrites);
  const { strictWriteOrigin, allowNonBrowserBearer, allowNonBrowserSockets } =
    parseStrictOriginPolicy(config);

  function isCrossSiteAdmitted(request: Request, lane: TrustLane): boolean {
    if (lane !== 'http' || request.headers.get('upgrade') !== null) return false;
    if (
      publicReads !== undefined &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      evaluateFencePredicate('publicReads', publicReads, request, config.logger) ===
        'allow'
    ) {
      return true;
    }
    if (capabilityWrites === undefined) return false;
    for (const rule of capabilityWrites) {
      if (!rule.methods.has(request.method)) continue;
      const verdict = evaluateFencePredicate(
        `capabilityWrites[${rule.index}].match`,
        rule.match,
        request,
        config.logger,
      );
      if (verdict === 'allow') return true;
      if (verdict === 'error') return false;
    }
    return false;
  }

  function refuse(refusal: TrustRefusal): TrustRefusal {
    config.onRefused?.(refusal);
    config.logger?.warn?.('[stitchkit] trust fence refused a request', {
      reason: refusal.reason,
      lane: refusal.lane,
      host: refusal.host,
      origin: refusal.origin,
    });
    return refusal;
  }

  function check(request: Request, lane: TrustLane): TrustRefusal | undefined {
    // The **header**, deliberately, not `new URL(request.url).host`. The Node
    // Socket.IO lane synthesises its `Request` from raw headers and falls back
    // to `localhost` when `Host` is absent — reading the URL there would turn a
    // missing header into the most trusted authority there is. The headers
    // travel verbatim; the URL does not.
    const host = request.headers.get('host');
    const origin = request.headers.get('origin');
    const site = request.headers.get('sec-fetch-site');

    if (host === null) {
      return refuse({ reason: 'missing-host', lane, host, origin, site });
    }
    const requested = readAuthority(host);
    if (!requested) {
      return refuse({ reason: 'untrusted-host', lane, host, origin, site });
    }
    const matched = trusted.some(
      (entry) =>
        entry.hostname === requested.hostname &&
        (entry.port === null || entry.port === requested.port),
    );
    if (!matched) {
      return refuse({ reason: 'untrusted-host', lane, host, origin, site });
    }
    if (site === 'cross-site') {
      if (isCrossSiteAdmitted(request, lane)) return undefined;
      return refuse({ reason: 'cross-site', lane, host, origin, site });
    }
    // `Origin: null` is a sandboxed or opaque origin. Without `strictWriteOrigin`
    // it states no authority to compare; with `strictWriteOrigin`, writes and
    // socket upgrades require a trusted `Origin` unless explicitly admitted.
    if (origin === null || origin === 'null') {
      if (strictWriteOrigin && requiresStrictOrigin(request, lane)) {
        if (allowNonBrowserBearer !== false && isNonBrowserBearerRequest(request)) {
          if (
            allowNonBrowserBearer === true ||
            evaluateFencePredicate(
              'allowNonBrowserBearer',
              allowNonBrowserBearer,
              request,
              config.logger,
              lane,
            ) === 'allow'
          ) {
            return undefined;
          }
        }
        if (
          allowNonBrowserSockets !== undefined &&
          isSocketUpgradeRequest(request, lane) &&
          hasNoBrowserSessionHeaders(request) &&
          evaluateFencePredicate(
            'allowNonBrowserSockets',
            allowNonBrowserSockets,
            request,
            config.logger,
            lane,
          ) === 'allow'
        ) {
          return undefined;
        }
        if (isCrossSiteAdmitted(request, lane)) return undefined;
        return refuse({ reason: 'missing-origin', lane, host, origin, site });
      }
      return undefined;
    }
    let originAuthority: Authority | undefined;
    try {
      const parsed = new URL(origin);
      originAuthority = { hostname: parsed.hostname, port: parsed.port || null };
    } catch {
      originAuthority = undefined;
    }
    const sameAuthority =
      originAuthority !== undefined &&
      originAuthority.hostname === requested.hostname &&
      comparablePort(originAuthority.port) === comparablePort(requested.port);
    const declared =
      originAuthority !== undefined &&
      trustedOrigins.some(
        (entry) =>
          entry.hostname === originAuthority.hostname &&
          (entry.port === null || entry.port === originAuthority.port),
      );
    const agrees = sameAuthority || declared;
    if (!agrees) {
      if (isCrossSiteAdmitted(request, lane)) return undefined;
      return refuse({ reason: 'origin-mismatch', lane, host, origin, site });
    }
    return undefined;
  }

  return {
    hooks: {
      onRequest: (request) =>
        check(request, 'http') === undefined
          ? undefined
          : // One response for every reason. A refusal that says *why* is a probe
            // oracle: it lets a caller learn the trusted list one guess at a time.
            // The reason goes to `onRefused` and the log, where the operator is.
            new Response(null, { status: 403 }),
    },
    allowRequest: (request) => check(request, 'socket') === undefined,
    check,
  };
}
