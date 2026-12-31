# Changelog

All notable changes to **create-stitchkit** are documented here. The scaffolder
has its own version and release line; the StitchKit range tested by its template
is declared in the template root catalog.

A release that changes the generated project in a way an existing project must
follow leads its entry with a **`### ⚠️ Breaking changes`** section. What else
has to happen — including the steps that touch a running machine — is in
[`UPGRADING.md`](./UPGRADING.md), because a changelog entry carrying an operator
step is overwritten by the next release.

## [Unreleased]

## [0.11.5] - 2026-12-31

New projects start on StitchKit 0.155.0, and their checks never get a port that a browser refuses to open.

### Changed

- Generated projects target `stitchkit@^0.155.0` ([upgrading](../../docs/guide/upgrading.md#released-migration-01550)).

### Fixed

- The form of inquiries works with StitchKit 0.155.0, whose queue of messages needs a store that can tell of a change.
- The ports that a project takes for its checks leave out 6679 too, which browsers and `fetch` refuse to open.

## [0.11.4] - 2026-12-29

A new local service gives other products a typed client, packed as an archive and proven in an empty project.

### Added

- The local service template packs `@<project>/sdk` with `bun run sdk:pack`. The archive in `dist/sdk` was installed in an empty project, imported in Node and Bun, and typechecked there.
  Its one entry is `create<Product>Client({ name, policy })`, named after `--display-name`. It opens nothing before the first call. The [guide](../../docs/guide/local-service.md#let-other-products-use-it) shows how one product uses another. ([ADR 0421](../../docs/decisions/0421-a-product-gives-other-products-its-client.md))

### Changed

- The command line and the MCP server of the local service template use that client. It takes the place of `connect({ program })`.
- A new application starts on StitchKit 0.154.0, and a new terminal agent on `stitchkit-tui` 0.6.5. An existing project moves by the [migration guide](../../docs/guide/upgrading.md).

### Fixed

- The client of the local service template no longer reads `STATE_DIR`. Inside another product that variable names the folder of that product, and the service was not found.
- A program of the local service template may have any name: `../panel` no longer puts its key outside the folder of the keys.
- `bun run build` of the local service template no longer puts Bun's unfinished program, about 100 MB, into the root of the repository: it compiles from `dist`, which Git ignores.

## [0.11.3] - 2026-12-27

A new project starts empty and with nothing to install, on SQLite, on PostgreSQL or without a database.

### Added

- `--database none|sqlite|postgres` chooses where a new application keeps its data. On a terminal the command asks.
  The default is SQLite: one file, no server, migrations applied when the application starts. [`docs/DATABASE.md`](template/docs/DATABASE.md) compares them and describes the way from SQLite to PostgreSQL. ([ADR 0399](../../docs/decisions/0399-a-new-project-chooses-its-database.md))
- An application on PostgreSQL that cannot have it says why in one sentence with the step to take, and does not start.
  It covers a server that does not answer, a refused user, a missing database and a migration that has not run.
- `bun run start` runs the built application, both roles in one terminal.
- `--devkit` creates a project with StitchDevKit, and `create-stitchkit devkit add` and `devkit remove` change one that exists.
  They write the strict rules, `devkit.config.ts` and `.passport.json`, and take them out again. The code and `.env` stay as they are.
- `--template site` creates a few public pages: plain React, built into ready files that any web server gives out.
  Every page has its text in the HTML, in several languages, with a sitemap, a card for messengers and a page for an unknown address. `--with inquiries` or `create-stitchkit add inquiries` adds a contact form, and the site then runs as one process. ([ADR 0402](../../docs/decisions/0402-a-site-of-a-few-pages-is-ready-files.md))
- `--example showcase` creates the notes board, the catalogue of components and the admin panel, which a new project had in it before.
- The home page of a new project says whether the server answers, and hears it over the socket. A server that stops says so before it goes.
- `bun run env:ports` moves a project to two free ports.
- `--with owner,inquiries` and `create-stitchkit add <part>` bring ready parts, to a new project or to one you already changed.
  `owner` is a page one person opens with a password. `inquiries` is a contact form, its list for the owner, and a message about a new one by Telegram, mail or to an address of yours. A message that does not go out is tried again, also after a restart. ([ADR 0401](../../docs/decisions/0401-a-ready-part-is-code-a-project-owns.md))
- `useForm` in a new project checks a form by the schema of the server and puts each error beside its field.
  It moves the focus to the first wrong one, keeps what was typed, and sends the same key again when an answer was lost.

### Changed

- A new project starts on StitchKit 0.152.0, `--template agent` on `stitchkit-tui` 0.6.3, and `--devkit` pins `stitchdevkit@0.334.0` with `sqlite()` release backups for SQLite applications.
- A new application no longer needs PostgreSQL. To get what the previous version created, add `--database postgres`.
- `--template telegram-bot` changes its tables by migrations. `CREATE TABLE IF NOT EXISTS` could not change one that exists.
- A new project has no demo in it: one page with its name, no board, no catalogue and no admin panel.
  [`docs/ADDING_A_FEATURE.md`](template/docs/ADDING_A_FEATURE.md) says what each part is for and builds the first page, table and form. A feature is one entry in `packages/backend/src/features.ts`.
- A new project has no StitchDevKit in it. Every template starts, checks, builds and runs without it.
  `bun run lint` applies the recommended rules of Biome; `--devkit` brings the strict ones back. The scripts that only called `devkit` are gone: call `devkit dev up`, `devkit check` and `devkit deploy` directly.
- `bun run dev` runs both roles in the terminal, without services and without root on Linux.
  It starts a role again when it dies, prints the addresses once both answer and stops them on Ctrl-C. It does not start on a port that another program holds, and names what to do.
- `.env` of a new application holds two ports and no address. The addresses follow from them.
  A deployment names its own in `API_URL`, `WEB_PUBLIC_URL` and `API_PUBLIC_URL`, in place of `INTERNAL_API_URL`, `PUBLIC_WEB_ORIGIN`, `PUBLIC_API_ORIGIN`, `PUBLIC_REALTIME_ORIGIN` and `CORS_ORIGIN`.
- `--template local-service` starts the service as `<slug>-service` under a `<slug>-launcher` that holds its rights in macOS and starts nothing but `serve`.
  The service was the main program of its app, and `BUN_BE_BUN=1` made it run any file with those rights. `bun run mac install` moves an installed service.

### Fixed

- `bun run check`, `bun run test` and `bun run build` in a new application no longer write `.env`, which stopped a StitchDevKit release during its gates.
- A new application answers at its own address when a supervisor gives its roles other ports than `.env` names.
  The page refused its address and `/api` answered 500.
- A role of a new application ends at once when it is stopped in development. It waited 30 seconds, because the API closed everything and `bun --watch` went on.
- A new application keeps its build after it ran. A file that a role writes to `.data` made the build look older than the source.
- The roles of an acceptance run never get one port for both.
- The font of a new project has Cyrillic letters.
- The application opens at `localhost` as well as at `127.0.0.1`, with its live channel.

## [0.11.2] - 2026-12-25

The Mac app of a new local service builds on a Mac without Xcode.

### Changed

- A new project starts on StitchKit 0.151.1.

### Fixed

- The Mac app of the local service template builds with the Command Line Tools alone, without Xcode.
  `OwnerApp.swift` used `@State`, which the macOS 27 SDK made a macro whose plugin only Xcode has.

## [0.11.1] - 2026-12-24

The service of the local service template no longer shows up as a second app.

### Changed

- `--template local-service` keeps the app of the service in `~/.local/libexec`, and `bun run mac install` moves an installed one there.
- A new project starts on StitchKit 0.151.0, and `--template agent` on `stitchkit-tui` 0.6.2.
- The mascot of a new project is a sharper picture.

## [0.11.0] - 2026-12-23

Start a service on the owner's machine that other programs call over a private socket.

### Added

- `--template local-service` makes a service without a port, a website or Postgres ([guide](../../docs/guide/local-service.md)).
  - Programs connect with a key and a policy over one Unix socket; the owner decides over another.
  - It has an SDK, a command line, MCP tools, live state, commands that run once and a journal, on SQLite.
  - On a Mac, `bun run mac install` runs it under launchd as a signed app, and `bun run mac app` adds a menu bar app for the owner.
- Every template starts on the strict profile of StitchDevKit: `bun run lint` checks the shared format and all of its rules from the first commit.
  - `.passport.json` declares the profile and the boundaries, `biome.json` extends the preset, and `.devkit/plugins` holds the rules that depend on them.
  - `devkit quality connect strict` does the same in a project generated earlier.

### Changed

- Generated projects target `stitchkit@^0.150.1` and format at 90 columns ([upgrading](../../docs/guide/upgrading.md)).
- The table of the component catalogue selects, sorts, searches and pages through the helpers it shows.

### Removed

- Parts of the starter that nothing in it used: `useInfiniteScroll`, `useIsTouchDevice`, `formatPrice`, `formatRelativeTime`, `SidebarFooterLink`, the submenus of the dropdown and the footer of the table.

### Fixed

- The `agent` template installs the `stitchkit-tui` that is made for its `stitchkit`: `^0.6.1` instead of `^0.5.19`.
  A new project got 0.5.22, which accepts `stitchkit@^0.148.0`, beside a newer framework. In a project generated earlier, set `stitchkit-tui` to `^0.6.1` when you move to `stitchkit@^0.150.0`.

## [0.10.3] - 2026-12-23

Generate projects on StitchKit 0.149.0, written in English throughout, with German as the second interface language.

### Changed

- Generated projects target `stitchkit@^0.149.0`, which installs products from signed releases and keeps closed diagnostic journal files compressed ([upgrading](../../docs/guide/upgrading.md)).
- Generated projects pin `stitchdevkit@0.324.1`, whose quality check also refuses owner home paths and CommonJS path globals in ES modules.
- A generated project speaks English and German instead of English and Russian.
  - The second language is there to prove switching: `messages/de.json`, the locale list, the menu, SEO texts and dates. Replace it with the one your product needs.
- Comments of the interface components are in English.

## [0.10.2] - 2026-12-20

Generate projects on StitchKit 0.148.0 and StitchDevKit 0.322.0 with watch-safe devkit prisma generate.

### Changed

- Generated projects target `stitchkit@^0.148.0`, reading `project.json` directly with `parseProjectDeclaration` now that the version 1 compatibility window is closed ([upgrading](../../docs/guide/upgrading.md)).
- Generated projects pin `stitchdevkit@0.322.0` and run `devkit prisma generate` in `packages/db/package.json` instead of raw `bunx prisma generate`, giving every scaffolded application schema fingerprinting, no-op skips, and watch-safe atomic client replacement out of the box.

## [0.10.1] - 2026-12-18

Generate projects on StitchKit 0.147.0, whose acceptance stand skips a role that has no production command.

### Changed

- Generated projects target `stitchkit@^0.147.0`, where a role in `project.json` names only the modes it runs in ([upgrading](../../docs/guide/upgrading.md)).
- The local acceptance stand starts only the roles that name a production command and waits only for those, so a role declared for development alone, such as a bundler's development server, no longer stops it.

## [0.10.0] - 2026-12-17

Generate projects on StitchKit 0.146.0 that declare their environment with stitchkit/env and mark secrets in project.json version 2.

### ⚠️ Breaking changes

**Who must act:** every application-template project that moves to `stitchkit@^0.146.0`, whose `scripts/declaration.ts` no longer compiles against declaration version 2; agent and telegram-bot projects before the StitchKit release that stops reading version 1 ([migration](./UPGRADING.md#declaration-version-2)).

- A generated `project.json` is declaration version 2: every variable states whether its value is secret, and `DATABASE_URL` is marked `secret()` because its address carries the password.
  - `scripts/declaration.ts` renders the variables with `declareEnvVariables(applicationEnv)` and writes `schemaVersion: PROJECT_DECLARATION_SCHEMA_VERSION`; the agent and telegram-bot templates declare `OPENROUTER_API_KEY` and `BOT_TOKEN` secret.
  - Before: `"schemaVersion": 1` and `{ "name": "DATABASE_URL", "shape": "url", "required": true }`. After: `"schemaVersion": 2` and `{ "name": "DATABASE_URL", "shape": "url", "required": true, "secret": true }`.
  - The scaffolder refuses a template whose `project.json` is older than version 2.

### Changed

- A generated project pins `stitchdevkit@0.317.0`: a library tree reaches it for a trial with `devkit preview try` and leaves with `devkit preview restore`, manifests and lockfile given back byte for byte.
- The starter catalog tracks `stitchkit@^0.146.0`, and the application template declares its environment with `defineEnv` from `stitchkit/env` instead of `@t3-oss/env-core` and `@t3-oss/env-nextjs`.
  - `packages/config/src/variables.ts` exports `applicationEnv`; the API role loads it, and the tooling scripts declare theirs the same way.
  - The web role picks its variables in `packages/frontend/src/env-definition.ts`; `next.config.ts` checks them with `loadEnvForBundler` and hands the Next process the root `.env`'s declared values, so `src/env.ts` is `webEnv.load()`.
  - `.env` is read with `readEnvFile(path)` by one strict grammar, and the process environment wins over the file. A line the grammar refuses stops the role at startup, naming the line number; `dotenv` is gone from the manifests.
  - `env.variables` in `project.json` comes from `declareEnvVariables`, and `scripts/env-variables.ts` is gone.
  - `childEnvironment` is gone: `env` never writes the process environment, so a child gets its values from `env`.
  - Existing projects may take the same change; check every `.env` against the grammar first ([`UPGRADING.md`](./UPGRADING.md#environment-from-stitchkit-env)).

### Fixed

- A `$` in a value of a generated project's `.env` reaches the application as written. Bun loaded the file into every command run from the project root and expanded `$`, so `PASSWORD=p$ss` arrived as `p`; the template's `bunfig.toml` now sets `env = false`.

## [0.9.9] - 2026-12-16

Generate projects with StitchKit 0.145.1, whose MCP streams stay open on Bun, and make the browser tests wait for the rendered card.

### Changed

- The starter catalog tracks `stitchkit@^0.145.1`: a generated MCP surface keeps quiet streams and long tool calls open on `Bun.serve`, and a replaced macOS application leaves no stale LaunchServices record.

### Fixed

- The theme test of a generated application and the realtime test of the repository example no longer fail at random when they meet the hidden server copy of a card during streaming.

## [0.9.8] - 2026-12-16

Give every local acceptance run its own board store, and take the API proxy and trust fence of a generated application from StitchKit 0.145.0.

### Added

- `bun run acceptance:local` passes its arguments to `e2e`, for example `--project=chromium`.

### Changed

- The starter catalog tracks `stitchkit@^0.145.0`, the agent template uses `stitchkit-tui@^0.5.19`, and the application template uses `forwardToApi` from `stitchkit/http` and `createTrustFenceFromEnv` from `stitchkit/server` instead of its own copies.
  - The web role now passes `sec-fetch-site` on and answers `400` to a path that starts with `//`.
  - A malformed or empty entry in `TRUSTED_HOSTS`, `CORS_ORIGIN`, `PUBLIC_WEB_ORIGIN` or `PUBLIC_WEB_HOSTS` stops a fenced API role at startup.
  - `api-proxy.ts` and `trusted-origins.ts` are gone. Existing projects may take the same change ([`UPGRADING.md`](./UPGRADING.md#proxy-and-fence-from-the-library)).

### Fixed

- `bun run acceptance:local` in the application template keeps the board's SQLite file in a temporary directory of the run instead of the path `.env` names or `.data/` inside the checkout.
  - The gate no longer writes notes into a board someone uses, and no longer makes the artifact it just checked stale.
  - The directory goes when the roles stop: after success, a failure, `SIGINT`, `SIGTERM` or `SIGHUP`. An interrupted run now stops its roles too.
  - Existing projects may take the same change ([`UPGRADING.md`](./UPGRADING.md#acceptance-owns-its-board-store)).

## [0.9.7] - 2026-12-12

Generate projects with StitchKit 0.143.0 and run agent and Telegram type checks with TypeScript 7.

### Changed

- The starter catalog tracks `stitchkit@^0.143.0` and the agent template uses `stitchkit-tui@^0.5.17`. The agent and Telegram templates run `check` directly with TypeScript 7 and no longer require a separate native preview.

## [0.9.6] - 2026-12-05

### Changed

- The starter catalog moves to `stitchkit@^0.138.0` and its lockfile resolves the published 0.138.0; the application template (`blank` and `repository` variants) now enables `operationEffects: true` in `packages/backend/src/tool-surface.ts` so `assertToolSurface` requires explicit `effect: 'read' | 'write'` declarations on every non-`GET`/`HEAD` operation. Existing projects may adopt the same gate ([`UPGRADING.md`](./UPGRADING.md#operation-effects-gate)).

## [0.9.5] - 2026-12-05

### Changed

- The starter catalog moves to `stitchkit@^0.137.1` and its lockfile resolves the published 0.137.1; the application template (`blank` and `repository` variants) now includes a default tool-surface gate test (`packages/backend/src/tool-surface.test.ts`, `packages/backend/src/tool-surface.ts`), committed ratchet baseline (`packages/backend/src/tool-surface.baseline.json`), and `bun run surface:ratchet` (`scripts/tool-surface-baseline.ts`) backed by `assertToolSurface`, `computeToolSurfaceRatchet`, and `writeToolSurfaceBaseline` from `stitchkit/testing` (with 3-transport HTTP/AGENT/CLI parity in `--example repository`). Existing projects may adopt the same gate ([`UPGRADING.md`](./UPGRADING.md#tool-surface-gates)).

## [0.9.4] - 2026-12-04

### Changed

- The starter catalog moves to `stitchkit@^0.136.8` and its lockfile resolves the published 0.136.8; `packages/backend/src/lib/db.ts` now wraps `PrismaPg` with `withSerializedPrismaTransactions(new PrismaPg(postgresConnectionConfig(env.DATABASE_URL)))` from `stitchkit/postgres` so interactive Prisma 7 transactions serialize statements on one `pg.Client` and enforce `TimeZone=UTC` safely even when `DATABASE_URL` carries `?options=`. Existing projects may adopt the same edit ([`UPGRADING.md`](./UPGRADING.md#serialized-pg-adapter)).

## [0.9.3] - 2026-12-02

### Changed

- The starter catalog moves to `stitchkit@^0.136.3` and its lockfile resolves the published 0.136.3: a new project gets transient `peers.client` chunk-load retries on realtime reconnect (`0.136.3`) and out-of-tree temporary declaration tsconfigs in `buildClientPackage` (`0.136.2`).

### Fixed

- The application starter (`blank` and `repository` variants) now centers its hero section safely (`my-auto` inside `min-h-full` and `h-svh overflow-y-auto`, with `relative z-10` on `<header>`) instead of clamping `<main>` with `lg:overflow-hidden` and unsafe `justify-center` + `lg:min-h-0`. On shorter desktop viewports (such as 1280×720 in WebKit) or taller localized copy / live board notes, the hero `<h1>` no longer overflows upward over `<header>` and blocks clicks on the `Change language` control.
- The application starter's mobile viewport e2e test (`e2e/starter.spec.ts`) now queries the visible `main` landmark (`getByRole('main')` with `data-testid="catalogue-content"` and a visibility assertion) instead of raw `getByTestId('catalogue-content')`, preventing transient strict-mode violations when Next.js SSR streaming briefly renders a hidden duplicate node in the DOM.

## [0.9.2] - 2026-12-01

### Changed

- The starter catalog moves to `stitchkit@^0.136.1` and its lockfile resolves the published 0.136.1: a new project's agent tools now reach the model as `JSON.stringify` writes their output, where an optional field left `undefined` used to replace the whole result with a placeholder.

## [0.9.1] - 2026-12-01

### Changed

- The starter's `src/i18n/request.ts` reads the locale from `next/root-params` (`rootParams.locale()`), as next-intl 4.16 recommends, instead of the deprecated `requestLocale`; a locale passed explicitly (`getTranslations({ locale })`) still takes its place, and an unsupported one is `notFound()`. One `localeParam` (`src/i18n/locale-param.ts`) now reads the `[locale]` segment for the request config, the layout, the pages and their metadata, so an unsupported locale such as `/de` is a plain 404 instead of a `ZodError` thrown from the page's `generateMetadata`. A new e2e test switches the locale both ways through the language menu and requests an unsupported one.
- Standardized all `StitchKit` branding across package metadata, CLI help text, generated app identity (`StitchKit Starter`), starter UI pages/catalogue, agent/telegram-bot templates, and guides to two-capital `StitchKit` / lowercase `stitchkit`.
- Updated the starter catalog to `stitchkit@^0.136.0` and the agent template catalog to `stitchkit-tui@^0.5.9`, and refreshed the dependencies of the starter and both templates to their latest stable releases (Biome 2.6.9, grammy 1.48, @opentui 0.9.10, next-intl 4.16.2, recharts 3.11.3, oxc-parser 0.160, react-query-kit 3.4.1, ai 7.0.185, Tabler icons 3.54); Prisma stays on 7.10.1 because 8.x is published only as a release candidate.
- The application starter no longer depends on `ai`: `scripts/surface-snapshot.ts` discovers the agent surface with the peer-free `mountAgentTools` from `stitchkit/tools` instead of `mountAgent` from `stitchkit/tools/agent`, and `packages/backend` drops `ai` from its dependencies. An existing project may do the same: replace `import { mountAgent } from 'stitchkit/tools/agent'` with `import { mountAgentTools } from 'stitchkit/tools'` in `scripts/surface-snapshot.ts` and remove `ai` unless other code imports it.
- The scaffolder's refusals are one readable line: a directory name that cannot be a slug (`My App`) says so with the accepted form instead of printing the raw Zod issue array, and an unknown `--template`, `--example` or missing value lists the accepted values (`Unknown template: bot (choose one of: application, agent, telegram-bot)`). The steps printed after generation follow the template and flags: `bun install` after `--no-install`, `bun run env:ensure` for the application, and `cp .env.example .env` naming the required variables the example leaves blank (`OPENROUTER_API_KEY`, `BOT_TOKEN`) for the agent and Telegram bot templates.
- The application starter's development loop names only its own processes. `bun run dev` no longer prints PM2's table of every process on the machine (nor `{ msg: 'pong' }`); once both roles answer it prints their addresses, their PM2 names and the two new scripts: `bun run dev:logs` follows this application's roles and `bun run dev:stop` removes them from PM2 — by the names the declaration gives them, never another project's. `dev` checks only the variables the application declares for the example `USER:PASSWORD`, so the `ACCEPTANCE_DATABASE_URL` placeholder no longer stops it; `acceptance:local` still needs its own database. `bun run test` is one `bun test ./scripts ./packages` run instead of per-package `bun test --pass-with-no-tests` scripts that printed `error: 0 test files matching …` for packages without tests, and the shutdown test captures the failure it provokes instead of printing `pool already gone`. The create-stitchkit README names Bun, PostgreSQL and PM2 before the first command. An existing project may adopt it by copying `scripts/dev.ts`, `scripts/local-env.ts` and the `dev:logs`/`dev:stop`/`test` scripts from a fresh scaffold.

### Fixed

- The agent template starts from the documented `cp .env.example .env`: a blank optional variable (`OPENROUTER_MODEL=`) now reads as unset instead of failing with `Missing or invalid configuration: OPENROUTER_MODEL`, and a missing or blank `OPENROUTER_API_KEY` says where to create one (`https://openrouter.ai/settings/keys`) and that it goes in `.env`.
- The Telegram bot template reports a configuration problem as one readable line and exits 1: a missing `BOT_TOKEN` (no `.env` at all) no longer prints a raw `ZodError` but the same `@BotFather` hint as a blank one, and every invalid variable is named. A token Telegram refuses at start (401) is one journal line, `Telegram rejected BOT_TOKEN (401 Unauthorized) …`, instead of two `GrammyError` stack traces; `src/application.ts` exports `isRejectedBotToken` for it.

## [0.9.0] - 2026-11-28

### ⚠️ Breaking changes

**Who must act:** every project scaffolded from an earlier `create-stitchkit --template agent` release that upgrades to `stitchkit@^0.134.0` and still wires `AgentLanguageModelProvider`, `model: provider.create(...)`, `mountAgent` from `stitchkit/tools/agent`, or `ai` / `@openrouter/ai-sdk-provider` in `src/runtime.ts` and `tests/runtime.test.ts` ([migration](./UPGRADING.md#native-agent-runtime)).

- Migrated `templates/agent` to the peer-free native agent runtime (`stitchkit@^0.134.0` and `stitchkit-tui@^0.5.7`), removing `ai` and `@openrouter/ai-sdk-provider` from the generated agent template and replacing `AgentLanguageModelProvider` / `model: provider.create(...)` / `mountAgent` / `MockLanguageModelV4` with `AgentModelDriverFactory` / `driver: provider.create(...)` / `mountAgentTools` from `stitchkit/tools` / `createScriptedModelDriver` from `stitchkit/agent-runtime/testing`. Before: `model: provider.create(entry.descriptor.modelId)` and `mountAgent([], { runtimeTools, access })`. After: `driver: provider.create(entry.descriptor.modelId)` and `mountAgentTools({ runtimeTools, access })`. Existing agent-template projects adopt it by [`UPGRADING.md`](./UPGRADING.md#native-agent-runtime).
- Updated the starter catalog to `stitchkit@^0.134.0` and the agent template catalog to `stitchkit-tui@^0.5.7`.

### Changed

- The starter's mascot and favicon (`public/mascot-stitch.png`, `public/favicon/mascot-stitch.png`) are the new Stitchkit avatar: a felt ball of blue yarn with a golden needle, on a transparent background, 256 and 64 px instead of a 2048 px image drawn at 32 px.

## [0.8.2] - 2026-11-26

### Changed

- Updated the starter catalog to `stitchkit@^0.130.0` and the agent template catalog to `stitchkit-tui@^0.5.3`.

## [0.8.1] - 2026-11-25

### Changed

- Updated the starter catalog to `stitchkit@^0.129.0` and the agent template catalog to `stitchkit-tui@^0.5.2`.

## [0.8.0] - 2026-11-25

### ⚠️ Breaking changes

**Who must act:** every project scaffolded from an earlier `create-stitchkit` release that upgrades to `stitchkit@^0.128.0`, still carries `identity.version` in `project.json` or duplicate `"version"` fields in private workspace `packages/*/package.json`, or reads `appDeclaration.identity.version` in `packages/backend/src/{cli,index}.ts` ([migration](./UPGRADING.md#single-root-version)).

- Removed `identity.version` from all template `project.json` files (`template/`, `examples/repository/`, `templates/agent/`, `templates/telegram-bot/`), `packages/config/src/app-identity.generated.ts`, and `createApplicationIdentity()`, and removed duplicate `"version": "0.1.0"` fields from all private workspace subpackages (`template/packages/{backend,config,db,frontend,shared}/package.json`). The root `package.json` is now the single version source, exported as `appVersion` from `packages/config/src/declaration.ts` and passed to `createCli`, `createMcpHandler` (`serverInfo.version`), and `generateOpenApiDocument` (`info.version`). Before: `version: appDeclaration.identity.version`. After: `version: appVersion`. Existing projects adopt it by [`UPGRADING.md`](./UPGRADING.md#single-root-version).
- Updated the starter catalog to `stitchkit@^0.128.0` and the agent template catalog to `stitchkit-tui@^0.5.1`.

## [0.7.0] - 2026-11-25

### ⚠️ Breaking changes

**Who must act:** every project scaffolded from an earlier `create-stitchkit` release that still keeps local copies of `surface-manifest.ts` / `surface-conformance.ts` or mounts MCP, Agent or CLI tools without an explicit `access` policy ([migration](./UPGRADING.md#starter-uses-stitchkittesting-and-mandatory-tool-access)).

- Removed the local copies of the framework's surface manifest and conformance runner from
  the application template (`packages/backend/src/surface-manifest.ts`,
  `packages/backend/src/surface-manifest.test.ts`, and `scripts/surface-conformance.ts`).
  `scripts/surface-snapshot.ts` and `scripts/runtime-smoke.ts` now import
  `buildSurfaceManifest`, `assertSurfaceManifestSnapshot`, `assertSurfaceDiscovery`,
  `SurfaceManifestSchema`, and `runSurfaceProbes` directly from `stitchkit/testing`, and
  `packages/backend/src/surface.snapshot.json` uses the canonical `manifestVersion: 3`
  format. Before: `import { runSurfaceConformance } from './surface-conformance'`. After:
  `import { assertLiveSurface } from './surface-snapshot'` and
  `import { runSurfaceProbes } from 'stitchkit/testing'`. Existing projects adopt it by
  [`UPGRADING.md`](./UPGRADING.md#starter-uses-stitchkittesting-and-mandatory-tool-access).
- Updated tool mounts in the application and agent templates for mandatory `access` and
  `ToolNameEntry.expose`: `packages/backend/src/index.ts` passes `access: { open: 'public' }`
  to `createMcpHandler`, `packages/backend/src/cli.ts` passes
  `access: { open: 'local-operator' }` to `createCli`, `packages/backend/src/tools.ts` reads
  `tool.expose`, and `templates/agent/src/runtime.ts` passes
  `access: { gate: context.toolFenceLifecycle }` to `mountAgent`. Before:
  `createCli({ name, version, services })` and `mountAgent([], { runtimeTools, lifecycle: context.toolFenceLifecycle })`.
  After: `createCli({ name, version, services, access: { open: 'local-operator' } })` and
  `mountAgent([], { runtimeTools, access: { gate: context.toolFenceLifecycle } })`.

### Added

- Newly scaffolded projects record the `create-stitchkit` package version in `project.json`
  under `starter: { version }` (validated by `ProjectDeclarationSchema` in
  `stitchkit/declaration`).

### Fixed

- `acceptance:local` gives the realtime socket and the CORS admission this run's
  ephemeral ports. It moved every role to ephemeral ports but kept
  `PUBLIC_REALTIME_ORIGIN` and `CORS_ORIGIN` from `.env`, so on a machine where
  another process listened on 3210 or 3211 the browser under test opened that
  process's socket. The environment is built by `scripts/acceptance-environment.ts`,
  and a test refuses any variable of `.env.example` that would still name a
  deployment port. An existing project adopts it by
  [`UPGRADING.md`](./UPGRADING.md#acceptance-owns-every-address).
- The package and the projects generated from it no longer carry
  `.data/board.sqlite`, the reference board's local database, and a generated
  project ignores `.data/`. The documents describe the default scaffold as it is:
  one reference feature, a notes board, beside the `/ui` catalogue and an admin
  panel on fixture data, and the template README names what depends on the board.

## [0.6.23] - 2026-11-21

### Changed

- Generated projects resolve stitchkit 0.126.0. The backend's watch hub reads with
  `read({ operation })`: `createWatchHub` now passes one request carrying an `AbortSignal` that
  aborts when the last watcher leaves. An existing project adopts it by
  [`UPGRADING.md`](./UPGRADING.md#watch-hub-reads-one-request) and the stitchkit 0.126.0
  migration `watch-read-request` in `docs/guide/upgrading.md`, and from 0.125.0 the migration
  `cli-framework-option-command-names`: a CLI command named like a framework option (`--quiet`)
  is refused, and a leading framework flag before a native command in a CLI with a managed
  factory and no default command must move after it.
- The generator, the starter and both templates run on Bun 1.4.5; the agent template moves to
  `ai` 7.0.179 and OpenTUI 0.9.7, the telegram-bot template to `@types/bun` 1.4.5.

## [0.6.22] - 2026-11-17

### Changed

- Generated projects resolve stitchkit 0.124.2: a streaming endpoint reads the response of
  another runtime's fetch (`expo/fetch` in React Native). A project that builds or reads named
  MCP media blocks, maps `NOT_FOUND` to a missing route or tool, or reads stdout after
  `CLI_PRESENTATION_FAILED` follows the stitchkit 0.122.0, 0.123.0 and 0.124.0 migrations in
  `docs/guide/upgrading.md`.
- The generator, the starter and both templates check and format with Biome 2.6.8; the starter
  moves to Playwright 1.65.1, Next.js 16.4.6, TanStack Query 5.108, `next-intl` 4.15,
  `framer-motion` 14.14, Tailwind CSS 4.3.5, `@tabler/icons-react` 3.52, `ai` 7.0.173,
  `dotenv` 18.0.10 and `oxc-parser` 0.159, the agent template to `ai` 7.0.173.

### Fixed

- A generated agent project installs the `stitchkit-tui` its code is written for: the template
  declared `^0.1.1`, which resolves to 0.1.x only, while its code uses the 0.4 API. It now declares
  `^0.4.4` and the TUI's peers — `@opentui/core` and `@opentui/react` `^0.9.2`, `react` `^19.3.1` —
  as its own dependencies. An agent project generated earlier takes the same four lines into its
  `package.json` and runs `bun install`.

- A generated project keeps answering `not_found` for a request no route matches. Stitchkit
  answers such a request `UNKNOWN_OPERATION` where it used to answer `NOT_FOUND`, and the
  starter's error map now spells both as `not_found`; without the entry the framework's own code
  would reach clients. Existing projects adopt it by
  [`UPGRADING.md`](./UPGRADING.md#unknown-operation-keeps-the-not_found-wire-code).

## [0.6.21] - 2026-11-09

### Changed

- Generated projects resolve stitchkit 0.121.0. The agent starter's coding tools bound
  `search_files`, `glob` and `list_directory` work and report its coverage, and `run_command`
  refuses a missing, file or symlink `cwd` in words; a project that reads exact tool outputs or
  builds a complete `AgentCodingToolLimits` value follows the stitchkit 0.121.0 migration.

### Fixed

- A repeated `bun run dev` applies a changed `.env` to roles that are already running. PM2 keeps
  the CLI environment a role first started with and applies only an app's `env` block on
  `startOrReload --update-env`, so the generated supervision files now pass every variable
  `project.json` declares through each role's `env`; a value injected by the deployment still
  wins over the file, and `NODE_ENV` stays the file's run mode. Existing projects adopt it by the
  [migration](./UPGRADING.md#supervision-passes-declared-environment).

## [0.6.20] - 2026-11-05

### Changed

- Generated projects resolve stitchkit 0.120.0. The repository starter's surface conformance and
  the agent starter import `mountAgent` from `stitchkit/tools/agent`, where 0.120.0 moved it;
  `stitchkit/tools` itself now loads no optional peer. The recorded deferral of the starter head
  lane for 0.120.0 is removed.

## [0.6.19] - 2026-11-04

### Changed

- Generated projects resolve stitchkit 0.119.0 and the template's dependencies at their latest
  stable versions: Biome 2.6.5 (pinned to the version the scaffolder formats with), Playwright
  1.64.1, Next 16.4, framer-motion 14, `@wrksz/themes` 2, the MCP SDK 2.4 and Zod 4.6.7. The
  template's code needs no change for the 0.119.0 breaking items: it uses the no-config factory with
  literal endpoints, no tracking client and no GeoIP resolver.

### Fixed

- Shared contracts create their factory without configuration and declare HTTP exposure on each
  endpoint.
- Generated application workspaces use the destination slug as their package scope in manifests,
  imports, scripts, guides and the lockfile, including the repository example. Browser-boundary
  checks identify workspace packages by their manifests, so renaming a scope keeps the checks active.
- Scaffolding formats the completed project and organizes imports with its Biome configuration,
  including with `--no-install`, so scope length and sort order do not leave a failing lint check.
  The bounded formatter runs the native binary directly, so a timeout stops it before rollback.
- Agent and Telegram templates declare their own Biome dependency instead of inheriting a formatter
  from a parent directory or downloading an undeclared version.
- Template comments describe current constraints and their reasons rather than narrating edits.
- Local Agent and Telegram template dependencies link the current workspace rather than retaining a
  copied dependency snapshot. Both templates pin transitive Zod resolution to the repository's version
  so frozen installs keep one schema type identity.

## [0.6.18] - 2026-11-02

### Added

- `/en/admin`: an admin panel on fixture for development, with sections, roles, a table and a dialog, and no
  database. A production build drops it and its rows, which `bun run acceptance:local` proves on the built
  files. [`docs/ADMIN_MOCK.md`](examples/showcase/docs/ADMIN_MOCK.md) holds its addresses and the way off fixture.

### Fixed

- The web role's `/api` forwarding keeps a session and a download: `cookie`, `origin`, each `set-cookie`,
  `content-disposition`, `content-length` and `location` now pass.
- The component catalogue and `/openapi.json` answer 404 in production unless the deployment sets
  `SERVICE_SURFACES=open`. `bun run acceptance:local` proves both answers on one artifact.

## [0.6.17] - 2026-10-20

### Changed

- Generated projects track Stitchkit `^0.111.3`; the template lockfile resolves 0.111.3. The
  template uses none of the exports the 0.109.0, 0.110.0 and 0.111.0 breaking items change
  (`runCli`, the lifecycle termination schemas, `parseBody`, `mountOAuthProvider`), so its code is
  unchanged.

## [0.6.16] - 2026-10-06

### Changed

- Generated projects track Stitchkit `^0.108.0`; the template lockfile resolves 0.108.0. The
  template uses neither the Telegram send-failure reasons nor native packaging, so its code is
  unchanged.

## [0.6.15] - 2026-10-06

### Changed

- Generated projects track Stitchkit `^0.107.0`; the template lockfile resolves 0.107.0. The
  template uses neither native packaging nor a bundled Darwin loader, so its code is unchanged; a
  bundle of the generated backend now carries no path of the machine that built it.

## [0.6.14] - 2026-10-06

### Changed

- Generated projects track Stitchkit `^0.106.1`; the template lockfile resolves 0.106.1, which
  corrects the `COMMAND_CLEANUP` documentation and the `setsid -f` guide and changes no behaviour.

## [0.6.13] - 2026-10-06

### Changed

- Generated projects track Stitchkit `^0.106.0`; the template lockfile resolves 0.106.0. The
  template does not use `onLeaderSettled`, so the 0.106.0 migration needs no change in it.

## [0.6.12] - 2026-10-06

### Changed

- Generated projects track Stitchkit `^0.105.2`; the template lockfile resolves 0.105.2.

## [0.6.11] - 2026-10-06

### Changed

- Generated projects track Stitchkit `^0.105.1`; the template lockfile resolves 0.105.1.

## [0.6.10] - 2026-10-05

### Changed

- Generated projects track Stitchkit `^0.105.0`. The template's query-client test
  builds its `ApiError` values with named options (`{ status: 500 }`), which 0.105
  requires; a project that upgrades its own Stitchkit past 0.104 migrates the same
  way (see Stitchkit's upgrading guide).
- The Telegram-bot template's journal no longer passes a token pattern: with
  Stitchkit 0.101 every logger masks a bot token by shape and keeps the bot's
  id (`123456:[redacted]`), and an error's own fields reach the line.

## [0.6.9] — 2026-09-29

### Changed

- Generated projects track Stitchkit `^0.100.3`, which adds Telegram screens,
  message markup, webhook ownership and durable update intake, and keyboard
  layers for React.
- Generated projects pin `packageManager: bun@1.4.2`, the current Bun, in the
  full-stack, agent and Telegram-bot templates.

## [0.6.8] — 2026-09-28

### Changed

- Generated projects track Stitchkit `^0.100.1`. The catalog stayed on
  `^0.96.1` while 0.97.0–0.100.1 shipped, and on 0.x a caret never crosses a
  minor, so a new project started four minors behind. The generated code needs
  no change; what a project that grows past the new defaults must know — the
  finite watch capacities of 0.100.0 among them — is in Stitchkit's
  `docs/guide/upgrading.md`.

### Fixed

- The board keeps a note typed before the page hydrated. The text reached the
  input but not React's state, so Post stayed disabled over a filled field — a
  slow browser's end-to-end run timed out on it, and a person typing early saw
  the same.

## [0.6.7] — 2026-09-24

### Fixed

- **A bot from `--template telegram-bot` starts with an operators' chat.** With
  `OPERATOR_CHAT_ID` set, the optional `operator-channel` was one of the bot's
  dependencies, and the kernel refuses a required resource that depends on an
  optional one: the bot started without the chat and not with it. The channel
  now stands beside the bot and still drains on the way down; the template's
  test starts the graph with the chat and with local Bot API files. A bot
  generated from 0.6.5 or 0.6.6 moves the `operator-channel` resource out of the
  `dependsOn` it passes to `grammyBotResources` and into the application's
  `resources`.

### Changed

- Generated projects track Stitchkit `^0.96.1`, whose operator channel masks
  a bot token before a message leaves.

## [0.6.6] — 2026-09-24

### Fixed

- **A project from `--template agent` or `--template telegram-bot` installs.**
  The scaffolder rewrote their Stitchkit dependency to `catalog:` and wrote a
  root `catalog`, which Bun reads only in a workspace root, so `bun install`
  refused the generated project ("stitchkit@catalog: is not in the catalog").
  A project without `workspaces` now gets the range itself —
  `"stitchkit": "^0.96.0"` — and no catalog; the application template, a
  workspace, is unchanged. A project already generated from either template
  replaces each `"catalog:"` in its dependencies with the range from its
  `catalog` field and deletes that field.
- **A project from `--template agent` passes its own tests.** It mounts its
  agent with `stitchkit/tools`, whose optional peer
  `@modelcontextprotocol/server` the template did not declare; inside this
  repository the workspace supplied it. The template now depends on
  `@modelcontextprotocol/server` `^2.0.0`.
- A new lane generates both single-package templates the way a user does,
  installs them from the registry, and runs their check and tests — neither
  defect above could be seen by a lane that installs the template directory.

## [0.6.5] — 2026-09-24

### Added

- `--template telegram-bot` — a long-polling Telegram bot assembled from
  Stitchkit primitives: `grammyBotResources` (command menu, then polling with
  updates admitted by batch), the JSON journal, an SQLite database resource,
  an optional operator channel and local Bot API files, an entry point with
  signals and the one policy for a poller that ended on its own (shut down,
  exit 1), a `runtime-bindings.ts` where a deployment platform's state
  publisher attaches, and a lifecycle test against a stand-in for Telegram.
  Generated with `bun create stitchkit my-bot --template telegram-bot`.

### Changed

- Generated projects track Stitchkit `^0.96.0`, the release that ships the
  bot primitives the new template is built from.

## [0.6.4] — 2026-09-23

### Fixed

- **The board reaches the API on two local ports.** The base template's board
  posts to its own origin (`/api/…`), and the README said the web role forwards
  that — but the forwarding route lived only in the repository example, so a
  blank scaffold answered 404. The route
  (`packages/frontend/src/app/api/[...path]/route.ts`) is now in the base
  template, and says in words when `INTERNAL_API_URL` is unset.
- **The browser build carries the socket client.** The board passes
  `peers: { client: () => import('socket.io-client') }` to
  `createRealtimeClient`; without the literal loader the bundle had no
  `socket.io-client` and the page failed with "needs the socket.io-client peer".
- **The socket dials the API role in development.** `.env.example` now sets
  `INTERNAL_API_URL`, `PUBLIC_REALTIME_ORIGIN` and `CORS_ORIGIN` for the two
  local ports, and the repository example passes its realtime origin to the
  board. A two-tab browser test proves a note posted in one tab reaches the
  other in both variants.

### Changed

- **A scaffold starts on stitchkit 0.95.3**, whose watch client no longer drops
  the values of a restarted API. The template's range moves from `^0.94.0` to
  `^0.95.3`, over a lockfile resolving 0.95.3.

  A project generated from 0.6.3 adds the route file above, the `peers` line in
  `features/board/board-live.ts` and the three variables to its `.env`.

## [0.6.3] — 2026-09-23

### Changed

- **A scaffold starts on stitchkit 0.94.0.** The template's one framework range
  moves from `^0.90.7` to `^0.94.0`, over a lockfile resolving 0.94.0; the
  template itself needed no change for 0.91–0.94 beyond the example below.
- Updated the template's dependencies to their current compatible releases: AI
  SDK 7.0.111, Next.js 16.3.6, next-intl 4.14.6, TanStack Query 5.103.2,
  Tabler icons 3.48.0, framer-motion 13.4.1, dotenv 18.0.3, oxc-parser 0.151.0.
  `@wrksz/themes` stays on 1.x (2.0 is a breaking major) and Prisma on 7.x (8 is
  a release candidate).
- **The repository example names its tools in the `tool` group.** Stitchkit
  0.94.0 moved an endpoint's tool options into `tool: { name, … }` and refuses
  the old top-level `toolName` at startup, so the example's contract now writes
  `tool: { name: 'repository_read' }` and `tool: { name: 'repository_refresh' }`.
  A project generated from it that moves to 0.94.0 follows the framework's
  [upgrading guide](../../docs/guide/upgrading.md) — one codemod run.

## [0.6.2] — 2026-09-21

### Fixed

- **A scaffold installs the framework the manifest promises.** 0.6.1 rode in the
  same release train as stitchkit 0.90.6 and therefore shipped a lockfile
  resolving 0.90.5: a lockfile is written by an install, so it could not name a
  version that train had not published yet. Every scaffold from 0.6.1 got a
  framework one release behind the one its own range allowed. The template now
  targets `^0.90.7` over a lockfile resolving 0.90.7, and the framework's release
  machinery refuses that shape of train outright.

### Changed

- **The generated frontend takes its QueryClient from the framework.**
  `lib/query-client.ts` now calls `createQueryClientFactory` from
  `stitchkit/react` instead of restating it locally. The local copy spelled the
  query retry as a plain `1`, which retries an unauthorized, forbidden or invalid
  request exactly as eagerly as a network blip; the framework predicate retries
  server failures and network faults and leaves the rest alone. Request-local
  server identity, the browser singleton, pending dehydration and the
  no-retry-for-mutations rule are unchanged in behaviour. This is the cutover
  `UPGRADING.md` recorded under *Released migration: 0.6.1* — adopting it in a
  project you already own remains optional.

## [0.6.1] — 2026-09-20

### Changed

- **The generated frontend carries the canonical React Query runtime shape.**
  `lib/query-client.ts` owns request-local SSR identity, one browser singleton,
  pending dehydration, application `staleTime` and the retry policy a released
  core already lets it state — one retry for queries, none for mutations — with
  a test that keeps it there. It does not depend on an unreleased Stitchkit
  export; `UPGRADING.md` records the one-step cutover to
  `createQueryClientFactory` after the matching core release is available.
- **The generated workspace now targets Stitchkit `^0.90.5` and current stable
  dependencies.** Its root and agent lockfiles were regenerated independently while
  preserving the single `catalog.stitchkit` source and workspace `catalog:` links.

## [0.6.0] — 2026-09-02

The generated project stops being an empty frame with a to-do at the bottom of
the page. It ships **one vertical feature**, from schema to transport to UI —
and it was chosen so that every live primitive Stitchkit gained in 0.75–0.76 is
there because the feature needs it, not to demonstrate anything.

The demonstration is the second browser tab: post from it, and the first one
updates without asking. Nothing on that page polls, and nothing refetches after
a write.

### Added

- **A live board.** `board.list` is a watched read and `board.post` writes to it.
  Together they use, and only where they are needed:
  - `defineEvents` — one topic, `board.changed`, declared in `shared` because the
    server announces it and the browser subscribes to it;
  - `defineKeyspace` / `openKeyspace` over SQLite — notes are authoritative in
    memory and durable behind it, so a read in a handler needs no `await` and a
    restart loses nothing;
  - `createWatchHub` / `createWatchClient` — every browser asking the same
    question is **one read** on the server, re-run when the topic says the answer
    may have changed;
  - `createTrustFence` — installed on **both** lanes when `TRUSTED_HOSTS` is set,
    because the Socket.IO lane never reaches a lifecycle hook.

  The comments say which of these to reach for and, more usefully, when not to:
  a keyspace is for a small bounded set the process wants synchronously, and the
  moment a thing wants queries, relations or unbounded growth it is a database
  row and Prisma is already there for it.

- **Two environment variables**, both declared in the one place the project
  declares variables: `BOARD_STORE_PATH` (defaulted, and the directory is created
  by the application rather than by whoever deploys it) and `TRUSTED_HOSTS`
  (unset means no fence, which is honest for a laptop and wrong for anything a
  network can reach — a fence cannot invent the names it should answer to).

### Changed

- The template now targets `stitchkit` `^0.76.1`, up from `^0.71.0`.

## [0.5.1] — 2026-09-01

Three findings from someone setting up a new application on the starter from
scratch, as a consumer who had never seen it. All of them live between "the
scaffold is green" and "my first feature renders".

### Fixed

- **The generated `.env` no longer looks ready when it is not.** `local-env.ts`
  rendered the database name and left `USER:PASSWORD` literal, in a file a
  generator had just written — and a generated file reads as finished.
  `assertUsableEnvironment` now names the file, the line and the variable, and
  covers `ACCEPTANCE_DATABASE_URL` as well as `DATABASE_URL`. It runs before the
  supervisor check, so an unusable environment is reported instead of a pm2
  error, and on every run rather than only the one that created the file.
  Rendering still succeeds: a generator that refuses to generate would break
  `--no-install` scaffolding.

- **`CREATEDB` is named where `DATABASE_URL` is named.** `prisma migrate dev`
  creates a shadow database, so a least-privilege role — the sensible default
  on a shared server — fails `db:migrate` with `P3014`. Neither the README nor
  `_env.example` mentioned it.

- **`check:authored` no longer refuses `as const`.** The gate exists to catch a
  cast that can *launder* a type; a const-assertion only narrows, introduces no
  name and cannot widen. Five of the first fifteen findings on a real adoption
  were this false positive. Findings now also name the sanctioned alternative
  instead of only the sin.

- **`ADDING_A_FEATURE.md` no longer points at files the scaffold lacks.** Steps
  4 and 5 referenced `lib/api/client.ts` and a "shared realtime source" that a
  generated project does not contain, phrased as "the same pattern used by the
  application's other contracts" — of which there were none. Both steps now
  create what they need, with the transport file given in full.

### Added

- **`check:guides`**, part of `check`: every repository path a guide names must
  exist, unless the guide declares it with `(created in this step)`. The guide
  had five such references and three of them were legitimate; only a gate tells
  those apart reliably.

## [0.5.0] — 2026-09-01

### ⚠️ Breaking changes

**Who must act:** two audiences. Anyone holding a generated **Agent** project
changes one key in one object, and nothing reports it when it goes wrong.
**Everyone** re-reads the Zod item: an API that accepted a timestamp without
seconds stops accepting it, which is a change in what your endpoints admit, not
in what your code compiles to.

- **The Agent approval policy keys `edit_file`, not `apply_patch`.** Stitchkit
  0.71.0 replaced `apply_patch` with a one-call `edit_file`, and `toolApproval`
  names tools by string. A key matching no tool is not an error — an unlisted
  tool falls through to "no approval required", so the effect of leaving the old
  name is not that editing breaks. It is that editing stops asking: the one tool
  the policy existed to gate now runs unattended, and the only visible sign is an
  approval prompt that never appears.
  `// before: toolApproval: { apply_patch: 'user-approval' }` →
  `// after: toolApproval: { edit_file: 'user-approval' }`

- **Zod 4.5 makes seconds mandatory in `z.iso.datetime()`.** The template moves
  to `zod@4.5.4`, and the tightening travels with it: `2026-08-08T00:15Z`
  validated before and is refused now. Nothing in the generated code changes —
  what changes is the set of inputs your API accepts, so a client that omitted
  seconds starts receiving `BAD_REQUEST`. If you need the old latitude, say so
  in the schema rather than by holding the version back:
  `// before: z.iso.datetime()` → `// after: z.iso.datetime()  // seconds now required`
  The same release regenerates the committed **surface snapshots**: 4.5 encodes
  a nullable as `type: ['string','null']` where 4.4 wrote `anyOf`, so every
  affected shape fingerprint moves. A project of your own carrying
  `surface.snapshot.json` regenerates it with `bun run surface:snapshot` and
  reviews the diff — the hashes move, the operations do not.

### Changed

- **The generated project targets the published `stitchkit@0.71.0` line.** The
  catalog target and the frozen lockfile move together, so a fresh scaffold
  receives `edit_file`, `list_directory`, `glob`, the typed coding-tool refusals
  a model can act on, the context usage a step reports, and the peer-free
  `stitchkit/telegram` leaf.
- **The whole toolchain moves to its current releases** — Zod 4.5.4 (see the
  breaking note above), Biome 2.5.11, `@types/node` 26.4.0, and `ai` 7.0.87 in
  the Agent template. One Zod resolves across the repository and both templates,
  which is now a gate rather than a coincidence: two minors of Zod are two
  incompatible type systems, and the error that surfaces names neither Zod nor
  the file that moved it.
- **The Agent approval policy is exhaustive again.** 0.71.0 added
  `list_directory` and `glob`; both are read-only and both were therefore
  running under the framework's default rather than under the project's own
  policy. They are now named `'approved'` beside `read_file` and `search_files`.
  Nothing about what happens changes — what changes is that the file says so,
  which is the whole reason the map is written out rather than defaulted.

## [0.4.4] — 2026-08-30

### Changed

- **The generated project now targets the published `stitchkit@0.70.1` line and includes the
  maintained `stitchkit-tui` Agent profile.** The catalog and frozen lockfile move together, so a
  fresh scaffold receives the macOS contained-file fix, bounded realtime shutdown and the terminal
  harness package already validated by the same release train.

### Added

- **An explicit Agent template opens a durable OpenRouter coding session in the terminal.**
  `bun create stitchkit my-agent --template agent` generates an OpenTUI host over the published
  headless harness, Bun SQLite storage, lazy skills, direct coding tools, signed approvals and
  recovery. The default production application and its repository overlay are unchanged. The
  Agent development source follows framework HEAD locally, while generated projects receive the
  application starter's one canonical Stitchkit catalog target. Startup requires only an API key:
  a bounded picker reads the current popular tool-capable models and their provider-owned context
  windows directly from OpenRouter. → ADR 0132.
- **The Agent template now composes the official terminal package instead of copying a product
  shell.** `stitchkit.agent.ts` is the editable typed entrypoint; `/model`, durable sessions,
  approvals, scrolling and local `send`/`interrupt` attachment come from `stitchkit-tui`. The
  generated manifest receives portable catalog dependencies while the repository fixture tests
  both packages from source. → ADR 0133.

## [0.4.3] — 2026-08-28

### Fixed

- **Fresh projects use the current published Stitchkit line.** The template's
  single catalog target is `^0.68.6`, and its frozen lockfile resolves exactly
  `0.68.6`. A generated project therefore receives the current contract,
  application and agent-runtime compatibility line instead of remaining below
  `0.61.0` under pre-1.0 caret semantics.
- **The repository variant carries its optional realtime client into browser
  bundles.** Its `createRealtimeClient` composition supplies a literal
  `socket.io-client` loader while preserving the framework target as the
  template's single source of truth, so a packed scaffold resolves the optional
  peer without adding a second framework range.

## [0.4.2] — 2026-08-25

### Fixed

- **A freshly scaffolded project resolves the framework release that exists.**
  The template ships a lockfile so a scaffold is reproducible, and that lockfile
  still pinned the previous Stitchkit patch — so `create-stitchkit` published
  minutes after a framework release produced a project on the older one, inside
  a range that already allowed the newer. The range and the lock move together
  now: `catalog.stitchkit` targets `^0.60.1` and the lockfile resolves it, which
  is also what the packed target lane then tests against.

## [0.4.1] — 2026-08-25

### Fixed

- **The `Gates` list can be run top to bottom, and it never deploys.** It
  presented five commands in a row, two of which check a *running* deployment —
  with nothing in the list that starts one, so on a fresh project `bun run
  runtime:smoke` failed with a connection reset from inside a check. The answer
  is not a deploy command: `bun run pm2:prod` applies the declared migrations
  and reloads the PM2 daemon the developer is running, so a gate list carrying
  it quietly means "deploy". The runtime gates now run under `bun run
  acceptance:local`, which creates a deployment of its own — separate
  `PM2_HOME`, ephemeral ports, its own public-host allowlist, its own
  database — and destroys it by naming the declared roles. Neither guide says
  `pm2 delete all` any more: it empties whichever daemon it is pointed at,
  including applications that have nothing to do with the project.
- **The acceptance gate writes only to a database of its own.** It inherited
  `DATABASE_URL`, and the runtime gates write — the repository example's smoke
  posts `/api/repository/refresh` twice, which upserts. So a command a developer
  is told to run before handing work off wrote rows into whatever `.env` named.
  It runs against `ACCEPTANCE_DATABASE_URL`, applies the declared migrations
  there, and refuses to start when that variable is unset or reuses the
  deployment's database **name** — with the line to paste in the refusal. The
  name alone decides, because a hostname is not proof of a different server:
  `localhost` and `127.0.0.1` are one, and so are two DNS names for the same
  PostgreSQL. The deployment's URL is not in the harness's child environment at
  all.
- **A release will not start an artifact that is not this source's.**
  `assertBuildArtifacts()` checked that the declared paths exist, and existence
  is not freshness: `pm2:prod` run without a build applied this source's
  migrations and started the previous source's `dist` and `.next`, moving the
  schema ahead of the code in the one direction a code rollback does not undo.
  `bun run build` now leaves a digest of the source it read, and the release
  refuses when the tree no longer hashes to it — a digest rather than a
  timestamp, because a checkout rewrites every mtime and a formatter rewrites
  some for no change at all. Everything is source unless something names it
  otherwise, and the something is the **declaration**: the digest skips
  `build.artifacts`, `node_modules`/`.git`, and runtime state. It no longer
  skips by kind — every `.md`, every test file, every directory called
  `generated` — because a project that imports MDX or keeps checked-in source in
  a directory of that name would have changed its content, kept its digest, and
  been told a stale artifact was current. `.env` stays out on purpose: a binding
  is not an input to this build, and hashing it would refuse a correct artifact
  whenever a deployment edited its own environment.
- **The shutdown budget is an upper bound again.** `terminationBudgetMs` adds a
  fixed cleanup allowance to the drain floor and refuses a supervision policy
  that allows less — but the closes that run after the drain (the MCP session,
  the database pool) had no deadline of their own, so a hung close ran past the
  very kill timeout the budget had approved and turned an orderly shutdown into
  the SIGKILL that runs no cleanup at all. The role's cleanup now shares one
  bounded budget with the generator, from one constant both read, and names
  whatever it stopped waiting for — and then **ends the process**. Setting
  `process.exitCode` only decides the code a process reports when it exits, and
  a step that ran out of time is usually still holding the handle that stops it
  from exiting; a close that *threw* is reported with its cause and is no longer
  counted as a clean shutdown. The shared deadline is measured with
  `performance.now()` and the clock can no longer be injected: a wall clock
  stepped backwards widens the very upper bound the supervisor's kill timeout
  was derived from, and a frozen injected clock hands every step a full budget.
- **The project declaration stays out of the browser bundle.**
  `lib/seo/pages.ts` imported `appDeclaration` for one field, and a client
  component imports that module — so role commands, working directories,
  artifact and migration paths and every environment variable name travelled
  into the client graph along with the Zod parser. It reads `appIdentity` now,
  and a test walks every `'use client'` graph and fails if one reaches the
  declaration — by resolving each specifier to a file rather than matching a
  string, so a barrel re-export, a relative path into the config package and a
  double-quoted import are all caught.
- **A duplicated host is one address.** The portability check counted the
  entries of `PUBLIC_WEB_HOSTS` without deduplicating them, so the same host
  written twice passed as two addresses and the proof compared the deployment
  with itself.
- **Every dial in the runtime smoke is bounded.** An endpoint that accepts the
  connection and never answers used to hang the gate with no output and no
  deadline instead of failing it.
- **A build output cannot be published inside the template.** What the scaffolder
  copies and what npm publishes were two lists that had to agree, and only one of
  them was consulted when a name was excluded. The exclusions are data now, and a
  test fails until the package manifest carries the same negation.
- **A role bound to an IPv6 address gets a readiness URL that parses.**
  `BIND_HOST=::1` produced `http://::1:3211/health`, which is not an address
  with a port and which `fetch` refuses — so the wait failed on the spelling
  rather than on the role. The literal is bracketed.
- **`bun run dev` and `bun run pm2:prod` report the roles as running only once
  they answer.** A supervisor returns at the spawn, seconds before a role
  listens, so both printed their address at a moment when nothing was there and
  every command after them raced the application they had just started. Both now
  wait on each role's declared `readinessPath`.
- **`runtime:smoke` asks the deployment on the addresses it claims.** The
  portability check carried two fixture hosts of its own, so it only ever passed
  where somebody had put those exact names into `PUBLIC_WEB_HOSTS` — which only
  the packed lane had. Everyone else got a bare 500 from a policy working as
  designed. It now reads `PUBLIC_WEB_HOSTS`, and a deployment with too few
  addresses to compare is told which line to add instead of being refused a
  request.
- **A closed deployment is diagnosed, not reset.** `runtime:smoke` says what is
  not listening and which command starts it, before the first check runs.
- **The theme value the toaster reads narrows again.** `@wrksz/themes` 1.2
  changed `useThemeValue`'s type parameter to describe the map rather than the
  value, and it now infers `const` — so naming the value union at the call site
  widened the result to every member of `string` and the generated project
  stopped type-checking. The call site lets inference do it.
- **A green `runtime:smoke` prints one line.** The MCP surface check asked the
  server to list tools even when it advertised no tool capability, which made
  the vendor client log a debug warning on every successful run. It reads the
  advertised capability instead.

### Changed

- **Every dependency of the generated project is on its latest release.**
  Next 16.3.2, `next-intl` 4.13.7, `@tanstack/react-query` 5.102.3,
  `@tanstack/react-table` 9.1.2, `framer-motion` 13.1.1, `@wrksz/themes` 1.2.0,
  `shiki` 4.4.3, `sonner` 2.0.8, `ai` 7.0.78, `pg` 8.23.0, Playwright 1.62.1,
  Biome 2.5.10 and the `@types/*` that go with them. No major crossed; the
  Stitchkit range is unchanged and still declared once, in the catalog.
- **The generated project imports the declaration schema instead of mirroring
  it.** `packages/config/src/declaration.ts` now reads
  `parseProjectDeclaration` from `stitchkit/declaration`, and the 611-line
  generated copy — `packages/config/src/project-declaration.generated.ts` — is
  gone with the script that maintained it. The copy existed only because the
  entrypoint was not on npm yet; the template's catalog targets `^0.60.0`,
  which publishes it, so "one schema, three readers" is now literally true.
  Adopting it is one import and one deletion — see
  [`UPGRADING.md`](./UPGRADING.md).
- **`scripts/local-env.ts` reads the identity module, not the declaration.** It
  needs one slug, and a project scaffolded with `--no-install` renders its
  `.env` before anything is installed — a script that reaches for the
  framework's schema to read a name cannot run in that window.

## [0.4.0] — 2026-08-25

### ⚠️ Breaking changes

- **The repository example's browser talks to its OWN origin by default.** The
  example is what gets copied, and it was demonstrating the hard case: the
  browser dialled the API role directly, so the address had to arrive from the
  server at runtime, the API client could not exist until it did, and every call
  site paid for that with a lazy accessor — `repositoryApi().read()` — plus a
  runtime error when something rendered outside `<Providers>`. Somebody copying
  it inherited that whether or not they were cross-origin at all. The body of
  the example is now the default shape: a same-origin `/api/…` path forwarded by
  the web role, and a client that is a module constant.
  `// before: repositoryApi().read()` → `// after: repositoryApi.read()`
  The cross-origin form is not lost — it moved to a named file,
  `packages/frontend/src/lib/api/cross-origin.ts`, with what it costs written
  next to it, and switching to it is one import in `queries.ts`.
- **`PUBLIC_REALTIME_ORIGIN` — the socket's address has a name of its own.**
  `PUBLIC_API_ORIGIN` used to carry both questions and answer only one: it read
  as a mode switch while in fact nothing but the realtime socket looked at it.
  The two are genuinely different — HTTP can be forwarded by the web role, and a
  WebSocket upgrade cannot survive a route handler — so a deployment can be
  same-origin for HTTP and still have to name the socket's origin. Both are
  optional; a deployment behind one routing layer sets neither.
  `// before: PUBLIC_API_ORIGIN=https://api.example  # …which only the socket read` →
  `// after:  PUBLIC_REALTIME_ORIGIN=https://api.example`
- **`app.config.json` is now `project.json` — the project *declaration*.** It no
  longer describes only identity: it states what this repository is, the roles it
  runs, what it builds, what it needs before it starts, the release steps that
  must happen once, and the environment variables a deployment must supply.
  Identity moved under an `identity` key and the file gained a `schemaVersion`,
  so a reader that does not understand the format refuses the project instead of
  interpreting it partially.
  `// before: import { appIdentity } from '@app/config/identity'; appIdentity.name` →
  `// after:  import { appDeclaration } from '@app/config/declaration'; appDeclaration.identity.name`

  A client component imports `@app/config/app-identity` instead — a generated
  module carrying identity alone. Importing the whole declaration from the
  browser would ship role commands, working directories, build artifact paths and
  the migration lockfile in the bundle.
  `// before: import { appIdentity } from '@app/config/identity'  // in a 'use client' file` →
  `// after:  import { appIdentity } from '@app/config/app-identity'`

  The rule the file exists to hold: **it must be complete with no machine in
  existence.** Ports, hosts, addresses, machine paths, routing shape and
  supervision policy are named there by variable and never by value — and the
  schema refuses them by shape rather than by review.

- **The SEO helpers are async, and `siteOrigin` is gone.** They read the public
  origin from the request instead of a build-time constant, so they cannot be
  constants themselves. A page that calls them must await them — and TypeScript
  will *not* catch it inside an inferred object literal, where a `Promise`
  silently serialises as `{}`.
  `// before: const url = absoluteSiteUrl('/en'); export const siteOrigin` →
  `// after:  const url = await absoluteSiteUrl('/en')  // and the component becomes async`
  `// before: createPageMetadata('home', locale)` →
  `// after:  await createPageMetadata('home', locale)`

- **A forwarded host must be claimed before it is believed.** The public origin
  comes from the request, which makes one artifact serve many addresses — and
  would let any caller choose the canonical URL, the sitemap and the OG metadata
  if it were trusted blindly. Set `PUBLIC_WEB_ORIGIN` for a single address, or
  `PUBLIC_WEB_HOSTS` for several; a host outside them is refused. `x-forwarded-proto`
  is narrowed to `http` or `https`.
  `// before: (nothing — any x-forwarded-host was honoured)` →
  `// after:  PUBLIC_WEB_HOSTS=app.example,www.app.example`

- **Environment variables are declared once, and the declaration lists them as
  `env.variables`.** The server schema, the frontend schema and the tooling
  schema were three overlapping copies that had already diverged.
  `packages/config/src/variables.ts` is now the single declaration; `server.ts`
  and `frontend/src/env.ts` are projections of it, and the declaration's list is
  *derived* from it rather than restated. An overlay may now **tighten** a
  variable, not only add one — the repository example requires `INTERNAL_API_URL`,
  `PUBLIC_API_ORIGIN` and `CORS_ORIGIN` because its frontend dereferences them on
  every render.
  `// before: z.url() repeated in three files; env.required with required:false entries` →
  `// after:  applicationVariables.INTERNAL_API_URL, referenced; env.variables`

- **`NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_WEB_URL` are gone.** Anything prefixed
  `NEXT_PUBLIC_` is substituted at BUILD time, so declaring one froze a value of
  the place into the artifact: the built `robots.txt` and `sitemap.xml` carried
  one origin inside their bytes, and the server chunk carried
  `NEXT_PUBLIC_API_URL:"http://…"` as a literal. One build could not serve a
  second address.
  `// before: NEXT_PUBLIC_WEB_URL=https://app.example  → baked at build` →
  `// after:  no variable; the origin is read from the request`
  **Cost, stated plainly:** `/robots.txt`, `/sitemap.xml` and — because the root
  layout's `generateMetadata` reads the request — the whole `[locale]` segment
  are no longer prerendered as static content. Setting `PUBLIC_WEB_ORIGIN`
  short-circuits the request read and restores static rendering for a deployment
  that serves exactly one address. Answers are built once per address, not once
  per request: `cacheByOrigin` memoises them behind a bounded LRU so a forged
  `Host` cannot grow the cache.

- **`CORS_ORIGIN` is optional.** A frontend that reaches the API through its own
  routing layer makes same-origin requests, and requiring an origin there was
  requiring knowledge of the place. Set it only for a genuinely cross-origin
  browser.
  `// before: CORS_ORIGIN=https://app.example  # required` →
  `// after:  unset unless the browser genuinely lives elsewhere`

- **The smoke and e2e addresses are `SMOKE_API_ORIGIN` and `SMOKE_WEB_ORIGIN`.**
  They are legitimately bound to a place — they name the deployment a check dials —
  but must not carry a prefix that makes the build substitute them.
  `// before: NEXT_PUBLIC_API_URL=http://127.0.0.1:3211` →
  `// after:  SMOKE_API_ORIGIN=http://127.0.0.1:3211`

- **Each role is started by its own PROCESS, in its own directory, and PM2
  process names follow the declared role names.** A role's command is `executable`
  plus `args` in the declaration — argv, never a shell string — and the
  supervision files are rendered from it.
  `// before: <slug>-backend, <slug>-frontend` → `// after: <slug>-api, <slug>-web`
  **Before your first `pm2:prod` on the new files**, remove the old processes, or
  `startOrReload` will start the new pair beside them and both will fight for the
  same ports under `autorestart`:
  ```bash
  pm2 delete <slug>-backend <slug>-frontend <slug>-backend-dev <slug>-frontend-dev
  ```

- **The web role reads its bindings itself.** The supervisor no longer builds an
  argv for it; injecting `WEB_PORT` is now sufficient, where before a deployment
  that set it and stopped there got a web role on the wrong port, silently. There
  is no default port in the repository any more — a missing variable fails by
  name.
  `// before: "start": "next start --port ${WEB_PORT:-3210}"` →
  `// after:  "start": "bun scripts/serve.ts production"`

### Fixed

- **A supervised backend now actually drains.** The supervision files started the
  role through a script runner, so the stop signal arrived twice — once from PM2,
  once forwarded by the launcher — and a shutdown chain treats the second signal
  as "force it now". Measured on a real PM2 stop: a declared 15 s grace period
  ended after **1.3 ms** with `outcome: "forced"`, `reason: "signal"`, and the
  only visible trace was a non-zero exit code. The supervisor now execs the role
  itself, and the same stop reports `outcome: "clean"` with exit 0.
  `// before: script: 'bun', args: ['run', 'start']  // an intermediate shape, never released` →
  `// after:  script: 'bun', args: ['dist/index.js']`
  A generated project at the previous release ran `script: 'dist/index.js'` with
  `interpreter: 'bun'`, which had the same property; the defect it *did* ship is
  the timeout mismatch below.
- **Supervision no longer kills the backend mid-shutdown.** The application asked
  for a 30 s drain while PM2 sent `SIGKILL` after `kill_timeout: 15000` in
  production and 10000 in development — so a drain longer than the supervisor's
  patience never finished, every time. The check now covers the **whole**
  termination budget rather than the drain alone: drain floor, plus the force
  window that follows it, plus cleanup. Comparing against the floor alone let
  15 s + 5 s meet a 20 s kill timeout exactly, with no margin at all.
- **The backend says how its shutdown ended.** `onComplete` logs the outcome, the
  reason, the duration and how many requests completed or were aborted. Without
  it an operator saw a process that vanished and an exit code, and could not tell
  a clean drain from one that was cut short — which is exactly how the defect
  above stayed invisible.
- **A requested stop of the web role reports success.** Next exits `130` on
  `SIGINT`; the role passed that upward, so every ordinary supervised stop looked
  like a failure. A stop the role was asked to perform now exits `0`, while a code
  from any other cause is still passed on unchanged.
- **A deployment's environment is no longer overruled by a file.** The production
  supervision file loaded `.env` with `override: true`, so a value injected into
  the process lost to a value in the repository. Bindings come from the place; the
  file fills gaps.
- **Release steps come from the declaration.** `pm2:prod` hand-carried
  `db:deploy` and a build preflight as a shell string beside the declaration that
  already stated them. It now runs `scripts/release.ts`, which checks every
  artifact `build.artifacts` declares and applies migrations for the engine
  `release.migrations` declares — refusing an engine it has no command for rather
  than skipping the step, because silently not migrating is what leaves a machine
  running against the wrong schema. Both declared migration paths are checked,
  the lockfile included. Development runs the same step.
- **`bun run test` passes on a fresh scaffold.** A test read `.env` at module
  load, before `env:ensure` had created it, so the second gate the README tells a
  new user to run died with `ENOENT` before a single test executed. Both CI paths
  write `.env` first, so nothing saw it.

### Changed

- **The generated build declares whether it reads data, and CI proves it does
  not.** Data read while building is a third kind of input — neither code nor a
  binding — and a build that reads it undeclared is a function of whichever
  machine had the database. The template answers it the default way: no route
  can reach a data source at all (`check-authored` refuses the import and now
  says why), so the build is a function of the source alone. The packed lane
  builds against a database address that accepts nothing, which is the only
  check that covers every transitive path at once. A project that genuinely
  needs data at build time declares a frozen export in `build.inputs` and
  `bun scripts/build-inputs.ts` refuses it the moment its digest drifts.
- **One artifact is now provably portable in CI, within a stated policy.**
  `runtime:smoke` asks the running web role for `/sitemap.xml` and `/robots.txt`
  under two different external addresses and requires two different answers —
  and requires a *third*, unclaimed host to be refused. The first half catches a
  build-time address creeping back in; the second catches the portability
  mechanism turning into an open redirect for metadata.
- **The drain floor has one home.** The backend passed a literal grace period
  while the declaration stated another — the same two-numbers-in-two-files shape
  that let a 30 s floor meet a 15 s kill timeout. It now reads
  `apiRole.drainFloorMs`, the number a supervisor reads too.
- **Three files are generated from the declaration** — both supervision files and
  the client-safe identity module — plus the `env.variables` block of the
  declaration itself. `bun run gen:declaration` renders them and the test suite
  refuses a stale copy. The example's declaration is generated from the
  template's in the same way.
- **The generated application targets Stitchkit `^0.59.0`.** The template's
  catalog pointed at `^0.52.0`, so a project scaffolded today started seven
  minors behind the framework — without neutral client-disconnect handling,
  managed files, composed auth, async operation contracts or the CLI presentation
  policy. Both the packed target lane and the packed HEAD lane pass on the new
  target.
- **The scaffolder prints the addresses the generated project will actually
  use**, read back from its declaration and example environment rather than
  restated as constants.

## [0.3.3] — 2026-08-18

### Changed

- **Generated applications bind loopback by default.** Both processes listen on
  `BIND_HOST` (default `127.0.0.1`) instead of a hardcoded `0.0.0.0` in the
  backend server and both PM2 configs. Exposing the app to the network is now a
  single conscious opt-in (`BIND_HOST=0.0.0.0` in `.env`) rather than the state
  a forgotten edit leaves behind. Reported from a production deployment of a
  generated app.
- **The template targets Stitchkit `^0.52.0`** — new applications get
  `implement.declare`, keyed registries and hook-derived scope maps out of the
  box. Purely additive relative to 0.50.
- **`bun run dev` reports honest URLs and fails fast on occupied ports.** The
  final `Web:`/`API:` lines are rendered from the validated environment instead
  of hardcoded ports, and before starting fresh PM2 processes the script probes
  `API_PORT`/`WEB_PORT` and names the offending variable when a foreign process
  holds one. Reloads of the app's own processes are unaffected.
- **`start` without a build says what to do.** A missing `dist/index.js` now
  fails with “run `bun run build` first” (also preflighted in `pm2:prod`)
  instead of a bare module-resolution error.
- **README and AGENTS.md pin the Prisma entry point.** Database commands go
  through the root `bun run db:*` scripts; the `prisma` CLI invoked directly has
  no datasource URL by design.

## [0.3.2] — 2026-08-17

### Changed

- **The template targets Stitchkit 0.50.0 and binds process signals through the
  framework.** Generated backends replace the hand-written shutdown coordinator
  with `bindProcessSignals(server, …)`: MCP and Prisma close in `onComplete`, the
  exit code is set there, and failures are reported by phase. The manual version
  the template used to ship reported a failing `mcp.close()` as a failed
  shutdown, did nothing on a third signal, and collapsed the grace period when a
  supervisor delivered two signals at once.
- **The repository example declares its domain error message once.**
  `GITHUB_UNAVAILABLE` carries its text in the `defineErrors` definition instead
  of repeating it at the throw site.

## [0.3.1] — 2026-08-15

### Changed

- **The template targets Stitchkit 0.49.2 and owns one managed server lifecycle.**
  Generated backends pass the full Socket.IO handle to `createServer()`, close
  through `server.shutdown()`, and use a repeated process signal to force the
  same shutdown chain instead of creating a competing close path.

### Fixed

- **Repository refresh and realtime verification are deterministic.** A successful
  refresh updates the initiating browser from its typed mutation result, remote
  browsers still update through the Socket.IO cache bridge, and the release lane
  exercises the complete backend path against a local GitHub-compatible upstream
  instead of depending on public API availability.

## [0.3.0] — 2026-08-10

### ⚠️ Breaking changes

- **Generated projects ship no `.env`.** The single environment source is
  `.env.example`; `bun run env:ensure` (and every tooling entry point,
  self-healing before validation) renders `.env` with the application-derived
  database name. A clone and a post-generation rename now produce the same
  database, and the second-developer path (`runtime:smoke`, `e2e`) works
  unaided.
  `// before: scaffold writes .env with a neutral database name` →
  `// after:  .env is rendered on first run from .env.example`

- **Starter-owned LAN HTTPS is removed.** Generated applications no longer ship
  `dev:lan`, certificate generation, onboarding routes or `DEV_HTTPS_*` settings.
  Applications that need a trusted device-testing origin should own certificate
  creation and pass TLS files through Stitchkit's documented `bun.tls` boundary.

### Changed

- **Surface conformance is anchored and total.** The declared surface is
  compared against a committed `surface.snapshot.json` (with schema-shape
  digests, regenerated deliberately via `bun run surface:snapshot`), the CLI is
  observed by spawning the real process, missing `x-stitchkit-*` metadata is an
  error unless a standard-document mode is declared explicitly, and the starter
  lane sweeps generated trees for neutral-identity leaks against a committed
  allowlist.
- **The template targets Stitchkit 0.46.** The error-code map covers
  `REALTIME_CONTRACT_VIOLATION` and conformance validates the operation
  metadata 0.46 emits.
- **Scaffold identity is rendered from one config.** The generated
  `app.config.json` drives runtime identity and database naming; only the root
  package manifest is structurally projected, with no global text search or
  inert lockfile rewrite.
- **Development is explicit and portable.** `bun run dev` validates PM2 and
  external PostgreSQL requirements before side effects. The removed LAN HTTPS
  mode is documented as application-owned framework configuration instead of a
  starter subsystem.

### Fixed

- **Fresh clones bootstrap in the right order.** The starter materializes its
  local environment before Prisma/type gates and reports a missing or placeholder
  `DATABASE_URL` directly.
- **Every executable source is checked.** Root TypeScript coverage includes
  scripts and browser E2E; the authored-source guard scans CJS and reports the
  real offending line.
- **Runtime and browser gates prove the backend.** Surface conformance compares
  HTTP/OpenAPI, MCP, Agent and CLI identities and schemas; browser E2E performs
  a contract call and realtime cache update.
- **Repository example uses the canonical realtime contract.** Shared Zod event
  definitions drive backend emission, browser subscriptions and cache bridging
  without handwritten event maps.

### Removed

- **Starter-owned LAN HTTPS.** `dev:lan`, certificate generation, onboarding
  transport and `DEV_HTTPS_*` settings are gone; trusted local TLS remains an
  application-owned adapter choice documented by Stitchkit.

## [0.2.0] — 2026-08-10

### ⚠️ Breaking changes

- **The default scaffold is now domain-free.** The repository example is explicit
  so a new product does not need to dismantle demo code.
  `bun create stitchkit my-app` now creates the blank base; use
  `bun create stitchkit my-app --example repository` for the previous runnable example.

### Added

- **One generated application identity.** A validated `app.config.json` now drives
  package, PM2, MCP, OpenAPI, CLI, SEO and theme identity from one edit point.
- **Contract-derived surface conformance.** Generated runtime smoke compares the
  registered HTTP and tool manifest with live OpenAPI and MCP discovery, while
  explicit typed probes remain application-owned.
- **Optional trusted LAN HTTPS.** `bun run dev:lan` uses mkcert, exact-origin CORS
  and a development-only onboarding route for secure-context testing on physical
  devices without changing ordinary development or production behavior.
- **Agent-first extension guide.** Generated applications include an application-
  scoped `AGENTS.md` and a complete schema-to-runtime feature workflow in
  `docs/ADDING_A_FEATURE.md`.

## [0.1.1] — 2026-08-10

### Changed

- **Starter MCP uses Stitchkit 0.44 and the split MCP TypeScript SDK v2.** The
  generated backend mounts the framework-owned HTTP route, closes its handler
  during graceful shutdown and validates the modern protocol with the v2 client.

## [0.1.0] — 2026-08-08

### Added

- **Production-shaped official starter.** `bun create stitchkit my-app`
  generates a Bun workspace with a separate Next.js frontend and Stitchkit API,
  Prisma/PostgreSQL, shared contracts, typed HTTP and React Query clients,
  Socket.IO cache updates, OpenAPI, MCP, CLI, a production-shaped reference app and a
  complete `/ui` component catalogue.
- **Complete starter SEO surface.** A typed locale-aware page registry now drives
  unique page metadata, canonical and language alternatives, Open Graph and
  Twitter cards, sitemap entries and visible catalogue headings.
- **Direct PM2 entrypoints.** Development and production configs supervise Bun
  and Next entrypoints without package-script wrappers.
- **External PostgreSQL boundary.** Generated applications own Prisma schemas
  and migrations but connect to environment-provided PostgreSQL exclusively
  through `DATABASE_URL`; they do not package or start a database runtime.
- **One runnable canonical template.** Starter development now runs directly
  from `packages/create-stitchkit/template` with Bun/Next HMR; generated
  consumers exist only as ephemeral release-lane fixtures.
- **Fleet-shaped workspace layout.** Backend, frontend, config, database and
  shared code live together under one `packages/*` namespace.
- **Self-contained consumer gates.** A fresh scaffold generates its Prisma
  client before typechecking, remains lint-clean after a Next build and excludes
  runtime test artifacts from the published tarball.
- **Canonical status palette.** Success and destructive states use the source
  UI system hues in both themes with accessible foreground contrast.
- **Compact reference surface.** The starter home now fits one desktop viewport
  and demonstrates one PostgreSQL-backed repository query, one refresh mutation,
  cache invalidation and realtime propagation without shipping a demo CRUD domain.
- **Removable component catalogue.** Every catalogue-only screen and composition
  lives under the `/ui` route directory, while reusable primitives stay in
  `components/ui`; its desktop navigation is a compact floating palette.
- **Generated Next.js declarations stay generated.** `next-env.d.ts` is ignored
  and `next typegen` runs before standalone TypeScript checks, preventing dev/build churn.
- **Independent compatibility target.** The committed template catalog and
  lockfile keep generated projects on the last explicitly validated Stitchkit
  range until a separate starter release advances it.
