/**
 * Serializes interactive transaction statements on a Prisma SQL driver adapter
 * without importing `@prisma/adapter-pg` or `pg`.
 *
 * Prisma 7 can dispatch independent query-plan nodes (such as included
 * relations) concurrently with `Promise.all` onto a single interactive
 * transaction handle. On PostgreSQL (`pg`), all statements of an interactive
 * transaction share one `pg.Client`: `pg@8` queues overlapping calls with a
 * deprecation warning and `pg@9` refuses them.
 *
 * Wrapping the factory keeps queries outside a transaction parallel across the
 * pool, keeps `commit`/`rollback` (which release the `pg.PoolClient`) in the
 * same FIFO queue as `queryRaw`/`executeRaw` and savepoint statements, and
 * preserves the adapter's own connection lifecycle across `$disconnect()` and
 * reconnect.
 */

/** Minimal structural handle for a Prisma interactive transaction whose statements run serially on one connection. */
export interface PrismaDriverTransaction {
  queryRaw(query: never): Promise<unknown>;
  executeRaw(query: never): Promise<unknown>;
  commit(): Promise<unknown>;
  rollback(): Promise<unknown>;
  readonly createSavepoint?: ((name: never) => Promise<unknown>) | undefined;
  readonly rollbackToSavepoint?: ((name: never) => Promise<unknown>) | undefined;
  readonly releaseSavepoint?: ((name: never) => Promise<unknown>) | undefined;
}

/** Minimal structural handle for a connected Prisma SQL driver adapter whose interactive transactions are serialized. */
export interface PrismaDriverAdapter {
  startTransaction(isolationLevel: never): Promise<PrismaDriverTransaction>;
}

/** Minimal structural handle for a Prisma SQL driver adapter factory accepted by `withSerializedPrismaTransactions`. */
export interface PrismaDriverAdapterFactory {
  readonly provider: string;
  readonly adapterName: string;
  connect(): Promise<PrismaDriverAdapter>;
  readonly connectToShadowDb?: (() => Promise<PrismaDriverAdapter>) | undefined;
}

const CONNECT_FACTORY_METHODS: ReadonlySet<PropertyKey> = new Set([
  'connect',
  'connectToShadowDb',
]);

const SERIALIZED_TRANSACTION_METHODS: ReadonlySet<PropertyKey> = new Set([
  'queryRaw',
  'executeRaw',
  'commit',
  'rollback',
  'createSavepoint',
  'rollbackToSavepoint',
  'releaseSavepoint',
]);

const wrappedFactories = new WeakSet<object>();
const wrappedAdapters = new WeakSet<object>();
const wrappedTransactions = new WeakSet<object>();

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function assertWrappableMethods(
  target: object,
  keys: Iterable<PropertyKey>,
  kind: string,
): void {
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (
      descriptor !== undefined &&
      !descriptor.configurable &&
      !descriptor.writable &&
      'value' in descriptor &&
      typeof descriptor.value === 'function'
    ) {
      throw new TypeError(
        `withSerializedPrismaTransactions cannot wrap non-configurable, non-writable ${kind} method "${String(key)}"`,
      );
    }
  }
}

/**
 * Read a property directly from `target` (preserving `#private` fields and
 * `this`-bound methods) while honouring the ES Proxy `[[Get]]` invariant for
 * non-configurable, non-writable own data properties.
 */
function readOwnProperty(target: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (
    descriptor !== undefined &&
    !descriptor.configurable &&
    !descriptor.writable &&
    'value' in descriptor
  ) {
    return descriptor.value;
  }
  const value: unknown = Reflect.get(target, key, target);
  return typeof value === 'function' ? value.bind(target) : value;
}

function wrapTransaction<T extends object>(transaction: T): T {
  if (wrappedTransactions.has(transaction)) return transaction;
  assertWrappableMethods(transaction, SERIALIZED_TRANSACTION_METHODS, 'transaction');

  let previous: Promise<void> = Promise.resolve();
  const proxy = new Proxy(transaction, {
    get(target, key) {
      if (SERIALIZED_TRANSACTION_METHODS.has(key)) {
        const raw: unknown = Reflect.get(target, key, target);
        if (typeof raw !== 'function') return raw;
        return (...args: unknown[]): Promise<unknown> => {
          let release = (): void => undefined;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const wait = previous;
          previous = gate;
          return wait.then(async () => {
            try {
              return await Reflect.apply(raw, target, args);
            } finally {
              release();
            }
          });
        };
      }
      return readOwnProperty(target, key);
    },
    set(target, key, value) {
      return Reflect.set(target, key, value, target);
    },
  });
  wrappedTransactions.add(proxy);
  return proxy;
}

function wrapAdapter<T extends object>(adapter: T): T {
  if (wrappedAdapters.has(adapter)) return adapter;
  assertWrappableMethods(adapter, ['startTransaction'], 'adapter');

  const proxy = new Proxy(adapter, {
    get(target, key) {
      if (key === 'startTransaction') {
        const raw: unknown = Reflect.get(target, key, target);
        if (typeof raw !== 'function') return raw;
        return async (...args: unknown[]): Promise<unknown> => {
          const transaction: unknown = await Reflect.apply(raw, target, args);
          return isObject(transaction) ? wrapTransaction(transaction) : transaction;
        };
      }
      return readOwnProperty(target, key);
    },
    set(target, key, value) {
      return Reflect.set(target, key, value, target);
    },
  });
  wrappedAdapters.add(proxy);
  return proxy;
}

/** Wrap a Prisma SQL driver adapter factory so statements inside each interactive transaction run one at a time. */
export function withSerializedPrismaTransactions<F extends PrismaDriverAdapterFactory>(
  adapter: F,
): F {
  if (!isObject(adapter)) {
    throw new TypeError(
      'withSerializedPrismaTransactions expects a Prisma driver adapter factory object',
    );
  }
  if (wrappedFactories.has(adapter)) return adapter;

  const provider: unknown = Reflect.get(adapter, 'provider', adapter);
  const adapterName: unknown = Reflect.get(adapter, 'adapterName', adapter);
  const connect: unknown = Reflect.get(adapter, 'connect', adapter);
  if (
    typeof provider !== 'string' ||
    typeof adapterName !== 'string' ||
    typeof connect !== 'function'
  ) {
    throw new TypeError(
      'withSerializedPrismaTransactions expects a Prisma driver adapter factory with string provider, string adapterName and a connect() method',
    );
  }
  assertWrappableMethods(adapter, CONNECT_FACTORY_METHODS, 'adapter factory');

  const proxy = new Proxy(adapter, {
    get(target, key) {
      if (CONNECT_FACTORY_METHODS.has(key)) {
        const raw: unknown = Reflect.get(target, key, target);
        if (typeof raw !== 'function') return raw;
        return async (...args: unknown[]): Promise<unknown> => {
          const connected: unknown = await Reflect.apply(raw, target, args);
          return isObject(connected) ? wrapAdapter(connected) : connected;
        };
      }
      return readOwnProperty(target, key);
    },
    set(target, key, value) {
      return Reflect.set(target, key, value, target);
    },
  });
  wrappedFactories.add(proxy);
  return proxy;
}
