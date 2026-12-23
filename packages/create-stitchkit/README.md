# create-stitchkit

Create the canonical StitchKit application. Before you start it needs
**Bun ≥ 1.4** and a reachable **PostgreSQL** server (the project owns its
schema, never the database process). `bun run dev` drives the local stand via
the unified `devkit` CLI (`devkit dev up`), `bun run dev:logs` follows role
output and `bun run dev:down` stops only this project's stand.

```bash
bun create stitchkit my-app
cd my-app
bun run env:ensure   # writes .env from .env.example
# Replace USER:PASSWORD in DATABASE_URL in .env with your PostgreSQL role.
bun run dev
```

The generated Bun workspace contains a Next.js frontend, a separate StitchKit
API, Prisma/PostgreSQL, typed shared contracts, Socket.IO, MCP, CLI tools and a
complete production UI system.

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
policy, and the owner decides over a second one. The template has an SDK, a
command line, MCP tools, live state, commands that run once and a journal, on
SQLite. On a Mac, `bun run mac install` builds, signs and starts it under launchd,
and `bun run mac app` adds a menu bar app for the owner. There is no website and
no Postgres in it.

The default template uses one conventional `packages/*` namespace: `backend`, `frontend`,
`config`, `db` and `shared`. The destination name becomes the generated slug;
`--display-name` sets the human title. Both are recorded once in
`project.json` — the generated project's **declaration**, the single
machine-readable statement it makes about itself — and drive package, process,
transport, UI and SEO identity.

The default scaffold carries no product of its own, but it is not empty. Its home
page holds one reference vertical feature — a notes board: schema, contract,
service, live channel, panel and the end-to-end check that a note posted in one
tab reaches another through the socket — beside the `/ui` catalogue and an admin
panel on fixture data that runs in development only. Replace the board with your
first feature; `docs/ADDING_A_FEATURE.md` in the generated project walks the same
slice, and its README lists what depends on the board.

To add the runnable repository example:

```bash
bun create stitchkit my-app --example repository
```

The optional example uses one configurable GitHub repository persisted through a
server-side PostgreSQL cache, including a Prisma-backed
visibility enum that flows through the shared schema and typed client. `/en/ui`
presents every reusable primitive and composition. Every public page ships with
localized metadata, canonical and language alternatives, sitemap coverage and a
generated Open Graph card.

The included `devkit.config.ts` declares the API and web roles with `defineApp`
(`stitchdevkit/app`) — without hardcoded ports or host paths — for both local
stands (`devkit dev`) and production releases (`devkit check`, `devkit deploy`).
PostgreSQL is supplied by the application environment through `DATABASE_URL`;
the generated project does not package or start a database runtime.

The generated workspace uses the StitchKit range declared once in the template
catalog and ships with the exact lockfile validated by this package. Framework
and scaffolder releases are independent: a new StitchKit version does not move
the starter until that target is deliberately updated and revalidated.
