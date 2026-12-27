# Contributing to stitchkit

Thanks for your interest in stitchkit. It is an early (pre-1.0) project — issues,
ideas and pull requests are all welcome.

This is the hands-on workflow for **developing the framework**. The rules,
architecture, breaking-change and release flow live in
[`AGENTS.md`](./AGENTS.md). Building an app **with** stitchkit instead? See the
[README](./README.md) and the [user guide](./docs/guide/).

## Prerequisites

- [Bun](https://bun.sh) `>= 1.4` — development and tests use `Bun.serve` and
  `bun:test`. Node ≥ 22.3 is supported at runtime via `stitchkit/node`.

## Setup

```bash
git clone https://github.com/max-listov/stitchkit.git
cd stitchkit
bun install
```

## Workflow

The framework lives in `packages/core`; the published application scaffolder
and its canonical template live in `packages/create-stitchkit`. Every command
runs from the repo root:

```bash
bun run dev       # watch-rebuild packages/core/dist
bun run lint      # Biome (warnings fail) and the working-tree publication-privacy scan
bun run check     # tsc — framework, scaffolder and canonical template
bun run test      # the test suite
bun run build     # build dist/ (bun build + tsc declarations)
bun --filter stitchkit build:native-contained-files --arch arm64 --output /tmp/darwin.node  # compile the Darwin addon on macOS to try it
bun --filter stitchkit sign:native-contained-files --identity "Developer ID Application: …"  # after a change in native-src/: build and sign both on a Mac, keep them in the tree
bun run consumer-lane  # install the packed tarball into a fixture app and use it
bun run starter-lane       # both scaffold variants against the published StitchKit target
bun run starter-head-lane  # both scaffold variants against packed framework HEAD
bun run starter:dev   # run the canonical starter directly under PM2 with HMR
bun run verify    # every portable CI gate, including the supervised PM2 lane
bun run verify:fast    # lockfile + lint + build + check + test, the part that is faster to learn locally
bun scripts/verify.ts --release # package-aware release train gate, max two heavy lanes
bun run update:starter # move the template's framework range and lockfile together
bun run release:check # release metadata of the WORKING TREE, before the gate — one second
bun run release:train # push every tag selected by release-train.json after green exact-SHA CI
bun run lint:fix  # auto-fix formatting / safe lint
bun packages/core/src/entrypoints/bin/upgrade-cli.ts upgrade --from X.Y.Z  # the plan a consumer gets, from this tree
```

`bun run verify` needs three things beyond Bun, and only the first two have to
be arranged by hand: a reachable **PostgreSQL** named by
`STARTER_TEST_DATABASE_ADMIN_URL`, the **Playwright browsers**
(`bun x playwright install`), and the **supervisor** — which is a pinned
devDependency, so `bun install` is all it takes. `bun run verify:fast` needs
none of them.

A release candidate on `release/X.Y.Z` runs lockfile/lint/types at push. Complete selected
CI must pass for that exact SHA before main and tag. A direct unproven main
release requires `bun scripts/verify.ts --release`; this profile includes every
fast check and the selected heavy lanes. The local green memo covers the fast
subset only, keyed by tree and toolchain. Scheduled/manual CI owns the complete
package and starter-mode cross-product.

The gate remembers its last green run by working-tree content, so a push whose
tree is unchanged is not gated twice; any edit to any file runs it again, and a
skip prints which run answers for it. **The memo is consulted only under
`--if-changed`, which is what `pre-push` passes** — typing `bun run verify` or
`bun run verify:fast` yourself always runs every step, which is what you want
from a command you invoked on purpose. The memo lives in the machine's cache
(`$XDG_CACHE_HOME/stitchkit/green-gates.json`, or `~/.cache/stitchkit/…` when
that variable is unset); deleting it makes the next push run in full.

### Updating the template's dependencies

Use `bun run update:starter`, not a raw `bun update`. The template's StitchKit
range lives in exactly one place — the root `catalog` block — and `bun update`
rewrites every `"stitchkit": "catalog:"` reference into the literal range it
resolved, six manifests at once under `--latest`. A gate catches that, but a
full lane later. The command sets the range from the registry, restores the
references, re-checks the invariant on the spot and prints every resolution that
moved, including ones you did not ask for.

```bash
bun run update:starter              # move stitchkit to the newest published version
bun run update:starter zod          # update named packages instead
bun run update:starter --latest zod # ...across ranges
```

### The consumer lane

The suite imports from `src`, in one process, with everything in scope. A
consumer gets a tarball, an `exports` map and the emitted declarations — and the
gap between those two views is where defects live: a bundler-folded environment
read, a type named in a public signature but exported nowhere, a value delivered
to a hook nobody can reach. All three shipped, and all three were reported from
outside.

`bun run consumer-lane` packs the built package, installs it into throwaway
fixture apps and uses it through the published entrypoints only — annotating
types on purpose, so a missing export is a compile error, and asserting on
behaviour that only the **built** artifact can show. Two fixtures, split by what
a consumer had to install: `minimal` (stitchkit + zod, no optional peer) and
`full` (the peers the tool surface needs). About 8 seconds.

`bun run starter-lane` packs `create-stitchkit`, executes its binary and verifies
both generated app variants against the published StitchKit range and lockfile
declared by the template. `bun run starter-head-lane` runs the same external-consumer path
after replacing only the generated catalog target with the packed local core;
it is a compatibility probe, not the starter's release target. Both modes run
the authored-source guard, typecheck, lint, unit tests, production builds and
runtime/browser E2E. The canonical template is also the live development workspace.

GitHub CI runs every mode/variant/browser group independently so none waits for
another generated application or an unrelated browser runtime. The core package
checks and packed Node consumer start in parallel with them; the workflow
conclusion fails closed if any result fails. See
[`docs/architecture/ci-release.md`](docs/architecture/ci-release.md) for the
graph, exact-SHA publication boundary and performance budget.

Starter CI runs inside the immutable official Playwright image matching the
frozen `@playwright/test` version. When that dependency advances, update both the
image tag and digest in `.github/workflows/ci.yml`; never restore per-run browser
downloads or `playwright install --with-deps`, which put mirror provisioning on
the release-critical path.
The starter job bootstraps the repository-pinned Bun version from its official
platform tarball because the browser image intentionally has no `unzip`; update
its SHA-512 integrity in the same workflow edit when `packageManager` changes.

The canonical template is an autonomous nested Bun workspace. Root `bun install`
installs its frozen lockfile and generates its ignored Prisma client so source is
clean in editors, but it is not linked to framework HEAD. Advancing the starter
means changing the one `catalog.stitchkit` range, refreshing the template lock,
passing both lanes and releasing `create-stitchkit` separately.

`bun run starter:dev` runs `packages/create-stitchkit/template` itself. The command
creates the ignored local `.env` from `_env.example` on first use, applies migrations to
the configured external PostgreSQL database, and launches the backend and frontend
as direct PM2 processes.
Bun watch mode and Next.js provide normal hot reload from the authored files; there
is no generated preview tree or reconciliation process. Stable development ports
are Web `3210` and API `3211`; `DATABASE_URL` owns the database location.

The template is intentionally a neutral application named `stitchkit-starter`.
Scaffolding writes one validated `project.json` and structurally updates only
the root package manifest; runtime-visible identity derives from that config.
The disposable `starter-lane` remains the authoritative test of the exact
post-scaffold product and allocates isolated ports and a uniquely named database
before deleting its temporary workspace.

When it fails it keeps its work directory and prints the path — reproduce by
hand there. Adding a public API? Name its types in a fixture; that is what keeps
the export honest.

### Release trains

- `vX.Y.Z` must match `packages/core/package.json`; it publishes only
  `stitchkit` and reads release notes from the root `CHANGELOG.md`.
- `create-stitchkit-vX.Y.Z` must match
  `packages/create-stitchkit/package.json`; it publishes only the scaffolder and
  reads `packages/create-stitchkit/CHANGELOG.md`.
- Package versions never need to match. A scaffolder release advances its
  StitchKit target only after the target version already exists on npm and both
  starter lanes are green.
- For a pre-1.0 hard cut, the core release commit keeps the currently published
  starter source and target together. Exact-SHA CI always runs target cells and
  runs HEAD by default. If one source genuinely cannot satisfy both sides, add
  `scripts/starter-head-review.json` for that exact core version with outcome
  `deferred` and a non-empty reason; only then may HEAD skip. A release with a
  `### Security` section may defer only a starter on another minor, and the
  review names the next starter release in `followUp`
  (`"create-stitchkit@X.Y.Z"`), which must be the next train (ADR 0322). After npm
  publication, migrate the starter, advance its catalog and remove the review;
  both lanes are mandatory before any scaffolder release.

List the packages being published in `release-train.json` and follow
[how a release happens](docs/architecture/release-process.md#how-a-release-happens):
five steps, one command each, ending with `bun run release:train`. Every selected tag points
at the proven head; each tag workflow downloads its matching already-validated tarball and
neither rebuilds nor reruns expensive gates. The train is the only release entry point.

An external observer identifies release intent from the committed tree instead
of treating every push as a candidate:

```bash
bun scripts/release-plan.ts candidate <full-commit-sha>
```

The versioned JSON names the target, package, version, exact SHA, future tag,
qualifying `ci.yml` push identity and separate `release.yml` tag identity. The
command refuses an ordinary commit or invalid release metadata. GitHub's workflow
API supplies `id` and `run_attempt` for every `ci.yml` push matching that full
`head_sha`; retries on one SHA remain separate observations. A successful CI run
means only that the candidate artifact is eligible: publication is established
later by the tag workflow and registry version/integrity, never inferred from CI.

### Git hooks

`bun install` wires three hooks (`.githooks/`, via `core.hooksPath` set by the
root `prepare` script):

- **`pre-commit`** — checks exactly the staged paths, including names containing
  spaces and files owned by the nested template Biome project, without rewriting
  files or changing the index.
- **`commit-msg`** — refuses a message body carrying literal `\n` / `\t` escapes
  instead of real line breaks (a quoting slip that stays in history forever).
  Backticked spans and fenced blocks are exempt — there the sequence is being
  quoted, not produced.
- **`pre-push`** — runs the release metadata preflight for every pushed release
  tag first, then picks the local gate by what a red CI run would cost on the
  commit being pushed: `verify:fast` for ordinary branches, structural candidate checks for release branches,
  the package-aware `verify --release` DAG for an unproven main release,
  metadata only for a main fast-forward already proved by exact-SHA CI, and
  nothing further for a tag-only push. The table and the reasoning are
  in [`AGENTS.md`](./AGENTS.md#what-runs-where). The preflight checks the
  package version, the release notes, the calibre (a `### ⚠️ Breaking changes`
  section may not ride a patch bump), the presence of the matching
  `## Released migration: X.Y.Z` in the matching upgrade guide, membership and
  exact version in `release-train.json`, the `release(train): …` subject on a metadata-only
  commit, that every package differs from its previous release, and —
  for a scaffolder tag only — that the template lockfile resolves the newest
  published framework version its own range allows.
  Deletion-only pushes run no build.

Wire them manually with `git config core.hooksPath .githooks`. Bypass once with
Git's own `--no-verify` only for exceptional local diagnosis; it is not part of
the release path.

## Architecture decision format

New ADRs follow the canonical shape demonstrated by
[`0065`](docs/decisions/0065-flat-collisions-preserve-every-known-kind.md):
`# ADR NNNN — …`, status/date bullets, then `Context`, `Decision`, rejected
alternatives and `Consequences`. Historical ADRs keep their original formatting;
substantive omissions are corrected without mass-reformatting the archive.

## Local development against a consuming app

To make an app that depends on stitchkit pick up local changes, the app
consumes the **local** working copy in dev and the **published** package in
production.

### Setup — a `file:` dependency

In the consuming app, point the dependency at the local checkout:

```jsonc
"stitchkit": "file:../path/to/stitchkit/packages/core"
```

Production and CI use the npm range (`"stitchkit": "^0.1.0"`); the `file:` form
is the local-dev override.

### The cycle

stitchkit is consumed as built output (`dist/`), not raw `src/`. So after
editing stitchkit:

```bash
cd stitchkit/packages/core && bun run build   # or `bun run dev` to watch
cd path/to/app && bun install                 # refresh the file: copy
```

Bun *copies* a `file:` dependency into its store — the copy is stale until the
next `bun install` (use `bun install --force` if a plain install will not
refresh it).

### Dead ends — do not retry

Two "live link" shortcuts look cleaner but break; recorded here so they are
not re-attempted:

- **`bun link`** — in a monorepo it resolves to the workspace root, not the
  package ([oven-sh/bun#2990](https://github.com/oven-sh/bun/issues/2990)), and
  its default `--save` rewrites `package.json`.
- **Symlinking the package outside the consumer's project root** — a Next.js /
  Turbopack consumer cannot resolve it (`Module not found: Can't resolve
  'stitchkit'`).

A plain `file:` dependency — a copy inside the consumer's `node_modules` — is
the working setup. The rebuild + reinstall step is the price of consuming
built output.

## Conventions

- **Zod-first** — schemas define the shape, types come from `z.infer`.
- **No `as` casts** in framework code, except a documented adapter boundary over
  an untyped external library (e.g. the Socket.IO emitter).
- **Core is Web Fetch-clean** — `createHandler` has no Bun globals. Bun APIs
  live only in `createServer` and `stitchkit/server`.
- Public API additions need a short note in `CHANGELOG.md` under `[Unreleased]`.
- The repo-root `README.md` is canonical; `packages/core/README.md` (the npm
  landing page) is a synced copy. Edit the root file, then run
  `bun run sync:readme` before the release gate.
- User-facing docs live in `docs/guide/` and `docs/api/`; design rationale in
  `docs/decisions/` (ADRs). See [`docs/README.md`](./docs/README.md).

## Pull requests

- Keep PRs focused — one concern per PR.
- Describe the *why*, not just the *what*.
- New behaviour needs a test in `packages/core/tests`.

## License

By contributing you agree that your contributions are licensed under the
project's [MIT License](./LICENSE).
