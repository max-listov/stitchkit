import { defineSqliteMigrations } from 'stitchkit/application';

/** The table of the inquiries. A change of it is a new entry at the end. */
export const inquiryMigrations = defineSqliteMigrations([
  {
    version: 1,
    name: 'inquiries',
    statements: [
      `CREATE TABLE inquiries (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        contact TEXT NOT NULL,
        message TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        notice TEXT NOT NULL,
        noticeError TEXT
      )`,
      "CREATE INDEX inquiries_waiting ON inquiries (id) WHERE notice IN ('waiting', 'failing')",
    ],
  },
]);
