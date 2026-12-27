---
title: "ADR 0399 — A new project chooses its database, and SQLite is the default"
description: "The starter is a project without a database and two layers over it: SQLite on StitchKit's own migrations, PostgreSQL on Prisma."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0399 — A new project chooses its database, and SQLite is the default

**Relations:** Serves **I8**. Extends [ADR 0066](0066-the-starter-template-is-the-development-workspace.md).

## Context

Every new application needed a PostgreSQL server before it could show its first page. A site with one form, a small product or an internal tool on one machine does not need a server, and the first thing a person did with a new project was to install one or to ask for a password.

Two smaller templates already kept their data in SQLite, one of them with StitchKit's migrations and one with `CREATE TABLE IF NOT EXISTS`, which cannot change a table that exists.

## Decision

`--database none|sqlite|postgres` chooses. On a terminal the scaffolder asks; without one it takes SQLite and says so. An example is written for one database and brings it.

The template itself has no database. A database is a layer laid over it, `databases/sqlite` or `databases/postgres`, and an example is laid over that. A layer states only what it adds: a file, lines at the end of one, fields of a JSON file or sections of a Markdown file. What the three projects share has one owner.

SQLite runs on `runSqliteMigrations` from `stitchkit/application`. PostgreSQL runs on Prisma. The features do not know which one is inside: a feature keeps its queries in one file, and that file is what a change of the database rewrites.

Prisma for both was the obvious alternative, because one schema language would cover them. It was measured on the same table, one insert and one read, Bun 1.4.5 and Prisma 7.10.1:

| | StitchKit migrations and `bun:sqlite` | Prisma with its SQLite adapter |
|---|---|---|
| Added to `node_modules` | 0 | 347 MB |
| Start and first query | about 50 ms | about 117 ms |
| Memory after it | about 54 MB | about 107 MB |
| A migration whose second statement fails | rolled back, the data stays, the next start tries again | the first statement stays applied, and every later migration is refused until a person repairs the ledger |

The last row decided it. A small application has nobody who repairs a ledger.

## Alternatives

**PostgreSQL by default, SQLite on request.** The default is what a person meets who does not know the question yet. The one that works without a step is the right one for them, and the way to PostgreSQL is written down and changes one file of each feature.

**One query layer over both databases.** It would hide the difference in the place where it matters: types of columns, locks, what a transaction sees. An application that needs PostgreSQL usually needs it for exactly those.

**Three templates.** The frontend, the contracts, the scripts and the checks would exist three times and drift.

## Consequences

- A new application starts with `bun run dev` and nothing else on the machine.
- The PostgreSQL layer carries a lockfile of its own, written from the template's; a test holds the shared versions equal.
- The API role asks PostgreSQL before it answers. A server that is not there, a refused user, a missing database and a migration that has not run are one sentence each, with the step to take.
- SQLite is one file on one machine. A deployment that replaces the directory of the application has to name a path outside it in `DATABASE_PATH`.
- Moving from SQLite to PostgreSQL is a documented procedure and not a command: tables and queries are the product's own code.
