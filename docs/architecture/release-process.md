---
title: Release process — breaking changes, versions and the release train
description: How a breaking change is marked and migrated, which number moves, and the order of a release with the incidents that shaped each step.
type: architecture
status: active
created: 2026-09-23
updated: 2026-12-06 07:51 +04:00
---

# Release process — breaking changes, versions and the release train

The rules are one line each in [`AGENTS.md`](../../AGENTS.md); this page holds the full protocol
and the incidents behind it. Much of it is scar tissue from runs that went wrong. The CI graph and
the exact-SHA publication boundary are in [`ci-release.md`](./ci-release.md); which local gate a
push earns is in [`gates.md`](./gates.md).

## How a release happens

Five steps, one command each. Every command is idempotent until the last one.

| # | Do | Command | What it guarantees |
| --- | --- | --- | --- |
| 1 | Commit the release's work as one commit, with a conventional subject and a body | `git commit` | the release commit that follows carries metadata only |
| 2 | Write the release metadata: version, changelog roll, train | `bun scripts/release-plan.ts prepare core@X.Y.Z && bun install --ignore-scripts` | next patch or minor only; the notes carry real content |
| 3 | Check it before anything expensive | `bun run release:check` | version matches manifest and lockfile; a break is a minor and carries `**Who must act:**` and its promoted migration; the package differs from its previous release |
| 4 | Commit the metadata as `release(train): <summary> in X.Y.Z`, push `release/X.Y.Z`, wait for its push CI run, fast-forward master | `git push -u origin release/X.Y.Z` | a green exact-SHA push run exists before anything is public |
| 5 | Tag the master head | `bun run release:train` | tags only the proven head; CI then publishes the artifact CI built, and the registry bytes are checked |

The tag workflow publishes nothing CI did not build for that SHA. Details of each rule are below;
the pre-push and tag-time gates refuse every shape that skips a step.

### Measuring the pipeline

A pipeline benchmark never needs a published version. Run steps 2 to 4 on a throwaway branch and
stop before step 5: the push run of `ci.yml` for the exact SHA is the measured candidate. Pack the
train with `bun scripts/pack-release-train.ts` and run `npm publish --dry-run ./release-artifacts/<tarball>`
to measure the publish step without a registry write. The dry-run line has not been exercised by a
test in this repository. A release whose packed files equal the previous release is refused by
`release:check`, so a benchmark cannot reach step 5 by accident.

## Breaking changes and migration

Breaking changes are **allowed** — pre-1.0, an evolving API is expected. The rule is not "never
break", it is "**never break silently**". One source of truth, one format, so an agent upgrading a
long-frozen consumer can recover the full diff between versions mechanically.

When a change breaks a public API (removed/renamed export, changed signature or return shape,
changed default, stricter validation):

1. **Mark it in `CHANGELOG.md`.** Under `[Unreleased]`, lead the version with a
   **`### ⚠️ Breaking changes`** section (this exact heading — agents grep it). Each item **starts
   with the backticked entrypoint name(s) it breaks** (from the maturity table in
   `docs/guide/getting-started.md`), then states *what* broke, *why*, and a **before → after**
   snippet; an item breaking a **stable** entrypoint also cites its ADR. `release:check` refuses an
   item without the prefix or the required stable-entrypoint ADR citation. Release cadence
   is reported without a calendar limit (→ ADR 0198, ADR 0204):

   ```md
   ### ⚠️ Breaking changes

   - `stitchkit/tools/mcp` — **`createMcpHandler` no longer accepts `foo`** — it moved to `bar` because …
     `// before: createMcpHandler({ foo })` → `// after: createMcpHandler({ bar })` → ADR NNNN
     **Affects:** `stitchkit/tools/mcp` createMcpHandler(foo)
   ```

   Each item ends with one `**Affects:**` line, on one line: backticked entrypoint(s), then the
   exports it changes (each optionally `name(qualifier)`), `behaviour` for a change no import name
   reveals, or `*` for every import of a removed entrypoint; targets are separated by `; `.
   `release:check` refuses a breaking item without it, or with one it cannot parse, from the release
   after 0.107.0 on; `stitchkit upgrade` matches it against a consumer's imports
   ([upgrading](../guide/upgrading.md#does-an-item-touch-your-project)).

   A `### Fixed` item that **leads with a backticked public entrypoint** is a fix to that
   entrypoint and carries the same `**Affects:**` line (export names, or `behaviour`; `*` is
   refused, since a fix removes nothing). An item that does not lead with an entrypoint (tooling,
   CI, documents) may carry the line and does not have to. `release:check` enforces this for a core
   release after 0.110.6; a fix without the line, such as one of an earlier release, is only counted by `stitchkit upgrade`. A behaviour change
   filed under `### Changed` is outside the rule. → ADR 0263

   Every export an `**Affects:**` line names must exist where its item needs it, from 0.127.0 on.
   A breaking item may name an export the release removes, so its names are looked up in the
   tree's export snapshot (`packages/core/tests/fixtures/public-surface.json`) and in the previous
   core release tag's; a fix ships in this release and removes nothing, so its names are looked up
   in the tree only. A name found nowhere would never match a consumer's import; `release:check`
   lists each one with where the name is exported now (`scripts/release-affects-names.ts`).

   A version with **no** `### ⚠️ Breaking changes` section is purely additive — safe to adopt
   without code changes. (0.1.0–0.7.0 had none.)

