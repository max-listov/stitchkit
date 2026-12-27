/**
 * How a reader treats an answer from a newer peer: a key nobody here knows is dropped, at any
 * depth, and every other rule of the author's schema still holds.
 *
 * One rule for every client side — an HTTP answer, a stream item, a socket event and its
 * acknowledgement — so a released app is broken by none of them when a server adds a field.
 * Whoever produces an answer or reads a question keeps the author's schema. → ADR 0356, ADR 0404.
 */
import { z } from 'zod';
import { transportResult } from './typed';

const relaxedCache = new WeakMap<object, z.core.$ZodType>();

function relaxRecordSchema(schema: z.ZodRecord): z.core.$ZodType {
  const def = schema.def;
  const nextValue = relaxSchema(def.valueType);
  if (nextValue === def.valueType) return schema;
  return schema.clone({ ...def, valueType: nextValue });
}

function relaxMapSchema(schema: z.ZodMap): z.core.$ZodType {
  const def = schema.def;
  const nextKey = relaxSchema(def.keyType);
  const nextValue = relaxSchema(def.valueType);
  if (nextKey === def.keyType && nextValue === def.valueType) return schema;
  return schema.clone({ ...def, keyType: nextKey, valueType: nextValue });
}

function relaxTupleSchema(schema: z.ZodTuple): z.core.$ZodType {
  const def = schema.def;
  let changed = false;
  const nextItems = def.items.map((item) => {
    const next = relaxSchema(item);
    if (next !== item) changed = true;
    return next;
  });
  const nextRest = def.rest !== null ? relaxSchema(def.rest) : null;
  if (nextRest !== def.rest) changed = true;
  if (!changed) return schema;
  return schema.clone({ ...def, items: nextItems, rest: nextRest });
}

function relaxObjectSchema(schema: z.ZodObject): z.core.$ZodType {
  const def = schema.def;
  const rawShape = def.shape;
  const relaxedShape: Record<string, z.core.$ZodType> = {};
  for (const key of Object.keys(rawShape)) {
    // Define every field lazily so direct and mutual getter-recursive Zod v4
    // objects (even after `$ZodObject` pre-freezes `def.shape`) resolve through
    // `relaxedCache` after `cloned` is stored, avoiding stack overflow.
    Object.defineProperty(relaxedShape, key, {
      enumerable: true,
      configurable: true,
      get() {
        const field = rawShape[key];
        return field !== undefined ? relaxSchema(field) : z.unknown();
      },
    });
  }
  const catchall =
    def.catchall instanceof z.ZodNever
      ? undefined
      : def.catchall !== undefined
        ? relaxSchema(def.catchall)
        : undefined;
  const cloned = schema.clone({ ...def, shape: relaxedShape, catchall });
  relaxedCache.set(schema, cloned);
  relaxedCache.set(cloned, cloned);
  return cloned;
}

function relaxLazySchema(schema: z.ZodLazy): z.core.$ZodType {
  const def = schema.def;
  // `$ZodLazy` caches the resolved inner schema in `def._cachedInner` on first
  // parse. Copying `def` without deleting `_cachedInner` would silently bypass
  // our relaxed getter whenever the original schema was already parsed once.
  const nextDef = { ...def, getter: () => relaxSchema(schema._zod.innerType) };
  Reflect.deleteProperty(nextDef, '_cachedInner');
  const cloned = schema.clone(nextDef);
  relaxedCache.set(schema, cloned);
  relaxedCache.set(cloned, cloned);
  return cloned;
}

function relaxWrapperSchema(schema: z.core.$ZodType): z.core.$ZodType | undefined {
  if (schema instanceof z.ZodOptional) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  if (schema instanceof z.ZodExactOptional) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  if (schema instanceof z.ZodNullable) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  if (schema instanceof z.ZodNonOptional) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  if (schema instanceof z.ZodDefault) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  if (schema instanceof z.ZodPrefault) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  if (schema instanceof z.ZodCatch) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  if (schema instanceof z.ZodReadonly) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  if (schema instanceof z.ZodSuccess) {
    const next = relaxSchema(schema.def.innerType);
    return next === schema.def.innerType
      ? schema
      : schema.clone({ ...schema.def, innerType: next });
  }
  return undefined;
}

