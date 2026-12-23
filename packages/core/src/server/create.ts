/**
 * HTTP handler — the request pipeline, one module per phase:
 * `handler-state.ts` (what the handler resolves once), `route-table.ts` and
 * `router.ts` (the route table and matching), `request-completion.ts` (the
 * log/observability window), `error-dispatch.ts` (the error path),
 * `endpoint-dispatch.ts` and `endpoint-response.ts` (a matched contract
 * endpoint). Context assembly lives in `context.ts`.
 */

import { AppError } from '../contract/errors';
import { type ClientIpOptions, extractIp, resolveSocketIp } from '../internal/request';
import {
  getRequestContext,
  type RequestContext,
  runWithRequestContext,
  setRequestEndpoint,
} from '../observability/context';
import { resolveTraceContext } from '../observability/trace';
import { RELEASE_HEADER } from '../release/header';
import { dispatchEndpoint } from './endpoint-dispatch';
import { createErrorResponder } from './error-dispatch';
import {
  createHandlerState,
  type HandlerState,
  markTrustProxyHandler,
  type RequestState,
} from './handler-state';
import {
  applyCors,
  deniedRequestCors,
  type RequestCors,
  resolveRequestCors,
} from './middleware/cors';
import { openRequestCompletion, type RequestWindow } from './request-completion';
import { allowedMethods, matchRawRoute, matchRoute } from './router';
import type { FetchHandler, HandlerConfig } from './types';

/** Build a Web Fetch HTTP request handler from routes, middleware, and lifecycle hooks. */
export function createHandler<TServer = unknown>(
  config: HandlerConfig<TServer>,
): FetchHandler<TServer> {
  const { trustProxy, observability } = config;
  const state = createHandlerState(config);

  const handler: FetchHandler<TServer> = async (
    req: Request,
    server?: TServer,
  ): Promise<Response> => {
    // `req.url` is an absolute URL on Bun/Deno/srvx, but Node adapters may
    // pass just the pathname — the base avoids a `TypeError: Invalid URL`.
    const url = new URL(req.url, 'http://localhost');
    const requestStartedAt = performance.now();
    // Resolve the real socket peer once per request — the adapter (Bun server
    // / srvx) knows it; `extractIp` reads `x-forwarded-for` only when that peer
    // is a proxy `trustProxy` trusts.
    const clientIp: ClientIpOptions = {
      trustProxy,
      socketIp: resolveSocketIp(req, server),
    };
    const run = async (
      traceId: string,
      startedAt: number,
      context: RequestContext | undefined,
    ): Promise<Response> => {
      const response = await dispatch(
        state,
        req,
        url,
        traceId,
        server,
        clientIp,
        startedAt,
        context,
      );
      // Every response carries the framework-resolved trace id — always
      // overwritten, never the value a raw route or `onError` may have echoed
      // from the client. Immutable headers (a `Response.redirect()`) are
      // tolerated: the id is best-effort there.
      try {
        response.headers.set('x-request-id', traceId);
        // The build the server considers current, beside the trace id, on
        // every response — the channel a client has without a socket.
        const buildId = config.release?.current();
        if (buildId) response.headers.set(RELEASE_HEADER, buildId);
      } catch {
        // headers are immutable — a redirect / opaque response; skip.
      }
      return response;
    };

    const activeContext = getRequestContext();
    if (activeContext) {
      return run(activeContext.trace.traceId, activeContext.startedAt, activeContext);
    }

    if (!observability) return run(state.resolveId(req), requestStartedAt, undefined);

    const trace = resolveTraceContext(req);
    const traceId = state.resolveId(req, trace.traceId);
    const ipAddress = extractIp(req, clientIp) || undefined;
    const userAgent = req.headers.get('user-agent') ?? undefined;
    const requestContext: RequestContext = {
      source: 'http',
      method: req.method,
      path: url.pathname,
      startedAt: requestStartedAt,
      trace: { ...trace, traceId },
      ...(ipAddress !== undefined && { ipAddress }),
      ...(userAgent !== undefined && { userAgent }),
    };
    return runWithRequestContext(requestContext, () =>
      run(traceId, requestStartedAt, requestContext),
    );
  };

  if (trustProxy) markTrustProxyHandler(handler);
  return handler;
}

