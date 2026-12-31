---
title: Local gates — what runs where, and why
description: Which local gate a push earns, why the release rows cost what they cost, and how the green memo and the publication-privacy scan are kept honest.
type: architecture
status: active
created: 2026-09-23
updated: 2026-12-01
---

# Local gates — what runs where, and why

The rules live in [`AGENTS.md`](../../AGENTS.md#what-runs-where); this page holds their reasoning.
The CI graph and the publication boundary are in [`ci-release.md`](./ci-release.md); the release
protocol in [`release-process.md`](./release-process.md).

## The load lane is a diagnostic, not a gate

`bun run load-lane` (`scripts/load-lane.ts`) runs the tests that depend on timing — process cleanup
within its grace budget, native command owners, wall-clock deadlines — under one busy worker per
core, each file several times. `.github/workflows/load.yml` runs it every night. It gates nothing
and is not release evidence: a red run names a timing bound that does not hold under load, found at
night instead of beside another project's gate during a release. A test that waits long declares
its own limit rather than leaning on the runner's default.

## `verify` is every portable gate CI runs

Every profile builds before it checks types and runs tests. The build checks the published
declarations (`check-public-types`): a public signature naming an unexported type passes the type
check and the tests and is caught only by the build, after push. The
terminal package's own check and tests read the framework's build, which otherwise is the
previous one. The steps up to the tests run in order; the heavy lanes after them run side by side.

Release candidates use the structural candidate profile on `release/X.Y.Z`, followed by the complete selected CI
for the exact SHA. `bun scripts/verify.ts --release` protects a direct unproven main release. `verify` is the whole portable local gate and it runs **every portable gate CI
runs**: the frozen-lockfile install every runner performs first and the check that `bun.lock` records
every workspace manifest, the root included (`scripts/release-lockfile.ts`; the install alone accepts a
manifest the lock never wrote), lint, the build, typecheck, tests, the
Postgres stores lane (the agent store and the Telegram update store against a real server), the Next-SSR and Node smokes, the packed consumer lane, the packed
starter lanes and the supervised PM2 lane. Its prerequisites are listed in
[`CONTRIBUTING.md`](../../CONTRIBUTING.md), and all of them arrive with `bun install` except a
reachable PostgreSQL and the Playwright browsers.

CI plans jobs and reads release metadata before building the workspace. Keep the copy of
`stitchkit` used by `stitchdevkit` on its published version, even when the workspace has the
same version. A workspace link can pass locally with an existing `dist` and fail on a fresh
checkout. After changing release tooling, run `bun test scripts/release-lockfile.test.ts`
to check the installed dependency and its version from the tool's directory.

The only CI-only qualifier is work another kernel cannot execute: real macOS arm64/x64 builds and
packed Bun/Node process/files probes, plus relocated JS and standalone native artifacts
with integrity and refusal controls (ADR 0135). Every other CI lane has a local step, and
`scripts/gate-parity.test.ts` holds that equivalence mechanically. A lane that only CI runs
is a lane whose red result lands on the release commit, the one commit whose run cannot be
repaired in place (see [Order inside a release](./release-process.md#order-inside-a-release)).
The supervised lane needs no global install: its supervisor is a pinned devDependency.

The equivalence holds only on CI's toolchain. `scripts/bun-pin.test.ts`, part of every `verify`, fails
on a Bun other than the one the workflows pin, and holds every pin — each workflow `bun-version`, the
starter image's `BUN_VERSION` and every `packageManager` — to one version. 0.119.0 passed `verify`
on Bun 1.4.4 and failed CI on the pinned 1.4.2, which cannot install relative `link:` dependencies.

Lanes run side by side, and several read `packages/core/dist` while another rebuilds it — packing
the core runs `prepack`, which starts with `rm -rf dist`. Everything that writes or reads that
`dist` therefore runs under `scripts/package-build-lock.ts`, keyed on `packages/core`: the build,
`bun pm pack`, and `agent-template-lane`, which typechecks the agent template against it. The 0.94
starter-and-terminal train found the reader without the lock — its typecheck saw the declarations
vanish mid-rebuild and failed on `TS7016` for every `stitchkit/*` import.

A lane builds the packages it packs, because it proves the tree it was started on. Inside one
`verify` run the sequential `build` step has built that tree, and `verify` tells the lanes it starts
(`STITCHKIT_VERIFY_BUILT`, `scripts/lane-build.ts`) so they do not build again side by side. A `dist`
left by an earlier run is never the reason to skip: the `head` profile has no build step, and a lane
that trusted an existing `dist` would certify code it never built.

## What runs where

CI plans evidence per SHA. A release commit, a scheduled run and a manual run select every
package; an ordinary push or pull request narrows by the paths it changed, and shared tooling,
workflows, hooks, root manifests and `bun.lock` select every package. A push whose SHA already
has a successful push run (the main fast-forward of a release branch) selects nothing, so a
release pays for one full matrix. Portable core, TUI, starter, supervised and real-Darwin lanes
start independently after the small planner; only publication assembly waits for selected
evidence and native binaries. A starter-only change runs published-target compatibility, a core
change runs packed HEAD, and a release or scheduled run retains the complete target × HEAD
matrix. Darwin packs the public package but executes only the platform-specific
process/files and native artifact proofs from the installed registry. Each macOS runner qualifies
its real architecture; portable skips and cross-builds cannot certify native execution. → ADR 0136.

So the local gate **complements** CI instead of copying it, and `pre-push` picks by what a red run
would cost on the commit being pushed:

| Push | Local gate | Why |
| --- | --- | --- |
| ordinary branch push | `lockfile`, `lint`, `build`, `check`, `test` (~50s) | a red CI run costs one follow-up push |
| `release(...)` commit to a **`release/**`** branch | metadata, then `lockfile`, `lint`, `build`, `check` and `test:release-metadata` | nothing is published; CI gates that exact SHA before main sees it |
| `release(...)` commit **to main** with no green run for its SHA | metadata, then `verify --release` for the selected train (heavy concurrency measured from host and cgroup headroom, `VERIFY_HEAVY_CONCURRENCY` overrides) | a red run here cannot be repaired in place |
| `release(...)` commit to main that CI already passed | metadata only | the fast-forward publishes a tree CI has answered for on this exact SHA |
| tag only | release metadata; for a **scaffolder** tag also the lockfile check | the commit already has a green exact-SHA run |

The release rows are the whole argument. `assert-subject` requires a tag to sit on a
`release(<scope>): … in X.Y.Z` commit and `assert-head` requires that commit to be the branch head,
so a red run on an already-pushed **main** release commit is repaired only by making a **new**
release commit. That asymmetry is what the expensive local gate buys, and it exists only where the
commit lands on main unproven. Push the same commit to `release/X.Y.Z` first and CI answers for
the exact SHA before anything is published — a red run there is repaired by amending the commit.
The local gate then has nothing left to prove, and `ciAlreadyAnsweredFor` says so out loud rather
than skipping silently: it prints whether it skipped because the run was green, because it was not,
or because GitHub could not be reached. Everywhere else, red is two and a half minutes and a fix.

## A test run leaves no process behind

A test of the process primitives starts real processes, and one that fails or times out before it
records them leaks them: the suite is green and they live on with `PPID=1`. Two halves, because a
runner killed with SIGKILL runs no cleanup. A test registers what it starts before it can exist
(`tests/support/process-reaper.ts`: `trackGroupLeader` as `onLeaderStarted`, `trackProcess`,
`trackPidFile`) and `reapAfterEachTest()` kills it in `afterEach` and on an interrupt. The package
suites of `bun run test` and `bun run consumer-lane` of the core package then run under
`scripts/test-leak-gate.ts`, which makes itself the subreaper of the run, so every orphan reparents
to the gate whatever its session, group, environment or working directory. A live child of the
gate once the command has exited is a leak: the gate names it, kills it and fails the run. Where the
kernel cannot do this (no Linux `prctl`), the gate says the process check was not measurable and
runs the command without it. → ADR 0249.

## A test run leaves no temporary file behind

The suites call the gate with `--tmpdir`: the run gets a fresh, empty `TMPDIR` (`/tmp/sk-run-<pid>-XXXXXX`,
short for unix socket paths, mode `1777` like `/tmp`), and once the command has exited the gate
names what is left in it, removes it, and fails the run if anything was. A run that is killed removes
nothing, so its directory carries its process ID and the next run takes it away. A directory recreated by a
write the test did not wait for, or by a timer of a resource the test left running, is caught in a
shard even when the file alone ends first. `scripts/test-suites.test.ts` refuses a suite that is not
gated this way. Two script tests, `lane-processes` and `load-lane`, run as their own suite
(`scripts orphans`) without the process half (`--no-process-check`), because they prove what happens
to an orphan adopted by init; every other script test keeps the whole gate, and CI runs both suites
by name (`bun scripts/test-suites.ts scripts 'scripts orphans'`). The consumer lane skips `--tmpdir`,
because it keeps its work directory on a failure on purpose. → ADR 0321.

## The suites run side by side

The root `bun run test` (`scripts/test-suites.ts`) starts every suite as its own process at once:
the core suite in four file shards, the same `--shard=N/4` split CI runs on four runners, then the
terminal, scaffolder and repository-script suites. Each is an ordinary sequential `bun test`; each
suite and core shard has its own leak gate and `TMPDIR`, and a process can only reparent to the gate
of its own shard.
Output is printed whole per suite when it ends, and one failed suite fails the step and is named.
The step answers in the time of its slowest shard rather than the sum of all suites. Running
side by side is load, so a test must hold under it: a shell it kills is `exec`ed into its command,
or the whole group is killed, because a forked child outlives a signal sent to the shell alone; and
a wait derives its delay from the same clock read that decided to wait.

## The publication-privacy scan runs twice: on the working tree and on push

The push scan runs on both pushes and is never memoised. It reads the index, and the memo's key is a
working-tree hash that counts untracked files — so a new file is inside the key and outside the
scan at the same time, and `git add` moves neither. A push therefore skipped it once and published
a real machine path; CI went red afterwards, which for a public repository is a report rather than
a refusal. It costs 367 ms. → [ADR 0164](../decisions/0164-a-local-gate-refuses-ci-only-reports.md)

`bun run lint` scans the working tree as well (`lint:privacy`, `--worktree`): what the next
`git add --all` would carry, read from disk, ignored files left out. That is the set the memo's key
describes, so it may sit inside `verify` and CI: a leak written but not yet staged refuses there
instead of at the push that follows a green `verify`. It costs about three seconds.
→ [ADR 0341](../decisions/0341-the-working-tree-scan-refuses-a-leak-before-it-is-staged.md)

Its shapes know no names, since a list kept here would publish what it protects; a project name has
no shape, though. So the names come from outside: a clone whose git config `stitchkit.privateNames`
names a JSON list of them refuses every spelling of each in what git carries, file paths included
(`scripts/publication-private-names.ts`), and a clone without the setting says the names were not
checked instead of reporting them clean.

## Metadata before machinery

On both pushes a release commit's changelog is read — version against the manifest,
`### ⚠️ Breaking changes` against its `**Who must act:**` line, the breaking section against the
version calibre, the promoted migration section, and the breaking-entry metadata of
[ADR 0198](../decisions/0198-stable-is-earned-and-kept-on-a-budget.md), amended by ADR 0204 — *before* `verify` starts,
out of the commit being pushed rather than the working tree. It is one file and a regular
expression; the gate behind it is eight minutes. It runs for every pushed release commit, not only
for tags: a bad release commit would otherwise go through the whole gate and a CI run before the tag
was refused, at which point the commit is public and the fix needs a second release commit, a second
gate and a second CI run. The order lives in one observed function (`prePushMetadataGate`)
rather than in the sequence of statements around it.

The same checks run earlier still, on every ordinary push: `scripts/release-unreleased-rehearsal.test.ts`
rolls each target's `[Unreleased]` notes and `## Unreleased migration: …` sections in memory to the
version their content calls for and passes them through `assertReleaseNotesMetadata`, the one function
`validateReleaseTag` uses. A companion's queued breaking section is written weeks before its train; a
malformed one is red on the push that wrote it, not on `release:check`.

## The green memo

Only the `fast` subset (`lockfile`, `lint`, `build`, `check`, `test`) is remembered
(`scripts/gate-memo.ts`). An unchanged tree is not gated twice, any edit to any file runs it
again, and a skip always prints which run answers for it. Heavier lanes read PostgreSQL,
browsers and the network, none of which a tree hash can see, and exact-SHA CI is what answers
for them; they run every time or are left to CI.

The key is the working-tree hash plus the toolchain (Bun, Node, platform) — never a commit, a
branch or a clock. A green run of any profile that contains every fast step (`fast`, `full`,
`--release`) writes the fast record; a profile whose steps are all fast steps (`fast`,
`--candidate`) is skipped by `--if-changed` when that record exists. `--if-changed` on any
other profile prints that it runs in full. The candidate profile writes nothing: it has no
unit tests, so it cannot certify the fast subset.

The record lives in the machine's cache, never in the repository, and the tree hash is taken
through a scratch `GIT_INDEX_FILE`, so the gate never writes to the index. The file is one Zod
schema (`GateMemoSchema`); a damaged gate entry reads as empty. Memo updates hold the exclusive
lock across the whole read, modify and atomic replace, so readers see a complete old or new
document and an interrupted writer leaves the old bytes.

A run saves nothing when its inputs moved: the tree hash is taken before and after, and the
input generation (inode change times, plus watchers on the input directories that follow Git's
ignore policy) catches content changed and restored within the run. Ignored build output churn
does not count. A non-ignored symlink input disables reuse and saving with an explicit
diagnosis, because Git records the link text and not the target the tools read. The checks still
execute. Generated tracked declarations and the package README are written only when their
bytes differ, so regeneration of unchanged inputs preserves the record.

This is a local reuse decision; exact-SHA push CI remains the publication authority.

## CI is the only authority for publication

`select-ci-run` demands a successful **push** run for the exact SHA, and nothing local can
substitute for it.

ADR 0011 describes an earlier arrangement in which every push ran the whole gate. It is a
historical record and is not edited; this page and `AGENTS.md` are the live answer.


## Candidate structural preflight

`bun scripts/verify.ts --candidate` runs lockfile, lint, the build, types and `test:release-metadata` — the
few seconds of tests that read the changelog, migrations, the links to them, maturity table and manifests a
metadata-only release commit changes (ADR 0247; the list is that root script). Only release
commit tips pushed to the remote `release/**` namespace receive this profile;
an ordinary commit, unrelated topic branch or mixed ordinary push keeps fast
checks. An unproven default-branch release retains the full local gate.

The rest of the unit tests run in the mandatory exact-SHA push CI before any main/tag/npm.
A candidate run cannot certify `verify:fast`, which includes tests; it can be skipped
by an existing fast record for the same tree. Full and fast diagnostic commands retain all their steps.
Privacy and metadata are never skipped; failed or mismatched CI blocks publication.

Heavy-lane concurrency is `floor(available memory / 3.5 GiB)`, at most two, where 3.5 GiB is the measured
footprint of the heaviest lane (Next build plus three browsers). Available memory is the host's `MemAvailable`; when
swap is nearly exhausted it is `MemFree`, because evicting needs somewhere to go. An unreadable `/proc/meminfo`
selects one lane. `VERIFY_HEAVY_CONCURRENCY` overrides the estimate, and a session under a cgroup memory limit sets it
because the host figure does not see that limit. A failing lane is named with the memory floor the lanes ran through,
so a kill is never attributed to memory without a number.
