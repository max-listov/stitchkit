# Application agent guide

This repository is a generated StitchKit application. It is not the StitchKit
framework source repository.

## Architecture

- `packages/shared` owns named Zod schemas, inferred DTO types, HTTP contracts
  and realtime event definitions. It has no database, server or browser imports.
- `packages/backend` implements contracts, composes the registered surface and
  owns application policy. Routes remain thin transport boundaries.
- `packages/frontend` owns Next.js pages, typed clients, query/mutation hooks and
  cache reactions.
- `packages/config/src/variables.ts` is the only declaration of an environment
  variable (`defineEnv` from `stitchkit/env`). `server.ts` loads it,
  `frontend/src/env-definition.ts` picks the web role's variables from it
  (`next.config.ts` checks them with `loadEnvForBundler`), and the
  declaration's `env.variables` is derived from it — never restated. Code reads
  configuration from `env`, never from `process.env`; `.env` is read by
  `readEnvFile`, and `bunfig.toml` keeps Bun from loading it first.
- `project.json` is the only place this project describes itself. It is written
  by machine — the scaffolder stamps the identity, `bun run gen:declaration`
  derives `env.variables` — so the formatter leaves it alone and
  `scripts/declaration.test.ts` is what checks it.
- Two things are generated from it and must not be hand-edited:
  `packages/config/src/app-identity.generated.ts` and the `env.variables` block
  of `project.json`. Run `bun run gen:declaration` after changing a role or
  environment variable. It holds nothing that differs between two deployments;
  those are named there by variable and supplied by the place.
- `scripts/roles.ts` starts the declared roles for `bun run dev`, `bun run start` and
  `bun run acceptance:local`. A new role is covered by declaring it.
- `packages/config/src/addresses.ts` is the only reader of the address variables. Ask
  it for an address; never build one from a port.

Dependencies point inward: frontend/backend → shared; backend → config.
Shared never imports an application runtime package.

## Database

This project has none. [`docs/DATABASE.md`](docs/DATABASE.md) says how one is added; do not
invent another way to keep data.

## Required patterns

- Define each runtime DTO as a named Zod schema in `packages/shared/src/schemas`.
- Reference schemas from a separate contract module; never inline `z.object()`
  inside `defineContract`.
- Implement one service method per contract operation and register the feature
  once in `packages/backend/src/features.ts`.
- A page that has to stay current watches a read of its feature over the one socket
  (`watched` in `packages/backend/src/lib/feature.ts`). It does not poll.
- Use StitchKit's typed browser client, and react-query-kit hooks where a cache is
  needed; do not rebuild endpoint URLs, query keys or error envelopes by hand.
- Use Socket.IO through a shared realtime contract and StitchKit wrappers.
  Authentication, authorization and room membership remain application policy.
- Keep the queries of a feature in one file, `<feature>-store.ts` beside it. The rest of the
  feature does not know which database is inside.
- Keep `BIND_HOST` at its loopback
  default unless network exposure is an explicit requirement.
- Extend runtime smoke with an explicit typed probe for operations whose handler
  behavior matters. Generic OpenAPI/MCP discovery checks are already derived.

Do not duplicate DTOs, copy StitchKit internals, add raw routes for operations a
contract can express, or create compatibility aliases. Fix framework gaps in
StitchKit rather than copying its implementation into this application.

## Workflow

[`docs/ADDING_A_FEATURE.md`](docs/ADDING_A_FEATURE.md) says what each part of the
project is for and builds the first page, table and form. Before handing work off, run:

```bash
bun run check
bun run lint
bun run test
bun run build
bun run acceptance:local
```

`acceptance:local` is part of the list because `runtime:smoke` and `e2e` check a
running deployment: it creates one of its own (isolated process groups, ephemeral ports,
a database and files of its own), runs both against it and destroys it. The gates write, so
they never get your data. **Never put a deployment in this list.** It applies the declared
migrations to the target database and activates a release; that is asked for on
purpose, and no gate performs it.

