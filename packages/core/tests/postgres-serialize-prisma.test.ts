import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import {
  type PrismaDriverAdapter,
  type PrismaDriverAdapterFactory,
  type PrismaDriverTransaction,
  withSerializedPrismaTransactions,
} from '../src/entrypoints/postgres';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface SyntheticTransaction {
  readonly options: { usePhantomQuery: boolean };
  queryRaw(query: string): Promise<unknown>;
  executeRaw(query: string): Promise<number>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  createSavepoint?(name: string): Promise<void>;
  rollbackToSavepoint?(name: string): Promise<void>;
  releaseSavepoint?(name: string): Promise<void>;
}

function makeSyntheticTransaction(options?: {
  withSavepoints?: boolean;
  onQueryRaw?: (query: string, tx: SyntheticTransaction) => Promise<unknown> | unknown;
}) {
  let active = 0;
  let maxActive = 0;
  const events: string[] = [];

  const track = async <T>(label: string, work: () => Promise<T> | T): Promise<T> => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`start:${label}`);
    try {
      return await work();
    } finally {
      events.push(`end:${label}`);
      active -= 1;
    }
  };

  const tx: SyntheticTransaction = {
    options: { usePhantomQuery: false },
    queryRaw(query: string) {
      if (options?.onQueryRaw) {
        return track(`query:${query}`, () => options.onQueryRaw?.(query, tx));
      }
      return track(`query:${query}`, async () => {
        await Bun.sleep(5);
        return query;
      });
    },
    executeRaw(query: string) {
      return track(`exec:${query}`, async () => {
        await Bun.sleep(5);
        return 1;
      });
    },
    commit() {
      return track('commit', async () => {
        await Promise.resolve();
      });
    },
    rollback() {
      return track('rollback', async () => {
        await Promise.resolve();
      });
    },
    ...(options?.withSavepoints
      ? {
          async createSavepoint(this: SyntheticTransaction, name: string) {
            events.push(`sp:create:${name}`);
            await this.executeRaw(`SAVEPOINT ${name}`);
          },
          async rollbackToSavepoint(this: SyntheticTransaction, name: string) {
            events.push(`sp:rollback:${name}`);
            await this.executeRaw(`ROLLBACK TO SAVEPOINT ${name}`);
          },
          async releaseSavepoint(this: SyntheticTransaction, name: string) {
            events.push(`sp:release:${name}`);
            await this.executeRaw(`RELEASE SAVEPOINT ${name}`);
          },
        }
      : {}),
  };

  return {
    tx,
    events,
    get maxActive() {
      return maxActive;
    },
  };
}

