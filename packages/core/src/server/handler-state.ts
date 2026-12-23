/**
 * Per-handler state — everything `createHandler` resolves once from its
 * `HandlerConfig` and every request then reads: the logging sinks, the trace-id
 * resolver, the compiled route table. An explicit object, so each request
 * phase names what it depends on instead of closing over one long function.
 */

import type { RuntimeContext } from '../contract/runtime-context';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { type ClientIpOptions, resolveTraceId } from '../internal/request';
import { isRecord } from '../internal/typed';
import type { RequestContext } from '../observability/context';
import { type LoggingConfig, resolveLoggingConfig } from './logging';
import { assertCorsConfig, type RequestCors } from './middleware/cors';
import { compileRouteTable } from './route-table';
import type { RouteMap } from './router';
import type { HandlerConfig, LifecycleHooks, MethodDef, StitchLogger } from './types';

const trustProxyHandlers = new WeakSet<object>();

/** Remember handlers configured with `trustProxy` so non-proxy transports can refuse them. */
export function markTrustProxyHandler(handler: object): void {
  trustProxyHandlers.add(handler);
}

/** Whether `handler` was constructed with `trustProxy`. */
export function isTrustProxyHandler(handler: object): boolean {
  return trustProxyHandlers.has(handler);
}

function assertRandomValuesAvailable(): void {
  const cryptoGlobal: unknown = Reflect.get(globalThis, 'crypto');
  if (!isRecord(cryptoGlobal) || typeof cryptoGlobal.getRandomValues !== 'function') {
    throw new Error(
      '[stitchkit] createHandler requires crypto.getRandomValues (on React Native, install a Web Crypto getRandomValues polyfill before creating the handler)',
    );
  }
}

function assertRuntimeCapabilities(routeMap: RouteMap): void {
  assertRandomValuesAvailable();
  if (typeof Reflect.get(globalThis, 'ReadableStream') === 'function') return;
  const unsupported: string[] = [];
  for (const entries of routeMap.values()) {
    for (const { method } of entries) {
      if (method.stream !== undefined) {
        unsupported.push(`${method.serviceName}.${method.key} (stream)`);
      } else if (method.multipart !== undefined) {
        unsupported.push(`${method.serviceName}.${method.key} (multipart)`);
      }
    }
  }
  if (unsupported.length > 0) {
    throw new Error(
      `[stitchkit] createHandler: this runtime does not provide ReadableStream, which is required by: ${unsupported.join(', ')}`,
    );
  }
}

export interface HandlerState<TServer> {
  config: HandlerConfig<TServer>;
  cors: HandlerConfig<TServer>['cors'];
  hooks: HandlerConfig<TServer>['hooks'];
  observability: HandlerConfig<TServer>['observability'];
  /** `null` when logging is off. */
  logConfig: LoggingConfig | null;
  customLogger: StitchLogger | null;
  useDefaultLog: boolean;
  /** `logging.enrich` keys already reported as discarded — once per handler. */
  warnedEnrichKeys: Set<string>;
  /** Report a framework-level problem through the configured sink. */
  warn: (line: string) => void;
  /** The request's trace id, with the custom resolver contained. */
  resolveId: (req: Request, fallback?: string) => string;
  routeMap: RouteMap;
}

/** Matched group policy, global policy, then the framework envelope. */
export type RespondError = (
  err: unknown,
  errCtx?: RuntimeContext,
  endpoint?: MethodDef,
  group?: LifecycleHooks,
) => Promise<Response>;

/**
 * Close the request's timing window: one completion line, one observability row.
 * Given the `Response` a handler built, the line also reads whether that code marked
 * it a protocol outcome (`markProtocolOutcome`); given a bare status, it is not one.
 */
export type CompleteRequest = (
  answer: number | Response,
  errorCode?: string,
  outcome?: 'cancelled',
) => void;

/**
 * Start the observability row's read of the request body (`includePayload`), at most once.
 * Called when the request is admitted and before its handler reads the body: a raw route after
 * `onRequest`, an endpoint after both `authorize` hooks. `textPlain` is set when the endpoint
 * takes its JSON under `text/plain` (`safelistedBody`).
 */
export type CapturePayload = (body: { textPlain: boolean }) => void;

/** What one request carries through every phase after its trace id is known. */
export interface RequestState<TServer> {
  req: Request;
  url: URL;
  traceId: string;
  server: TServer | undefined;
  clientIp: ClientIpOptions;
  ipAddress: string | undefined;
  complete: CompleteRequest;
  capturePayload: CapturePayload;
  respondError: RespondError;
  /** This request's CORS answer; absent when the handler has no CORS config. */
  cors: RequestCors | undefined;
  /** Explicit per-request observability record, independent of ambient AsyncLocalStorage. */
  context: RequestContext | undefined;
}

export function createHandlerState<TServer>(
  config: HandlerConfig<TServer>,
): HandlerState<TServer> {
  const { cors, hooks, logging = false, observability } = config;
  if (cors) assertCorsConfig(cors);
  assertPositiveSafeInteger(
    'HandlerConfig.maxJsonBodyBytes',
    config.maxJsonBodyBytes,
    Error,
  );

  // `true` is shorthand for `{}`: any object turns logging on, and `logger`
  // decides which sink writes it. Throws on a pre-0.28 bare `StitchLogger`.
  const logConfig = resolveLoggingConfig(logging);
  const customLogger: StitchLogger | null = logConfig?.logger ?? null;
  const useDefaultLog = logConfig !== null && !logConfig.logger;

  /**
   * Report a framework-level problem through the configured sink. Guarded: a
   * broken logger must never surface as the outcome of the request it observes.
   */
  const warn = (line: string): void => {
    try {
      if (customLogger) customLogger.warn(line);
      else console.warn(line);
    } catch {
      // A logger must never break the request it observes.
    }
  };

  const routeMap = compileRouteTable(config, warn);
  assertRuntimeCapabilities(routeMap);

  return {
    config,
    cors,
    hooks,
    observability,
    logConfig,
    customLogger,
    useDefaultLog,
    warnedEnrichKeys: new Set<string>(),
    warn,
    resolveId: createTraceIdResolver(config.traceId, warn),
    routeMap,
  };
}

/**
 * The request's trace id. A custom resolver is consumer code called before
 * any error handling exists, so it is contained here: `undefined` and a throw
 * both fall back to the framework resolver rather than costing the response.
 * The throw is reported once per handler — silence would lose every
 * correlation id without a word, and one line per request would be noise.
 */
function createTraceIdResolver(
  customTraceId: HandlerConfig['traceId'],
  warn: (line: string) => void,
): (req: Request, fallback?: string) => string {
  let traceResolverBroken = false;
  return (req, fallback) => {
    if (!customTraceId) return fallback ?? resolveTraceId(req);
    try {
      return customTraceId(req) ?? fallback ?? resolveTraceId(req);
    } catch (err) {
      if (!traceResolverBroken) {
        traceResolverBroken = true;
        warn(
          '[stitchkit] `traceId` resolver threw — falling back to the framework resolver. ' +
            'Ids will not match your observability context until it is fixed: ' +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return fallback ?? resolveTraceId(req);
    }
  };
}
