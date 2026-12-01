import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * A permission denial proves nothing when root runs it: root bypasses file mode bits, so a
 * `chmod 0` that refuses every other user still lets root read. The one place a test needs a
 * real `EACCES`, it runs that step as the Linux `nobody` ids whenever the test process is root,
 * and as itself otherwise — the same assertion holds on a developer machine and on a root gate.
 *
 * `nobody` can read nothing the test owns unless the test makes it readable, and nothing of the
 * repository: bun installs `node_modules` with mode `0700`, and a root umask of `077` leaves every
 * file the test writes without an explicit `chmod` at `0600`. So the unprivileged step either
 * loads everything it needs before dropping its ids (`dropToUnprivileged`), or is a bundle fed to
 * Node on stdin (`runUnprivilegedNodeBundle`), reading no file but the ones it is asked to.
 */
/** The Linux `nobody` uid and gid; a test that needs a foreign owner names it through this. */
export const UNPRIVILEGED_ID = 65534;

/** Spawn options that start a child as `nobody` when this process is root, and as itself otherwise. */
export function unprivilegedSpawnIds(): { uid?: number; gid?: number } {
  return process.getuid?.() === 0 ? { uid: UNPRIVILEGED_ID, gid: UNPRIVILEGED_ID } : {};
}

/** Drops this process to `nobody` when it is root; call it after every import is loaded. */
export function dropToUnprivileged(): void {
  if (process.getuid?.() !== 0) return;
  process.setgid?.(UNPRIVILEGED_ID);
  process.setuid?.(UNPRIVILEGED_ID);
}

/**
 * Runs a self-contained Node ESM bundle (a `Bun.build` output with `target: 'node'`) under
 * `unprivilegedSpawnIds()`. The source goes in on stdin, so the child never opens the bundle
 * file or its directory; `process.argv[2]` onward are `args`, as when the bundle runs by path.
 */
export function runUnprivilegedNodeBundle(
  bundlePath: string,
  args: readonly string[],
): SpawnSyncReturns<string> {
  const node = Bun.which('node');
  if (!node) throw new Error('Node is required to run an unprivileged probe');
  return spawnSync(node, ['--input-type=module', '-', ...args], {
    input: readFileSync(bundlePath, 'utf8'),
    encoding: 'utf8',
    timeout: 10_000,
    ...unprivilegedSpawnIds(),
  });
}
