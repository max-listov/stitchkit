import { z } from 'zod';
import { isRecord } from './typed';

/** Hard ceiling on visited schema nodes so generative `z.lazy` schemas fail closed. */
const MAX_SCHEMA_NODES = 512;

const ALLOWED_LEAF_TYPES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'int',
  'boolean',
  'null',
  'never',
  'any',
  'unknown',
  'template_literal',
]);

const ALLOWED_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'optional',
  'nullable',
  'nonoptional',
  'readonly',
]);

const ALLOWED_CHECKS: ReadonlySet<string> = new Set([
  'min_length',
  'max_length',
  'length_equals',
  'greater_than',
  'less_than',
  'multiple_of',
  'number_format',
  'string_format',
]);

/**
 * Pure built-in `string_format` checks in Zod v4 that never mutate `payload.value`.
 * `'url'` (`$ZodURL`) is intentionally excluded because it trims/strips or normalizes
 * `payload.value`; unknown/custom formats fail closed.
 */
const ALLOWED_STRING_FORMATS: ReadonlySet<string> = new Set([
  'email',
  'guid',
  'uuid',
  'emoji',
  'nanoid',
  'cuid',
  'cuid2',
  'ulid',
  'xid',
  'ksuid',
  'ipv4',
  'ipv6',
  'mac',
  'cidrv4',
  'cidrv6',
  'base64',
  'base64url',
  'e164',
  'credit_card',
  'iban',
  'jwt',
  'datetime',
  'date',
  'time',
  'duration',
  'regex',
  'lowercase',
  'uppercase',
  'includes',
  'starts_with',
  'ends_with',
]);

const ALLOWED_NUMBER_FORMATS: ReadonlySet<string> = new Set([
  'safeint',
  'float32',
  'float64',
  'int32',
  'uint32',
]);

function getZodInternal(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  try {
    const zod = value._zod;
    return isRecord(zod) ? zod : undefined;
  } catch {
    return undefined;
  }
}

function getZodDef(value: unknown): Record<string, unknown> | undefined {
  const zod = getZodInternal(value);
  if (!zod) return undefined;
  try {
    return isRecord(zod.def) ? zod.def : undefined;
  } catch {
    return undefined;
  }
}

/** Zod's shared built-in `_whenHasLength` predicate attached to length checks. */
const DEFAULT_LENGTH_WHEN: unknown = getZodDef(z.minLength(0))?.when;

function isPureRegExp(pattern: unknown): boolean {
  if (!(pattern instanceof RegExp)) return false;
  try {
    if (Object.getPrototypeOf(pattern) !== RegExp.prototype) return false;
    if (Object.hasOwn(pattern, 'test') || Object.hasOwn(pattern, 'exec')) return false;
    return !pattern.global && !pattern.sticky;
  } catch {
    return false;
  }
}

