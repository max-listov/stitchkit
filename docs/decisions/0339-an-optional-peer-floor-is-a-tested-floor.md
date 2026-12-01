---
title: "ADR 0339 — An optional peer floor is a tested floor"
type: decision
status: accepted
created: 2026-11-30
updated: 2026-11-30
---

# ADR 0339 — An optional peer floor is a tested floor

**Relations:** Applies [ADR 0122](0122-optional-peer-surfaces-are-proven-from-artifacts.md) (optional peer surfaces are proven from the packed artifact) and [ADR 0198](0198-stable-is-earned-and-kept-on-a-budget.md) (a break of a stable entrypoint is authorised by a decision). Serves **I7**, **I9**, **I14**.

## Context

The consumer lane installed every optional peer at its latest release, so the lower bound of each `peerDependencies` range was a promise nobody checked. When the lane first installed each peer at its declared floor, `stitchkit/react` failed on the declared `@tanstack/react-query` floor: on 5.0.0 the import refused with `SyntaxError: Export named 'environmentManager' not found` (exported from 5.91.0), and a strict typecheck refused `query-client.d.ts`, which names `MutationCacheConfig` (exported from 5.103.0). Every application on a version inside the declared range below 5.103.0 already had a broken install; only the range said otherwise.

## Decision

- The lower bound of every optional peer range is the lowest version the consumer lane proves: each fixture that installs a peer has a variant that installs it exactly at the declared floor, and the lane refuses an install that missed the floor it pins (`packages/core/scripts/consumer-lane/peer-floor.mjs`, `--peer-floor-only`).
- A floor the lane disproves is raised to the lowest proven version in the same release, never left as a documented exception. Raising it is a breaking change of the entrypoints that load the peer, announced with a `**Who must act:**` line and a migration.
- A floor is raised only when the code needs the newer peer; a floor is never raised to the latest version for its own sake.
- This release raises `@tanstack/react-query` for `stitchkit/react` from `>=5` to `^5.103.0`.

## Proof

- `packages/core/tests/consumer-lane-peer-floor.test.mjs`: every floor variant pins the peers its fixture installs at the floors the package declares, and an install that missed the pinned floor is refused.
- The same test holds every peer of `peerDependencies`, and every alternative of an `a || b` range, to a floor variant that pins it, and holds each floor variant to the installed proofs that load a peer it pins (`runsInstalledProof`): `declarations-peer-floor`, whose only check is the `public-declarations` proof, compiles the root, server, contract, application and node declarations at the floors of `@types/bun`, `@socket.io/*`, `socket.io(-client)` and `srvx@1.0.5`.
- With the previous `@tanstack/react-query` floor the lane fails exactly on `full-peer-floor`; with `^5.103.0` all floor variants pass.
- With the `@types/bun` floor lowered to `^1.0.0` in a copy of the package, `--peer-floor-only` fails exactly on `public-declarations/types` in `declarations-peer-floor`; with `^1.4.2` it passes.

## Consequences

- Breaking for applications importing `stitchkit/react` with `@tanstack/react-query` older than 5.103.0, whose installs already failed at import or typecheck; migration `react-query-floor` in `docs/guide/upgrading.md`.
- A new optional peer, or a new fixture that installs one, adds its floor variant in the same change.
