import { defineSqliteMigrations } from 'stitchkit/application';

/**
 * The tables, as the list of changes that made them. A change of a table is a new entry at
 * the end. One that has run is never edited: the database refuses a history that differs.
 */
export const migrations = defineSqliteMigrations([]);
