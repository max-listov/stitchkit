import type { z } from 'zod';
import { setOwnMember } from './own-member';

/** A JSON value as `JSON.stringify` writes it and `z.json()` reads it back. */
export type JsonValue = z.infer<ReturnType<typeof z.json>>;

/** Why `JSON.stringify` cannot write a value. */
export type JsonProjectionRefusalReason = 'bigint' | 'cycle' | 'threw';

/** The first value `JSON.stringify` cannot write, and the dotted path to it (`''` is the root). */
export interface JsonProjectionRefusal {
  readonly reason: JsonProjectionRefusalReason;
  readonly path: string;
}

export type JsonProjection =
  | { readonly ok: true; readonly value: JsonValue }
  | { readonly ok: false; readonly refusal: JsonProjectionRefusal };

class Refused extends Error {
  constructor(readonly refusal: JsonProjectionRefusal) {
    super(refusal.reason);
  }
}

const REFUSAL_TEXT: Record<JsonProjectionRefusalReason, string> = {
  bigint: 'a BigInt',
  cycle: 'a cycle',
  threw: 'a value whose serialization threw',
};

/** `a BigInt at items.0.n` — the refusal as one phrase for an error message. */
export function describeJsonRefusal(refusal: JsonProjectionRefusal): string {
  // A path as deep as the stack that overflowed would make the message the payload.
  const path =
    refusal.path.length > MAX_PATH_TEXT
      ? `${refusal.path.slice(0, MAX_PATH_TEXT)}…`
      : refusal.path;
  const where = path.length > 0 ? path : 'the root';
  return `${REFUSAL_TEXT[refusal.reason]} at ${where}`;
}

const MAX_PATH_TEXT = 200;

function joinPath(path: string, key: string): string {
  return path.length > 0 ? `${path}.${key}` : key;
}

/** `toJSON` and boxed primitives, as `JSON.stringify` resolves a value before writing it. */
function resolveForJson(value: unknown, key: string): unknown {
  let resolved = value;
  if ((typeof resolved === 'object' && resolved !== null) || typeof resolved === 'bigint') {
    const toJSON: unknown = Reflect.get(Object(resolved), 'toJSON');
    if (typeof toJSON === 'function') resolved = toJSON.call(resolved, key);
  }
  // As `SerializeJSONProperty` unwraps them: `ToNumber` and `ToString` honour an own `valueOf` /
  // `toString`, a Boolean or BigInt box is read from its internal slot.
  if (resolved instanceof Number) return Number(resolved);
  if (resolved instanceof String) return String(resolved);
  if (resolved instanceof Boolean) return Boolean.prototype.valueOf.call(resolved);
  if (resolved instanceof BigInt) return BigInt.prototype.valueOf.call(resolved);
  return resolved;
}

/**
 * Write `value` as `JSON.stringify` would and read it back, without the string in between.
 *
 * The result is what a model or a later turn reads: a key whose value is `undefined`, a function
 * or a symbol is left out, the same in an array becomes `null`, a non-finite number becomes
 * `null`, and `toJSON` (a `Date`) is called. A value `JSON.stringify` throws on — a BigInt, a
 * cycle, a throwing `toJSON` or getter — is refused with the path to it; a top-level value it
 * writes as nothing reads back as `null`. An own `__proto__` key is dropped, as `z.json()` drops it.
 */
