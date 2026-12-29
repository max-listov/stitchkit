/**
 * A matched contract endpoint, from its base context to its response: params,
 * the auth gates, the payload, `beforeHandle`, the handler itself. Every
 * failure on the way — a consumer hook's included — takes the endpoint's error
 * path with the context bound so far.
 */

import { AppError, badRequest } from '../contract/errors';
import { abortError } from '../internal/abort-error';
import { linkAbortSignals } from '../internal/abort-race';
import {
  createRemainingTimeoutReader,
  DEADLINE_BUDGET_HEADER,
  resolveServerDeadlineBudget,
} from '../internal/deadline-budget';
import { MalformedQueryError } from '../internal/request';
import { isAsyncIterable } from '../internal/typed';
import { getRequestContext } from '../observability/context';
import {
  buildBaseContext,
  parsePathParamsInto,
  parseRequestPayloadInto,
} from './context';
import { endpointResponse } from './endpoint-response';
import type { HandlerState, RequestState } from './handler-state';
import { suspendIdleTimeout } from './idle-timeout';
import { createResponseMetadata } from './response-metadata';
import type { RouteMatch } from './router';

/** Forward `sourceSignal`'s abort into `target` once, returning a synchronous detach handle. */
function forwardAbortSignal(
  sourceSignal: AbortSignal,
  target: AbortController,
): () => void {
  if (sourceSignal.aborted) {
    target.abort(sourceSignal.reason);
    return () => undefined;
  }
  const onAbort = (): void => {
    target.abort(sourceSignal.reason);
  };
  sourceSignal.addEventListener('abort', onAbort, { once: true });
  return () => sourceSignal.removeEventListener('abort', onAbort);
}

/** Best-effort close of a late-returned stream iterable whose open deadline already elapsed. */
function closeLateStreamSource(value: unknown): void {
  if (!isAsyncIterable(value)) return;
  try {
    const iterator = value[Symbol.asyncIterator]();
    void Promise.resolve(iterator.return?.(undefined)).catch(() => undefined);
  } catch {
    // Closing an abandoned iterable must not replace the timeout refusal.
  }
}

function deadlineExceeded(cause?: unknown): AppError {
  return new AppError('REQUEST_TIMEOUT', {
    status: 408,
    message: 'Request deadline exceeded',
    ...(cause !== undefined && { cause }),
  });
}

/** A handler that stopped because its deadline passed throws the reason of its signal. */
function whyItFailed(error: unknown, deadline: AbortSignal | undefined): unknown {
  return deadline?.aborted && error === deadline.reason ? deadlineExceeded(error) : error;
}

