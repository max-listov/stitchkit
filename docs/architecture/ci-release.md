---
title: CI and exact-SHA release pipeline
description: Package-aware evidence lanes, one-SHA release trains and immutable publication inputs.
type: architecture
status: active
created: 2026-08-14
updated: 2026-12-05 17:21 +04:00
---

# CI and exact-SHA release pipeline

Validation and publication are separate. Branch CI proves an exact tree and uploads immutable
tarballs; tag workflows may only publish those tarballs from the successful push run for the same
SHA. They never rebuild publication input.

## One release train

`release-train.json` is the source of truth for a release commit. It lists one or more package
targets and their exact versions. A release commit has the subject `release(train): … in X.Y.Z` and holds release metadata only
(versions, changelogs, the train, the lockfile); every tag selected by the manifest points at the
branch head and consumes the same CI run. The head is that commit, or fix commits with their own
types stacked on it ([ADR 0237](../decisions/0237-release-commit-holds-metadata-only.md)).
CI plans such a stacked head as a release head: `stacksOnUnpublishedRelease`
(`scripts/release-subject.ts`) finds a `release(train)` commit in the first-parent history, below
conventional commits only, that no tag contains yet, so every package is selected and the
`artifacts` job builds the tarballs the publishing workflow downloads for that exact SHA. Once a
tag contains the release commit, what follows it is ordinary development again:

```json
{
  "schemaVersion": 1,
  "releases": [
    { "target": "core", "version": "0.71.0" },
    { "target": "tui", "version": "0.1.3" }
  ]
}
```

The pre-push and tag gates parse the manifest, require each version to equal its package manifest,
validate that package's changelog/migration channel and refuse a tag not selected by the train.

