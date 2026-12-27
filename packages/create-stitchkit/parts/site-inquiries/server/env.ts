import { fileURLToPath } from 'node:url';
import { defineEnv } from 'stitchkit/env';
import { readEnvFile } from 'stitchkit/env/file';
import { z } from 'zod';
import { inquiryVariables } from './notify-url';

export const projectRoot = fileURLToPath(new URL('../', import.meta.url));

/** Every setting of the server. `project.json` names them for whatever deploys the site. */
export const settings = {
  PORT: z.coerce.number().int().positive().default(4173),
  /** `0.0.0.0` opens the site to the network without a web server in front of it. */
  BIND_HOST: z.string().min(1).default('127.0.0.1'),
  /** The file with the inquiries. On a server, a path outside the project. */
  DATABASE_PATH: z.string().min(1).default('.data/site.sqlite'),
  ...inquiryVariables,
};

/** Their values: from whatever starts the server, and from `.env` for the rest. */
export const env = defineEnv(settings).load({
  file: readEnvFile(new URL('../.env', import.meta.url)),
});
