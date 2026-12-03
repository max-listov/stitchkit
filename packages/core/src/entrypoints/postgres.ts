/**
 * `stitchkit/postgres` — peer-free helpers for PostgreSQL applications,
 * including per-transaction serialization for Prisma SQL driver adapters.
 */

export {
  type PrismaDriverAdapter,
  type PrismaDriverAdapterFactory,
  type PrismaDriverTransaction,
  withSerializedPrismaTransactions,
} from '../postgres/serialize-prisma';
