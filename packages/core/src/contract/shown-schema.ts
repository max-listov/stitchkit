/** Where the holes of a description lead in the schemas of an operation. */
import { z } from 'zod';

/** Every schema a hole can lead to; none when it leads nowhere. */
export type ShownLead = (path: readonly string[]) => readonly z.core.$ZodType[];

type Side = 'input' | 'output';

/** What a value of this schema can be, without the wrappers around it. */
function meanings(
  schema: z.core.$ZodType,
  side: Side,
  seen = new Set<z.core.$ZodType>(),
): z.core.$ZodType[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const inside = (inner: z.core.$ZodType) => meanings(inner, side, seen);
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodExactOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodNonOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly
  )
    return inside(schema.def.innerType);
  if (schema instanceof z.ZodLazy) return inside(schema._zod.innerType);
  if (schema instanceof z.ZodUnion) return schema.def.options.flatMap(inside);
  if (schema instanceof z.ZodIntersection)
    return [...inside(schema.def.left), ...inside(schema.def.right)];
  // The arguments are shown as they were given, the answer as it was returned.
  if (schema instanceof z.ZodPipe)
    return inside(side === 'input' ? schema.def.in : schema.def.out);
  return [schema];
}

/** Kinds of value that have nothing inside; any other schema nobody here can look into. */
export function isScalar(schema: z.core.$ZodType): boolean {
  return (
    schema instanceof z.ZodString ||
    schema instanceof z.ZodStringFormat ||
    schema instanceof z.ZodNumber ||
    schema instanceof z.ZodBoolean ||
    schema instanceof z.ZodBigInt ||
    schema instanceof z.ZodEnum ||
    schema instanceof z.ZodLiteral ||
    schema instanceof z.ZodDate ||
    schema instanceof z.ZodNull ||
    schema instanceof z.ZodUndefined ||
    schema instanceof z.ZodVoid ||
    schema instanceof z.ZodNever
  );
}

function children(schema: z.core.$ZodType, key: string): z.core.$ZodType[] {
  if (schema instanceof z.ZodObject) {
    const field = Object.hasOwn(schema.def.shape, key)
      ? schema.def.shape[key]
      : schema.def.catchall;
    return field === undefined || field instanceof z.ZodNever ? [] : [field];
  }
  if (schema instanceof z.ZodArray) {
    if (key === 'length') return [z.number()];
    return /^\d+$/.test(key) ? [schema.def.element] : [];
  }
  if (schema instanceof z.ZodRecord) return [schema.def.valueType];
  return isScalar(schema) ? [] : [z.unknown()];
}

/** Every schema a path can end at; none when it leads nowhere. */
export function follow(
  from: readonly z.core.$ZodType[],
  path: readonly string[],
  side: Side,
): z.core.$ZodType[] {
  return path.reduce<z.core.$ZodType[]>(
    (at, key) =>
      at
        .flatMap((schema) => children(schema, key))
        .flatMap((next) => meanings(next, side)),
    from.flatMap((schema) => meanings(schema, side)),
  );
}

/** The values an argument can have, when its schemas list them all. */
export function listedValues(
  schemas: readonly z.core.$ZodType[],
): ReadonlySet<string> | undefined {
  const values = new Set<string>();
  for (const schema of schemas) {
    if (schema instanceof z.ZodEnum)
      for (const value of schema.options) values.add(String(value));
    else if (schema instanceof z.ZodLiteral)
      for (const value of schema.def.values) values.add(String(value));
    else return undefined;
  }
  return values;
}

/** What each one of a list is, for every schema that can be a list. */
export function shownElements(
  schemas: readonly z.core.$ZodType[],
): readonly z.core.$ZodType[] {
  return schemas
    .filter((schema) => !isScalar(schema) && !(schema instanceof z.ZodObject))
    .map((schema) => (schema instanceof z.ZodArray ? schema.def.element : z.unknown()));
}
