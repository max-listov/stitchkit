/** `bun.lock` is JSON with trailing commas. */
export function parseLock(lock: string): unknown {
  return JSON.parse(lock.replace(/,(\s*[}\]])/g, '$1'));
}

/** A plain object's own entries, or `{}` for anything else a lockfile or manifest holds. */
export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}
