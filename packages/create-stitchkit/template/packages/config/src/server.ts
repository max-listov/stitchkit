import { fileURLToPath } from 'node:url';
import { readEnvFile } from 'stitchkit/env/file';
import { applicationEnv } from './variables';

/** Where this project stands. A relative path of its settings starts here, whatever the role. */
export const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * The API role's view of the environment: every declared variable.
 *
 * The variables themselves are declared once in `variables.ts` — this module
 * only says where the values come from. The repository's `.env` fills what the
 * process was not given: a value a supervisor, a deployment or a test supplies
 * wins over the file. The file is read by StitchKit's one grammar, literally —
 * no `$` expansion — and never written into the process environment, so a child
 * process or a library sees only what this process was started with. Hand them
 * values from `env`.
 */
export const env = applicationEnv.load({
  file: readEnvFile(new URL('../../../.env', import.meta.url)),
});
