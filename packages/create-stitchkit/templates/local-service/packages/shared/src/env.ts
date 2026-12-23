/** Where the place that starts a program wants its state, when it says so. */
export function requestedStateDirectory(): string | undefined {
  return process.env.STATE_DIR || undefined;
}
