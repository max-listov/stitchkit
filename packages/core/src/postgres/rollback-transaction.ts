/**
 * Run an interactive database transaction that may intentionally roll back
 * while still returning a typed payload — for dry runs, batch validation, or
 * stop-on-first-failure workflows.
 *
 * Returning `rollback(value)` keeps the planned rollback out of user
 * `try / catch` blocks inside `work`: the private `PlannedRollbackSignal` is
 * only thrown after `work` returns, forcing the client's `$transaction` to roll
 * back and catching strictly that invocation's signal on the outside. Real
 * database errors, nested rollbacks, and rollback failures always propagate
 * untouched with their original identity and `cause`.
 *
 * Structural and peer-free — works with Prisma's overloaded `$transaction` and
 * any compatible interactive transaction client without importing Prisma or `pg`.
 */

/**
 * Structural client exposing an interactive `$transaction(fn, options?)` method.
 * Compatible with Prisma's overloaded `$transaction` without importing Prisma.
 */
export interface InteractiveTransactionClient<TTx, TOptions = never> {
  $transaction<T>(fn: (tx: TTx) => Promise<T>, options?: TOptions): Promise<T>;
}

/**
 * Branded token returned by `rollback(value)` inside `runRollbackTransaction`.
 * Return this token from the transaction callback to trigger a planned rollback.
 */
export interface PlannedRollback<T> {
  readonly __stitchkitPlannedRollback: true;
  readonly value: T;
}

/**
 * Callback argument passed to `runRollbackTransaction`'s `work` function.
 * Call `return rollback(value)` to roll back the transaction and resolve with
 * `{ committed: false, value }`.
 */
export type TransactionRollback = <T>(value: T) => PlannedRollback<T>;

type CommittedValue<TResult> = Exclude<TResult, PlannedRollback<unknown>>;
type RolledBackValue<TResult> =
  TResult extends PlannedRollback<infer TValue> ? TValue : never;

/** Discriminated result of {@link runRollbackTransaction}. */
export type RollbackTransactionResult<TCommitted, TRolledBack> =
  | ([TCommitted] extends [never]
      ? never
      : { readonly committed: true; readonly value: TCommitted })
  | ([TRolledBack] extends [never]
      ? never
      : { readonly committed: false; readonly value: TRolledBack });

interface RollbackRecord {
  readonly token: symbol;
  readonly value: unknown;
}

const rollbackTokens = new WeakMap<object, RollbackRecord>();

class PlannedRollbackSignal extends Error {
  constructor(readonly token: symbol) {
    super('Planned transaction rollback');
    this.name = 'PlannedRollbackSignal';
  }
}

/**
 * Execute `work` inside `client.$transaction(...)` with a typed planned-rollback
 * escape hatch.
 *
 * - Normal return `value` → commits and resolves `{ committed: true, value }`.
 * - `return rollback(value)` → rolls back the transaction and resolves
 *   `{ committed: false, value }`.
 * - Calling `rollback(value)` without returning its token throws a `TypeError`
 *   after `work` returns, rolling back the transaction instead of committing.
 * - Any real error thrown inside `work` or by the rollback itself propagates as
 *   the exact same object with its `cause` intact.
 */
export function runRollbackTransaction<TTx, TOptions = never, TResult = unknown>(
  client: InteractiveTransactionClient<TTx, TOptions>,
  work: (tx: TTx, rollback: TransactionRollback) => Promise<TResult>,
  options?: NoInfer<TOptions>,
): Promise<RollbackTransactionResult<CommittedValue<TResult>, RolledBackValue<TResult>>>;
export async function runRollbackTransaction(
  client: InteractiveTransactionClient<unknown, unknown>,
  work: (tx: unknown, rollback: TransactionRollback) => Promise<unknown>,
  options?: unknown,
): Promise<{ readonly committed: boolean; readonly value: unknown }> {
  if (
    typeof client !== 'object' ||
    client === null ||
    typeof client.$transaction !== 'function'
  ) {
    throw new TypeError(
      '[stitchkit] runRollbackTransaction: client must expose a $transaction(fn, options?) method',
    );
  }
  if (typeof work !== 'function') {
    throw new TypeError('[stitchkit] runRollbackTransaction: work must be a function');
  }

  const invocationToken = Symbol('stitchkit.plannedRollback');
  let rolledBack: { readonly value: unknown } | undefined;

  const runInsideTransaction = async (tx: unknown): Promise<unknown> => {
    rolledBack = undefined;
    let settled = false;
    let rollbackCalled = false;

    const rollback: TransactionRollback = <T>(value: T): PlannedRollback<T> => {
      if (settled) {
        throw new Error(
          '[stitchkit] runRollbackTransaction: rollback() cannot be called after the transaction callback has settled',
        );
      }
      rollbackCalled = true;
      const marker: PlannedRollback<T> = Object.freeze({
        __stitchkitPlannedRollback: true,
        value,
      });
      rollbackTokens.set(marker, { token: invocationToken, value });
      return marker;
    };

    let result: unknown;
    try {
      result = await work(tx, rollback);
    } finally {
      settled = true;
    }

    const record =
      typeof result === 'object' && result !== null
        ? rollbackTokens.get(result)
        : undefined;
    if (record !== undefined && record.token === invocationToken) {
      rolledBack = { value: record.value };
      throw new PlannedRollbackSignal(invocationToken);
    }
    if (rollbackCalled) {
      throw new TypeError(
        '[stitchkit] runRollbackTransaction: rollback() was called without returning its token; transaction rolled back',
      );
    }
    return result;
  };

  try {
    const committedValue =
      options === undefined
        ? await client.$transaction(runInsideTransaction)
        : await client.$transaction(runInsideTransaction, options);
    if (rolledBack !== undefined) {
      throw new Error(
        '[stitchkit] runRollbackTransaction: transaction client swallowed PlannedRollbackSignal instead of rolling back',
      );
    }
    return { committed: true, value: committedValue };
  } catch (error) {
    if (
      error instanceof PlannedRollbackSignal &&
      error.token === invocationToken &&
      rolledBack !== undefined
    ) {
      return { committed: false, value: rolledBack.value };
    }
    throw error;
  }
}
