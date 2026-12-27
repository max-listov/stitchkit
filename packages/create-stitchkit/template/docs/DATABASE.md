# The database

## This project

This project has no database. What a feature keeps, it keeps in the memory of the server.
`openStorage` in `packages/backend/src/lib/storage.ts` is where a database would be opened.

## Which database

`bun create stitchkit` asks, and `--database none|sqlite|postgres` answers in advance.

| | none | SQLite | PostgreSQL |
|---|---|---|---|
| Fits | pages, or data that another service keeps | one server: a site with a form, a small product, an internal tool | several servers or several programs over the same data |
| To install | nothing | nothing | a PostgreSQL server |
| Where the data is | nowhere | one file, `DATABASE_PATH` | the server in `DATABASE_URL` |
| Tables | — | `packages/backend/src/lib/migrations.ts`, applied when the server starts | `packages/db/schema.prisma`, applied by `bun run db:deploy` |
| Queries | — | SQL, through `database()` | Prisma, through `prisma` |
| Backup | — | one command makes a copy of the file | `pg_dump` |

Start with SQLite unless you know that you need the third column. The features do not know
which one is inside: each keeps its queries in one file (`guestbook-store.ts` in
[`docs/ADDING_A_FEATURE.md`](ADDING_A_FEATURE.md)), and a change of the database is a
change of those files.

## Another database later

Create a project with the same directory name and the other database beside this one, and
take the files of the database from it. The same name matters: the packages of a project
carry it.

```bash
bunx create-stitchkit ../with-database/<this directory> --database sqlite
```

For **SQLite** copy:

- `packages/config/src/database.ts`
- `db.ts`, `db.test.ts`, `migrations.ts` and `storage.ts` from `packages/backend/src/lib`

For **PostgreSQL** copy:

- the directory `packages/db`
- `packages/config/src/database.ts`
- `db.ts` and `storage.ts` from `packages/backend/src/lib`, and delete `db.test.ts` and
  `migrations.ts` if SQLite was here
- `acceptance-database.ts`, `acceptance-database.test.ts` and `declared-database.test.ts`
  from `scripts`
- the scripts `generate` and `db:*` from `package.json`, and the two dependencies with
  `db` and `adapter-pg` in their names from `packages/backend/package.json`
- the line with `generated` from `.gitignore`
- the lines about the database at the end of `.env.example`, into the same file here and
  into `.env`
- `build.artifacts`, `requires` and `release` from `project.json`

Then, for either of them, take `docs/DATABASE.md` and `docs/ADDING_A_FEATURE.md` from the new
project, and the section "Database" of `README.md` and `AGENTS.md`. They describe the database
that is there. Finish with:

```bash
bun install
bun run gen:declaration
```

Write the table and the store of each feature again by step 3 of
[`docs/ADDING_A_FEATURE.md`](ADDING_A_FEATURE.md) in the new project: that step is written
for its database. Nothing else in the features changes. Check with `bun run check` and
`bun run test`.

## From SQLite to PostgreSQL, with the data

Do the previous section first and run `bun run db:migrate --name first`, so that
PostgreSQL has the tables. Then stop the server and copy the rows, one block for each
table. For the guestbook:

```ts
// scripts/copy-data.ts, run once: bun scripts/copy-data.ts .data/app.sqlite
import { Database } from 'bun:sqlite';
import { prisma } from '../packages/backend/src/lib/db';

const old = new Database(process.argv[2], { readonly: true });
const rows = old
  .query<{ id: string; name: string; message: string; createdAt: string }, []>(
    'SELECT id, name, message, created_at AS createdAt FROM guestbook',
  )
  .all();
const { count } = await prisma.guestbookEntry.createMany({
  data: rows.map((row) => ({ ...row, createdAt: new Date(row.createdAt) })),
  skipDuplicates: true,
});
console.log(`${count} of ${rows.length} entries copied`);
await prisma.$disconnect();
```

It only reads the old file, so it can run again: a row that is already there is skipped.
Keep the file until the new database has been checked.