/**
 * The branches a forgiving union tries, in order.
 *
 * `{ id } | { id, name }` told its branches apart by refusing unknown keys. With that refusal gone
 * the first branch takes every value and `name`, which both sides know, is dropped as if it were
 * new. So a value is offered to the author's own branches first, and to the forgiving ones after,
 * those that require more before those that require less. A discriminator already names one branch,
 * and an exclusive union would count a value twice: both keep one branch per option.
 */
function unionBranches(
  schema: z.ZodUnion,
  forgiving: readonly z.core.$ZodType[],
): z.core.$ZodType[] {
  if (schema instanceof z.ZodDiscriminatedUnion || schema instanceof z.ZodXor) {
    return [...forgiving];
  }
  // Counted on the author's branch: a forgiving one that contains this union again is not ready yet.
  // Use `.sort` on the freshly mapped array rather than `.toSorted` for Hermes compatibility.
  const bySize = schema.def.options
    .map((option, index) => ({ required: requiredKeys(option), index }))
    .sort((left, right) => right.required - left.required)
    .flatMap(({ index }) => forgiving[index] ?? []);
  return [...schema.def.options, ...bySize];
}

function requiredKeys(schema: z.core.$ZodType): number {
  if (!(schema instanceof z.ZodObject)) return 0;
  const fields: readonly z.core.$ZodType[] = Object.values(schema.def.shape);
  return fields.filter((field) => field._zod.optin === undefined).length;
}

function relaxSchema(schema: z.core.$ZodType): z.core.$ZodType {
  const cached = relaxedCache.get(schema);
  if (cached !== undefined) return cached;

  if (schema instanceof z.ZodObject) return relaxObjectSchema(schema);
  if (schema instanceof z.ZodLazy) return relaxLazySchema(schema);

  let next: z.core.$ZodType = schema;
  const wrapped = relaxWrapperSchema(schema);
  if (wrapped !== undefined) {
    next = wrapped;
  } else if (schema instanceof z.ZodArray) {
    const nextElement = relaxSchema(schema.def.element);
    if (nextElement !== schema.def.element) {
      next = schema.clone({ ...schema.def, element: nextElement });
    }
  } else if (schema instanceof z.ZodTuple) {
    next = relaxTupleSchema(schema);
  } else if (schema instanceof z.ZodRecord) {
    next = relaxRecordSchema(schema);
  } else if (schema instanceof z.ZodMap) {
    next = relaxMapSchema(schema);
  } else if (schema instanceof z.ZodSet) {
    const nextValue = relaxSchema(schema.def.valueType);
    if (nextValue !== schema.def.valueType) {
      next = schema.clone({ ...schema.def, valueType: nextValue });
    }
  } else if (schema instanceof z.ZodUnion) {
    let changed = false;
    const nextOptions = schema.def.options.map((option) => {
      const relaxed = relaxSchema(option);
      if (relaxed !== option) changed = true;
      return relaxed;
    });
    if (changed) {
      next = schema.clone({ ...schema.def, options: unionBranches(schema, nextOptions) });
    }
  } else if (schema instanceof z.ZodIntersection) {
    const nextLeft = relaxSchema(schema.def.left);
    const nextRight = relaxSchema(schema.def.right);
    if (nextLeft !== schema.def.left || nextRight !== schema.def.right) {
      next = schema.clone({ ...schema.def, left: nextLeft, right: nextRight });
    }
  } else if (schema instanceof z.ZodPipe) {
    const nextIn = relaxSchema(schema.def.in);
    const nextOut = relaxSchema(schema.def.out);
    if (nextIn !== schema.def.in || nextOut !== schema.def.out) {
      next = schema.clone({ ...schema.def, in: nextIn, out: nextOut });
    }
  }

  relaxedCache.set(schema, next);
  if (next !== schema) relaxedCache.set(next, next);
  return next;
}

/**
 * The schema a client reads an answer by: unknown object keys are dropped at any depth instead of
 * being refused, and every other rule of `schema` still holds. `createClient` and a client on a
 * socket read this way already; use it for a value that reaches the application unread — a watched
 * read, an answer carried by another transport, a copy kept from an earlier run.
 *
 * Whoever produces an answer keeps `schema` itself. The view is cached, and `schema` is not changed.
 */
export function forgivingSchema<TSchema extends z.core.$ZodType>(
  schema: TSchema,
): TSchema {
  // The view is a clone of the same class with the same output.
  return transportResult<TSchema>(relaxSchema(schema));
}