export function projectJson(value: unknown): JsonProjection {
  const ancestors = new Set<object>();
  const visit = (raw: unknown, key: string, path: string): JsonValue | undefined => {
    let item: unknown;
    try {
      item = resolveForJson(raw, key);
    } catch {
      throw new Refused({ reason: 'threw', path });
    }
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    // `-0` is written as `0`.
    if (typeof item === 'number') return Number.isFinite(item) ? item + 0 : null;
    if (typeof item === 'bigint') throw new Refused({ reason: 'bigint', path });
    if (typeof item !== 'object') return undefined;
    if (ancestors.has(item)) throw new Refused({ reason: 'cycle', path });
    ancestors.add(item);
    try {
      let length: number | undefined;
      try {
        length = Array.isArray(item) ? Number(Reflect.get(item, 'length')) : undefined;
      } catch {
        throw new Refused({ reason: 'threw', path });
      }
      if (length !== undefined) {
        const out: JsonValue[] = [];
        for (let index = 0; index < length; index += 1) {
          const entry = readProperty(item, String(index), path);
          out.push(visit(entry, String(index), joinPath(path, String(index))) ?? null);
        }
        return out;
      }
      const out: Record<string, JsonValue> = {};
      let names: string[];
      try {
        names = Object.keys(item);
      } catch {
        throw new Refused({ reason: 'threw', path });
      }
      for (const name of names) {
        const entry = visit(readProperty(item, name, path), name, joinPath(path, name));
        // The record schemas read JSON as `z.json()` does, which drops an own `__proto__`; so does
        // this, once its value is known to be writable, and assigning it would set the prototype.
        if (name === '__proto__') continue;
        if (entry !== undefined) out[name] = entry;
      }
      return out;
    } finally {
      ancestors.delete(item);
    }
  };
  try {
    return { ok: true, value: visit(value, '', '') ?? null };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, refusal: error.refusal };
    // A stack too deep to walk is what `JSON.stringify` throws on too.
    return { ok: false, refusal: { reason: 'threw', path: '' } };
  }
}

function readProperty(holder: object, key: string, path: string): unknown {
  try {
    return Reflect.get(holder, key);
  } catch {
    throw new Refused({ reason: 'threw', path: joinPath(path, key) });
  }
}

/**
 * `projectJson` for a value kept only as a record — a provider's tool result, a raw provider
 * chunk, a tool input. A value `JSON.stringify` cannot write is recorded as a marker naming the
 * field (`{ unrecordable: 'a BigInt at n' }`), never as something that looks like data and never
 * by failing the work that produced it.
 */
export function recordedJson(value: unknown): JsonValue {
  const projected = projectJson(value);
  return projected.ok
    ? projected.value
    : { unrecordable: describeJsonRefusal(projected.refusal) };
}

type WireContainerKind = 'none' | 'array' | 'plain' | 'null-proto';

function classifyWireContainer(value: unknown): WireContainerKind {
  if (value === null || typeof value !== 'object') return 'none';
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    if (Array.isArray(value)) return proto === Array.prototype ? 'array' : 'none';
    if (proto === Object.prototype) return 'plain';
    if (proto === null) return 'null-proto';
    return 'none';
  } catch {
    return 'none';
  }
}

function safeOwnKeys(target: object): string[] | undefined {
  try {
    return Object.keys(target);
  } catch {
    return undefined;
  }
}

function safeOwnDescriptor(target: object, key: string): PropertyDescriptor | undefined {
  try {
    return Object.getOwnPropertyDescriptor(target, key);
  } catch {
    return undefined;
  }
}

function safeArrayLength(target: unknown[]): number | undefined {
  try {
    const desc = Object.getOwnPropertyDescriptor(target, 'length');
    if (!desc || !('value' in desc)) return undefined;
    const length: unknown = desc.value;
    return typeof length === 'number' && Number.isInteger(length) && length >= 0
      ? length
      : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!/^(?:0|[1-9][0-9]*)$/.test(key)) return false;
  return Number(key) < length;
}

