/**
 * Request-logging configuration: resolving the `logging` option into one shape,
 * and assembling the extra fields a completion line carries beyond the
 * framework's own. Kept out of `logger.ts` — that file is the formatter, this
 * one is the policy.
 */

import type { StitchLogger } from '../internal/logger';
import { isRecord } from '../internal/typed';
import { getRequestContext, type RequestContext } from '../observability/context';
import type { LogFormat } from './logger';

/** How a request finished — what `LoggingConfig.enrich` gets to react to. */
export interface LogOutcome {
  status: number;
  durationMs: number;
  errorCode?: string;
}

/**
 * Request-logging configuration. `logging: true` is shorthand for `logging: {}`
 * — **any** object turns request logging on; `logger` replaces the built-in
 * sink, and `skip` / `enrich` apply to whichever sink is active.
 */
export interface LoggingConfig {
  /** Use only the matched route's declared pattern (contract or raw route), or 'unmatched' before routing and when nothing matched. */
  path?: 'pathname' | 'template';
  /** Include the resolved client IP in request logs. Default true. */
  includeIp?: boolean;
  /** Send lines here instead of to the built-in formatter. */
  logger?: StitchLogger;
  /**
   * What the **built-in** formatter writes.
   *
   * - `'pretty'` — two coloured lines per request (`→` on arrival, `←` on
   *   completion), sized for a terminal. Carries no extra fields: a line to
   *   read is not a record to query.
   * - `'json'` — one structured line per completed request, carrying the
   *   request-context identity and whatever `enrich` returned.
   *
   * Unset, it follows `NODE_ENV`: `'json'` under `production`, `'pretty'`
   * otherwise — read **per request**, never at import or at build time, so the
   * environment that matters is the one the app runs in. Set it and the
   * environment stops being consulted at all.
   *
   * A project that validates its environment through one door (a Zod schema,
   * `stitchkit/env`) should set this from *its* value: the raw `process.env`
   * this default reads is a second source of truth, and when the two disagree
   * the symptom is production quietly writing `'pretty'`.
   *
   * Irrelevant when `logger` is set: a sink always receives the structured
   * object, in every environment.
   */
  format?: LogFormat;
  /**
   * Silence a request. Consulted *after* the built-in noise filter (framework
   * assets, `favicon`, successful preflights). For OPTIONS it runs at completion
   * on 4xx and 5xx only. It can only quieten more, never restore
   * a line the framework drops — `/_bun/` assets are served by the runtime
   * before `fetch` sees them, so un-skipping would be a promise the router
   * cannot keep. A throw is swallowed and treated as "do not skip".
   *
   * The case this exists for: a monitoring probe on a path that 404s every
   * cycle, and Socket.IO's polling transport, which logs a line per poll.
   */
  skip?: (req: Request, url: URL) => boolean;
  /**
   * Extra fields for the completion line. Runs once per request, at close —
   * not on the development `→` breadcrumb — and its keys are merged **under**
   * the framework's own, which always win: `traceId`, `method`, `path`,
   * `status`, `durationMs`, `errorCode` and `ip` in both sinks, plus `ts`,
   * `level` and `msg` on the built-in production line.
   *
   * One outcome-aware exception: on a `4xx`/`5xx` where the framework derived
   * no code (for example, a raw route returned an error `Response`), enrichment
   * may supply `errorCode`. It still cannot forge one on a `2xx`/`3xx` or
   * replace a framework-derived code. A discarded owned key warns once per
   * handler instead of failing silently.
   *
   * Four things to know:
   * - It reaches the structured output only: the production JSON line and a
   *   custom logger's `data`. The development `←` line stays as it is — it is a
   *   human-readable line, not a record — so **enriched fields are invisible in
   *   development**, which is exactly where they get written.
   * - Values must survive `JSON.stringify` on the built-in line. One that does
   *   not (a cycle, a `BigInt`) costs the extra fields for that line; the
   *   framework's own are re-emitted alone rather than losing the record.
   * - It is synchronous and the request body is **already consumed** by the
   *   time it runs. Body-derived records belong in request observability with
   *   `includePayload: true`, which clones an admitted JSON body before handler parsing.
   * - Its values reach the sink as given. A header echoed straight into a
   *   text-based logger can inject line breaks — sanitise anything
   *   caller-controlled, as the framework does for the request path.
   *
   * A throw is swallowed; the line is still written without the extra fields.
   */
  enrich?: (
    req: Request,
    url: URL,
    outcome: LogOutcome,
  ) => Record<string, unknown> | undefined;
}

