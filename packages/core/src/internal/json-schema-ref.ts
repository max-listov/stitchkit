/**
 * References inside one converted schema. A schema with an `id` converts to a
 * bare reference to itself beside its definitions, so whoever reads the fields
 * of a schema has to follow it first.
 */
import { isRecord } from './typed';

/** The definition a local reference names, as a key of `$defs` (or draft-07 `definitions`). */
export function definitionName($ref: unknown): string | undefined {
  if (typeof $ref !== 'string') return undefined;
  const name = /^#\/(?:\$defs|definitions)\/(.*)$/su.exec($ref)?.[1];
  // JSON Pointer writes `/` as `~1` and `~` as `~0`.
  return name?.replaceAll('~1', '/').replaceAll('~0', '~');
}

export function definitionsOf(schema: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(schema.$defs)) return schema.$defs;
  return isRecord(schema.definitions) ? schema.definitions : {};
}

/** The schema itself, or the definition it is a reference to. */
export function dereferenced(
  schema: Record<string, unknown>,
  definitions: Record<string, unknown> = definitionsOf(schema),
): Record<string, unknown> {
  const seen = new Set<string>();
  let current = schema;
  for (;;) {
    const name = definitionName(current.$ref);
    const target = name === undefined || seen.has(name) ? undefined : definitions[name];
    if (name === undefined || !isRecord(target)) return current;
    seen.add(name);
    current = target;
  }
}
