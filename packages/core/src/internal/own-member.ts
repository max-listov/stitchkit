/**
 * Write `value` as an own member of `target`. An assignment `target[key] = value` with the key
 * `__proto__` sets the prototype instead and the member is gone; a key that came from outside —
 * a schema's property name, a provider's field, a signed pair — may be named so.
 */
export function setOwnMember(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}
