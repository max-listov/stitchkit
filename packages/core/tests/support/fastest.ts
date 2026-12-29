/**
 * The time of the fastest of three runs, in milliseconds. A busy machine makes a run slower and never
 * faster, so a limit on this one tells slow code from a neighbour that takes the processor.
 */
export function fastestMs(work: () => unknown): number {
  let fastest = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run += 1) {
    const started = performance.now();
    work();
    fastest = Math.min(fastest, performance.now() - started);
  }
  return fastest;
}