function isPureCheckDef(checkDef: Record<string, unknown>): boolean {
  try {
    if (typeof checkDef.check !== 'string' || !ALLOWED_CHECKS.has(checkDef.check))
      return false;
    if (typeof checkDef.fn === 'function') return false;
    if (checkDef.normalize === true) return false;
    if (checkDef.pattern !== undefined && !isPureRegExp(checkDef.pattern)) return false;

    if (checkDef.when !== undefined) {
      const isLengthCheck =
        checkDef.check === 'min_length' ||
        checkDef.check === 'max_length' ||
        checkDef.check === 'length_equals';
      if (
        !isLengthCheck ||
        typeof DEFAULT_LENGTH_WHEN !== 'function' ||
        checkDef.when !== DEFAULT_LENGTH_WHEN
      ) {
        return false;
      }
    }

    if (checkDef.check === 'string_format') {
      if (
        typeof checkDef.format !== 'string' ||
        !ALLOWED_STRING_FORMATS.has(checkDef.format)
      ) {
        return false;
      }
    } else if (checkDef.check === 'number_format') {
      if (
        checkDef.format !== undefined &&
        (typeof checkDef.format !== 'string' ||
          !ALLOWED_NUMBER_FORMATS.has(checkDef.format))
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function checksArePure(checks: unknown): boolean {
  if (checks === undefined) return true;
  if (!Array.isArray(checks)) return false;
  for (const check of checks) {
    const checkDef = getZodDef(check);
    if (!checkDef || !isPureCheckDef(checkDef)) return false;
  }
  return true;
}

function isPlainJsonLiteral(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return true;
  return typeof value === 'number' && Number.isFinite(value);
}

function isEnumValue(value: unknown): boolean {
  return (
    typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * Whether `schema` is provably idempotent on already-parsed, unmutated JSON values:
 * when `parsed = schema.safeParse(input)` succeeds and JSON projection does not alter
 * `parsed.data`, `schema.safeParse(projected.value)` is guaranteed to succeed as well.
 *
 * Fail-closed allowlist over Zod v4 `_zod.def`: any transform, pipe, coercion, default,
 * prefault, catch, overwrite, custom/refinement check, custom `when` predicate, property
 * check, URL/mutating/custom string format, global/sticky/subclassed RegExp, `z.xor`,
 * non-JSON type, `__proto__` or Symbol shape key, or unknown/throwing definition returns
 * `false` so callers fall back to re-parsing after JSON projection.
 */
export function isProvablyIdempotentJsonSchema(schema: z.ZodType): boolean {
  const visited = new Set<object>();
  let remaining = MAX_SCHEMA_NODES;

  const inspect = (node: unknown): boolean => {
    if (!isRecord(node)) return false;
    if (visited.has(node)) return true;
    remaining -= 1;
    if (remaining < 0) return false;
    visited.add(node);

    const zod = getZodInternal(node);
    const def = getZodDef(node);
    if (!zod || !def) return false;

    try {
      if (typeof def.type !== 'string') return false;
      if (def.coerce === true || typeof def.fn === 'function' || def.normalize === true) {
        return false;
      }
      if (def.pattern !== undefined && !isPureRegExp(def.pattern)) return false;

      const traits = zod.traits;
      const isSchemaCheck =
        def.check !== undefined || (traits instanceof Set && traits.has('$ZodCheck'));
      if (isSchemaCheck) {
        if (!isPureCheckDef(def)) return false;
      } else if (def.when !== undefined) {
        return false;
      }

      if (!checksArePure(def.checks)) return false;

      if (ALLOWED_LEAF_TYPES.has(def.type)) return true;
      if (ALLOWED_WRAPPER_TYPES.has(def.type)) return inspect(def.innerType);

      switch (def.type) {
        case 'literal':
          return Array.isArray(def.values) && def.values.every(isPlainJsonLiteral);
        case 'enum':
          return isRecord(def.entries) && Object.values(def.entries).every(isEnumValue);
        case 'object': {
          const shape = def.shape;
          if (!isRecord(shape)) return false;
          if (Object.hasOwn(shape, '__proto__')) return false;
          if (Object.getOwnPropertySymbols(shape).length > 0) return false;
          for (const member of Object.values(shape)) {
            if (!inspect(member)) return false;
          }
          if (
            def.catchall !== undefined &&
            def.catchall !== null &&
            !inspect(def.catchall)
          ) {
            return false;
          }
          return true;
        }
        case 'array':
          return inspect(def.element);
        case 'tuple': {
          if (!Array.isArray(def.items)) return false;
          for (const item of def.items) {
            if (!inspect(item)) return false;
          }
          if (def.rest !== undefined && def.rest !== null && !inspect(def.rest))
            return false;
          return true;
        }
        case 'record':
          return inspect(def.keyType) && inspect(def.valueType);
        case 'union': {
          if (def.inclusive === false && typeof def.discriminator !== 'string')
            return false;
          return Array.isArray(def.options) && def.options.every(inspect);
        }
        case 'intersection':
          return inspect(def.left) && inspect(def.right);
        case 'lazy': {
          // Read Zod's memoized `_zod.innerType` getter instead of `def.getter()` directly so
          // the schema instance inspected here is identical to the one `safeParse()` will run.
          return inspect(zod.innerType);
        }
        default:
          return false;
      }
    } catch {
      return false;
    }
  };

  return inspect(schema);
}
