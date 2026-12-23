import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import {
  postgresConnectionConfig,
  withSerializedPrismaTransactions,
} from '../src/entrypoints/postgres';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const connectionString = process.env.POSTGRES_ADAPTER_DATABASE_URL;
if (connectionString && !new URL(connectionString).pathname.startsWith('/sk_lane_')) {
  throw new Error('Postgres adapter proof refuses a non-disposable database');
}

/**
 * Counts overlapping `client.query()` invocations on any single `pg.Client`.
 * Handles both promise calls and callback calls (`pg.Pool.query`) as well as
 * synchronous throws so `busy` never leaks.
 */
function watchClientOverlaps() {
  const proto = pg.Client.prototype;
  const original: (...args: unknown[]) => unknown = Reflect.get(proto, 'query');
  const busy = new WeakMap<object, number>();
  let overlaps = 0;

  Reflect.set(proto, 'query', function (this: object, ...args: unknown[]) {
    const running = busy.get(this) ?? 0;
    if (running > 0) overlaps += 1;
    busy.set(this, running + 1);
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      busy.set(this, Math.max(0, (busy.get(this) ?? 1) - 1));
    };

    const last = args.at(-1);
    if (typeof last === 'function') {
      const wrappedArgs = [
        ...args.slice(0, -1),
        (...cbArgs: unknown[]) => {
          done();
          return Reflect.apply(last, undefined, cbArgs);
        },
      ];
      try {
        return Reflect.apply(original, this, wrappedArgs);
      } catch (error) {
        done();
        throw error;
      }
    }

    try {
      const result = Reflect.apply(original, this, args);
      if (result instanceof Promise) return result.finally(done);
      done();
      return result;
    } catch (error) {
      done();
      throw error;
    }
  });

  return {
    get overlaps() {
      return overlaps;
    },
    reset() {
      overlaps = 0;
    },
    restore() {
      Reflect.set(proto, 'query', original);
    },
  };
}

function sqlQuery(sql: string, args: unknown[] = []) {
  return {
    sql,
    args,
    argTypes: args.map(() => ({ scalarType: 'int' as const, arity: 'scalar' as const })),
  };
}

