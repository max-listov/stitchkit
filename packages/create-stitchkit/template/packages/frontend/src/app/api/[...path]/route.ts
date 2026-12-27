import { apiUrl } from '@app/config/addresses';
import { forwardToApi } from 'stitchkit/http';
import { env } from '@/env';

/**
 * The default shape: the browser talks to its OWN origin, and the web role
 * forwards `/api/…` to the API role.
 *
 * This is what makes a feature's client a plain module constant. A browser
 * that dials the API role directly needs that role's public address, which is a
 * property of the place — so the address has to arrive from the server at
 * runtime, the client cannot exist until it does, and every call site pays for
 * that with a lazy accessor. A same-origin request needs no address at all:
 * `/api/…` is complete before any machine exists.
 *
 * What it costs: one extra hop through the web role, and no WebSocket — a
 * route handler cannot proxy an upgrade. The realtime socket is therefore the
 * one place the browser still needs the API role's address
 * (`API_PUBLIC_URL`), or a routing layer in front of both roles that
 * serves them on one origin.
 *
 * Not a transparent proxy: `forwardToApi` passes a list of named headers each
 * way. A header of your own goes into `extraRequestHeaders` or
 * `extraResponseHeaders`, its third argument.
 */
export const dynamic = 'force-dynamic';

async function forward(request: Request): Promise<Response> {
  return await forwardToApi(request, apiUrl(env));
}

export const GET = forward;
export const POST = forward;
export const PUT = forward;
export const PATCH = forward;
export const DELETE = forward;
