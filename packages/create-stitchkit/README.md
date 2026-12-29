# create-stitchkit

Create the canonical StitchKit application. It needs **Bun ≥ 1.4** and nothing else.

```bash
bun create stitchkit my-app
cd my-app
bun run dev          # prints the address to open; Ctrl-C stops it
```

The generated Bun workspace contains a Next.js frontend, a separate StitchKit
API, typed shared contracts, Socket.IO, MCP, CLI tools and a complete production UI
system.

The command asks where the application keeps its data. A script or an agent answers with
a parameter, and without one gets SQLite:

| `--database` | Fits | To install |
|---|---|---|
| `none` | pages, or data that another service keeps | nothing |
| `sqlite` | one server: a site with a form, a small product, an internal tool | nothing |
| `postgres` | several servers or several programs over the same data | a PostgreSQL server |

The product code is the same with each of them. `docs/DATABASE.md` in the generated
project has the tables, the backup and the way from SQLite to PostgreSQL.

To start from a terminal coding agent instead:

```bash
bun create stitchkit my-agent --template agent
cd my-agent
cp .env.example .env
# Set OPENROUTER_API_KEY, then choose a live model in the terminal.
bun run dev
```

This opt-in profile is deliberately smaller. It composes the published headless
harness, Bun SQLite store, OpenRouter adapter, lazy filesystem skills and direct
coding tools behind an OpenTUI shell. Reads/search run directly; writes, edits,
patches and shell calls require a signed durable `Y`/`N` approval. `bun --watch`
restarts source while the ignored `.stitchkit/` directory retains conversation
and recovery state. The bounded startup picker reads current tool-capable models and their context
windows from OpenRouter instead of duplicating provider metadata in environment variables. The
workspace path is a containment boundary, not an OS sandbox.

To start from a long-polling Telegram bot:

```bash
bun create stitchkit my-bot --template telegram-bot
cd my-bot
cp .env.example .env
# Set BOT_TOKEN.
bun run dev
```

The bot is assembled from published primitives only: the bot's resources with
updates admitted by batch, a JSON journal, an SQLite database resource, an
optional operator channel and local Bot API files, and one entry point that
turns signals — and a poller that ended on its own — into a bounded shutdown.
Its product is `src/handlers.ts`.

To start from a service on the owner's machine that other programs call:

```bash
bun create stitchkit my-service --template local-service
cd my-service
cp .env.example .env
bun run dev
```

It opens no port. Programs connect over a private Unix socket with a key and a
policy, and the owner decides over a second one. The template has an SDK that
`bun run sdk:pack` packs for your other products, a command line, MCP tools, live
state, commands that run once and a journal, on SQLite. On a Mac, `bun run mac install` builds, signs and starts it under launchd,
and `bun run mac app` adds a menu bar app for the owner. There is no website and
no Postgres in it.

To start from a few public pages:

```bash
bun create stitchkit my-site --template site
cd my-site
bun run dev
```

It is a plain React project on Vite. Every page is built into a file with its text in
it, in several languages, with a sitemap and a card for messengers, and `dist` goes to
any file hosting. Texts, prices and photos stand apart from the layout, and `AGENTS.md`
says where. There is no StitchKit in it until it needs a server: `--with inquiries`, or
`bunx create-stitchkit add inquiries` later, adds a contact form, and the site then runs
as one process that keeps its inquiries in SQLite.

The default template uses one conventional `packages/*` namespace: `backend`, `frontend`,
`config` and `shared`, and `db` with PostgreSQL. The destination name becomes the generated slug;
`--display-name` sets the human title. Both are recorded once in
`project.json` — the generated project's **declaration**, the single
machine-readable statement it makes about itself — and drive package, process,
transport, UI and SEO identity.

The project is empty: one page with its name and a line that says whether the server
answers, pushed over the socket. There is nothing to delete before you begin.
`docs/ADDING_A_FEATURE.md` in the generated project says what each part is for and
builds the first page, table and form.

Two ready parts bring what most applications need, at the start or later:

```bash
bun create stitchkit corner-shop --with owner,inquiries
bunx create-stitchkit add inquiries
```

| Part | What it brings |
|---|---|
| `owner` | `/en/owner`, a page only you open, with one password and limited guessing |
| `inquiries` | `/en/contact` with a form, the list for the owner, and a message about a new one by Telegram, mail or to an address of yours. Needs a database, and brings `owner` |

The code is yours from then on: the fields, the words and the look are changed in the
project. In a project you already changed, the command finds the places by the lines around
them. When one is gone it writes nothing and prints the change for you to make.

A finished product to look at is a project of its own:

```bash
bun create stitchkit example-app --example showcase
bun create stitchkit example-app --example repository
```

`showcase` holds a notes board that every open tab sees at once, a catalogue of every
component under `/en/ui`, and an admin panel on invented data that runs in development
only. `repository` keeps one configurable GitHub repository in PostgreSQL, with a
Prisma-backed visibility enum that flows through the shared schema and the typed
client.

Every public page ships with localized metadata, canonical and language alternatives,
sitemap coverage and a generated Open Graph card.

A project of any template starts, checks, builds and runs in production by itself.
[StitchDevKit](https://github.com/max-listov/stitchdevkit) adds strict code rules to any
of them, and to the application also a development stand of its roles and releases. Take
it from the start with `--devkit`, or change your mind later:

```bash
bunx create-stitchkit devkit add
bunx create-stitchkit devkit remove
```

With PostgreSQL the server is yours, named in `DATABASE_URL`; the generated project does
not package or start one.

The generated workspace uses the StitchKit range declared once in the template
catalog and ships with the exact lockfile validated by this package. Framework
and scaffolder releases are independent: a new StitchKit version does not move
the starter until that target is deliberately updated and revalidated.