2. **Bump minor** pre-1.0 (`0.7 → 0.8`) — the caret (`^0.7.0` = `< 0.8.0`) means a consumer never
   crosses a breaking minor on a plain `install`; the upgrade is an explicit opt-in. Post-1.0 a
   breaking change is a **major** bump.

3. **No deprecation shims / compat wrappers / aliases** (one clean path, PRINCIPLES I8). The
   consumers this repository's owner controls migrate in the **release wave**: after the version is
   published, following `docs/guide/upgrading.md` — never inside an unreleased batch, where the
   target they would migrate to does not exist on the registry yet. That migration review *is* the
   notification channel while consumers are few, and it is also the proof the recipe works.

4. The **upgrade flow** an agent follows to move a consumer across versions lives in
   [`docs/guide/upgrading.md`](../guide/upgrading.md) — keep it in sync if this convention changes.
   A generated project is a consumer too, and has its own channel:
   [`packages/create-stitchkit/UPGRADING.md`](../../packages/create-stitchkit/UPGRADING.md). That is
   where a scaffolder release's **operator** steps go — delete these supervisor processes, rename
   these variables — because a changelog entry carrying them is overwritten by the next release.
   Both channels are held by the same gate in `scripts/release-plan.ts`: a
   `### ⚠️ Breaking changes` section with no promoted `## Released migration: X.Y.Z` in that
   package's guide is refused.

## Which number moves

The minor is reserved as the *breaking* signal — that is what makes a consumer's caret
(`^0.56.0` = `< 0.57.0`) a real gate: crossing it is always an explicit opt-in, never a plain
`install`. Everything non-breaking is a **patch**, new API included: it is safe to auto-adopt by
construction, and spending a minor on it would strand consumers on the fixes shipped beside it
(0.48.1 added `stitchkit/testing`; 0.49.1 added `forceTimeoutMs`). So the question at release time
is not "is there a `### Added` section" but "is there a `### ⚠️ Breaking changes` section" — that
one alone moves the minor. The gate enforces it: a patch whose notes carry any breaking marker —
a heading that opens with `⚠️`, a non-empty `### Removed` section, an item that opens with `Breaking`, or a `**Who must act:**` line —
is refused by `release:check`, whatever the section is called.

## Two packages, one train

Tag-driven and independently published (npm via OIDC trusted publishing + GitHub Releases), but
coordinated by one exact-tree release train. The tag flow lives in the
`.github/workflows/release.yml` header; `ci.yml` carries the branch and pull-request gate.

- **stitchkit:** bump only `packages/core/package.json`, roll the root `CHANGELOG.md`, add the
  target to `release-train.json`, then tag `vX.Y.Z`. CI checks the core version, publishes only
  `stitchkit` and reads the root changelog. Rolling the changelog adds a minor to the count in the
  maturity table (`docs/guide/getting-started.md`); `prepare` rewrites the table's sentences from the
  rolled changelog (`scripts/release-derived.ts`), and `scripts/surface-cadence.test.ts` compares the
  table with the changelog, not with a copy of the sentences.

