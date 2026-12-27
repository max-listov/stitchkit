/**
 * The error a promise was refused with, for a refusal of code that starts real processes.
 *
 * `await expect(promise).rejects` of a promise that is still pending runs the event loop of Bun 1.4 from
 * inside itself. The output or the end of a child that comes at that moment can then be lost: the child
 * is gone, its answer waits in the pipe, and the read stays open until a deadline. Bun 1.5 has no such loss.
 */
export async function refusalOf(promise: Promise<unknown>): Promise<unknown> {
  const settled = await promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  if ('error' in settled) return settled.error;
  throw new Error(`Expected a refusal, got ${Bun.inspect(settled.value)}`);
}
