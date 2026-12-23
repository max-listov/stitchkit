/**
 * Framework-owned observability projections. HTTP completion is captured once
 * by `createHandler`; tool completion comes from the canonical tool hooks.
 * Both are normalised into `RequestEvent` without nested fetch wrappers.
 */

import { canonicalErrorCodeFor, canonicalErrorFor } from '../contract/error-mapping';
import { recordedErrorMessage } from '../contract/normalize';
import type { RuntimeContext } from '../contract/runtime-context';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { isRecord } from '../internal/typed';
import type { MethodDef } from '../server/types';
import type { ToolCallHooks } from '../tools/execute-hooks';
import type { ToolResult } from '../tools/execute-result';
import {
  assertDrainBound,
  type BoundedSinkManager,
  createBoundedSinkManager,
  type ObservabilityDrainBound,
  withinBound,
} from './bounded-sink';
import {
  type DimensionCollision,
  getRequestContext,
  type RequestContext,
  setRequestDimensions,
} from './context';
import type { RequestEvent } from './event';
import { measureSize, type SanitizeOptions, sanitizePayload } from './sanitize';
import {
  aggregateObservabilityStatus,
  type ObservabilityDrainReport,
  ObservabilityDrainReportSchema,
  type ObservabilitySinkStatus,
  type ObservabilityStatus,
  ObservabilityStatusSchema,
} from './status';
import { childSpan, createTraceContext } from './trace';

/** One isolated RequestEvent sink and its sanitisation policy. */
export interface RequestEventSinkConfig {
  /**
   * The sink — persists one audit event. It runs fire-and-forget; failures are
   * reported through `onSinkError` without breaking the observed work.
   */
  write: (event: RequestEvent) => void | Promise<void>;
  /** Keep only events for which this returns `true`. Default: keep every event. */
  filter?: (event: RequestEvent) => boolean;
  /** Payload sanitisation tuning — passed through to `sanitizePayload`. */
  sanitize?: SanitizeOptions;
  /** Maximum writes concurrently awaiting settlement. Default: 1000. */
  maxPending?: number;
  /** Observe failed filtering, projection or persistence. */
  onSinkError?: (failure: SinkError) => void | Promise<void>;
  /** Observe events rejected by bounded or closed admission. */
  onDrop?: (drop: SinkDrop) => void | Promise<void>;
}

export type SinkDropReason = 'capacity' | 'closed';

export interface SinkError {
  error: unknown;
  event?: RequestEvent;
}

export interface SinkDrop {
  reason: SinkDropReason;
  event: RequestEvent;
  pending: number;
}

export interface RequestObservabilityConfig extends RequestEventSinkConfig {
  /**
   * Clone and record JSON request bodies (default false) — once admitted: after `onRequest` for a
   * raw route, after both `authorize` hooks for an endpoint. A refused or non-JSON body is not read.
   */
  includePayload?: boolean;
  /**
   * The most bytes of a request body the audit row reads, a positive safe integer. A larger body
   * is cancelled at the limit and the row carries `payloadTruncated: true`. Default: the
   * handler's `maxJsonBodyBytes`, or 1 MiB when that is unset.
   */
  payloadMaxBytes?: number;
  /** Emit client-closed HTTP requests as `outcome: 'cancelled'`. Default false. */
  includeCancelled?: boolean;
}

export interface ObservabilityConfig {
  request?: RequestObservabilityConfig;
  tools?: RequestEventSinkConfig;
}

/** The one HTTP completion snapshot produced by the handler. */
export interface HttpRequestCompletion {
  context: RequestContext;
  /**
   * The transport's status, when there is a transport. Absent for a unit of
   * work that never had one — `ok` and `errorCode` carry its outcome instead.
   */
  statusCode?: number;
  durationMs: number;
  payload?: Promise<unknown>;
  /** Settles `true` when the body was larger than the audit limit and `payload` is empty for that reason. */
  payloadTruncated?: Promise<boolean>;
  /** Framework-owned neutral cancellation; currently paired with HTTP 499. */
  outcome?: 'cancelled';
}

/** Server-facing request projection returned by `createObservability`. */
export interface HttpRequestObserver {
  includePayload: boolean;
  /** The configured audit body limit; `undefined` follows the handler's `maxJsonBodyBytes`. */
  payloadMaxBytes?: number | undefined;
  complete(completion: HttpRequestCompletion): void;
}

