import { isUnsafeKey } from '../../internal/safe-json';
import { isRecord } from '../../internal/typed';

type SafeJsonValue =
  | string
  | number
  | boolean
  | null
  | SafeJsonValue[]
  | { [key: string]: SafeJsonValue };

const MAX_FALLBACK_DEPTH = 64;
const MAX_FALLBACK_NODES = 100_000;
const ERROR_CORE_KEYS = new Set(['_type', 'name', 'message', 'stack', 'cause']);

function readErrorProperty(
  error: Error,
  name: 'name' | 'message' | 'stack' | 'cause',
): unknown {
  try {
    return Reflect.get(error, name);
  } catch {
    return '[unreadable]';
  }
}

function projectError(
  error: Error,
  depth: number,
  walk: (value: unknown, nextDepth: number) => SafeJsonValue,
): SafeJsonValue {
  const stack = readErrorProperty(error, 'stack');
  const cause = readErrorProperty(error, 'cause');
  const own: { [key: string]: SafeJsonValue } = {};
  let keys: string[];
  try {
    keys = Object.keys(error);
  } catch {
    keys = [];
  }
  for (const key of keys) {
    if (isUnsafeKey(key) || ERROR_CORE_KEYS.has(key)) continue;
    try {
      const entry: unknown = Reflect.get(error, key);
      if (entry === undefined) continue;
      own[key] = walk(entry, depth + 1);
    } catch {
      own[key] = '[unreadable]';
    }
  }
  return {
    _type: 'error',
    name: String(readErrorProperty(error, 'name')),
    message: String(readErrorProperty(error, 'message')),
    ...(stack !== undefined && { stack: String(stack) }),
    ...(cause !== undefined && { cause: walk(cause, depth + 1) }),
    ...own,
  };
}

/**
 * Single-pass JSON-safe projection for values raw `JSON.stringify` cannot
 * serialise (`bigint`, cycles, throwing getters/toJSON). Never masks secret
 * keys or secret-shaped strings — tool payloads are not audit rows — while
 * omitting `undefined` object properties, stripping `__proto__`, and
 * normalising `NaN`/`Infinity`/`-0` so `value` strictly equals `JSON.parse(text)`.
 */
function projectJsonFallback(value: unknown): SafeJsonValue {
  const ancestors = new Set<object>();
  let visited = 0;

  const walk = (input: unknown, depth: number): SafeJsonValue => {
    if (depth > MAX_FALLBACK_DEPTH) return '[max depth]';
    visited += 1;
    if (visited > MAX_FALLBACK_NODES) return '[node budget]';

    if (input === null || input === undefined) return null;
    if (typeof input === 'string' || typeof input === 'boolean') return input;
    if (typeof input === 'number') return Number.isFinite(input) ? input + 0 : null;
    if (typeof input !== 'object') return String(input);

    if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
      return { _type: 'binary', size: input.byteLength };
    }
    if (input instanceof Blob) {
      return { _type: 'blob', size: input.size, mime: input.type };
    }
    if (typeof FormData !== 'undefined' && input instanceof FormData) {
      return { _type: 'formdata', keys: [...input.keys()] };
    }
    if (input instanceof Date) {
      return Number.isNaN(input.getTime()) ? '[invalid date]' : input.toISOString();
    }
    if (input instanceof URL) return input.href;

    if (ancestors.has(input)) return '[circular]';
    ancestors.add(input);
    try {
      if (input instanceof Map) {
        return {
          _type: 'map',
          entries: [...input.entries()].map(([k, v]) => [
            walk(k, depth + 1),
            walk(v, depth + 1),
          ]),
        };
      }
      if (input instanceof Set) {
        return {
          _type: 'set',
          values: [...input].map((item) => walk(item, depth + 1)),
        };
      }
      if (input instanceof Error) {
        return projectError(input, depth, walk);
      }
      if (Array.isArray(input)) {
        const result: SafeJsonValue[] = [];
        for (let index = 0; index < input.length; index += 1) {
          try {
            result.push(walk(Reflect.get(input, index), depth + 1));
          } catch {
            result.push('[unreadable]');
          }
        }
        return result;
      }
      if (isRecord(input)) {
        let keys: string[];
        try {
          keys = Object.keys(input);
        } catch {
          return '[unreadable]';
        }
        const out: { [key: string]: SafeJsonValue } = {};
        for (const key of keys) {
          if (isUnsafeKey(key)) continue;
          try {
            const entry: unknown = Reflect.get(input, key);
            if (entry === undefined) continue;
            out[key] = walk(entry, depth + 1);
          } catch {
            out[key] = '[unreadable]';
          }
        }
        return out;
      }
      return String(input);
    } finally {
      ancestors.delete(input);
    }
  };

  return walk(value, 0);
}

/**
 * Project a tool's successful response into its JSON wire form — the exact
 * value and text a JSON transport delivers. Values that stringify cleanly are
 * read back from that text (dropping `undefined` object keys and stripping any
 * unsafe `__proto__` key from both `value` and `text` while keeping normal
 * responses byte-for-byte identical). Values raw `JSON.stringify` cannot
 * serialise (for example a `bigint` or cyclic object behind `z.unknown()`) fall
 * back to `projectJsonFallback`, keeping `value` strictly equal to
 * `JSON.parse(text)` without redacting payload strings.
 */
export function projectJsonSafe(
  value: unknown,
  space?: number,
): { readonly value: unknown; readonly text: string } {
  try {
    const serialized = JSON.stringify(value, null, space);
    if (serialized === undefined) {
      return { value: null, text: 'null' };
    }
    let strippedUnsafe = false;
    const parsed: unknown = JSON.parse(serialized, (key, entry: unknown) => {
      if (isUnsafeKey(key)) {
        strippedUnsafe = true;
        return undefined;
      }
      return entry;
    });
    const text = strippedUnsafe
      ? (JSON.stringify(parsed, null, space) ?? 'null')
      : serialized;
    return { value: parsed, text };
  } catch {
    // Fall through to the direct JSON-safe projection below.
  }
  const safe = projectJsonFallback(value);
  const text = JSON.stringify(safe, null, space) ?? 'null';
  return { value: safe, text };
}

/**
 * Serialize a value to JSON without stripping valid data keys (such as free-string
 * map entries written to a checkpoint file), falling back to `projectJsonFallback`
 * when `JSON.stringify` cannot serialize cycles or `bigint` values.
 */
export function stringifyJsonSafe(value: unknown, space?: number): string {
  try {
    const serialized = JSON.stringify(value, null, space);
    return serialized ?? 'null';
  } catch {
    // Fall through to the direct JSON-safe projection below.
  }
  return JSON.stringify(projectJsonFallback(value), null, space) ?? 'null';
}
