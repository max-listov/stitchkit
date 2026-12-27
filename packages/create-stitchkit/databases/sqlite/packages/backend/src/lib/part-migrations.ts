import type { defineSqliteMigrations } from 'stitchkit/application';

/**
 * The tables of the parts that `create-stitchkit add` brought, under the name of each part.
 * A part numbers its own changes, so they never meet the numbers of `migrations.ts`.
 */
export const partMigrations: Record<string, ReturnType<typeof defineSqliteMigrations>> = {
  // name: migrationsOfThePart,
};
