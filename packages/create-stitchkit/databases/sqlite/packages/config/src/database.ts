import { z } from 'zod';

/** The variables of the database. They join the common ones in `variables.ts`. */
export const databaseVariables = {
  /**
   * The one file the application keeps its data in. A relative path starts at the root of
   * the project; a deployment names a path outside it, so a new version finds the old data.
   */
  DATABASE_PATH: z.string().min(1).default('.data/app.sqlite'),
};

/** An acceptance run gives each of them a file of its own, so it never writes yours. */
export const databaseFiles: Record<string, string> = { DATABASE_PATH: 'app.sqlite' };