`bun scripts/release-plan.ts prepare <target>@X.Y.Z…` writes every derived file of a train and prints
the paths it wrote, for the caller that commits exactly them: each version and changelog roll, every
companion the train must carry (next patch, with a line saying it rides along), the promoted
`## Unreleased migration:` headings of `docs/guide/upgrading.md` and
`packages/create-stitchkit/UPGRADING.md`, the cadence sentences and `release-train.json`. It computes
everything from the last commit, so a second run writes the same bytes; a file changed after the
commit by anything but `prepare` is refused, never overwritten.
- **create-stitchkit:** update the template's single `catalog.stitchkit` target and lockfile —
  `bun run update:starter` moves both and restores every `"stitchkit": "catalog:"` reference a raw
  `bun update` would dissolve — pass the planner-selected compatibility lane, bump only
  `packages/create-stitchkit/package.json`, roll its own `CHANGELOG.md`, promote every
  `## Unreleased migration:` heading in its own `packages/create-stitchkit/UPGRADING.md`, then tag
  `create-stitchkit-vX.Y.Z`. CI checks the scaffolder version and publishes only
  `create-stitchkit`.
- **stitchkit-macos:** Swift files and one function that names them; it depends on nothing, so no
  framework release has to carry it. Its tag is `stitchkit-macos-vX.Y.Z`.
- **stitchkit-tui:** declares `stitchkit` as a **peer** (`workspace:^`, and the same as a dev
  dependency for the workspace), so a project installs one framework, its own. `bun pm pack` freezes
  that spec into `^<core version>` at pack time, and pre-1.0 a caret holds one minor: **a core
  release outside the range the published `stitchkit-tui` froze carries `tui` in the same train.**
  `prepare` adds it to the train itself; `assertTrainCarriesItsCompanions`
  (`scripts/release-companions.ts`) refuses a train that still lacks it — in `release:check` and at
  push, from the repository's release tags. The peer is optional and is kept in the rule: a project
  that has both installs a framework outside the published range otherwise. As a hard dependency the
  frozen range gave every project a second, older stitchkit beside its own once the framework moved
  on, which breaks `instanceof` across the package boundary.

The package versions never need to match. A framework release must not silently advance or publish
the starter; a starter release must target a StitchKit range that already exists on npm — and its
**lockfile must resolve the newest published version that range allows**, which is a gate
(`scripts/starter-lockfile.ts`), not a habit. 0.4.1 shipped a `^0.60.0` range over a lockfile
pinning 0.60.0 on the day 0.60.1 existed: every manifest read as correct and a real scaffold
installed the previous framework. The registry is an external dependency of that gate, so an
unreachable registry is a refusal, never a silent pass. It also refuses a lockfile pinning a
version npm does **not** serve: the staleness comparison only looks downward, and a forward pin
would leave the scaffold to fail at `bun install` on someone else's machine.

**The starter rides in a LATER train than the framework it tracks.** A train that publishes core@X
and `create-stitchkit` together, where X satisfies the starter's range, is refused by
`assertTrainDoesNotOutrunTheStarter` — because the starter's lockfile is written by an install and
cannot name X until X is public, while the rule above requires exactly that once X exists. 0.6.1
rode in 0.90.6's train, passed every gate at push time because 0.90.6 was not published yet, and
became a scaffold on 0.90.5 one minute later. Release the framework, wait for npm, run
`bun run update:starter`, then tag the starter. A starter deliberately targeting an older minor is
outside this and still rides along.

**A security deferral names the next train.** A core release with a `### Security` section defers the starter only where the starter would
not receive the fix anyway: the review is refused when the starter targets the core's own minor, and
on another pre-1.0 minor it must name the follow-up starter release in `followUp`
(`"create-stitchkit@X.Y.Z"`, later than the current starter); `release:check` and pre-push then
refuse every train but that one until it is tagged ([ADR 0322](../decisions/0322-a-security-fix-bars-a-starter-deferral-only-where-the-starter-would-receive-it.md)).
That train follows the core publication in the same release session: wait for npm, run
`bun run update:starter`, migrate the template, remove the review, tag the named starter.