const LOGGER_METHODS = ['info', 'warn', 'error', 'debug'];

/**
 * A `StitchLogger` handed straight to `logging`, the pre-0.28 shape. Every
 * field of `LoggingConfig` is optional, so such an object is structurally a
 * valid config — TypeScript rejects the common case through weak-type
 * detection, but a logger typed `any`, or one carrying an index signature (a
 * wrapped `pino`), slips through and silently means "a config with no logger".
 * The app would boot having stopped logging. Refuse it loudly instead.
 */
function isBareLogger(value: Record<string, unknown>): boolean {
  if (
    value.logger !== undefined ||
    value.skip !== undefined ||
    value.enrich !== undefined
  ) {
    return false;
  }
  return LOGGER_METHODS.every((method) => typeof value[method] === 'function');
}

/**
 * Normalise `logging` into either a config or `null` (off). `true` is shorthand
 * for `{}`: any object turns logging on, and `logger` decides which sink writes.
 */
export function resolveLoggingConfig(
  logging: boolean | LoggingConfig,
): LoggingConfig | null {
  if (logging === false) return null;
  if (logging === true) return {};
  if (isRecord(logging) && isBareLogger(logging)) {
    throw new Error(
      '[stitchkit] `logging` no longer takes a StitchLogger directly — nest it: ' +
        '`logging: { logger: myLogger }`.',
    );
  }
  if (
    logging.path !== undefined &&
    logging.path !== 'pathname' &&
    logging.path !== 'template'
  ) {
    throw new TypeError('logging.path must be pathname or template');
  }
  if (logging.includeIp !== undefined && typeof logging.includeIp !== 'boolean') {
    throw new TypeError('logging.includeIp must be a boolean');
  }
  return logging;
}

/** Consult the consumer's noise filter. A throw means "do not skip". */
export function shouldSkipLog(config: LoggingConfig, req: Request, url: URL): boolean {
  if (!config.skip) return false;
  try {
    return config.skip(req, url);
  } catch {
    // A filter must never break the request it observes.
    return false;
  }
}

/**
 * The fields a completion line carries beyond the framework's own — the active
 * request context first (free identity: who, which operation, which tenant),
 * then whatever `enrich` returns, which may override it. Both are merged
 * *under* the framework fields by the caller, so neither can corrupt the record.
 *
 * Returns an empty object when no context is active and no `enrich` is set —
 * the cost of observability that was never wired is one `AsyncLocalStorage`
 * lookup.
 */
export function collectExtraLogFields(
  config: LoggingConfig,
  req: Request,
  url: URL,
  outcome: LogOutcome,
  requestContext?: RequestContext,
): { fields: Record<string, unknown>; enrichKeys: string[] } {
  const fields: Record<string, unknown> = {};
  const enrichKeys: string[] = [];

  const ctx = requestContext ?? getRequestContext();
  if (ctx) {
    if (ctx.userId) fields.userId = ctx.userId;
    if (ctx.serviceName) fields.serviceName = ctx.serviceName;
    if (ctx.action) fields.action = ctx.action;
    // Nested, not spread: `dimensions` is an app-defined bag the core attaches
    // no meaning to, and spreading it would let a tenant key named `path`
    // collide with a framework field. `RequestEvent` nests it for the same
    // reason. → ADR 0029.
    if (ctx.dimensions) fields.dimensions = ctx.dimensions;
  }

  if (config.enrich) {
    try {
      const extra = config.enrich(req, url, outcome);
      if (extra) {
        enrichKeys.push(...Object.keys(extra));
        Object.assign(fields, extra);
      }
    } catch {
      // An enricher must never break the request it observes.
    }
  }

  return { fields, enrichKeys };
}