describe('withSerializedPrismaTransactions', () => {
  test('runs mixed queryRaw and executeRaw calls in strict FIFO order with maxActive === 1', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const state = makeSyntheticTransaction({
      onQueryRaw(query) {
        if (query === 'q1') return first.promise;
        if (query === 'q2') return second.promise;
        return Promise.resolve(query);
      },
    });
    const factory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'synthetic',
      async connect() {
        return {
          async startTransaction() {
            return state.tx;
          },
        };
      },
    });

    const adapter = await factory.connect();
    const tx = await adapter.startTransaction();

    const p1 = tx.queryRaw('q1');
    const p2 = tx.executeRaw('e1');
    const p3 = tx.queryRaw('q2');
    const p4 = tx.executeRaw('e2');
    const p5 = tx.queryRaw('q3');

    await Promise.resolve();
    expect(state.events).toEqual(['start:query:q1']);

    first.resolve('r1');
    second.resolve('r2');
    const results = await Promise.all([p1, p2, p3, p4, p5]);

    expect(results).toEqual(['r1', 1, 'r2', 1, 'q3']);
    expect(state.maxActive).toBe(1);
    expect(state.events).toEqual([
      'start:query:q1',
      'end:query:q1',
      'start:exec:e1',
      'end:exec:e1',
      'start:query:q2',
      'end:query:q2',
      'start:exec:e2',
      'end:exec:e2',
      'start:query:q3',
      'end:query:q3',
    ]);
  });

  test('async rejections and synchronous throws release the queue without stalling later statements', async () => {
    let unhandled = 0;
    const onUnhandled = () => {
      unhandled += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const factory = withSerializedPrismaTransactions({
        provider: 'postgres',
        adapterName: 'synthetic',
        async connect() {
          return {
            async startTransaction() {
              return {
                queryRaw(query: string): Promise<unknown> {
                  if (query === 'sync-boom') throw new Error('sync failure');
                  if (query === 'async-boom')
                    return Promise.reject(new Error('async failure'));
                  return Promise.resolve(`ok:${query}`);
                },
                async executeRaw() {
                  return 0;
                },
                async commit() {
                  return undefined;
                },
                async rollback() {
                  return undefined;
                },
              };
            },
          };
        },
      });

      const tx = await (await factory.connect()).startTransaction();
      const [r1, r2, r3] = await Promise.allSettled([
        tx.queryRaw('sync-boom'),
        tx.queryRaw('async-boom'),
        tx.queryRaw('after'),
      ]);

      expect(r1.status).toBe('rejected');
      expect(
        r1.status === 'rejected' && r1.reason instanceof Error && r1.reason.message,
      ).toBe('sync failure');
      expect(r2.status).toBe('rejected');
      expect(
        r2.status === 'rejected' && r2.reason instanceof Error && r2.reason.message,
      ).toBe('async failure');
      expect(r3).toEqual({ status: 'fulfilled', value: 'ok:after' });
      await Bun.sleep(10);
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('does not silently swallow unhandledRejection when a caller drops a failing promise', async () => {
    const entrypoint = fileURLToPath(
      new URL('../src/entrypoints/postgres.ts', import.meta.url),
    );
    const script = `
      import { withSerializedPrismaTransactions } from ${JSON.stringify(entrypoint)};
      const seen = [];
      process.on('unhandledRejection', (reason) => {
        seen.push(reason instanceof Error ? reason.message : String(reason));
      });
      const factory = withSerializedPrismaTransactions({
        provider: 'postgres',
        adapterName: 'synthetic',
        async connect() {
          return {
            async startTransaction() {
              return {
                queryRaw(query) {
                  if (query === 'drop') return Promise.reject(new Error('dropped-error'));
                  return Promise.resolve('ok');
                },
                async executeRaw() { return 0; },
                async commit() {
                  return undefined;
                },
                async rollback() {
                  return undefined;
                },
              };
            },
          };
        },
      });
      const tx = await (await factory.connect()).startTransaction();
      void tx.queryRaw('drop');
      const next = await tx.queryRaw('next');
      await Bun.sleep(20);
      console.log(JSON.stringify({ next, seen }));
    `;
    const child = Bun.spawn(['bun', '-e', script], {
      cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    trackProcess(child.pid);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    expect(JSON.parse(stdout.trim())).toEqual({ next: 'ok', seen: ['dropped-error'] });
  });

  test('commit and rollback wait for in-flight and queued statements before running', async () => {
    const slow = deferred<string>();
    const state = makeSyntheticTransaction({
      onQueryRaw(query) {
        if (query === 'slow') return slow.promise;
        if (query === 'fail') return Promise.reject(new Error('boom'));
        return Promise.resolve(query);
      },
    });
    const factory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'synthetic',
      async connect() {
        return {
          async startTransaction() {
            return state.tx;
          },
        };
      },
    });

    const tx = await (await factory.connect()).startTransaction();
    const pSlow = tx.queryRaw('slow');
    const pFail = tx.queryRaw('fail');
    const pRollback = tx.rollback();
    const pCommit = tx.commit();

    await Promise.resolve();
    expect(state.events).toEqual(['start:query:slow']);

    slow.resolve('done');
    const [rSlow, rFail, rRollback, rCommit] = await Promise.allSettled([
      pSlow,
      pFail,
      pRollback,
      pCommit,
    ]);
    expect(rSlow).toEqual({ status: 'fulfilled', value: 'done' });
    expect(rFail.status).toBe('rejected');
    expect(rRollback.status).toBe('fulfilled');
    expect(rCommit.status).toBe('fulfilled');
    expect(state.maxActive).toBe(1);
    expect(state.events).toEqual([
      'start:query:slow',
      'end:query:slow',
      'start:query:fail',
      'end:query:fail',
      'start:rollback',
      'end:rollback',
      'start:commit',
      'end:commit',
    ]);
  });

  test('serializes savepoint methods without self-deadlock and preserves absent optional savepoints', async () => {
    const first = deferred<string>();
    const withSp = makeSyntheticTransaction({
      withSavepoints: true,
      onQueryRaw(query) {
        return query === 'first' ? first.promise : Promise.resolve(query);
      },
    });
    const withoutSp = makeSyntheticTransaction({ withSavepoints: false });

    const factory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'synthetic',
      async connect() {
        return {
          async startTransaction(kind?: 'with' | 'without') {
            return kind === 'without' ? withoutSp.tx : withSp.tx;
          },
        };
      },
    });

    const adapter = await factory.connect();
    const plainTx = await adapter.startTransaction('without');
    expect(plainTx.createSavepoint).toBeUndefined();
    expect(plainTx.rollbackToSavepoint).toBeUndefined();
    expect(plainTx.releaseSavepoint).toBeUndefined();

    const spTx = await adapter.startTransaction('with');
    const p1 = spTx.queryRaw('first');
    const p2 = spTx.createSavepoint?.('sp1');
    const p3 = spTx.rollbackToSavepoint?.('sp1');
    const p4 = spTx.releaseSavepoint?.('sp1');
    const p5 = spTx.queryRaw('after');

    first.resolve('ok');
    await Promise.all([p1, p2, p3, p4, p5]);
    expect(withSp.maxActive).toBe(1);
    expect(withSp.events).toEqual([
      'start:query:first',
      'end:query:first',
      'sp:create:sp1',
      'start:exec:SAVEPOINT sp1',
      'end:exec:SAVEPOINT sp1',
      'sp:rollback:sp1',
      'start:exec:ROLLBACK TO SAVEPOINT sp1',
      'end:exec:ROLLBACK TO SAVEPOINT sp1',
      'sp:release:sp1',
      'start:exec:RELEASE SAVEPOINT sp1',
      'end:exec:RELEASE SAVEPOINT sp1',
      'start:query:after',
      'end:query:after',
    ]);
  });

  test('supports re-entrant userDefinedTypeParser calling this.queryRaw without deadlocking', async () => {
    const order: string[] = [];
    const txImpl = {
      async queryRaw(query: string): Promise<unknown> {
        order.push(`enter:${query}`);
        if (query === 'outer') {
          // Simulates PgQueryable.queryRaw invoking userDefinedTypeParser(oid, val, this).
          const sub = await this.queryRaw('udt-lookup');
          order.push(`exit:${query}`);
          return `parsed:${String(sub)}`;
        }
        await Bun.sleep(5);
        order.push(`exit:${query}`);
        return query;
      },
      async executeRaw() {
        return 0;
      },
      async commit() {
        return undefined;
      },
      async rollback() {
        return undefined;
      },
    };

    const factory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'synthetic',
      async connect() {
        return {
          async startTransaction() {
            return txImpl;
          },
        };
      },
    });
    const tx = await (await factory.connect()).startTransaction();
    const [r1, r2] = await Promise.all([tx.queryRaw('outer'), tx.queryRaw('queued')]);
    expect(r1).toBe('parsed:udt-lookup');
    expect(r2).toBe('queued');
    expect(order).toEqual([
      'enter:outer',
      'enter:udt-lookup',
      'exit:udt-lookup',
      'exit:outer',
      'enter:queued',
      'exit:queued',
    ]);
  });

  test('wraps connectToShadowDb when present and leaves it absent when omitted', async () => {
    const plain = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'plain',
      async connect() {
        return {
          async startTransaction() {
            return makeSyntheticTransaction().tx;
          },
        };
      },
    });
    expect('connectToShadowDb' in plain).toBe(false);
    expect(Reflect.get(plain, 'connectToShadowDb')).toBeUndefined();

    const shadowState = makeSyntheticTransaction();
    const migrationAware = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'migration-aware',
      async connect() {
        return {
          async startTransaction() {
            return makeSyntheticTransaction().tx;
          },
        };
      },
      async connectToShadowDb() {
        return {
          async startTransaction() {
            return shadowState.tx;
          },
        };
      },
    });
    const shadow = await migrationAware.connectToShadowDb();
    const tx = await shadow.startTransaction();
    await Promise.all([tx.queryRaw('a'), tx.queryRaw('b'), tx.queryRaw('c')]);
    expect(shadowState.maxActive).toBe(1);
  });

  test('keeps non-transactional adapter queries and concurrent transactions parallel', async () => {
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    let poolActive = 0;
    let poolMaxActive = 0;
    let crossTxActive = 0;
    let crossTxMaxActive = 0;

    const factory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'synthetic',
      async connect() {
        return {
          async queryRaw(label: string) {
            poolActive += 1;
            poolMaxActive = Math.max(poolMaxActive, poolActive);
            if (poolActive === 2) gateA.resolve();
            await gateA.promise;
            poolActive -= 1;
            return label;
          },
          async startTransaction() {
            return {
              async queryRaw(label: string) {
                crossTxActive += 1;
                crossTxMaxActive = Math.max(crossTxMaxActive, crossTxActive);
                if (crossTxActive === 2) gateB.resolve();
                await gateB.promise;
                crossTxActive -= 1;
                return label;
              },
              async executeRaw() {
                return 0;
              },
              async commit() {
                return undefined;
              },
              async rollback() {
                return undefined;
              },
            };
          },
        };
      },
    });

    const adapter = await factory.connect();
    expect(await Promise.all([adapter.queryRaw('p1'), adapter.queryRaw('p2')])).toEqual([
      'p1',
      'p2',
    ]);
    expect(poolMaxActive).toBe(2);

    const [tx1, tx2] = await Promise.all([
      adapter.startTransaction(),
      adapter.startTransaction(),
    ]);
    expect(await Promise.all([tx1.queryRaw('t1'), tx2.queryRaw('t2')])).toEqual([
      't1',
      't2',
    ]);
    expect(crossTxMaxActive).toBe(2);
  });

  test('preserves private fields, getters/setters, Symbols, instanceof, frozen own helpers, thenable safety and argument forwarding', async () => {
    const tag = Symbol('adapter-tag');
    const seenArgs: unknown[][] = [];

    class CustomTx {
      #count = 0;
      get count() {
        return this.#count;
      }
      set count(value: number) {
        this.#count = value;
      }
      async queryRaw(q: string) {
        this.#count += 1;
        return `${q}:${this.#count}`;
      }
      async executeRaw() {
        this.#count += 1;
        return this.#count;
      }
      async commit() {
        return undefined;
      }
      async rollback() {
        return undefined;
      }
    }

    class CustomAdapter {
      #isolation: unknown;
      get isolation() {
        return this.#isolation;
      }
      set isolation(value: unknown) {
        this.#isolation = value;
      }
      async startTransaction(...args: unknown[]) {
        seenArgs.push(args);
        this.#isolation = args[0];
        const tx = new CustomTx();
        Object.defineProperty(tx, 'frozenHelper', {
          value: () => 'frozen-ok',
          writable: false,
          configurable: false,
        });
        return tx;
      }
    }

    class CustomFactory {
      readonly provider = 'postgres';
      readonly adapterName = 'custom';
      #label = 'init';
      [tag] = 'kept';
      get label() {
        return this.#label;
      }
      set label(value: string) {
        this.#label = value;
      }
      async connect(...args: unknown[]) {
        seenArgs.push(args);
        return new CustomAdapter();
      }
    }

    const raw = Object.freeze(new CustomFactory());
    const wrapped = withSerializedPrismaTransactions(raw);

    // Thenable check: awaiting a wrapped factory/adapter/tx resolves to itself.
    expect(await Promise.resolve(wrapped)).toBe(wrapped);
    expect(wrapped instanceof CustomFactory).toBe(true);
    expect(Object.getOwnPropertySymbols(wrapped)).toContain(tag);
    expect(wrapped[tag]).toBe('kept');
    expect(wrapped.label).toBe('init');

    const mutableFactory = withSerializedPrismaTransactions(new CustomFactory());
    mutableFactory.label = 'updated';
    expect(mutableFactory.label).toBe('updated');

    const adapter = await mutableFactory.connect('connect-arg');
    expect(await Promise.resolve(adapter)).toBe(adapter);
    adapter.isolation = 'READ COMMITTED';
    expect(adapter.isolation).toBe('READ COMMITTED');

    const tx = await adapter.startTransaction('SERIALIZABLE');
    expect(await Promise.resolve(tx)).toBe(tx);
    expect(seenArgs).toEqual([['connect-arg'], ['SERIALIZABLE']]);
    expect(adapter.isolation).toBe('SERIALIZABLE');

    const frozenHelper = Reflect.get(tx, 'frozenHelper');
    expect(typeof frozenHelper === 'function' ? frozenHelper() : null).toBe('frozen-ok');

    tx.count = 10;
    expect(await tx.queryRaw('q')).toBe('q:11');
    expect(tx.count).toBe(11);
  });

  test('is idempotent across factory, adapter, and transaction layers and refuses invalid inputs, raw pg.Pool, and frozen own intercepted methods with TypeError', async () => {
    const factory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'synthetic',
      async connect() {
        return {
          async startTransaction() {
            return makeSyntheticTransaction().tx;
          },
        };
      },
    });
    expect(withSerializedPrismaTransactions(factory)).toBe(factory);

    // Adapter and transaction layers are also WeakSet-idempotent when returned already wrapped.
    const wrappedAdapter = await factory.connect();
    const outerAdapterFactory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'outer-adapter',
      async connect() {
        return wrappedAdapter;
      },
    });
    expect(await outerAdapterFactory.connect()).toBe(wrappedAdapter);

    const wrappedTx = await wrappedAdapter.startTransaction();
    const outerTxFactory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'outer-tx',
      async connect() {
        return {
          async startTransaction() {
            return wrappedTx;
          },
        };
      },
    });
    expect(await (await outerTxFactory.connect()).startTransaction()).toBe(wrappedTx);

    // Defensive guard: a connected adapter without a callable startTransaction passes the raw property through.
    const missingStartTxFactory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'missing-start-tx',
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      async connect() {
        return { startTransaction: undefined };
      },
    });
    const missingStartTxAdapter = await missingStartTxFactory.connect();
    expect(Reflect.get(missingStartTxAdapter, 'startTransaction')).toBeUndefined();

    const nonFnStartTxFactory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'non-fn-start-tx',
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      async connect() {
        return { startTransaction: 'not-a-fn' };
      },
    });
    const nonFnStartTxAdapter = await nonFnStartTxFactory.connect();
    const rawStartTx: unknown = Reflect.get(nonFnStartTxAdapter, 'startTransaction');
    expect(rawStartTx).toBe('not-a-fn');

    const invalidInputs: unknown[] = [
      null,
      undefined,
      42,
      'postgresql://localhost/db',
      {},
      { provider: 'postgres', adapterName: 'missing-connect' },
      { provider: 'postgres', connect: async () => ({}) },
      { adapterName: 'synthetic', connect: async () => ({}) },
      { connect: async () => ({}) },
    ];
    for (const candidate of invalidInputs) {
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      expect(() => withSerializedPrismaTransactions(candidate)).toThrow(TypeError);
    }

    const pool = new pg.Pool({ connectionString: 'postgresql://127.0.0.1:1/db' });
    try {
      // @ts-expect-error not what the type asks for: the test hands over exactly this
      expect(() => withSerializedPrismaTransactions(pool)).toThrow(TypeError);
    } finally {
      await pool.end();
    }

    const frozenOwnFactory = Object.freeze({
      provider: 'postgres',
      adapterName: 'frozen',
      connect: async () => ({
        startTransaction: async () => makeSyntheticTransaction().tx,
      }),
    });
    expect(() => withSerializedPrismaTransactions(frozenOwnFactory)).toThrow(TypeError);

    const frozenOwnAdapterFactory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'frozen-adapter',
      async connect() {
        return Object.freeze({
          startTransaction: async () => makeSyntheticTransaction().tx,
        });
      },
    });
    await expect(frozenOwnAdapterFactory.connect()).rejects.toThrow(TypeError);

    const frozenOwnTxFactory = withSerializedPrismaTransactions({
      provider: 'postgres',
      adapterName: 'frozen-tx',
      async connect() {
        return {
          async startTransaction() {
            return Object.freeze(makeSyntheticTransaction().tx);
          },
        };
      },
    });
    const frozenTxAdapter = await frozenOwnTxFactory.connect();
    await expect(frozenTxAdapter.startTransaction()).rejects.toThrow(TypeError);
  });

  test('preserves exact PrismaPg type and structural assignability', () => {
    const checkTypes = (raw: PrismaPg) => {
      const wrapped: PrismaPg = withSerializedPrismaTransactions(raw);
      const factoryRef: PrismaDriverAdapterFactory = wrapped;
      const adapterTypeCheck = async (): Promise<PrismaDriverAdapter> =>
        wrapped.connect();
      const txTypeCheck = async (): Promise<PrismaDriverTransaction> =>
        (await wrapped.connect()).startTransaction();
      return { wrapped, factoryRef, adapterTypeCheck, txTypeCheck };
    };
    const raw = new PrismaPg({ connectionString: 'postgresql://127.0.0.1:1/db' });
    const checked = checkTypes(raw);
    expect(checked.wrapped.provider).toBe('postgres');
    expect(checked.wrapped.adapterName).toBe('@prisma/adapter-pg');
    expect(typeof checked.wrapped.connectToShadowDb).toBe('function');
  });
});
