import path from 'node:path';
import { applicationEnv, serviceSurfacesAreOpen } from '@app/config/variables';
import { readEnvFile } from 'stitchkit/env/file';

/**
 * The web role's view of the environment — a PICK from the one declaration in
 * `@app/config/variables`, never a second copy of it.
 *
 * Every variable here is a server variable: the declaration has no client
 * prefix. A `NEXT_PUBLIC_` variable is substituted at BUILD time, so declaring
 * one freezes a value of the place into the artifact:
 * `NEXT_PUBLIC_API_URL:"http://…"` becomes a literal while a plain `WEB_PORT`
 * stays a runtime read. Anything the browser needs is either relative (so it
 * needs no address at all), derived from the request, or read on the server and
 * handed down per request — never compiled in.
 *
 * The root `.env` is found from the working directory, not from this module:
 * Next bundles it, so `import.meta.url` would name a chunk under `.next/`. The
 * role always runs in `packages/frontend`. A value the process was given wins
 * over the file.
 */
export const env = applicationEnv
  .pick([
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
  ])
  .load({
    file: {
      values: readEnvFile({ path: path.resolve(process.cwd(), '../../.env'), required: false }),
      precedence: 'environment',
    },
  });

/** Whether the catalogue and the OpenAPI document answer; read where a request is served. */
export function catalogueIsOpen(): boolean {
  return serviceSurfacesAreOpen(env);
}
