/**
 * `stitchkit/postgres` — peer-free helpers for PostgreSQL applications,
 * including safe `pg` / `PrismaPg` startup option merging (`TimeZone=UTC`, `search_path`,
 * and URL `?options=`) and per-transaction serialization for Prisma SQL driver adapters.
 */

export {
  type PostgresConnectionConfig,
  type PostgresConnectionOptions,
  postgresConnectionConfig,
} from '../postgres/connection-config';
export {
  type PrismaDriverAdapter,
  type PrismaDriverAdapterFactory,
  type PrismaDriverTransaction,
  withSerializedPrismaTransactions,
} from '../postgres/serialize-prisma';
