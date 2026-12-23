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

export type TrackedJsonProjection =
  | { readonly ok: true; readonly value: JsonValue; readonly mutated: boolean }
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

/** Boxed primitives, as `SerializeJSONProperty` unwraps them after `toJSON`. */
function unwrapBoxedPrimitive(
  item: object,
): { readonly unwrapped: true; readonly value: unknown } | { readonly unwrapped: false } {
  // `ToNumber` and `ToString` honour an own `valueOf` / `toString`; a Boolean or BigInt box is
  // read from its internal slot.
  if (item instanceof Number) return { unwrapped: true, value: Number(item) };
  if (item instanceof String) return { unwrapped: true, value: String(item) };
  if (item instanceof Boolean) {
    return { unwrapped: true, value: Boolean.prototype.valueOf.call(item) };
  }
  if (item instanceof BigInt) {
    return { unwrapped: true, value: BigInt.prototype.valueOf.call(item) };
  }
  return { unwrapped: false };
}

/**
 * Like {@link projectJson}, and reports `mutated: true` whenever JSON projection altered the
 * input (via `toJSON`, boxed-primitive unwrapping, non-finite number or `-0` normalization,
 * `undefined`/function/symbol omission or replacement, sparse array holes, dropped own
 * `__proto__` or Symbol keys, or non-plain object/array prototypes). Non-enumerable string
 * properties and extra non-index own properties on plain arrays are not scanned; callers
 * relying on `mutated: false` pair it with schemas that construct plain containers.
 */
export function projectJsonTracked(value: unknown): TrackedJsonProjection {
  const ancestors = new Set<object>();
  let mutated = false;
  const visit = (raw: unknown, key: string, path: string): JsonValue | undefined => {
    if (raw === null || typeof raw === 'string' || typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) {
        mutated = true;
        return null;
      }
      if (raw === 0 && 1 / raw < 0) {
        mutated = true;
        return 0;
      }
      return raw;
    }
    if (raw === undefined || typeof raw === 'function' || typeof raw === 'symbol') {
      mutated = true;
      return undefined;
    }

    let item: unknown = raw;
    try {
      const target = typeof item === 'bigint' ? Object(item) : item;
      if (typeof target === 'object' && target !== null) {
        const toJSON: unknown = Reflect.get(target, 'toJSON');
        if (typeof toJSON === 'function') {
          mutated = true;
          item = toJSON.call(item, key);
        }
      }
    } catch {
      throw new Refused({ reason: 'threw', path });
    }

    if (item === null || typeof item === 'string' || typeof item === 'boolean')
      return item;
    // Any primitive reaching here came from `toJSON`, which already marked `mutated = true`.
    if (typeof item === 'number') return Number.isFinite(item) ? item + 0 : null;
    if (typeof item === 'bigint') throw new Refused({ reason: 'bigint', path });
    if (typeof item !== 'object') return undefined;

    let proto: unknown;
    let protoKnown = false;
    try {
      proto = Object.getPrototypeOf(item);
      protoKnown = true;
    } catch {
      mutated = true;
    }

    if (protoKnown && proto !== Object.prototype && proto !== Array.prototype) {
      let boxed: ReturnType<typeof unwrapBoxedPrimitive>;
      try {
        boxed = unwrapBoxedPrimitive(item);
      } catch {
        throw new Refused({ reason: 'threw', path });
      }
      if (boxed.unwrapped) {
        mutated = true;
        const unwrapped = boxed.value;
        if (
          unwrapped === null ||
          typeof unwrapped === 'string' ||
          typeof unwrapped === 'boolean'
        ) {
          return unwrapped;
        }
        if (typeof unwrapped === 'number') {
          return Number.isFinite(unwrapped) ? unwrapped + 0 : null;
        }
        if (typeof unwrapped === 'bigint') throw new Refused({ reason: 'bigint', path });
        return undefined;
      }
    }

    if (!mutated) {
      try {
        if (Object.getOwnPropertySymbols(item).length > 0) mutated = true;
      } catch {
        mutated = true;
      }
    }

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
        if (!protoKnown || proto !== Array.prototype) mutated = true;
        const out: JsonValue[] = [];
        for (let index = 0; index < length; index += 1) {
          let present = false;
          try {
            present = index in item;
          } catch {
            mutated = true;
          }
          if (!present) mutated = true;
          const entry = readProperty(item, String(index), path);
          const projected = visit(entry, String(index), joinPath(path, String(index)));
          if (projected === undefined) {
            mutated = true;
            out.push(null);
          } else {
            out.push(projected);
          }
        }
        return out;
      }
      if (!protoKnown || proto !== Object.prototype) mutated = true;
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
        if (name === '__proto__') {
          mutated = true;
          continue;
        }
        if (entry !== undefined) out[name] = entry;
        else mutated = true;
      }
      return out;
    } finally {
      ancestors.delete(item);
    }
  };
  try {
    const projected = visit(value, '', '');
    if (projected === undefined) {
      mutated = true;
      return { ok: true, value: null, mutated };
    }
    return { ok: true, value: projected, mutated };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, refusal: error.refusal };
    // A stack too deep to walk is what `JSON.stringify` throws on too.
    return { ok: false, refusal: { reason: 'threw', path: '' } };
  }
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
  const projected = projectJsonTracked(value);
  return projected.ok ? { ok: true, value: projected.value } : projected;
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
    const copy: Record<string, unknown> =
      kind === 'null-proto' ? Object.create(null) : {};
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
