/**
 * A request's timing window: the incoming breadcrumb when it opens, and the
 * one completion line plus observability row when it closes.
 */

import { readBoundedText } from '../internal/bounded-body';
import { mediaTypeEssence } from '../internal/media-type';
import { getRequestContext, type RequestContext } from '../observability/context';
import type { CapturePayload, CompleteRequest, HandlerState } from './handler-state';
import {
  buildLogFields,
  type LogFormat,
  levelForStatus,
  logIncoming,
  logOutgoing,
  type RequestLog,
  type RequestLogLevel,
  requestLogPolicy,
  resolveLogFormat,
} from './logger';
import type { LoggingConfig } from './logging';
import { collectExtraLogFields, shouldSkipLog } from './logging';
import { isProtocolOutcome } from './protocol-outcome';
import { DEFAULT_REQUEST_BODY_BYTES } from './request-body';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** What an audit row learned of the request body. */
interface PayloadRead {
  value: unknown;
  truncated: boolean;
}

/**
 * The JSON of a request clone for the audit row. The clone is one branch of a tee: a branch read
 * without a limit drains the whole body into memory even when the handler's own branch was cut at
 * `maxJsonBodyBytes`. A body past `maxBytes` is cancelled and reported as truncated.
 */
async function readPayload(clone: Request, maxBytes: number): Promise<PayloadRead> {
  try {
    const result = await readBoundedText(clone, { maxBytes, signal: clone.signal });
    if (result.kind === 'over-limit') return { value: undefined, truncated: true };
    return { value: JSON.parse(result.text), truncated: false };
  } catch {
    return { value: undefined, truncated: false };
  }
}

/**
 * Whether the audit row reads this body: a JSON media type (`application/json`, `*+json`), or
 * `text/plain` where the endpoint takes its JSON under that type. Anything else — a multipart
 * upload, a binary stream — could only fail `JSON.parse` after pulling up to the limit.
 */
function isJsonPayload(contentType: string | null, textPlain: boolean): boolean {
  const essence = mediaTypeEssence(contentType);
  return (
    essence === 'application/json' ||
    essence.endsWith('+json') ||
    (textPlain && essence === 'text/plain')
  );
}

/** What the window needs to know about the request it times. */
export interface RequestWindow {
  template?: string;
  req: Request;
  url: URL;
  traceId: string;
  startedAt: number;
  ipAddress: string | undefined;
  context?: RequestContext;
}

function logPath(window: RequestWindow, config: LoggingConfig | null): string {
  return config?.path === 'template'
    ? (window.template ?? 'unmatched')
    : window.url.pathname;
}

/** An open window: its closer, and the start of its audit read of the request body. */
export interface RequestCompletion {
  complete: CompleteRequest;
  capturePayload: CapturePayload;
}

/**
 * Open the window — writes the incoming breadcrumb — and return its closer. The body is not
 * touched here: the request has passed no gate yet, and a refused one must not be cloned or
 * pulled. `capturePayload` starts the audit read once the request is admitted.
 */
