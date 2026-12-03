---
title: "ADR 0344: Peer-free per-transaction serialization for Prisma PostgreSQL adapters"
description: "Adds the evolving, peer-free server entrypoint `stitchkit/postgres` exporting `withSerializedPrismaTransactions`, which wraps a Prisma SQL driver adapter factory at the transaction boundary instead of patching `pg.PoolClient` or requiring `@prisma/adapter-pg` / `pg` as peers."
type: decision
status: accepted
created: 2026-12-03
updated: 2026-12-03
---

# ADR 0344: Peer-free per-transaction serialization for Prisma PostgreSQL adapters

**Relations:** Applies [ADR 0103](0103-entrypoints-declare-their-maturity.md) (new entrypoints start `evolving`), [ADR 0198](0198-stable-is-earned-and-kept-on-a-budget.md) (budgeted public surface), [ADR 0199](0199-one-owner-per-name-and-one-way-per-job.md) (one mechanism per job), and [ADR 0314](0314-postgres-agent-store-and-one-sql-for-two-dialects.md) (PostgreSQL leaves stay free of client/ORM peers). Serves **I5**, **I7**, **I8**, **I14**.

## Context

Prisma 7 can evaluate independent query-plan nodes (such as relation `include` batches) concurrently with `Promise.all`. Inside an interactive `$transaction`, every statement of the transaction runs on a single `pg.PoolClient`. `pg@8` queues overlapping `client.query()` calls internally while emitting a deprecation warning (`Calling client.query() when the client is already executing a query is deprecated and will be removed in pg@9.0`), and `pg@9` removes that internal queue.

Two consuming applications independently shipped workarounds at different layers:

1. **Pool-level `pg.PoolClient.query` patching** (`pool.on('connect', ...)` + external `pg.Pool` handed to `PrismaPg`):
   - `PgTransaction.commit()` and `rollback()` call `this.client.release()` synchronously outside the client's query queue, so a failing or cancelled transaction can release its connection back to the pool while queued statements are still pending; `pg-pool` overwrites `client.release` on every checkout, so `pool.on('connect')` cannot close that race.
   - `PrismaPg.dispose()` clears `this.externalPool = null` when `disposeExternalPool: true`, causing a subsequent `connect()` after `$disconnect()` to allocate an unserialized `new pg.Pool(this.config)` silently unless the caller wraps `PrismaPg` in a second custom factory.
   - Patching `pg.Client` requires depending on `pg` (adding an optional peer floor to maintain under ADR 0339) and skips `Submittable`/callback queries.
2. **Adapter-level `Transaction` `Proxy`** (wrapping `PrismaPg` → `connect()` → `startTransaction()`):
   - Synchronizes `commit()` and `rollback()` (and therefore `client.release()`) in the same FIFO queue as `queryRaw()` and `executeRaw()`, preserves `PrismaPg`'s own pool lifecycle across `$disconnect()` and reconnect, keeps non-transactional pool queries and concurrent transactions parallel, and never mutates `pg.Client`.
   - However, coupling directly to `new PrismaPg(...args)` adds an optional peer dependency on `@prisma/adapter-pg`, omitting savepoint methods (`createSavepoint`, `rollbackToSavepoint`, `releaseSavepoint`) and `connectToShadowDb()` leaves gaps, using `Promise.allSettled([run])` retains query results in closure state and suppresses unhandled rejections, and unconditional `value.bind(target)` breaks the ES Proxy `[[Get]]` invariant on frozen own data properties.

## Decision

1. **Add the peer-free `evolving` server entrypoint `stitchkit/postgres`** (`browser: false`, zero new `peerDependencies`). Placing it in an evolving Postgres leaf keeps temporary ORM workaround mechanics out of the `stable` `stitchkit/server` surface and lets StitchKit retire or reshape it cleanly in a minor release once upstream Prisma serializes transaction I/O natively.
2. **Serialize at the Prisma transaction boundary with `withSerializedPrismaTransactions<F extends PrismaDriverAdapterFactory>(adapter: F): F`.**
   - Structural interfaces (`PrismaDriverAdapterFactory`, `PrismaDriverAdapter`, `PrismaDriverTransaction`) accept `PrismaPg` and any compatible `SqlDriverAdapterFactory` / `SqlMigrationAwareDriverAdapterFactory` without importing `@prisma/adapter-pg`, `@prisma/driver-adapter-utils` or `pg`, while preserving the exact concrete type `F`.
   - The factory proxy wraps `connect` and (when present as a function) `connectToShadowDb`, forwarding arguments. The adapter proxy wraps `startTransaction`, leaving pool-level `queryRaw`, `executeRaw`, `executeScript`, `dispose` and `underlyingDriver` parallel and untouched.
   - Each transaction proxy serializes all seven connection-using methods (`queryRaw`, `executeRaw`, `commit`, `rollback`, `createSavepoint`, `rollbackToSavepoint`, `releaseSavepoint`) through a single non-retaining `wait` + `gate` + `try/finally` FIFO queue. Optional methods absent on the target remain untouched (`undefined`), never synthesized.
   - Methods execute with `this = target` (preserving `#private` fields and avoiding self-deadlock when `createSavepoint` calls `this.executeRaw` or `queryRaw` invokes `userDefinedTypeParser(..., this)`), while `readOwnProperty` honours the ES Proxy `[[Get]]` invariant for non-configurable, non-writable own data properties and `set` delegates with `receiver = target`.
   - Wrapping is idempotent via `WeakSet` across factory, adapter and transaction layers, and fails fast with `TypeError` on non-factory inputs (including raw `pg.Pool`, which exposes `.connect()` without `provider`/`adapterName`) or non-configurable, non-writable own intercepted methods.
3. **Do not ship a raw `pg.Pool` wrapper (`createSerialPool`).** Non-transactional `pg.Pool.query()` already checks out an independent client per call, and shipping a second mechanism would violate I7 and I8 while reintroducing the `client.release()` race.

## Consequences

- Consuming applications replace per-app workarounds with one peer-free call (`withSerializedPrismaTransactions(new PrismaPg(...))`) without adding or pinning any peer in `stitchkit`.
- Real PostgreSQL + `pg` + `PrismaPg` overlap, `DeprecationWarning`, rollback/reuse, savepoint, `userDefinedTypeParser`, parallelism and `$disconnect()` → reconnect proofs run in `bun run test:postgres-stores` and CI alongside `PrismaClient.$transaction` in `examples/agent-store-prisma`.
- The `create-stitchkit` starter template adopts `stitchkit/postgres` in the subsequent starter release train after this framework patch is published on npm (following the two-train rule).
