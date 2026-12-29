/** For a test that compiles a program with Bun itself, which leaves its unfinished file where it runs. */
import { withBuildDirectory } from '../../src/internal/bun-compile';

let queue: Promise<unknown> = Promise.resolve();

/** Runs `work` with this process in a directory of its own, one at a time. */
export function withIsolatedBuildCwd<T>(
  entry: string,
  work: () => Promise<T>,
): Promise<T> {
  const turn = queue.then(() =>
    withBuildDirectory(entry, async (directory) => {
      const previous = process.cwd();
      process.chdir(directory);
      try {
        return await work();
      } finally {
        process.chdir(previous);
      }
    }),
  );
  queue = turn.catch(() => undefined);
  return turn;
}
