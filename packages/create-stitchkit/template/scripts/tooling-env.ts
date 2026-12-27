import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineEnv } from 'stitchkit/env';
import { readEnvFile } from 'stitchkit/env/file';
import { z } from 'zod';
import { ensureLocalEnvironment } from './local-env';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
// Tooling addresses are LEGITIMATELY bound to a place — they name the deployment a
// check is dialling. They must not be named `NEXT_PUBLIC_*`, because that
// prefix makes Next substitute the value into the build output.
const toolingVariables = defineEnv({
  API_PORT: z.coerce.number().int().positive().optional(),
  WEB_PORT: z.coerce.number().int().positive().optional(),
  SMOKE_API_ORIGIN: z.url().optional(),
  SMOKE_WEB_ORIGIN: z.url().optional(),
  PLAYWRIGHT_BASE_URL: z.url().optional(),
  // What the deployment says about the addresses it serves. A check that proves
  // one artifact answers on many can only dial an address the deployment
  // claims — every other one is refused, by design — so it has to read the
  // claim rather than carry two fixture hosts of its own and require the
  // deployment to have been told the same two names.
  WEB_PUBLIC_URL: z.url().optional(),
  PUBLIC_WEB_HOSTS: z.string().min(1).optional(),
});

/** The deployment a check dials is this checkout's own, unless `SMOKE_*` names another. */
function localOrigin(name: string, port: number | undefined): string {
  if (port === undefined) throw new Error(`Set ${name} in .env, or name the deployment.`);
  return `http://127.0.0.1:${port}`;
}

export function loadToolingEnv(root = path.resolve(scriptDirectory, '..')) {
  // Self-heal FIRST — a fresh clone has no `.env`, and validation must not
  // fire before the environment can be created (the second-developer path:
  // `runtime:smoke` and `e2e` both start here).
  ensureLocalEnvironment(root);
  const env = toolingVariables.load({
    file: readEnvFile(path.resolve(root, '.env'), { required: true }),
  });
  return {
    ...env,
    SMOKE_API_ORIGIN: env.SMOKE_API_ORIGIN ?? localOrigin('API_PORT', env.API_PORT),
    SMOKE_WEB_ORIGIN: env.SMOKE_WEB_ORIGIN ?? localOrigin('WEB_PORT', env.WEB_PORT),
  };
}

/**
 * The environment this deployment actually runs with: what the place injected,
 * with `.env` filling the gaps.
 *
 * The same precedence the generated supervision file uses — a file in the
 * repository never overrules the place — so a script reading it and a role
 * started from it cannot disagree about which port a role is on.
 */
export function deploymentEnvironment(
  root = path.resolve(scriptDirectory, '..'),
): Record<string, string | undefined> {
  return { ...readEnvFile(path.resolve(root, '.env')).values, ...process.env };
}

/** Process inheritance is isolated to this tooling environment boundary. */
export function inheritToolingEnvironment(
  overrides: Record<string, string>,
): Record<string, string | undefined> {
  return { ...process.env, ...overrides };
}
