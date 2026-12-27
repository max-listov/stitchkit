import { defineEnv } from 'stitchkit/env';
import { z } from 'zod';
import { databaseVariables } from './database';
import { featureServerSchema } from './features';

/**
 * Every environment variable this application reads, declared **once**.
 *
 * This module is the source; each role and the project declaration take from it,
 * so their requirements cannot drift:
 *
 * - `server.ts` loads all of them for the API role;
 * - `frontend/src/env.ts` picks the handful the web role reads;
 * - `scripts/declaration.ts` derives `env.variables` in `project.json` from
 *   `applicationEnv`, secrecy included, so the declaration a deployment reads
 *   can never fall behind.
 *
 * Defaults, coercion and error messages live here and only here. The
 * declaration carries names and shapes; it deliberately carries no values.
 * This module loads nothing: a role decides where its values come from.
 */
/** The one reading of `SERVICE_SURFACES`, for both roles. */
export function serviceSurfacesAreOpen(env: {
  NODE_ENV?: string | undefined;
  SERVICE_SURFACES?: 'open' | 'closed' | undefined;
}): boolean {
  return env.SERVICE_SURFACES
    ? env.SERVICE_SURFACES === 'open'
    : env.NODE_ENV !== 'production';
}

const baseVariables = {
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /**
   * `/openapi.json` and any page that describes how this application is built:
   * production answers 404 for them unless it says `open`, which is what a
   * deployment under acceptance does.
   */
  SERVICE_SURFACES: z.enum(['open', 'closed']).optional(),
  // Loopback by default — exposing the app to the network is an explicit
  // opt-in (`BIND_HOST=0.0.0.0`), never something a forgotten edit causes.
  BIND_HOST: z.string().min(1).default('127.0.0.1'),
  /**
   * Port injected by a runtime supervisor (a development stand, a release host). When
   * present, a role binds this port ahead of its named `API_PORT` / `WEB_PORT`.
   */
  PORT: z.coerce.number().int().positive().optional(),
  API_PORT: z.coerce.number().int().positive().optional(),
  WEB_PORT: z.coerce.number().int().positive().optional(),
  /**
   * Where the API role answers this machine, where a browser reaches it, and
   * where a browser reaches the web role. Whatever runs the application passes
   * them; unset, they follow from the two ports. `addresses.ts` is the one
   * reading of all three.
   */
  API_URL: z.url().optional(),
  API_PUBLIC_URL: z.url().optional(),
  WEB_PUBLIC_URL: z.url().optional(),
  /**
   * Which hosts this deployment answers for, comma-separated, when more than
   * one address reaches the same artifact. A forwarded host outside the list is
   * refused rather than believed. Unset, the one address is WEB_PUBLIC_URL.
   */
  PUBLIC_WEB_HOSTS: z.string().min(1).optional(),
  LOG_FORMAT: z.enum(['pretty', 'json']).default('pretty'),
  /**
   * The authorities this API answers on, comma-separated — `host` or
   * `host:port`.
   *
   * Set it and the trust fence is installed on BOTH lanes: HTTP before routing,
   * and the realtime handshake, which never reaches a lifecycle hook on either
   * runtime. Unset and there is no fence, which is honest for a local checkout
   * and wrong for anything reachable from a network — a fence cannot invent the
   * list of names it should answer to. A browser reaching this role through the
   * web role is admitted by its address in `WEB_PUBLIC_URL` or `PUBLIC_WEB_HOSTS`.
   */
  TRUSTED_HOSTS: z.string().min(1).optional(),
};

/**
 * The base declaration, the database, then whatever this project's own features say.
 *
 * A merge rather than a spread inside one literal, so an overlay can **tighten**
 * a variable the base declares optional — not only add new ones. Without that,
 * a feature that requires a variable could not express that requirement, and
 * the declaration would call it optional while the first render throws.
 */
export const applicationEnv = defineEnv({
  ...baseVariables,
  ...databaseVariables,
  ...featureServerSchema,
});
