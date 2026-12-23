// biome-ignore-all lint/plugin/no-type-assertions: this module is the named boundary for loose-to-typed bridges (ADR 0003).
export function typedEntries<T extends object>(
  value: T,
): Array<{ [K in keyof T]: [K, T[K]] }[keyof T]> {
  return Object.entries(value) as Array<{ [K in keyof T]: [K, T[K]] }[keyof T]>;
}

/** Narrow an unknown value to a plain object — not `null`, not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a value can be read with `for await` — an async generator, a stream, any async iterable. */
export function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false;
  }
  return typeof Reflect.get(value, Symbol.asyncIterator) === 'function';
}

/** Invoke a runtime-discovered handler after a fail-first function check. */
export function callRuntimeHandler(handler: unknown, context: unknown): unknown {
  if (typeof handler !== 'function') {
    throw new TypeError('Runtime handler must be a function');
  }
  return Reflect.apply(handler, undefined, [context]);
}

/**
 * Isolated loose-to-typed adapter boundary for transports whose decoder is
 * selected at runtime while the contract fixes the generic result type.
 */
export function transportResult<T>(value: unknown): T {
  return value as T;
}

/**
 * A record read back from a spool file this process family wrote. The file is
 * the writer's own state, not input from outside, and the record type has no
 * schema to parse it with, so this is the one place it is taken as written.
 */
export function spooledRecord<T>(value: unknown): T {
  return value as T;
}

/**
 * A loaded environment typed as its definition declares it, where the object
 * holds less: in the browser the server variables are absent and a guard
 * refuses them on read; with validation skipped the values are the raw
 * strings. Typing the browser's part separately would give the one module a
 * second type on each side; this is the one place the declared type is given.
 */
export function envValuesAsDeclared<T>(values: object): T {
  return values as T;
}

/**
 * The object without keys whose value is `undefined` (such a key is not JSON).
 * `Object.fromEntries` gives up the key type, so it is restored here, once.
 */
export function withoutUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

/**
 * The named keys of `value`, as `Pick` of its type. A loop over the keys loses
 * the key-to-value relation TypeScript cannot follow, so it is restored here.
 */
export function pickKeys<T extends object, K extends keyof T>(
  value: T,
  keys: readonly K[],
): Pick<T, K> {
  const picked: Partial<Pick<T, K>> = {};
  for (const key of keys) picked[key] = value[key];
  return picked as Pick<T, K>;
}

export function mapObject<
  TSource extends object,
  TResult extends { [K in keyof TSource]?: unknown },
>(
  source: TSource,
  mapper: <K extends keyof TSource>(key: K, value: TSource[K]) => TResult[K] | undefined,
): TResult {
  const result: Partial<TResult> = {};
  for (const [key, value] of typedEntries(source)) {
    const mapped = mapper(key, value);
    if (mapped !== undefined) result[key] = mapped;
  }
  return result as TResult;
}

/**
 * Dynamic key-wise factory bridge. Use when runtime construction preserves a
 * mapped type's key/value relation but TypeScript cannot express the dependent
 * callback return. The assertion is intentionally isolated at this boundary.
 */
export function mapObjectTypeBoundary<
  TSource extends object,
  TResult extends { [K in keyof TSource]?: unknown },
>(
  source: TSource,
  mapper: (key: keyof TSource, value: TSource[keyof TSource]) => unknown,
): TResult {
  return mapObject<TSource, TResult>(
    source,
    (key, value) => mapper(key, value) as TResult[typeof key] | undefined,
  );
}