One pair may not share a train: **core and `create-stitchkit`, when the core version satisfies the
starter's `catalog.stitchkit` range.** The starter's lockfile is produced by an install and can only
resolve a framework npm already serves, while the starter gate requires it to resolve the newest
version its range allows — which the train itself is about to create. Both halves are true and
incompatible, so the train is refused and the starter goes in the next one, after
`bun run update:starter`. The check reads `release-train.json` and the template manifest, never the
registry, so it returns the same verdict on every attempt at one commit.
`bun run release:train` creates and pushes all selected tags after the exact-SHA push CI is green.
Every selected package is validated before the first tag, and an API refusal is a refusal: local
memo evidence never replaces the remote answer. The single entry point is the train; a coordinated
release needs no bookkeeping commits between tags. The steps are on one page:
[how a release happens](./release-process.md#how-a-release-happens).

## Target-aware CI graph

`scripts/ci-plan.ts` maps the union of release targets, changed package paths and shared inputs to named evidence.
The complete push range is checked; a new branch selects from the complete tree. Publication
remains limited to the train. A release commit, a schedule run or a dispatch run gets the full
plan; a repeated push of an SHA that already has a green push run selects nothing, so the main
fast-forward of a released candidate is an empty run. Path narrowing applies to ordinary pushes
only, and shared scripts, workflows, hooks and root dependency inputs select every package.
Every job starts after the small planner, not after another platform; the only other edge is the
universal archive, which is built once and run on both architectures:

| Job | Runs when | Guarantee |
| --- | --- | --- |
| `repository` | always | workflow/release contracts, formatting, core build/types, and script types/tests |
| `portable` | core/shared change | four shards of the core suite |
| `portable-lanes` | core/shared change | PostgreSQL stores, Next SSR and Node smokes, packed consumer lane, and privileged Linux UID refusal |
| `tui` | TUI target/change | terminal package types/tests/build and packed host |
| `starter-package` | starter compatibility is selected | scaffolder and authored template types |
| `darwin-native` | core target/change | compiles the arm64/x64 native source on its own architecture and proves the signature of the module that ships |
| `darwin-service` | core target/change | a service under launchd, also with an account of its own, and callers of another user |
| `darwin-contained-files` | core target/change | the signed module of the repository, packed: Bun/Node process/files proofs and relocated JS/standalone artifacts with asset integrity and missing/corrupt-backend controls |
| `supervised` | core or starter | generated roles under the pinned PM2 supervisor |
| `starter` | core or starter | two variants × two browsers on the compatibility edge that can differ |
| `artifacts` | release train | waits for selected evidence, downloads Darwin leaves only for core, packs selected packages |
| `result` | always | fails closed if any selected job failed or was cancelled |

A starter-only release runs published-target mode. A core release runs packed-HEAD mode. The full
target × HEAD cross-product runs nightly and on `workflow_dispatch`; it remains the audit for the
planner and for interactions that no package diff predicts. Chromium and WebKit still use the
lockfile-matched Playwright image pinned by immutable digest and the exact pinned Bun tarball hash.

The portable core job has no Darwin dependency. Real macOS qualification still packs and installs
the public package, but `--contained-files-only` executes only the surface whose implementation is
platform-specific. Each native runner also checks minified Bun/Node JS and Bun standalone artifacts
after hiding the build tree and installed dependency graph. Process identity, exclusive locks,
contained files, addon bytes and refusal controls share that installed-package proof. Each runner
qualifies its actual architecture; a cross-build is not native execution evidence. The
modules are signed with a Developer ID and kept in `packages/core/native/`
([ADR 0407](../decisions/0407-the-native-module-is-signed-before-it-is-packed.md)): the packed lane,
the universal archive and artifact assembly take those bytes, so the shipped module is the one every
Darwin proof ran.

Inside a lane, independent work runs at once. The core suite is split by file across four `portable`
runners (`bun test --shard=N/4`); each shard is an ordinary sequential `bun test` in its own process,
and the graph check refuses a shard list that does not cover every file. In-process worker
parallelism (`bun test --parallel`) is not used: on a hosted runner a worker crashed with SIGSEGV and
took its sibling down with it. A test still must not depend on what else runs on the host: it counts
its own descriptors, not the process's, waits for an event rather than a sleep, and bounds a command
with a limit a loaded host can meet. The packed consumer
lane runs its installed proofs through a pool as wide as the host, each proof in its own temporary
directories; the pool starts the longest proofs first (`expectedMs` in `installed-proofs.ts`, a
measured duration that orders the pool and decides nothing else), so the lane lasts about as long as
its slowest proof rather than the sum of all of them. A proof marked
`exclusive` runs after the pool with nothing beside it but `idle` proofs: the Darwin artifact proof,
because it hides the shared `node_modules`, and the native process-lifetime proofs (owner loss, the
packed command lifecycle), which failed beside other proofs on a loaded macOS runner. An `idle`
proof only waits — the 61 s control that a command without `timeoutMs` has no hidden deadline — so it
starts with the lane and runs beside everything.

Every heavy Linux job (`plan`, `repository`, `portable`, `portable-lanes`, `tui`, `starter-package`,
`universal-native-build`, `supervised`, and `starter`) plus `darwin-contained-files` restores Bun's
package cache (`~/.bun/install/cache`, keyed by the hash of `bun.lock`) before
`bun install --frozen-lockfile`, so an install reads the registry only for what the lockfile
changed; a hanging registry had held one install for eight minutes. The lightweight aggregate jobs
`artifacts` and `result` install directly without restoring the cache because restoring the archive
costs more wall time than their frozen install; `universal-native-run` also installs directly
without a cache restore, and `darwin-native` installs nothing: it compiles one C file against the
runner's Node headers. Core typechecking runs
once in `repository` after `bun --filter stitchkit build` instead of repeating across every
`portable` shard, and the privileged Linux `--native-uid-only` proof runs at the end of
`portable-lanes` where `packages/core/dist` is already built.

## Local gate

`bun run verify` remains the exhaustive portable diagnostic gate. Release
candidates on `release/X.Y.Z` use structural lockfile/lint/types checks; complete selected
CI, including all unit tests, authorises publication. Ordinary pushes use `verify:fast`.
Only a direct unproven main release runs `bun scripts/verify.ts --release --if-changed` locally.
Its structural checks include the frozen-lockfile install, then build and bounded heavy lanes.
The local green memo covers the fast subset only, keyed by tree and toolchain; any source edit
invalidates it, and heavy lanes always run or are left to CI. Core artifact assembly delegates the
single build to package prepack.

Template unit tests are not run again at root after the generated starter lane has executed the
same tests from the packed scaffold. Authored template type checks remain separate because they
catch source drift before generation.

## Publication boundary

The tag workflow:

1. validates tag, package version, changelog and membership in the train;
2. requires successful `ci.yml` push CI for the exact tag SHA;
3. downloads that run's `release-packages` artifact;
4. waits until every package of its train that it publishes a range for is on npm at the train's
   version (`release-plan.ts train-requirements`): each tag publishes on its own, and a train
   publishes whole — `stitchkit-tui` never ships a peer range of a framework release that did not
   reach npm;
5. publishes only the matching tarball, idempotently refusing different bytes at an existing
   version;
6. creates the GitHub release from the validated changelog entry.

A check that compares a release with the published ones reads release tags (`scripts/release-tags.ts`),
and a clone without them is refused with how to get them. A job whose scripts reach such a check
checks out with `fetch-depth: 0`; `scripts/workflow-tags.test.ts` finds those jobs from the scripts'
imports and holds each to it.

Workflow permissions default to `contents: read`. OIDC `id-token: write` exists only in the
protected `npm-production` publication job. Every third-party action is pinned to a full commit
SHA. Superseded branch/PR runs are cancellable; tag publication is not.


## Delivery verification

A successful publish command confirms upload acceptance. Delivery also requires the
exact version and intended dist-tag in ordinary registry metadata, a downloadable
ordinary tarball with bytes matching the successful CI artifact, and a fresh installed
consumer that runs under both Bun and Node. Registry visibility may lag upload
acceptance; polling has a bounded deadline and a missing version remains pending.
Record registry publication and installed-consumer completion separately from command
start, so release measurements include external visibility waits and delivery checks.

## Evidence convergence

The semantic planner refuses contradictory lane flags or starter modes. Assembly and final
status both use `scripts/ci-evidence.ts` over named `needs` results. Selected jobs must succeed;
unselected jobs may succeed or be skipped; failed or cancelled jobs are refused. Plan and repository checks always succeed before assembly.
Final status also requires successful artifacts exactly when the plan requests them.

## A lost hosted runner in the nightly run

The evidence check fails closed on a lane GitHub never ran: a job no runner acquired reports
`abandoned`, and a runner shut down mid-job ends its step with exit 143. Neither is a defect, and a
nightly run that goes red for them teaches readers to ignore red. `.github/workflows/ci-retry.yml`
runs when `CI` completes and repeats it once, through `scripts/ci-retry.ts`, only when all of these
hold:

- the run is `schedule` or `push`, its first attempt, concluded `failure`;
- every unproven lane carries GitHub's own loss marker — the annotation "The job was not acquired by
  Runner", or the log line "The runner has received a shutdown signal" / "lost communication with
  the server". An exit code is never a marker: a test can send SIGTERM too;
- no lane other than the aggregates `artifacts` and `result`, which refuse a lost lane, failed.

The repetition is `rerun-failed-jobs` of the same run: same SHA and plan, only the lost lanes and
their dependents run again. A push run — the exact-SHA evidence publication reads — is repeated by
the same rule: a lost runner proved nothing about the code, and the repeat runs that code again
([ADR 0302](../decisions/0302-a-lost-runner-is-repeated-once-on-a-release-too.md)). A code failure
stays red, a pull request is not repeated, and the second attempt is not repeated, so a lane lost
twice still leaves the run red. A manual repeat of a candidate is recorded by the release operator
with its reason. The retry job alone
holds `actions: write`.

The packed local-HEAD starter lane (`starterModes` containing `head`) follows
`starterHeadDecision` (`scripts/release-starter-head.ts`, [ADR 0099](../decisions/0099-starter-head-skips-require-versioned-review.md)):
the planner and the local release profile both pass its answer to `evidenceLanes`, and a recorded
deferred review for the exact core version removes the `head` mode and nothing else.
A core release with a `### Security` section defers the starter only where the starter would
not receive the fix anyway: the review is refused when the starter targets the core's own minor, and
on another pre-1.0 minor it must name the follow-up starter release in `followUp`
(`"create-stitchkit@X.Y.Z"`, later than the current starter); `release:check` and pre-push then
refuse every train but that one until it is tagged ([ADR 0322](../decisions/0322-a-security-fix-bars-a-starter-deferral-only-where-the-starter-would-receive-it.md)).
The plan schema accepts a permitted omission and refuses any other
contradiction between the targets and the modes.
See [ADR 0226](../decisions/0226-evidence-covers-the-affected-tree.md).