async function dispatch<TServer>(
  state: HandlerState<TServer>,
  req: Request,
  url: URL,
  traceId: string,
  server: TServer | undefined,
  clientIp: ClientIpOptions,
  startedAt: number,
  context: RequestContext | undefined,
): Promise<Response> {
  const { hooks, config, routeMap } = state;
  const ipAddress = extractIp(req, clientIp) || undefined;
  const window: RequestWindow = {
    req,
    url,
    traceId,
    startedAt,
    ipAddress,
    context,
  };
  const { complete, capturePayload } = openRequestCompletion(state, window);
  // One CORS answer per request, decided before any work and read by every exit.
  let cors: RequestCors | undefined;
  let corsFailed = false;
  let corsFailure: unknown;
  if (state.cors) {
    try {
      const decided = resolveRequestCors(state.cors, req.headers.get('origin'));
      cors = decided instanceof Promise ? await decided : decided;
    } catch (error) {
      // A flag, not the caught value: `throw undefined` and a bare
      // `Promise.reject()` are failures too.
      corsFailed = true;
      corsFailure = error;
      cors = deniedRequestCors(state.cors);
    }
  }
  const respondError = createErrorResponder(state, {
    req,
    url,
    traceId,
    clientIp,
    complete,
    cors,
    context,
  });
  // A policy that cannot answer grants nothing and runs nothing: the request
  // is refused through `onError` with the cause, and carries no allowance.
  if (corsFailed) {
    return respondError(
      new Error('The CORS origin resolver failed', { cause: corsFailure }),
    );
  }
  const request: RequestState<TServer> = {
    req,
    url,
    traceId,
    server,
    clientIp,
    ipAddress,
    complete,
    capturePayload,
    respondError,
    cors,
    context,
  };

  if (cors && req.method === 'OPTIONS') {
    const response = new Response(null, { status: 204, headers: cors.headers });
    complete(response.status);
    return response;
  }

  // `onRequest` is consumer code, so a throw takes the same path as any other
  // failure — `onError`, the project's envelope, CORS, one log line — instead
  // of escaping `dispatch` for the runtime to answer bare.
  try {
    if (hooks?.onRequest) {
      const earlyResponse = await hooks.onRequest(
        req,
        ipAddress !== undefined ? { ipAddress } : {},
      );
      if (earlyResponse instanceof Response) {
        // Apply CORS like every other exit — an `onRequest` short-circuit (an
        // auth wall, a maintenance page) answered to a browser must still
        // carry `Access-Control-Allow-Origin`, or the response is unreadable
        // cross-origin.
        const withCors = applyCors(earlyResponse, cors);
        complete(earlyResponse);
        return withCors;
      }
    }
  } catch (err) {
    return respondError(err);
  }

  // Raw (non-contract) routes — matched before contracts, take precedence.
  // The handler is fully in control: no schema parsing, no auth gate.
  // Matched `:param` values are passed to the handler; thrown errors run
  // through `hooks.onError` — same error shape as contract endpoints.
  if (config.rawRoutes) {
    const rawMatch = matchRawRoute(config.rawRoutes, req.method, url.pathname);
    if (rawMatch) {
      // The declared pattern, never the request's segments: a template log
      // tells `/api/health` from a 404 without writing what a `:param` held.
      window.template = rawMatch.route.path;
      if (rawMatch.route.serviceName !== undefined) {
        if (request.context) {
          request.context.serviceName = rawMatch.route.serviceName;
          if (rawMatch.route.action !== undefined) {
            request.context.action = rawMatch.route.action;
          }
        } else {
          setRequestEndpoint(rawMatch.route.serviceName, rawMatch.route.action);
        }
      }
      try {
        // Admitted by `onRequest`: the audit read starts before the handler takes the body.
        capturePayload({ textPlain: false });
        const res = await rawMatch.route.handler(req, {
          params: rawMatch.params,
          server,
          ipAddress,
        });
        const withCors = applyCors(res, cors);
        // The handler's own response, not the CORS copy: it carries the
        // handler's protocol-outcome mark, and its status is the same.
        complete(res);
        return withCors;
      } catch (err) {
        return respondError(err);
      }
    }
  }

  const match = matchRoute(routeMap, req.method, url.pathname);
  if (!match) {
    // No route under this method: `405` if the path exists under another
    // method, else `404`. Both run through `onError` — one error envelope.
    const allow = allowedMethods(routeMap, url.pathname);
    if (allow.length > 0) {
      const res = await respondError(
        new AppError('METHOD_NOT_ALLOWED', {
          message: `Method ${req.method} not allowed`,
          status: 405,
          // The router's own refusal says so: a handler may throw a 405 of its
          // own, and a caller must be able to tell the two apart.
          details: { method: req.method, path: url.pathname, allow },
        }),
      );
      res.headers.set('Allow', allow.join(', '));
      return res;
    }
    // Not `NOT_FOUND`: that is a handler saying its object does not exist. A
    // caller built from a newer contract must be able to tell "this server has
    // no such operation" from "the operation ran and found nothing".
    return respondError(
      new AppError('UNKNOWN_OPERATION', {
        message: `No operation at ${req.method} ${url.pathname}`,
        status: 404,
        details: { method: req.method, path: url.pathname },
      }),
    );
  }

  window.template = match.pattern;
  return dispatchEndpoint(state, request, match);
}