## Order inside a release

`release-train.json` lists every package and version to publish. The `release(train): … in X.Y.Z`
commit carries release metadata only: versions, changelogs, the train, the lockfile, the promoted
migration heading and the maturity-cadence sentences. The release's work is one commit before it,
with a conventional subject and a body
([ADR 0237](../decisions/0237-release-commit-holds-metadata-only.md)).

```bash
# 1. Metadata, then the check that costs a second.
bun scripts/release-plan.ts prepare core@0.87.2 && bun install --ignore-scripts
bun run release:check
# 2. The release commit on its own branch. Nothing is published by this push.
git switch -c release/0.87.2   # created before the feature commits
git commit -m 'release(train): publish core in 0.87.2'
git push -u origin release/0.87.2
# 3. Wait for the push run of ci.yml for this exact SHA (see below).
# 4. Fast-forward master to the proven SHA, then tag it.
git push origin HEAD:master
bun run release:train
```

`release:train` ends by retiring every `release/…` branch, local and on `origin`, whose tip the
tagged head already contains; the tag is the lasting record. An unreleased branch is never
touched, and a failed cleanup is reported without failing the release.

`release:check` runs the metadata gate the push runs, against the working tree: version against
manifest and lockfile, breaking section against its `**Who must act:**` line and the version
calibre, the promoted migration heading, breaking-entry metadata (ADR 0198, ADR 0204), and that
each package differs from its previous release. It refuses a package whose packed closure — its
directory minus tests and the changelog, plus the guides and scripts that build its tarball — is
unchanged since the previous tag except for the version: an npm version is permanent, and a
release of identical files gives every consumer an update that changes nothing.

Step 4 does not re-run the gate: the SHA already has a green push run, and `pre-push` asks GitHub.
The master push of that SHA starts an empty CI run. Where a release commit goes straight to master
instead, the full local gate runs first, because pushing it there publishes it. Pushing the release
commit to master before it is green forces the tag onto whatever lands next. Two gates hold the
shape, both in the publishing workflow so neither depends on local hooks: `assert-head` keeps the
tag on the master head, and `assert-subject` requires the head to be the release commit of a train
that selects the tag's package and version, or fix commits with their own types stacked on it. The
release commit must be non-empty and metadata-only; a fix commit must be non-empty. `pre-push`
runs the subject and metadata checks earlier and does not run `assert-head`, which needs the remote
head.

If a pushed release commit's run goes red, land a fix commit on the branch with its own type, wait
for a green run of the new head, and tag it, or make a new release commit on top. Tagging a red
SHA is refused because the tag needs a green push run for the tagged SHA itself.

## Waiting for the green run — the query has to be able to answer

Between pushing the release commit and tagging it there is exactly one thing to wait for: the
**push** run of `ci.yml` for that **exact SHA**. Ask for it the way the publishing workflow itself
does, and give it the full forty-character SHA:

```bash
SHA="$(git rev-parse HEAD)"
gh api "repos/<owner>/<repo>/actions/workflows/ci.yml/runs?head_sha=$SHA&status=completed" \
  --jq '.workflow_runs' | bun scripts/release-plan.ts select-ci-run "$SHA"
```

`gh run list --commit "$SHA" --json status,conclusion` and
`gh run list --branch master --json headSha,status,conclusion` (filtered on `headSha`) answer the
same question. All three need the **full** SHA.

**`gh run list --commit` with a short SHA returns `[]`.** No error, no warning — the same empty
list a commit with no runs yet would give. A poll loop built on it therefore waits forever while
the run it is waiting for is already green, and reports "still running" the whole time. That is not
a `gh` quirk to remember so much as an instance of a rule worth applying to every wait: **run the
query once against a case whose answer you already know before you start waiting on it.** An empty
result from a filter you have never seen return a row is not evidence that the event has not
happened.

## Releasing several packages from one tree