export function openRequestCompletion<TServer>(
  state: HandlerState<TServer>,
  window: RequestWindow,
): RequestCompletion {
  const { logConfig, customLogger, useDefaultLog, observability } = state;
  const { req, url, traceId, startedAt } = window;
  const ipAddress = logConfig?.includeIp === false ? null : window.ipAddress;
  const path = logPath(window, logConfig);
  const policy = logConfig && requestLogPolicy(url.pathname, req.method);
  const shouldLogRequest =
    logConfig && policy === 'all' && !shouldSkipLog(logConfig, req, url);
  let payloadRead: Promise<PayloadRead> | undefined;
  const capturePayload: CapturePayload = ({ textPlain }) => {
    if (payloadRead || !observability?.includePayload || !BODY_METHODS.has(req.method))
      return;
    // A body something already read cannot be cloned, and there is nothing left to record.
    if (req.body === null || req.bodyUsed) return;
    if (!isJsonPayload(req.headers.get('content-type'), textPlain)) return;
    payloadRead = readPayload(
      req.clone(),
      observability.payloadMaxBytes ??
        state.config.maxJsonBodyBytes ??
        DEFAULT_REQUEST_BODY_BYTES,
    );
  };

  // Resolved once per request, not at import and not at this package's build:
  // the environment that decides the format is the consumer's, at run time.
  const logFormat = resolveLogFormat(logConfig?.format);

  let reqLog: RequestLog | undefined;
  if (shouldLogRequest && useDefaultLog) {
    reqLog = logIncoming(req, path, traceId, logFormat, ipAddress);
  }
  if (shouldLogRequest && customLogger) {
    // The timing window opens regardless: a breadcrumb that fails must cost
    // the breadcrumb, not the completion line — and never the request.
    reqLog = { traceId };
    try {
      customLogger.debug(`${req.method} ${path}`, {
        traceId,
        method: req.method,
        path,
        ...(ipAddress !== null && { ip: ipAddress }),
      });
    } catch {
      // A logger must never break the request it observes.
    }
  }

  // At most one completion line per request, and a sink that throws can never
  // take the request with it. Both matter on the error path: `respondError`
  // calls this once for a hook-supplied response and once for the framework
  // default, and a throw in the first call would be swallowed by the
  // `onError` catch only to be re-thrown — uncaught — by the second.
  let completed = false;
  const complete: CompleteRequest = (answer, errorCode, outcome) => {
    if (completed) return;
    completed = true;
    const status = typeof answer === 'number' ? answer : answer.status;
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

    // OPTIONS has no arrival line. Run the application filter only for an
    // actual failure, then use the same completion path as every other method.
    if (
      logConfig &&
      policy === 'errors' &&
      status >= 400 &&
      !shouldSkipLog(logConfig, req, url)
    ) {
      reqLog = { traceId };
    }
    if (reqLog && logConfig) {
      try {
        writeCompletionLine(state, logConfig, window, {
          reqLog,
          status,
          level: answerLevel(answer, status),
          durationMs,
          errorCode,
          logFormat,
        });
      } catch {
        // A logger must never break the request it observes.
      }
    }

    const context = window.context ?? getRequestContext();
    if (observability && context) {
      try {
        observability.complete({
          context,
          statusCode: status,
          durationMs,
          ...(payloadRead && {
            payload: payloadRead.then((read) => read.value),
            payloadTruncated: payloadRead.then((read) => read.truncated),
          }),
          ...(outcome !== undefined && { outcome }),
        });
      } catch {
        // An observability projection must never break the request it observes.
      }
    }
  };
  return { complete, capturePayload };
}

/** One level per request: from the status, lowered for a `4xx` its builder marked a protocol outcome. */
function answerLevel(answer: number | Response, status: number): RequestLogLevel {
  const marked = typeof answer !== 'number' && isProtocolOutcome(answer);
  return levelForStatus(status, marked ? 'protocol' : undefined);
}

interface CompletionLine {
  reqLog: RequestLog;
  status: number;
  level: RequestLogLevel;
  durationMs: number;
  errorCode: string | undefined;
  logFormat: LogFormat;
}

/** The completion line on every active sink. Throws are the caller's to contain. */
function writeCompletionLine<TServer>(
  state: HandlerState<TServer>,
  logConfig: LoggingConfig,
  window: RequestWindow,
  line: CompletionLine,
): void {
  const { customLogger, useDefaultLog, warnedEnrichKeys, warn } = state;
  const { req, url } = window;
  const path = logPath(window, logConfig);
  const ipAddress = logConfig.includeIp === false ? null : window.ipAddress;
  const { reqLog, status, level, durationMs, errorCode, logFormat } = line;
  const collected = collectExtraLogFields(
    logConfig,
    req,
    url,
    {
      status,
      durationMs,
      errorCode,
    },
    window.context,
  );
  const frameworkFields = buildLogFields(
    req.method,
    path,
    status,
    durationMs,
    reqLog.traceId,
    errorCode,
  );
  const ownedFields = { ...frameworkFields, ip: ipAddress };
  for (const key of collected.enrichKeys) {
    const ownedByActiveSink =
      Object.hasOwn(ownedFields, key) ||
      (useDefaultLog && (key === 'ts' || key === 'level' || key === 'msg'));
    if (ownedByActiveSink && !warnedEnrichKeys.has(key)) {
      warnedEnrichKeys.add(key);
      warn(
        `[stitchkit] logging.enrich field "${key}" was discarded because the framework owns it`,
      );
    }
  }
  const extra = collected.fields;
  if (ipAddress === null) delete extra.ip;
  if (useDefaultLog) {
    logOutgoing({
      req,
      pathname: path,
      status,
      level,
      log: reqLog,
      ipAddress,
      errorCode,
      durationMs,
      format: logFormat,
      extra,
    });
  }
  if (customLogger) {
    customLogger[level](
      `${req.method} ${path} ${status}${errorCode ? ` ${errorCode}` : ''} ${durationMs}ms`,
      {
        ...extra,
        ...frameworkFields,
        // Written last for the same reason as the rest, and present here
        // as well as on the built-in line so both sinks carry one shape.
        ...(ipAddress !== null && { ip: ipAddress }),
      },
    );
  }
}
