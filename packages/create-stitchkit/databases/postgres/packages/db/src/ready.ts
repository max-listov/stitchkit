import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

/**
 * Whether PostgreSQL can serve this application now, and one sentence of what to do when it
 * cannot. A role asks before it answers, and the `db:*` commands ask before Prisma.
 */
const CONNECT_TIMEOUT_MS = 5000;
const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

/** A reason that a person can remove. Its message is the whole answer; a stack adds nothing. */
export class DatabaseNotReady extends Error {
  override name = 'DatabaseNotReady';
}

const EXAMPLE_CREDENTIALS = ['USER', 'PASSWORD'].join(':');

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** What to do about a connection PostgreSQL did not give. The address is named, the password never. */
function remedy(url: URL, error: unknown): string {
  const place = `${url.hostname}:${url.port || '5432'}`;
  const database = decodeURIComponent(url.pathname.slice(1));
  const code = codeOf(error);
  switch (code) {
    case '3D000':
      return `PostgreSQL at ${place} has no database "${database}". Create it: createdb ${database}`;
    case '28P01':
    case '28000':
      return `PostgreSQL at ${place} refused the user "${decodeURIComponent(url.username)}". Correct the name and password in DATABASE_URL.`;
    default:
      return `PostgreSQL does not answer at ${place}${code ? ` (${code})` : ''}. Start it, or correct DATABASE_URL in .env.`;
  }
}

async function connect(address: string): Promise<Client> {
  if (address.includes(EXAMPLE_CREDENTIALS)) {
    throw new DatabaseNotReady(
      `DATABASE_URL in .env is still the example. Replace ${EXAMPLE_CREDENTIALS} with a user of your PostgreSQL server.`,
    );
  }
  const client = new Client({
    connectionString: address,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    throw new DatabaseNotReady(remedy(new URL(address), error), { cause: error });
  }
}

/** The migrations of this source that the database has not had. */
async function pendingMigrations(client: Client): Promise<string[]> {
  const entries = await readdir(MIGRATIONS, { withFileTypes: true });
  const declared = entries.filter((entry) => entry.isDirectory()).map(({ name }) => name);
  if (declared.length === 0) return [];
  const ledger = await client.query<{ known: string | null }>(
    `SELECT to_regclass('_prisma_migrations')::text AS known`,
  );
  if (!ledger.rows[0]?.known) return declared;
  const applied = await client.query<{ migration_name: string }>(
    'SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL',
  );
  const done = new Set(applied.rows.map((row) => row.migration_name));
  return declared.filter((name) => !done.has(name));
}

export async function assertDatabaseReady(address: string): Promise<void> {
  const client = await connect(address);
  try {
    const pending = await pendingMigrations(client);
    if (pending.length > 0) {
      throw new DatabaseNotReady(
        `The database has not had ${pending.length} of the migrations of this source (${pending.join(', ')}). Run: bun run db:deploy`,
      );
    }
  } finally {
    await client.end();
  }
}

/** Only that the server is there and lets this user in: what a command of Prisma needs. */
export async function assertServerReady(address: string): Promise<void> {
  await (await connect(address)).end();
}