Put every target in `release-train.json`; one `release(train)` commit carries the complete green
tree and every selected tag points at it. `assert-head` and manifest membership refuse a tag on
another commit or a package/version absent from the train. Publication remains independent per
package, but validation is paid once per tree rather than once per tag. →
[ADR 0136](../decisions/0136-one-exact-tree-drives-a-package-aware-release-train.md).

## Public changelog and GitHub Releases

From `stitchkit@0.138.1`, `create-stitchkit@0.9.7`, and `stitchkit-tui@0.5.13`
(`PUBLIC_CHANGELOG_STANDARD_SINCE` in `scripts/release-public-changelog.ts`), release changelog
sections are validated by the shared `stitchdevkit/release` engine (`validatePublicChangelogSection`
and `resolveChangelogRelativePath`, with `buildLibraryReleaseNotes` from `stitchdevkit/release/library`), with StitchKit-specific
`extraRules` in `scripts/release-validate.ts` (`stitchkitChangelogExtraRules`):

- **One-paragraph plain-text `summary`:** immediately after `## [X.Y.Z] - YYYY-MM-DD`, write one
  plain-text paragraph (`10–160` characters, no headings, bullets, backticks, or Markdown links)
  summarising the consumer-visible impact.
- **Keep a Changelog 2.0.0 sections and `#### <Area>` grouping:** order sections as
  `### ⚠️ Breaking changes` (first, when present), `### Security` (second), `### Added`,
  `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`. Large sections may group items under
  optional `#### <Area>` subsections.
- **Scannable bullets and clickable relative links:** keep each bullet's opening headline concise
  (`≤ 300` characters) and place details, fenced snippets, and `**Affects:**` on indented follow-up
  lines or sub-bullets. Relative Markdown links to docs and ADRs are checked against the working tree
  or exact commit tree (`git cat-file -e`), preventing dead links before tagging.
- **StitchKit `extraRules`:** breaking entrypoint prefixes, stable-entrypoint ADR citations,
  `**Affects:**` syntax and export-name lookup, and promoted migration headings in
  `docs/guide/upgrading.md` / `packages/create-stitchkit/UPGRADING.md` run on top of the shared
  validator. Historical releases below `PUBLIC_CHANGELOG_STANDARD_SINCE` keep the legacy validation
  path so archived changelogs stay untouched.
- **GitHub Release titles and bodies:** `.github/workflows/release.yml` renders the release title via
  `bun scripts/release-plan.ts github-release-title <tag>` (`<package> v<version>`, so child tags
  `create-stitchkit-v0.9.7` and `stitchkit-tui-v0.5.13` publish as `create-stitchkit v0.9.7` and
  `stitchkit-tui v0.5.13` without duplicating the package prefix) and the release body via
  `bun scripts/release-plan.ts github-release-body <tag>` (`scripts/release-github-body.ts`).
  Relative links are rewritten from `dirname(changelogPath)` to
  `https://github.com/<owner>/<repo>/blob/<tag>/...` (so `packages/create-stitchkit/CHANGELOG.md`
  links to `./UPGRADING.md` resolve to `packages/create-stitchkit/UPGRADING.md`), a
  `**Full Changelog:**` footer is appended from the previous package tag, and entries exceeding
  `GITHUB_RELEASE_MAX_BODY_BYTES` fall back to linking directly to the tagged changelog file.

## Bounded registry visibility

The GitHub release uses the complete tag-rewritten changelog entry (with its `**Full Changelog:**`
footer) when it fits `GITHUB_RELEASE_MAX_BODY_BYTES`. For a longer entry it links to the package's
changelog at the exact release tag (`blob/<tag>/...`). This keeps the full notes available without
failing after npm has accepted the package.

The publication job has a 45-minute ceiling. Its idempotent tarball publication step has
10 minutes, followed by a separate registry visibility step with a 30-minute monotonic
deadline and one minute of workflow shutdown grace. Every fetch, response body and sleep
is bounded by the remaining deadline; an exact response arriving after it is refused.
Matching existing tarball bytes remain a valid rerun; different bytes at one version refuse
publication. These budgets bound failure; they are not measured registry latency.
