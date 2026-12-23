/** Loads a module at this point and not with the program; a comment beside the call says what that gains. */
export function loadOnDemand<T>(load: () => Promise<T>): Promise<T> {
  return load();
}
