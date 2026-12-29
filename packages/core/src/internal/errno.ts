/**
 * The code of a failed call to the system, such as `ENOENT`: `code` of a thrown value when it is text,
 * `undefined` without one. Takes any value and never throws, also when reading the value does.
 */
export function errnoOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    const code: unknown = Reflect.get(error, 'code');
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}
