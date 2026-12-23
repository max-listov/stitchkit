/**
 * How a test narrows what it was handed. `as T` would only tell the compiler a type; these two look at
 * the value, so a test that got something else fails here and names it, not at a later field.
 */
import type { z } from 'zod';

/** The value as an instance of `type`. */
export function instanceOf<T>(
  value: unknown,
  type: abstract new (...args: never[]) => T,
): T {
  if (value instanceof type) return value;
  throw new Error(`Expected an instance of ${type.name}, got ${Bun.inspect(value)}`, {
    cause: value,
  });
}

/** The value read through `schema`; keys the schema does not name stay when it is a loose one. */
export function shaped<T>(value: unknown, schema: z.ZodType<T>): T {
  const read = schema.safeParse(value);
  if (read.success) return read.data;
  throw new Error(`Unexpected shape: ${read.error.message}\n${Bun.inspect(value)}`);
}
