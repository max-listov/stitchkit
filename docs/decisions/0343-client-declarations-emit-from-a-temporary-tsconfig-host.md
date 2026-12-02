---
title: "ADR 0343: Client declarations emit from a temporary tsconfig host outside the project tree"
description: "`buildClientPackage` writes its generated declaration tsconfig inside its temporary work directory under a mirrored ancestor `node_modules` symlink chain instead of beside the project's tsconfig, so the consuming checkout is never dirtied while `@types/*`, non-`@types` `types` packages and relative project options keep resolving."
type: decision
status: accepted
amends: ["0331"]
created: 2026-12-02
updated: 2026-12-02
---

# ADR 0343: Client declarations emit from a temporary tsconfig host outside the project tree

**Relations:** Amends [ADR 0331](0331-a-client-package-is-one-module-graph-proven-installed.md) (its declaration-emit clause: the generated tsconfig now lives inside the build's temporary directory, not beside the project's tsconfig) and applies [ADR 0199](0199-one-owner-per-name-and-one-way-per-job.md) (one way per job).

## Context

ADR 0331 placed the temporary `.client-package-<uuid>.tsconfig.json` beside the project's own
`tsconfig.json` for the length of declaration emission, because TypeScript resolves default
`typeRoots` (`node_modules/@types` up the directory chain) and non-`@types` entries in
`compilerOptions.types` (such as `vite/client` or package subpaths with `exports`) by walking
upward from the config file's directory rather than from `cwd`.

In a real consuming project running a full gate, that file flickers as an untracked entry in Git
status and editor Source Control for the duration of the emit, and an abrupt termination (`SIGKILL`
or OOM) leaves it behind in the checkout.

Moving the generated config naively into `tmpdir()` breaks two real lookups:

1. Without a `node_modules` chain above the generated config, both default `@types/*` lookup and
   explicit `types` entries fail with `TS2688`.
2. Setting an explicit `typeRoots` array of `<ancestor>/node_modules/@types` directories fixes
   `@types/*`, but overrides any `typeRoots` declared by the project and disables TypeScript's
   fallback resolution of non-`@types` packages in `types`.
3. Materialising the config through `tsc --showConfig` adds a second compiler invocation, walks the
   whole project's `include` tree (over 100 KB of file paths on medium repositories), loses
   inherited `pathsBasePath`, fails on configs whose `include` matches no files (`TS18003`), and
   requires hand-maintaining every path-bearing compiler option across TypeScript major versions.

## Decision

1. **Zero writes to the project tree.** `emitClientDeclarations` receives the build's temporary
   `work` directory, creates a unique `declarations-*` host directory inside it, and removes that
   host directory in `finally`. No temporary file is written to `dirname(input.tsconfig)`.
2. **Mirrored ancestor `node_modules` chain.** Walking upward from the logical `dirname(tsconfig)`,
   every existing `node_modules` directory (verified with `stat().isDirectory()`, resolved with
   `realpath()`, deduplicated keeping the nearest occurrence) is linked inside the temporary host
   as nested subdirectories `d0/d1/.../d{k-1}/node_modules` ordered farthest-first (`dir` on POSIX,
   `junction` on Windows). When no ancestor `node_modules` exists (`k === 0`), the generated
   `tsconfig.json` sits directly in the host directory.
3. **`extends: input.tsconfig` stays the one mechanism.** The generated `tsconfig.json` keeps
   `extends: input.tsconfig` with `files: input.entries`, `include: []`, logical `rootDir`,
   `outDir` and `declarationDir`, `composite: false`, `incremental: false` and
   `declarationMap: false`, and runs `tsc` once with `cwd` set to the project root. Relative
   `typeRoots`, `paths` and `rootDirs` declared in the project tsconfig (or its own `extends`
   chain) continue to resolve natively relative to the file that declared them.

## Consequences

- Declaration emission never creates, modifies or deletes files in the project's tsconfig
  directory, on success, refusal or abrupt process termination (the only write under the project
  tree, if any, is the caller-requested `outDir`).
- Monorepo `@types/*` shadowing (nearest `node_modules/@types` wins), non-`@types` `types`
  packages including `exports` subpaths, explicit relative `typeRoots`, regular files named
  `node_modules` in ancestor directories, and `composite`/`incremental`/`tsBuildInfoFile` project
  configs work without extra compiler invocations or manual config re-serialization.
- Known boundaries documented in `client-declarations.ts`: `${configDir}` inside non-overridden
  path options (`paths`, `rootDirs`, `typeRoots`) resolves to the temporary host directory rather
  than the project root (and fails loudly during `declarations` rather than emitting a broken
  archive); `preserveSymlinks: true` can surface a type package under both its mirrored and
  imported paths; and an ambient `node_modules` above `tmpdir()` remains reachable past the
  mirrored chain when no explicit `typeRoots` is set.