async function runIsolatedWarningProbe(
  dbUrl: string,
  serialized: boolean,
): Promise<{ overlaps: number; warnings: string[]; values: number[] }> {
  const entrypointPath = fileURLToPath(
    new URL('../src/entrypoints/postgres.ts', import.meta.url),
  );
  const script = `
    import { PrismaPg } from '@prisma/adapter-pg';
    import pg from 'pg';
    import { withSerializedPrismaTransactions } from ${JSON.stringify(entrypointPath)};

    const warnings = [];
    process.on('warning', (w) => warnings.push(w.name + ': ' + w.message));

    const proto = pg.Client.prototype;
    const original = Reflect.get(proto, 'query');
    const busy = new WeakMap();
    let overlaps = 0;
    Reflect.set(proto, 'query', function (...args) {
      const running = busy.get(this) ?? 0;
      if (running > 0) overlaps += 1;
      busy.set(this, running + 1);
      const done = () => busy.set(this, Math.max(0, (busy.get(this) ?? 1) - 1));
      try {
        const res = Reflect.apply(original, this, args);
        if (res instanceof Promise) return res.finally(done);
        done();
        return res;
      } catch (err) {
        done();
        throw err;
      }
    });

    const raw = new PrismaPg({ connectionString: process.env.PROBE_DB_URL });
    const factory = ${serialized ? 'withSerializedPrismaTransactions(raw)' : 'raw'};
    const adapter = await factory.connect();
    let tx;
    let finished = false;
    try {
      tx = await adapter.startTransaction();
      const results = await Promise.all(
        [1, 2, 3].map((n) =>
          tx.queryRaw({
            sql: 'SELECT $1::int AS n FROM pg_sleep(0.05)',
            args: [n],
            argTypes: [{ scalarType: 'int', arity: 'scalar' }],
          }),
        ),
      );
      await tx.executeRaw({ sql: 'COMMIT', args: [], argTypes: [] });
      await tx.commit();
      finished = true;
      console.log(JSON.stringify({ overlaps, warnings, values: results.map((r) => Number(r.rows[0][0])) }));
    } finally {
      if (tx && !finished) {
        await tx.executeRaw({ sql: 'ROLLBACK', args: [], argTypes: [] }).catch(() => undefined);
        await tx.rollback().catch(() => undefined);
      }
      await adapter.dispose();
    }
  `;

  const child = Bun.spawn(['bun', '-e', script], {
    cwd: fileURLToPath(new URL('../../..', import.meta.url)),
    env: { ...Bun.env, PROBE_DB_URL: dbUrl },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  trackProcess(child.pid);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `warning probe exited ${exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
  }
  const line = stdout.trim().split('\n').at(-1) ?? '';
  return JSON.parse(line);
}

describe.skipIf(!connectionString)(
  'withSerializedPrismaTransactions on live PostgreSQL + PrismaPg',
  () => {
    test('plain PrismaPg overlaps and emits pg DeprecationWarning while serialized adapter produces zero overlaps and zero warnings', async () => {
      if (!connectionString) return;
      const [plain, wrapped] = await Promise.all([
        runIsolatedWarningProbe(connectionString, false),
        runIsolatedWarningProbe(connectionString, true),
      ]);

      expect(plain.values).toEqual([1, 2, 3]);
      expect(plain.overlaps).toBeGreaterThanOrEqual(2);
      expect(
        plain.warnings.some((message) =>
          /Calling client\.query\(\) when the client is already executing a query/.test(
            message,
          ),
        ),
      ).toBe(true);

      expect(wrapped.values).toEqual([1, 2, 3]);
      expect(wrapped.overlaps).toBe(0);
      expect(wrapped.warnings).toEqual([]);
    });

    test('failed query and concurrent rollback inside a transaction leave a max:1 pool cleanly reusable', async () => {
      if (!connectionString) return;
      const watch = watchClientOverlaps();
      let adapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      try {
        adapter = await withSerializedPrismaTransactions(
          new PrismaPg({ connectionString, max: 1 }),
        ).connect();

        const tx = await adapter.startTransaction();
        const [first, second] = await Promise.allSettled([
          tx.queryRaw(sqlQuery('SELECT 1 / 0')),
          tx.queryRaw(sqlQuery('SELECT 2 AS n')),
        ]);
        expect(first.status).toBe('rejected');
        expect(second.status).toBe('rejected');
        await tx.executeRaw(sqlQuery('ROLLBACK'));
        await tx.rollback();

        // Live concurrent race: rollback() must wait for the in-flight query before releasing the PoolClient.
        const tx2 = await adapter.startTransaction();
        const [inFlight, rollbackSql, rollbackRelease] = await Promise.allSettled([
          tx2.queryRaw(sqlQuery('SELECT 1 AS n FROM pg_sleep(0.05)')),
          tx2.executeRaw(sqlQuery('ROLLBACK')),
          tx2.rollback(),
        ]);
        expect(inFlight.status).toBe('fulfilled');
        expect(rollbackSql.status).toBe('fulfilled');
        expect(rollbackRelease.status).toBe('fulfilled');

        const healthy = await adapter.queryRaw(sqlQuery('SELECT 42 AS ok'));
        expect(Number(healthy.rows[0]?.[0])).toBe(42);
        expect(watch.overlaps).toBe(0);
      } finally {
        watch.restore();
        await adapter?.dispose();
      }
    });

    test('keeps serialization active after dispose() and reconnect for both internal and external pools', async () => {
      if (!connectionString) return;
      const watch = watchClientOverlaps();
      let externalPool: pg.Pool | undefined;
      try {
        const internalFactory = withSerializedPrismaTransactions(
          new PrismaPg({ connectionString }),
        );
        externalPool = new pg.Pool({ connectionString, max: 2 });
        const externalFactory = withSerializedPrismaTransactions(
          new PrismaPg(externalPool, { disposeExternalPool: true }),
        );

        for (const factory of [internalFactory, externalFactory]) {
          const firstAdapter = await factory.connect();
          try {
            const firstTx = await firstAdapter.startTransaction();
            await Promise.all([
              firstTx.queryRaw(sqlQuery('SELECT $1::int AS n FROM pg_sleep(0.03)', [1])),
              firstTx.queryRaw(sqlQuery('SELECT $1::int AS n FROM pg_sleep(0.03)', [2])),
              firstTx.queryRaw(sqlQuery('SELECT $1::int AS n FROM pg_sleep(0.03)', [3])),
            ]);
            await firstTx.executeRaw(sqlQuery('COMMIT'));
            await firstTx.commit();
          } finally {
            await firstAdapter.dispose();
          }

          // Reconnect on the same factory after dispose (covers PrismaPg's `externalPool = null` reset).
          const secondAdapter = await factory.connect();
          try {
            const secondTx = await secondAdapter.startTransaction();
            const rows = await Promise.all([
              secondTx.queryRaw(sqlQuery('SELECT $1::int AS n FROM pg_sleep(0.03)', [4])),
              secondTx.queryRaw(sqlQuery('SELECT $1::int AS n FROM pg_sleep(0.03)', [5])),
              secondTx.queryRaw(sqlQuery('SELECT $1::int AS n FROM pg_sleep(0.03)', [6])),
            ]);
            await secondTx.executeRaw(sqlQuery('COMMIT'));
            await secondTx.commit();
            expect(rows.map((r) => Number(r.rows[0]?.[0]))).toEqual([4, 5, 6]);
          } finally {
            await secondAdapter.dispose();
          }
        }
        expect(watch.overlaps).toBe(0);
      } finally {
        watch.restore();
        if (externalPool && !externalPool.ended) {
          await externalPool.end();
        }
      }
    });

    test('serializes live savepoints with concurrent queries without deadlocking', async () => {
      if (!connectionString) return;
      const watch = watchClientOverlaps();
      let adapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      const table = `sp_test_${crypto.randomUUID().replaceAll('-', '')}`;
      try {
        adapter = await withSerializedPrismaTransactions(
          new PrismaPg({ connectionString }),
        ).connect();
        const tx = await adapter.startTransaction();
        await tx.executeRaw(
          sqlQuery(`CREATE TEMP TABLE ${table}_tx (label text NOT NULL)`),
        );
        await tx.executeRaw(sqlQuery(`INSERT INTO ${table}_tx VALUES ('outer')`));

        const [, spCreated] = await Promise.all([
          tx.queryRaw(sqlQuery('SELECT 1 AS n FROM pg_sleep(0.03)')),
          tx.createSavepoint?.('sp_inner'),
        ]);
        expect(spCreated).toBeUndefined();

        await tx.executeRaw(sqlQuery(`INSERT INTO ${table}_tx VALUES ('inner')`));
        await tx.rollbackToSavepoint?.('sp_inner');
        await tx.releaseSavepoint?.('sp_inner');
        const rows = await tx.queryRaw(
          sqlQuery(`SELECT label FROM ${table}_tx ORDER BY label`),
        );
        await tx.executeRaw(sqlQuery('COMMIT'));
        await tx.commit();

        expect(rows.rows).toEqual([['outer']]);
        expect(watch.overlaps).toBe(0);
      } finally {
        watch.restore();
        await adapter?.dispose();
      }
    });

    test('supports live userDefinedTypeParser issuing nested adapter queries without deadlocking', async () => {
      if (!connectionString) return;
      const watch = watchClientOverlaps();
      const enumName = `udt_enum_${crypto.randomUUID().replaceAll('-', '')}`;
      let udtCalls = 0;
      let adapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      try {
        adapter = await withSerializedPrismaTransactions(
          new PrismaPg(
            { connectionString },
            {
              async userDefinedTypeParser(_oid, value, queryable) {
                udtCalls += 1;
                const bonus = await queryable.queryRaw(sqlQuery('SELECT 7 AS bonus'));
                return `${String(value)}:${String(bonus.rows[0]?.[0])}`;
              },
            },
          ),
        ).connect();
        await adapter.executeRaw(
          sqlQuery(`CREATE TYPE ${enumName} AS ENUM ('alpha', 'beta')`),
        );
        const tx = await adapter.startTransaction();
        const [first, second] = await Promise.all([
          tx.queryRaw(sqlQuery(`SELECT 'alpha'::${enumName} AS v`)),
          tx.queryRaw(sqlQuery(`SELECT 'beta'::${enumName} AS v`)),
        ]);
        await tx.executeRaw(sqlQuery('COMMIT'));
        await tx.commit();

        expect(udtCalls).toBe(2);
        expect(first.rows).toEqual([['alpha:7']]);
        expect(second.rows).toEqual([['beta:7']]);
        expect(watch.overlaps).toBe(0);
      } finally {
        watch.restore();
        await adapter
          ?.executeRaw(sqlQuery(`DROP TYPE IF EXISTS ${enumName}`))
          .catch(() => undefined);
        await adapter?.dispose();
      }
    });

    test('keeps non-transactional queries and separate transactions parallel across pool connections', async () => {
      if (!connectionString) return;
      const watch = watchClientOverlaps();
      let adapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      try {
        adapter = await withSerializedPrismaTransactions(
          new PrismaPg({ connectionString, max: 3 }),
        ).connect();
        // Three overlapping non-transactional queries must use distinct backend PIDs simultaneously.
        const poolResults = await Promise.all([
          adapter.queryRaw(sqlQuery('SELECT pg_backend_pid() FROM pg_sleep(0.1)')),
          adapter.queryRaw(sqlQuery('SELECT pg_backend_pid() FROM pg_sleep(0.1)')),
          adapter.queryRaw(sqlQuery('SELECT pg_backend_pid() FROM pg_sleep(0.1)')),
        ]);
        const poolPids = new Set(
          poolResults.map((result) => Number(result.rows[0]?.[0])),
        );
        expect(poolPids.size).toBeGreaterThanOrEqual(2);

        // Two concurrent interactive transactions hold two distinct connections simultaneously.
        const [tx1, tx2] = await Promise.all([
          adapter.startTransaction(),
          adapter.startTransaction(),
        ]);
        const [r1, r2] = await Promise.all([
          tx1.queryRaw(sqlQuery('SELECT pg_backend_pid()')),
          tx2.queryRaw(sqlQuery('SELECT pg_backend_pid()')),
        ]);
        await Promise.all([
          tx1.executeRaw(sqlQuery('COMMIT')).then(() => tx1.commit()),
          tx2.executeRaw(sqlQuery('COMMIT')).then(() => tx2.commit()),
        ]);
        expect(Number(r1.rows[0]?.[0])).not.toBe(Number(r2.rows[0]?.[0]));
        expect(watch.overlaps).toBe(0);
      } finally {
        watch.restore();
        await adapter?.dispose();
      }
    });
  },
);

describe.skipIf(!connectionString)(
  'postgresConnectionConfig on live PostgreSQL + PrismaPg',
  () => {
    test('bare PrismaPg loses TimeZone=UTC and search_path on conflicting ?options=, while postgresConnectionConfig enforces both and preserves statement_timeout', async () => {
      if (!connectionString) return;
      const schema = `sk_cfg_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const setup = await new PrismaPg({ connectionString }).connect();
      let bareAdapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      let safeAdapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      try {
        await setup.executeRaw(sqlQuery(`CREATE SCHEMA ${schema}`));

        const urlWithConflictingOptions = `${connectionString}?options=${encodeURIComponent(
          '-c statement_timeout=5000 -c TimeZone=Asia/Tokyo -c search_path=public',
        )}`;

        // Negative control: bare PrismaPg lets URL ?options= overwrite config.options.
        bareAdapter = await new PrismaPg(
          {
            connectionString: urlWithConflictingOptions,
            options: `-c search_path=${schema},public -c TimeZone=UTC`,
          },
          { schema },
        ).connect();
        const bareRow = await bareAdapter.queryRaw(
          sqlQuery(
            `SELECT current_setting('statement_timeout'), current_setting('TimeZone'), current_schema()`,
          ),
        );
        expect(bareRow.rows[0]).toEqual(['5s', 'Asia/Tokyo', 'public']);

        // Positive control: postgresConnectionConfig preserves statement_timeout and enforces searchPath + TimeZone=UTC.
        safeAdapter = await withSerializedPrismaTransactions(
          new PrismaPg(
            postgresConnectionConfig(urlWithConflictingOptions, {
              searchPath: [schema, 'public'],
            }),
            { schema },
          ),
        ).connect();
        const safeRow = await safeAdapter.queryRaw(
          sqlQuery(
            `SELECT current_setting('statement_timeout'), current_setting('TimeZone'), current_setting('search_path'), current_schema()`,
          ),
        );
        expect(safeRow.rows[0]?.[0]).toBe('5s');
        expect(safeRow.rows[0]?.[1]).toBe('UTC');
        expect(String(safeRow.rows[0]?.[2])).toContain(schema);
        expect(safeRow.rows[0]?.[3]).toBe(schema);
      } finally {
        await bareAdapter?.dispose();
        await safeAdapter?.dispose();
        await setup
          .executeRaw(sqlQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`))
          .catch(() => undefined);
        await setup.dispose();
      }
    });

    test('empty ?options= wipes bare PrismaPg config.options deterministically, while postgresConnectionConfig preserves parameters, timeZone: null, and pool settings', async () => {
      if (!connectionString) return;
      const urlWithEmptyOptions = `${connectionString}?options=`;
      let bareAdapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      let safeAdapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      let nullTzAdapter: Awaited<ReturnType<PrismaPg['connect']>> | undefined;
      try {
        // Negative control (server-TZ-independent): empty ?options= erases config.options statement_timeout.
        bareAdapter = await new PrismaPg({
          connectionString: urlWithEmptyOptions,
          options: '-c statement_timeout=4321 -c TimeZone=UTC',
        }).connect();
        const bareTimeout = await bareAdapter.queryRaw(
          sqlQuery(`SELECT current_setting('statement_timeout')`),
        );
        expect(bareTimeout.rows[0]?.[0]).not.toBe('4321ms');

        // Positive control with pool fields (max, idleTimeoutMillis) and structured parameters.
        const poolCfg = postgresConnectionConfig(
          { connectionString: urlWithEmptyOptions, max: 2, idleTimeoutMillis: 15_000 },
          { parameters: { statement_timeout: '4321' } },
        );
        expect(poolCfg.max).toBe(2);
        expect(poolCfg.idleTimeoutMillis).toBe(15_000);
        safeAdapter = await withSerializedPrismaTransactions(
          new PrismaPg(poolCfg),
        ).connect();
        const safeRow = await safeAdapter.queryRaw(
          sqlQuery(
            `SELECT current_setting('statement_timeout'), current_setting('TimeZone')`,
          ),
        );
        expect(safeRow.rows[0]).toEqual(['4321ms', 'UTC']);

        // timeZone: null leaves URL TimeZone intact without appending -c TimeZone=UTC.
        const urlWithTokyo = `${connectionString}?options=${encodeURIComponent('-c TimeZone=Asia/Tokyo')}`;
        nullTzAdapter = await new PrismaPg(
          postgresConnectionConfig(urlWithTokyo, { timeZone: null }),
        ).connect();
        const nullTzRow = await nullTzAdapter.queryRaw(
          sqlQuery(`SELECT current_setting('TimeZone')`),
        );
        expect(nullTzRow.rows[0]?.[0]).toBe('Asia/Tokyo');
      } finally {
        await bareAdapter?.dispose();
        await safeAdapter?.dispose();
        await nullTzAdapter?.dispose();
      }
    });
  },
);