export async function dispatchEndpoint<TServer>(
  state: HandlerState<TServer>,
  request: RequestState<TServer>,
  match: RouteMatch,
): Promise<Response> {
  const { hooks, config } = state;
  const { req, url, traceId, clientIp } = request;
  const { method, pathParams, groupHooks } = match;
  // The base context is everything knowable from the URL alone — bound before
  // any schema parsing, so a validation failure still gives `onError` the path
  // params and the request instead of an empty context.
  const ctx = buildBaseContext(req, url, pathParams, traceId, clientIp);
  // Surface the matched operation's stable identity into the request context
  // before validation — a no-op without an active observability context, so an
  // audit event is attributed to its `(service, action)` even on a 400. → ADR 0022 / 0029.
  const activeContext = request.context ?? getRequestContext();
  if (activeContext) {
    activeContext.serviceName = method.serviceName;
    activeContext.action = method.key;
  }

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineLink: { readonly signal: AbortSignal; release(): void } | undefined;
  let deadlineController: AbortController | undefined;
  let releaseStreamReq: (() => void) | undefined;
  let releaseStreamOpenDeadline: (() => void) | undefined;
  let restoreIdleTimeout: (() => void) | undefined;
  let streamOpened = false;
  let keepRawBodySignalLink = false;
  const disarmDeadlineTimer = (): void => {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
  };
  const releaseOpenDeadline = (): void => {
    disarmDeadlineTimer();
    if (!keepRawBodySignalLink) {
      deadlineLink?.release();
      deadlineLink = undefined;
    }
    releaseStreamOpenDeadline?.();
    releaseStreamOpenDeadline = undefined;
  };

  let multipartLifecycle: Awaited<ReturnType<typeof parseRequestPayloadInto>>;
  try {
    const budget = resolveServerDeadlineBudget({
      headerValue: req.headers.get(DEADLINE_BUDGET_HEADER),
      endpointTimeoutMs: method.timeout,
    });
    let activeDeadlineReader: ((reserveMs?: number) => number) | undefined;
    if (budget.kind === 'bounded') {
      const deadlineAt = performance.now() + budget.budgetMs;
      deadlineController = new AbortController();
      deadlineTimer = setTimeout(() => {
        deadlineController?.abort(
          abortError('Request deadline exceeded', 'TimeoutError'),
        );
      }, budget.budgetMs);
      deadlineTimer.unref?.();
      deadlineLink = linkAbortSignals(req.signal, deadlineController.signal);
      ctx.signal = deadlineLink.signal;
      activeDeadlineReader = createRemainingTimeoutReader(deadlineAt);
      ctx.remainingTimeoutMs = (reserveMs?: number) => activeDeadlineReader?.(reserveMs);
    } else if (budget.kind === 'expired') {
      ctx.remainingTimeoutMs = () => 0;
    } else {
      ctx.remainingTimeoutMs = (reserveMs?: number) => activeDeadlineReader?.(reserveMs);
    }

    parsePathParamsInto(ctx, method);

    if (hooks?.authorize) {
      await hooks.authorize(ctx, method);
    }
    if (groupHooks?.authorize) {
      await groupHooks.authorize(ctx, method);
    }

    if (budget.kind === 'expired') {
      throw new AppError('REQUEST_TIMEOUT', {
        status: 408,
        message: 'Request deadline budget exhausted',
      });
    }

    // Admitted by both `authorize` hooks: only now may the audit row clone the body, and it
    // must before the parse below consumes it. A refused request is never cloned or pulled.
    request.capturePayload({ textPlain: method.safelistedBody === true });
    try {
      multipartLifecycle = await parseRequestPayloadInto(
        ctx,
        req,
        url,
        method,
        config.maxJsonBodyBytes,
        request.cors,
      );
    } catch (payloadError) {
      if (payloadError instanceof MalformedQueryError) badRequest(payloadError.message);
      throw payloadError;
    }

    restoreIdleTimeout = suspendIdleTimeout(request.server, req, method);
    if (hooks?.beforeHandle) {
      await hooks.beforeHandle(ctx, method);
    }
    if (groupHooks?.beforeHandle) {
      await groupHooks.beforeHandle(ctx, method);
    }

    const responseMetadata = method.responseMeta ? createResponseMetadata() : undefined;
    if (responseMetadata) ctx.response = responseMetadata;

    const streamAbort = method.stream ? new AbortController() : undefined;
    if (streamAbort) {
      // Client disconnect owns cancellation for the full stream lifetime; the open
      // deadline (`method.timeout` / inbound budget) owns only the open phase until
      // the handler hands back its `AsyncIterable`.
      releaseStreamReq = forwardAbortSignal(req.signal, streamAbort);
      if (deadlineController && !streamAbort.signal.aborted) {
        releaseStreamOpenDeadline = forwardAbortSignal(
          deadlineController.signal,
          streamAbort,
        );
      }
      streamAbort.signal.addEventListener(
        'abort',
        () => {
          releaseStreamReq?.();
          releaseStreamReq = undefined;
          releaseStreamOpenDeadline?.();
          releaseStreamOpenDeadline = undefined;
        },
        { once: true },
      );
      ctx.signal = streamAbort.signal;
    }

    const result = await method.handler(ctx);
    if (method.stream) {
      // Open phase finished: if the open deadline already fired before the handler
      // produced its stream, close the late iterable and refuse cleanly instead of
      // handing out an already-aborted empty 200 response.
      if (deadlineController?.signal.aborted && !req.signal.aborted) {
        closeLateStreamSource(result);
        throw deadlineExceeded();
      }
      // Disarm the open-phase timer before `endpointResponse` pumps the first frame so
      // `method.timeout` / `x-stitchkit-timeout-ms` never aborts an already-opened stream
      // and `ctx.remainingTimeoutMs` switches to `stream.lifetimeMs` (or unbounded).
      releaseOpenDeadline();
      activeDeadlineReader =
        method.stream.lifetimeMs !== undefined
          ? createRemainingTimeoutReader(performance.now() + method.stream.lifetimeMs)
          : undefined;
    }
    // Awaited here, not returned: a throw while shaping the response belongs
    // to this endpoint's error path, with its context, group and rollback.
    const response = await endpointResponse(state, request, {
      ctx,
      match,
      result,
      responseMetadata,
      streamAbort,
    });
    if (streamAbort && !streamAbort.signal.aborted) {
      streamOpened = true;
    }
    if (
      method.rawResponse &&
      response.body !== null &&
      !req.signal.aborted &&
      !deadlineController?.signal.aborted
    ) {
      // Disarm the open-phase timer once the raw streaming `Response` exists while keeping
      // `ctx.signal` subscribed to `req.signal` so client disconnects still reach a custom
      // `ReadableStream` body; the link is collected with `req` once the response finishes.
      disarmDeadlineTimer();
      activeDeadlineReader = undefined;
      keepRawBodySignalLink = true;
    }
    return response;
  } catch (err) {
    await multipartLifecycle?.rollback();
    const failure = whyItFailed(err, deadlineController?.signal);
    return request.respondError(failure, ctx, method, groupHooks);
  } finally {
    restoreIdleTimeout?.();
    releaseOpenDeadline();
    if (!streamOpened) {
      releaseStreamReq?.();
      releaseStreamReq = undefined;
    }
  }
}