/** What `createObservability` returns — one wiring point per enabled surface. */
export interface Observability {
  request?: HttpRequestObserver;
  toolCall: ToolCallHooks;
  /**
   * Wait for events admitted before this call; `true` when they settled inside
   * the bound.
   *
   * The outcome is RETURNED rather than left to `getStatus()`, which cannot
   * answer it: flush waits on the generation admitted before this call, while
   * the status counts everything alive right now — so a nonzero `pending` after
   * a complete flush and after an expired one look identical.
   */
  flush(bound?: ObservabilityDrainBound): Promise<boolean>;
  /** Read an immutable snapshot of each enabled sink and their aggregate. */
  getStatus(): ObservabilityStatus;
  /**
   * Stop admission and drain every previously accepted event. Idempotent.
   *
   * With a bound, returns a report rather than waiting past it; `drained` says
   * which happened. The drain itself is started once and shared, so a second
   * call with a shorter bound observes the same drain under its own limit.
   */
  close(bound?: ObservabilityDrainBound): Promise<ObservabilityDrainReport>;
}

export type { ObservabilityDrainBound };

export type ProjectedDimensions = Readonly<Record<string, string | undefined>>;

/** Typed, explicit attribution rules composed into an application's hooks. */
export interface DimensionsProjectorConfig<TContext extends RuntimeContext, TResult> {
  request?: (ctx: TContext, endpoint: MethodDef) => ProjectedDimensions;
  result?: (ctx: TContext, result: TResult, endpoint: MethodDef) => ProjectedDimensions;
  error?: (ctx: TContext, error: unknown, endpoint?: MethodDef) => ProjectedDimensions;
  /** Default `overwrite`: later phases own a repeated dimension. */
  collision?: DimensionCollision;
}

export interface DimensionsProjector<TContext extends RuntimeContext, TResult> {
  request(ctx: TContext, endpoint: MethodDef): void;
  result(ctx: TContext, result: TResult, endpoint: MethodDef): TResult;
  error(ctx: TContext, error: unknown, endpoint?: MethodDef): void;
}

function writeProjectedDimensions(
  dimensions: ProjectedDimensions | undefined,
  collision: DimensionCollision,
): void {
  if (!dimensions) return;
  const materialized: Record<string, string> = {};
  for (const [key, value] of Object.entries(dimensions)) {
    if (value !== undefined) materialized[key] = value;
  }
  if (Object.keys(materialized).length > 0) {
    setRequestDimensions(materialized, { collision });
  }
}

/**
 * Build one typed dimensions projector without assigning semantics to
 * `endpoint.meta`. Applications call these methods from their existing
 * lifecycle hooks; every phase writes through the canonical request context.
 */
export function createDimensionsProjector<
  TContext extends RuntimeContext = RuntimeContext,
  TResult = unknown,
>(
  config: DimensionsProjectorConfig<TContext, TResult>,
): DimensionsProjector<TContext, TResult> {
  const collision = config.collision ?? 'overwrite';
  return Object.freeze({
    request(ctx: TContext, endpoint: MethodDef): void {
      writeProjectedDimensions(config.request?.(ctx, endpoint), collision);
    },
    result(ctx: TContext, result: TResult, endpoint: MethodDef): TResult {
      writeProjectedDimensions(config.result?.(ctx, result, endpoint), collision);
      return result;
    },
    error(ctx: TContext, error: unknown, endpoint?: MethodDef): void {
      writeProjectedDimensions(config.error?.(ctx, error, endpoint), collision);
    },
  });
}

/** Pull the raw human-readable message out of a failed `ToolResult`, bypassing wire redaction. */
function toolErrorMessage(
  result: Extract<ToolResult, { ok: false }>,
): string | undefined {
  const canonical = canonicalErrorFor(result);
  if (canonical !== undefined) return canonical.message;
  const { details, hint } = result;
  if (isRecord(details) && typeof details.message === 'string') {
    return details.message;
  }
  return hint;
}

/** Pull the raw pre-redaction detail payload out of a failed `ToolResult` for server-side audit. */
function toolErrorDetail(result: Extract<ToolResult, { ok: false }>): unknown {
  const canonical = canonicalErrorFor(result);
  if (canonical !== undefined) return canonical.details ?? { message: canonical.message };
  return result.details;
}

/**
 * The message for a failed tool row — the shared rule (→ ADR 0042) applied to a
 * `ToolResult`. Its HTTP twin lives in `respondError`.
 */
function auditErrorMessage(
  result: Extract<ToolResult, { ok: false }>,
  thrown: unknown,
): string | undefined {
  return recordedErrorMessage(
    canonicalErrorCodeFor(result, result.code),
    toolErrorMessage(result),
    thrown,
  );
}

