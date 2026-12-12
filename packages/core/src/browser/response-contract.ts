/**
 * Tolerant client-side response validation and structured contract-mismatch errors.
 *
 * The server remains a strict producer (`validateHandlerOutput` / `checkContractStreamItem`
 * parse against the author's original schemas unchanged). A client reading an answer from
 * another deployment strips unknown object keys recursively — including inside arrays,
 * tuples, records, unions, discriminated unions, intersections, wrappers, pipes, `z.lazy`
 * trees, and getter-recursive Zod v4 objects — while still enforcing every declared field,
 * type, enum, `.refine()`, `.loose()`, and `.catchall()` rule.
 *
 * Any remaining schema failure (or body-presence mismatch on a 2xx response) becomes a
 * typed `ApiError('RESPONSE_CONTRACT_MISMATCH', { status: 0, retryable: false, ... })`
 * carrying the operation name, `responseReceived: true`, and bounded Zod issues instead of
 * an untyped `ZodError`, `UNKNOWN_ERROR`, or `INTERNAL_SERVER_ERROR`. → ADR 0356.
 */

import { type ZodType, z } from 'zod';
import type { EndpointDef } from '../contract/define';
import { transportResult } from '../internal/typed';
import { formatZodError, zodIssues } from '../internal/zod-issues';
import {
  MISSING_OUTPUT_BODY_MESSAGE,
  responseContractMismatch,
  VOID_RESPONSE_DATA_MESSAGE,
} from './response-mismatch';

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
    if (changed) next = schema.clone({ ...schema.def, options: nextOptions });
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
 * Derive a cached, non-mutating client-side view of `schema` that strips unknown
 * object keys instead of raising `unrecognized_keys`, while keeping every other
 * validation rule (`.refine()`, `.loose()`, `.catchall()`, enums, types, transforms).
 */
export function forgivingResponseSchema(schema: z.core.$ZodType): z.core.$ZodType {
  return relaxSchema(schema);
}

/** Validate a decoded 2xx response against the endpoint's output contract with unknown-key stripping. */
export function parseClientResponse(
  endpoint: EndpointDef,
  value: unknown,
  operation: string,
  traceId?: string,
): unknown {
  const schema = endpoint.output;
  if (!schema) {
    if (value === undefined || value === null) return undefined;
    throw responseContractMismatch(
      operation,
      [{ path: '', code: 'invalid_type', message: VOID_RESPONSE_DATA_MESSAGE }],
      {
        message: `Response for ${operation} did not match its contract: ${VOID_RESPONSE_DATA_MESSAGE}`,
        traceId,
      },
    );
  }
  if (value === undefined) {
    throw responseContractMismatch(
      operation,
      [{ path: '', code: 'invalid_type', message: MISSING_OUTPUT_BODY_MESSAGE }],
      {
        message: `Response for ${operation} did not match its contract: ${MISSING_OUTPUT_BODY_MESSAGE}`,
        traceId,
      },
    );
  }
  const parsed = z.safeParse(forgivingResponseSchema(schema), value);
  if (!parsed.success) {
    throw responseContractMismatch(operation, zodIssues(parsed.error), {
      message: `Response for ${operation} did not match its contract: ${formatZodError(parsed.error)}`,
      traceId,
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/** Validate one received stream item against `itemSchema` with unknown-key stripping. */
export function parseClientStreamItem<T>(
  itemSchema: ZodType<T>,
  candidate: unknown,
  operation: string | undefined,
  traceId?: string,
): T {
  const parsed = z.safeParse(forgivingResponseSchema(itemSchema), candidate);
  if (!parsed.success) {
    const label = operation !== undefined ? ` for ${operation}` : '';
    throw responseContractMismatch(operation, zodIssues(parsed.error), {
      message: `Stream item${label} did not match its contract: ${formatZodError(parsed.error)}`,
      traceId,
      cause: parsed.error,
    });
  }
  return transportResult<T>(parsed.data);
}
