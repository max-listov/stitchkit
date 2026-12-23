/**
 * Loads a module at this point of a test and not with the file: after a mock is in place, after the
 * DOM exists, for the entrypoint a process was asked for, or as the peer loader the public API takes.
 */
export function loadOnDemand<T>(load: () => Promise<T>): Promise<T> {
  return load();
}