function hasUndefinedPlainProperty(root: unknown): boolean {
  if (classifyWireContainer(root) === 'none') return false;
  const visited = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    const kind = classifyWireContainer(current);
    if (kind === 'none' || typeof current !== 'object' || current === null) continue;
    if (visited.has(current)) continue;
    visited.add(current);
    if (kind === 'array') {
      if (!Array.isArray(current)) continue;
      const length = safeArrayLength(current);
      const keys = safeOwnKeys(current);
      if (length === undefined || keys === undefined) continue;
      for (const key of keys) {
        if (!isArrayIndexKey(key, length)) continue;
        const desc = safeOwnDescriptor(current, key);
        if (!desc || !('value' in desc)) continue;
        const item: unknown = desc.value;
        if (item !== null && typeof item === 'object') stack.push(item);
      }
      continue;
    }
    const keys = safeOwnKeys(current);
    if (!keys) continue;
    for (const key of keys) {
      const desc = safeOwnDescriptor(current, key);
      if (!desc?.enumerable || !('value' in desc)) continue;
      const entry: unknown = desc.value;
      if (entry === undefined) return true;
      if (entry !== null && typeof entry === 'object') stack.push(entry);
    }
  }
  return false;
}

type PendingWireClone =
  | {
      readonly kind: 'array';
      readonly source: unknown[];
      readonly target: unknown[];
      readonly keys: string[];
      readonly length: number;
    }
  | {
      readonly kind: 'object';
      readonly source: object;
      readonly target: Record<string, unknown>;
      readonly keys: string[];
    };

/**
 * Omit own enumerable data properties whose value is `undefined` from plain objects,
 * matching what `JSON.stringify` drops on the wire while leaving non-JSON values
 * (`function`, `NaN`, `Infinity`, `Symbol`, `BigInt`, array-element `undefined`, class
 * instances such as `Date`, and accessor properties) untouched so contract validation
 * still reports them at their exact field paths and non-JSON contracts stay intact.
 *
 * Uses a two-phase iterative walk: when no reachable plain object holds an `undefined`
 * property, the input is returned untouched with zero cloning; otherwise cycles and
 * shared references are preserved in `O(V + E)` without recursing on the JS call stack.
 */
export function omitUndefinedProperties(value: unknown): unknown {
  if (!hasUndefinedPlainProperty(value)) return value;
  const clones = new Map<object, object>();
  const pending: PendingWireClone[] = [];

  const register = (node: unknown): unknown => {
    const kind = classifyWireContainer(node);
    if (kind === 'none' || typeof node !== 'object' || node === null) return node;
    const existing = clones.get(node);
    if (existing !== undefined) return existing;
    if (kind === 'array') {
      if (!Array.isArray(node)) return node;
      const length = safeArrayLength(node);
      const keys = safeOwnKeys(node);
      if (length === undefined || keys === undefined) return node;
      const copy: unknown[] = new Array(length);
      clones.set(node, copy);
      pending.push({ kind: 'array', source: node, target: copy, keys, length });
      return copy;
    }
    const keys = safeOwnKeys(node);
    if (keys === undefined) return node;
    const copy: Record<string, unknown> = kind === 'null-proto' ? Object.create(null) : {};
    clones.set(node, copy);
    pending.push({ kind: 'object', source: node, target: copy, keys });
    return copy;
  };

  const root = register(value);
  while (pending.length > 0) {
    const frame = pending.pop();
    if (!frame) break;
    if (frame.kind === 'array') {
      for (const key of frame.keys) {
        if (!isArrayIndexKey(key, frame.length)) continue;
        const desc = safeOwnDescriptor(frame.source, key);
        if (!desc) continue;
        if ('value' in desc) {
          Object.defineProperty(frame.target, key, {
            value: register(desc.value),
            enumerable: desc.enumerable ?? true,
            configurable: true,
            writable: true,
          });
        } else {
          Object.defineProperty(frame.target, key, desc);
        }
      }
      continue;
    }
    for (const key of frame.keys) {
      const desc = safeOwnDescriptor(frame.source, key);
      if (!desc?.enumerable) continue;
      if ('value' in desc) {
        if (desc.value === undefined) continue;
        setOwnMember(frame.target, key, register(desc.value));
      } else {
        Object.defineProperty(frame.target, key, desc);
      }
    }
  }
  return root;
}
