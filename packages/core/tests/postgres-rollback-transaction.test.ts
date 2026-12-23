import { describe, expect, test } from 'bun:test';
import { runRollbackTransaction } from '../src/entrypoints/postgres';
import { instanceOf } from './support/narrow';

interface FakeTx {
  insert(row: string): Promise<{ id: number; row: string }>;
  rows(): readonly string[];
}

function createFakeDb(options?: { failOnRollback?: Error }) {
  const committed: string[] = [];
  let txCount = 0;

  const client = {
    async $transaction<T>(
      fn: (tx: FakeTx) => Promise<T>,
      _txOptions?: { timeout?: number; maxWait?: number },
    ): Promise<T> {
      txCount += 1;
      const staged = [...committed];
      const tx: FakeTx = {
        async insert(row) {
          staged.push(row);
          return { id: staged.length, row };
        },
        rows: () => [...staged],
      };
      try {
        const result = await fn(tx);
        committed.length = 0;
        committed.push(...staged);
        return result;
      } catch (err) {
        if (options?.failOnRollback) throw options.failOnRollback;
        throw err;
      }
    },
  };

  return {
    client,
    committed: () => [...committed],
    txCount: () => txCount,
  };
}

describe('runRollbackTransaction', () => {
  test('dry run of three writes returns three results with committed: false and leaves zero rows', async () => {
    const db = createFakeDb();
    const res = await runRollbackTransaction(db.client, async (tx, rollback) => {
      const results = [await tx.insert('a'), await tx.insert('b'), await tx.insert('c')];
      return rollback({ results, dryRun: true as const });
    });

    expect(res.committed).toBe(false);
    if (!res.committed) {
      expect(res.value.dryRun).toBe(true);
      expect(res.value.results).toHaveLength(3);
    }
    expect(db.committed()).toEqual([]);
  });

  test('step failure on step 2 rolls back and returns partial results with committed: false', async () => {
    const db = createFakeDb();
    const inputs = ['ok-1', 'bad-2', 'never-3'];
    const res = await runRollbackTransaction(db.client, async (tx, rollback) => {
      const results: Array<{ step: number; status: 'accepted' | 'rejected' }> = [];
      for (let i = 0; i < inputs.length; i += 1) {
        const item = inputs[i];
        if (item === undefined) continue;
        if (item.startsWith('bad')) {
          results.push({ step: i + 1, status: 'rejected' });
          return rollback({ results, stoppedAt: i + 1 });
        }
        await tx.insert(item);
        results.push({ step: i + 1, status: 'accepted' });
      }
      return { results };
    });

    expect(res.committed).toBe(false);
    if (!res.committed) {
      expect(res.value.stoppedAt).toBe(2);
      expect(res.value.results).toEqual([
        { step: 1, status: 'accepted' },
        { step: 2, status: 'rejected' },
      ]);
    }
    expect(db.committed()).toEqual([]);
  });

  test('normal return commits and resolves committed: true', async () => {
    const db = createFakeDb();
    const res = await runRollbackTransaction(db.client, async (tx, rollback) => {
      const first = await tx.insert('kept');
      if (first.id < 0) return rollback({ reason: 'impossible' });
      return { id: first.id, value: 42 };
    });

    expect(res.committed).toBe(true);
    if (res.committed) {
      expect(res.value).toEqual({ id: 1, value: 42 });
    }
    expect(db.committed()).toEqual(['kept']);
  });

  test('user try/catch around rollback(value) cannot swallow the planned rollback', async () => {
    const db = createFakeDb();
    const res = await runRollbackTransaction(db.client, async (tx, rollback) => {
      await tx.insert('must-not-commit');
      try {
        return rollback({ reason: 'caught-safe' });
      } catch {
        return { shouldNeverReach: true };
      }
    });

    expect(res).toEqual({ committed: false, value: { reason: 'caught-safe' } });
    expect(db.committed()).toEqual([]);
  });

  test('supports rollback(undefined), rollback(null), and rollback(false)', async () => {
    const db = createFakeDb();
    const rUndef = await runRollbackTransaction(db.client, async (tx, rollback) => {
      await tx.insert('u');
      return rollback(undefined);
    });
    const rNull = await runRollbackTransaction(db.client, async (tx, rollback) => {
      await tx.insert('n');
      return rollback(null);
    });
    const rFalse = await runRollbackTransaction(db.client, async (tx, rollback) => {
      await tx.insert('f');
      return rollback(false);
    });

    expect(rUndef).toEqual({ committed: false, value: undefined });
    expect(rNull).toEqual({ committed: false, value: null });
    expect(rFalse).toEqual({ committed: false, value: false });
    expect(db.committed()).toEqual([]);
  });

  test('real errors (sync, async, and rollback failure) propagate as the exact same object with cause intact', async () => {
    const db = createFakeDb();
    const rootCause = new Error('pg socket reset');
    const dbErr = new Error('unique constraint failed', { cause: rootCause });

    let caughtAsync: unknown;
    try {
      await runRollbackTransaction(db.client, async (tx) => {
        await tx.insert('will-rollback');
        throw dbErr;
      });
    } catch (err) {
      caughtAsync = err;
    }
    expect(caughtAsync).toBe(dbErr);
    expect(instanceOf(caughtAsync, Error).cause).toBe(rootCause);
    expect(db.committed()).toEqual([]);

    // Synchronous throw inside work
    const syncErr = new Error('sync boom', { cause: rootCause });
    let caughtSync: unknown;
    try {
      await runRollbackTransaction(db.client, () => {
        throw syncErr;
      });
    } catch (err) {
      caughtSync = err;
    }
    expect(caughtSync).toBe(syncErr);

    // Error thrown by the database rollback itself propagates unchanged
    const rollbackErr = new Error('ROLLBACK failed', { cause: rootCause });
    const brokenDb = createFakeDb({ failOnRollback: rollbackErr });
    let caughtRollbackErr: unknown;
    try {
      await runRollbackTransaction(brokenDb.client, async (_tx, rollback) =>
        rollback('payload'),
      );
    } catch (err) {
      caughtRollbackErr = err;
    }
    expect(caughtRollbackErr).toBe(rollbackErr);
    expect(instanceOf(caughtRollbackErr, Error).cause).toBe(rootCause);
  });

  test('forgotten return on rollback() rolls back with TypeError; subsequent real DB error still wins', async () => {
    const db = createFakeDb();
    await expect(
      runRollbackTransaction(db.client, async (tx, rollback) => {
        await tx.insert('must-not-commit');
        rollback('forgotten');
        return 'oops';
      }),
    ).rejects.toThrow(TypeError);
    expect(db.committed()).toEqual([]);

    const realErr = new Error('real db error');
    let caught: unknown;
    try {
      await runRollbackTransaction(db.client, async (tx, rollback) => {
        await tx.insert('must-not-commit-2');
        rollback('forgotten');
        throw realErr;
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(realErr);
    expect(db.committed()).toEqual([]);
  });

  test('nested calls keep per-invocation tokens isolated, forged plain objects commit normally, and late rollback() throws', async () => {
    const outerDb = createFakeDb();
    const innerDb = createFakeDb();
    let leakedRollback: ((v: string) => unknown) | undefined;

    const outer = await runRollbackTransaction(
      outerDb.client,
      async (outerTx, outerRollback) => {
        leakedRollback = outerRollback;
        await outerTx.insert('outer-row');
        const inner = await runRollbackTransaction(
          innerDb.client,
          async (innerTx, innerRollback) => {
            await innerTx.insert('inner-row');
            return innerRollback('inner-cancelled');
          },
        );
        expect(inner).toEqual({ committed: false, value: 'inner-cancelled' });
        return { innerCommitted: inner.committed };
      },
    );

    expect(outer).toEqual({ committed: true, value: { innerCommitted: false } });
    expect(outerDb.committed()).toEqual(['outer-row']);
    expect(innerDb.committed()).toEqual([]);
    expect(() => leakedRollback?.('too-late')).toThrow(
      'after the transaction callback has settled',
    );

    // Forged object matching structural shape does NOT trigger rollback at runtime
    const forgedPayload: unknown = { __stitchkitPlannedRollback: true, value: 'fake' };
    const forged = await runRollbackTransaction(outerDb.client, async (tx) => {
      await tx.insert('forged-ok');
      return forgedPayload;
    });
    expect(forged.committed).toBe(true);
    expect(outerDb.committed()).toEqual(['outer-row', 'forged-ok']);
  });

  test('preserves `this` binding, forwards options only when provided, and fails fast on invalid arguments', async () => {
    let seenThis: unknown;
    let seenArgCount = -1;
    let seenOptions: unknown;
    const boundClient = {
      tag: 'bound-prisma',
      async $transaction<T>(
        ...args: [fn: (tx: FakeTx) => Promise<T>, options?: { timeout?: number }]
      ) {
        const [fn, options] = args;
        seenThis = this;
        seenArgCount = args.length;
        seenOptions = options;
        return fn({
          insert: async (row) => ({ id: 1, row }),
          rows: () => [],
        });
      },
    };

    await runRollbackTransaction(boundClient, async () => 'ok');
    expect(seenThis).toBe(boundClient);
    expect(seenArgCount).toBe(1);

    await runRollbackTransaction(boundClient, async () => 'ok', { timeout: 5000 });
    expect(seenArgCount).toBe(2);
    expect(seenOptions).toEqual({ timeout: 5000 });

    // @ts-expect-error not what the type asks for: the test hands over exactly this
    await expect(runRollbackTransaction(null, async () => 1)).rejects.toThrow(TypeError);
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    await expect(runRollbackTransaction(boundClient, null)).rejects.toThrow(TypeError);
  });

  test('type-level inference works on overloaded Prisma-like $transaction and rejects bogus options on 1-arg clients', async () => {
    interface PrismaLikeClient {
      $transaction<P extends readonly Promise<unknown>[]>(arg: [...P]): Promise<P>;
      $transaction<R>(
        fn: (tx: FakeTx) => Promise<R>,
        options?: { maxWait?: number; timeout?: number },
      ): Promise<R>;
    }
    const prismaLike: PrismaLikeClient = {
      $transaction: async (arg: unknown) => {
        if (typeof arg === 'function') {
          return arg({
            insert: async (row: string) => ({ id: 1, row }),
            rows: () => [],
          });
        }
        return arg;
      },
    };

    const res = await runRollbackTransaction(
      prismaLike,
      async (tx, rollback) => {
        const inserted = await tx.insert('typed');
        if (inserted.id === 0) return rollback({ stoppedAt: 1 });
        return { inserted };
      },
      { timeout: 1000 },
    );
    if (res.committed) {
      const id: number = res.value.inserted.id;
      expect(id).toBe(1);
    } else {
      const stoppedAt: number = res.value.stoppedAt;
      expect(stoppedAt).toBe(1);
    }

    const oneArgClient = {
      async $transaction<T>(fn: (tx: FakeTx) => Promise<T>): Promise<T> {
        return fn({ insert: async (row) => ({ id: 1, row }), rows: () => [] });
      },
    };
    const _bad = () =>
      // @ts-expect-error — one-arg $transaction client does not accept options
      runRollbackTransaction(oneArgClient, async () => 1, { timeout: 1 });
    expect(typeof _bad).toBe('function');
  });

  test('regression: supports $transaction retry callbacks and fails loud if a broken client swallows PlannedRollbackSignal', async () => {
    // 1. Retrying $transaction client invokes work twice; attempt 2 cleanly rolls back with fresh per-attempt state.
    let attempts = 0;
    const retryingClient = {
      async $transaction<T>(fn: (tx: FakeTx) => Promise<T>): Promise<T> {
        let lastErr: unknown;
        for (let i = 0; i < 2; i += 1) {
          attempts += 1;
          try {
            return await fn({
              insert: async (row) => ({ id: i + 1, row }),
              rows: () => [],
            });
          } catch (err) {
            lastErr = err;
            if (i === 0 && err instanceof Error && err.message === '40001') continue;
            throw err;
          }
        }
        throw lastErr;
      },
    };
    const retried = await runRollbackTransaction(
      retryingClient,
      async (_tx, rollback) => {
        if (attempts === 1) throw new Error('40001');
        return rollback('rolled-back-on-retry');
      },
    );
    expect(attempts).toBe(2);
    expect(retried).toEqual({ committed: false, value: 'rolled-back-on-retry' });

    // 2. Broken $transaction client that swallows PlannedRollbackSignal fails loud instead of returning committed: true.
    const swallowingClient = {
      async $transaction<T>(fn: (tx: FakeTx) => Promise<T>): Promise<T> {
        try {
          return await fn({ insert: async (row) => ({ id: 1, row }), rows: () => [] });
        } catch {
          // @ts-expect-error not what the type asks for: the test hands over exactly this
          return undefined;
        }
      },
    };
    await expect(
      runRollbackTransaction(swallowingClient, async (_tx, rollback) => rollback('nope')),
    ).rejects.toThrow('swallowed PlannedRollbackSignal');
  });
});
