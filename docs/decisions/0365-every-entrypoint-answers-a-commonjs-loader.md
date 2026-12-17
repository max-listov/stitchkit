---
title: "ADR 0365 — Every entrypoint answers a CommonJS loader"
description: "Each export of the stitchkit package carries a default condition naming the same ES module as its import condition, so require — Next.js loading next.config.ts under Node — resolves it and Node loads the module."
type: decision
status: accepted
created: 2026-12-17
updated: 2026-12-17
---

# ADR 0365 — Every entrypoint answers a CommonJS loader

**Relations:** Serves **I5**, **I6**. Found by the trial behind [ADR 0364](0364-a-test-overrides-the-environment-through-its-handle.md).

## Context

The package is ES modules only, and every export named two conditions: `types` and `import`. A
loader that resolves with the `require` conditions found no entrypoint at all and stopped with
`ERR_PACKAGE_PATH_NOT_EXPORTED`. Next.js 16 under Node loads `next.config.ts` through its own
`require` hook, so a config could not import any part of StitchKit — the case that surfaced it was
`readEnvFileFor` reading a monorepo's root `.env` for the config. A CommonJS file run by Bun 1.4
stops the same way (`Cannot find module`).

Node loads an ES module through `require` since 22.12, as long as its graph has no top-level
`await`. Probing every entrypoint through `require` on Node 26 loaded each one whose optional peers
were installed; the rest failed on the missing peer, as an `import` would.

## Decision

1. **Every export carries `default`, naming the same file as `import`.** One file serves both
   conditions, so there is no second copy of a module and no dual-package state.
2. **The manifest is checked:** a test refuses an export without `default` or with a `default` that
   differs from `import`, and the consumer lane requires `stitchkit`, `stitchkit/env` and
   `stitchkit/env/file` from a CommonJS file in the packed install, on Bun and on Node.

## Consequences

- `next.config.ts` and any other CommonJS loader import StitchKit on Node 22.12 and later.
- Between Node 22.3 and 22.11 `require` of an ES module still needs `--experimental-require-module`;
  the failure there is Node's `ERR_REQUIRE_ESM`, not a missing export.
- An entrypoint that gains top-level `await` stops loading through `require`
  (`ERR_REQUIRE_ASYNC_MODULE`); the consumer-lane check names the three entrypoints that config code
  imports.

## Alternatives considered

- **A CommonJS build beside the ES one.** Rejected: two copies of every module, two states for every
  singleton and a second build for one loader.
- **`default` only on the entrypoints a config reads.** Rejected: one rule for the manifest, and the
  next config to import another entrypoint would meet the same wall.
- **Telling applications to write `next.config.mts`.** Rejected as the answer: it changes the
  resolution of every relative import in the config, and the defect is the package's.
