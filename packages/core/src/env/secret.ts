/**
 * Which variables are secret, and a loaded environment that does not show them.
 *
 * A variable is secret when its schema is marked with {@link secret} or its
 * name reads as one (`isSecretVariableName`, the rule log masking uses too).
 */
import { z } from 'zod';
// Not through `z.core`: a bundler keeps a nested namespace whole, with every locale of Zod.
import { $ZodType } from 'zod/v4/core';
import { isSecretVariableName, SECRET_MASK } from '../internal/secret-shapes';

const MARKED = new WeakSet<$ZodType>();

/**
 * How many related schemas are visited looking for the mark. One variable's
 * schema has a handful; a schema past this many is treated as secret, since
 * the walk did not see all of it.
 */
const MAX_VISITED = 1024;

/**
 * Mark a variable's schema as secret: its value is hidden when the loaded
 * environment is logged, inspected or serialised, and listed by
 * `secretNames()`. A schema built on or around it keeps the mark: a wrapper
 * (`.optional()`, `.default()`), a refinement (`.min()`, `.refine()`,
 * `.describe()`), a pipe on either side (`.pipe()`, `z.preprocess()`), a
 * union with it among the options, a lazy schema returning it.
 */
export function secret<T extends z.ZodType>(schema: T): T {
  MARKED.add(schema);
  return schema;
}

function schemasIn(value: unknown): $ZodType[] {
  if (value instanceof $ZodType) return [value];
  const items = Array.isArray(value)
    ? value
    : typeof value === 'object' && value !== null
      ? Object.values(value)
      : [];
  return items.filter((item): item is $ZodType => item instanceof $ZodType);
}

/**
 * The schemas `schema` was built from or holds: the schema a refinement
 * cloned, and every schema in its definition — what a wrapper wraps, both
 * sides of a pipe, a union's options, an object's fields, a lazy schema's
 * target.
 */
function sourcesOf(schema: $ZodType): $ZodType[] {
  const sources: $ZodType[] = [];
  // Zod clones a schema for every refinement and check, and the clone keeps the original here.
  if (schema._zod.parent !== undefined) sources.push(schema._zod.parent);
  for (const value of Object.values(schema._zod.def)) sources.push(...schemasIn(value));
  if (schema instanceof z.ZodLazy) sources.push(schema.unwrap());
  return sources;
}

/** Whether the schema, or a schema it was built from, carries the {@link secret} mark. */
export function isMarkedSecret(schema: $ZodType): boolean {
  const pending = [schema];
  const visited = new Set<$ZodType>();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (MARKED.has(next)) return true;
    if (visited.has(next)) continue;
    if (visited.size >= MAX_VISITED) return true;
    visited.add(next);
    pending.push(...sourcesOf(next));
  }
  return false;
}

/** Whether a variable is secret: marked, or named as a secret. */
export function isSecretVariable(name: string, schema: z.ZodType): boolean {
  return isMarkedSecret(schema) || isSecretVariableName(name);
}

/** What a loaded environment shows of itself: every value, the secret ones masked. */
export function maskedValues(
  values: object,
  secretNames: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      secretNames.has(name) ? SECRET_MASK : value,
    ]),
  );
}

/** Make `target` show `shown()` to `JSON.stringify`, `util.inspect` and `console.log`. */
export function showAs(target: object, shown: () => Record<string, unknown>): void {
  Object.defineProperty(target, 'toJSON', { value: shown, enumerable: false });
  Object.defineProperty(target, Symbol.for('nodejs.util.inspect.custom'), {
    value: shown,
    enumerable: false,
  });
}

/**
 * Freeze the loaded values with the secret ones hidden from `JSON.stringify`,
 * `util.inspect` and `console.log`. The values themselves stay readable by
 * property; a spread or `Object.entries` copies them as they are.
 */
export function hideSecrets<T extends object>(
  values: T,
  secretNames: ReadonlySet<string>,
): T {
  showAs(values, () => maskedValues(values, secretNames));
  return Object.freeze(values);
}