/** A context field is only useful when it is actually a string. */
function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readMcpContext(value: unknown): RequestEvent['mcp'] | undefined {
  if (!isRecord(value)) return undefined;
  const era = value.era;
  const method = value.method;
  const toolName = value.toolName;
  if (
    (era !== 'modern' && era !== 'legacy') ||
    typeof method !== 'string' ||
    typeof toolName !== 'string'
  ) {
    return undefined;
  }
  const protocolVersion = readString(value.protocolVersion);
  const clientInfoValue = value.clientInfo;
  const clientInfo =
    isRecord(clientInfoValue) &&
    typeof clientInfoValue.name === 'string' &&
    typeof clientInfoValue.version === 'string'
      ? { name: clientInfoValue.name, version: clientInfoValue.version }
      : undefined;
  const outcomeValue = value.outcome;
  const outcome =
    outcomeValue === 'input_required' ||
    outcomeValue === 'declined' ||
    outcomeValue === 'cancelled' ||
    outcomeValue === 'invalid' ||
    outcomeValue === 'complete'
      ? outcomeValue
      : undefined;
  const round =
    typeof value.round === 'number' && Number.isInteger(value.round) && value.round >= 0
      ? value.round
      : undefined;
  return {
    era,
    method,
    toolName,
    ...(protocolVersion !== undefined && { protocolVersion }),
    ...(clientInfo !== undefined && { clientInfo }),
    ...(outcome !== undefined && { outcome }),
    ...(round !== undefined && { round }),
  };
}

function createSinkManager(
  config: RequestEventSinkConfig,
): BoundedSinkManager<RequestEvent> {
  return createBoundedSinkManager(config);
}

/** The body a request row records and whether it was cut at the audit limit; a failed read records neither. */
async function settlePayload(
  payload: Promise<unknown> | undefined,
  payloadTruncated: Promise<boolean> | undefined,
): Promise<{ body: unknown; truncated: boolean }> {
  if (!payload) return { body: undefined, truncated: false };
  try {
    return { body: await payload, truncated: (await payloadTruncated) ?? false };
  } catch {
    return { body: undefined, truncated: false };
  }
}

