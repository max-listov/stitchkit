/**
 * What a production deployment does not show, checked on a running one with
 * `SERVICE_SURFACES=closed`.
 */
import { loadToolingEnv } from './tooling-env';
import { assertServiceSurfacesClosed } from './web-surface-smoke';

const toolingEnv = loadToolingEnv();
await assertServiceSurfacesClosed(
  toolingEnv.SMOKE_WEB_ORIGIN,
  toolingEnv.SMOKE_API_ORIGIN,
);
console.log('Service surfaces are closed');
