import { secret } from 'stitchkit/env';
import { z } from 'zod';

/** The variables of the database. They join the common ones in `variables.ts`. */
export const databaseVariables = {
  /** Secret although its name does not say so: the address carries the password. */
  DATABASE_URL: secret(z.url()),
};

/** Files a role writes for the database: none, PostgreSQL keeps its own. */
export const databaseFiles: Record<string, string> = {};