export function createObservability(config: ObservabilityConfig): Observability {
  assertPositiveSafeInteger('request.payloadMaxBytes', config.request?.payloadMaxBytes);
  const requestManager = config.request ? createSinkManager(config.request) : undefined;
  const toolManager = config.tools ? createSinkManager(config.tools) : undefined;
  let closed = false;
  // The drain is started once and shared. A second `close` with a shorter bound
  // observes the SAME drain under its own limit rather than starting another.
  let drain: Promise<void> | undefined;
  let drainStartedAt = 0;
  let unbounded: Promise<ObservabilityDrainReport> | undefined;
  const request: HttpRequestObserver | undefined = config.request
    ? {
        includePayload: config.request.includePayload ?? false,
        payloadMaxBytes: config.request.payloadMaxBytes,
        complete: ({
          context,
          statusCode,
          durationMs,
          payload,
          payloadTruncated,
          outcome,
        }) => {
          const requestConfig = config.request;
          if (!requestConfig) return;
          const cancelled = outcome === 'cancelled';
          if (cancelled && !requestConfig.includeCancelled) return;
          requestManager?.submit(async () => {
            const { body, truncated } = cancelled
              ? { body: undefined, truncated: false }
              : await settlePayload(payload, payloadTruncated);
            return {
              source: context.source,
              kind: context.kind ?? 'request',
              ...(context.name !== undefined && { name: context.name }),
              ...(context.method !== undefined && { method: context.method }),
              ...(context.path !== undefined && { path: context.path }),
              ...(context.serviceName !== undefined && {
                serviceName: context.serviceName,
              }),
              ...(context.action !== undefined && { action: context.action }),
              ...(context.dimensions !== undefined && {
                dimensions: context.dimensions,
              }),
              traceId: context.trace.traceId,
              spanId: context.trace.spanId,
              parentSpanId: context.trace.parentSpanId,
              // A unit of work with no transport reports no status, so `ok`
              // is decided by whether anything recorded a failure. For a
              // request the status still decides, exactly as before.
              ok:
                !cancelled &&
                (statusCode !== undefined
                  ? statusCode < 400
                  : context.error === undefined),
              ...(cancelled && { outcome: 'cancelled' }),
              ...(statusCode !== undefined && { statusCode }),
              durationMs,
              ...(!cancelled && {
                errorCode: context.error?.code,
                errorMessage: context.error?.message,
                ...(context.error?.details !== undefined && {
                  errorDetail: sanitizePayload(
                    context.error.details,
                    requestConfig.sanitize,
                  ),
                }),
              }),
              payload: cancelled ? null : sanitizePayload(body, requestConfig.sanitize),
              ...(truncated && { payloadTruncated: true }),
              resultSize: null,
              responseBytes: 0,
              userId: context.userId,
              ipAddress: context.ipAddress,
              userAgent: context.userAgent,
              startedAt: new Date(Date.now() - durationMs),
            };
          });
        },
      }
    : undefined;

  const toolCall: ToolCallHooks | undefined = config.tools
    ? {
        afterToolCall: ({
          toolName,
          args,
          result,
          durationMs,
          context,
          endpoint,
          error,
        }) => {
          try {
            // EVERYTHING lives inside the try — even reading the config: a
            // throwing config getter must not reach the observed call.
            const toolConfig = config.tools;
            if (!toolConfig) return;
            // Each tool call is a span. Under an HTTP request it is a child of that
            // request's span; on its own (a stdio server) it opens a fresh trace.
            const requestCtx = getRequestContext();
            const span = requestCtx ? childSpan(requestCtx.trace) : createTraceContext();
            const measure = result.ok
              ? measureSize(result.data)
              : { resultSize: null, responseBytes: 0 };
            const mcp =
              context.source === 'mcp' ? readMcpContext(context.mcp) : undefined;
            const toolPhase =
              mcp?.outcome === 'input_required' ? 'input-round' : 'operation';
            const rawDetail = result.ok ? undefined : toolErrorDetail(result);
            toolManager?.submit(() => ({
              source: context.source,
              kind: 'request' as const,
              method: 'TOOL',
              httpMethod: endpoint.method,
              path: `/${context.source}/${toolName}`,
              serviceName: endpoint.serviceName,
              action: endpoint.key,
              ...(requestCtx?.dimensions !== undefined && {
                dimensions: requestCtx.dimensions,
              }),
              toolName,
              toolPhase,
              ...(mcp !== undefined && { mcp }),
              traceId: span.traceId,
              spanId: span.spanId,
              parentSpanId: span.parentSpanId,
              ok: result.ok,
              statusCode: result.ok ? 200 : 400,
              durationMs,
              errorCode: result.ok ? undefined : result.code,
              errorMessage: result.ok ? undefined : auditErrorMessage(result, error),
              ...(rawDetail !== undefined && {
                errorDetail: sanitizePayload(rawDetail, toolConfig.sanitize),
              }),
              payload: sanitizePayload(args, toolConfig.sanitize),
              resultSize: measure.resultSize,
              responseBytes: measure.responseBytes,
              ...('unserializable' in measure &&
                measure.unserializable && { resultUnserializable: true }),
              userId: readString(context.userId),
              authMethod: readString(context.authMethod),
              clientId: readString(context.clientId),
              ipAddress: readString(context.ipAddress),
              userAgent: readString(context.userAgent),
              startedAt: new Date(Date.now() - durationMs),
            }));
          } catch {
            // Projection failures are observational only and cannot affect the tool.
          }
        },
      }
    : undefined;

  const getStatus = (): ObservabilityStatus => {
    const requestStatus = requestManager?.getStatus();
    const toolsStatus = toolManager?.getStatus();
    const surfaces = [requestStatus, toolsStatus].filter(
      (status): status is ObservabilitySinkStatus => status !== undefined,
    );
    return ObservabilityStatusSchema.parse({
      ...(requestStatus && { request: requestStatus }),
      ...(toolsStatus && { tools: toolsStatus }),
      total: aggregateObservabilityStatus(surfaces, closed),
    });
  };

  return {
    ...(request && { request }),
    toolCall: toolCall ?? {},
    flush(bound) {
      assertDrainBound(bound);
      // Not `async`: the refusal of a nonsensical bound is thrown the same way
      // `close` throws it. As an async function this one alone turned it into a
      // rejection, so the same bad input reached a caller through two channels.
      return withinBound(
        Promise.all([requestManager?.flush(), toolManager?.flush()]),
        bound,
      );
    },
    getStatus,
    close(bound) {
      // Refused BEFORE anything is mutated, so a call that throws has no
      // effect and admission is not left half-closed.
      assertDrainBound(bound);
      if (!drain) {
        closed = true;
        drainStartedAt = performance.now();
        drain = Promise.all([requestManager?.close(), toolManager?.close()]).then(
          () => undefined,
        );
      }
      const startedAt = drainStartedAt;
      const report = (): ObservabilityDrainReport => {
        const status = getStatus();
        return ObservabilityDrainReportSchema.parse({
          ...status,
          durationMs: performance.now() - startedAt,
          // Read from the COUNTERS, not from which side of the race won. A
          // bound that expires on a sink that has in fact finished — a shutdown
          // budget already tripped by an earlier step, so the signal arrives
          // aborted — reported a failed drain over zero unwritten events, and
          // the guide told the consumer to log that as lost audit.
          drained: status.total.pending + status.total.preparing === 0,
        });
      };
      // An unbounded close keeps returning the SAME promise, which is what
      // "idempotent" has always meant here. Only a bounded call gets its own,
      // because two callers may bound the one drain differently.
      if (!bound?.signal && bound?.timeoutMs === undefined) {
        unbounded ??= withinBound(drain, undefined).then(report);
        return unbounded;
      }
      return withinBound(drain, bound).then(report);
    },
  };
}
