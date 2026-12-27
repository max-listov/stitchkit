import { env } from '@app/config';
import { PrismaClient } from '@app/db';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  postgresConnectionConfig,
  withSerializedPrismaTransactions,
} from 'stitchkit/postgres';

const adapter = withSerializedPrismaTransactions(
  new PrismaPg(postgresConnectionConfig(env.DATABASE_URL)),
);

export const prisma = new PrismaClient({ adapter });
