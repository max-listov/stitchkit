import { applicationEnv } from '@app/config/variables';

/**
 * The web role's variables — a PICK from the one declaration in
 * `@app/config/variables`, never a second copy of it. This module loads
 * nothing, so `next.config.ts` can import it before the environment is checked.
 *
 * Every variable here is a server variable: the declaration has no client
 * prefix. A `NEXT_PUBLIC_` variable is substituted at BUILD time, so declaring
 * one freezes a value of the place into the artifact. Anything the browser
 * needs is either relative (so it needs no address at all), derived from the
 * request, or read on the server and handed down per request — never compiled in.
 */
export const webEnv = applicationEnv.pick([
  'NODE_ENV',
  'BIND_HOST',
  'PORT',
  'WEB_PORT',
  'PUBLIC_WEB_ORIGIN',
  'PUBLIC_WEB_HOSTS',
  'INTERNAL_API_URL',
  'PUBLIC_API_ORIGIN',
  'PUBLIC_REALTIME_ORIGIN',
  'SERVICE_SURFACES',
]);
