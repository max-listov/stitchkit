/**
 * The directories in which a new bundle waits for its place. An installation removes its own; one that was killed leaves
 * it, with a whole app inside, and the next one that succeeds removes that.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { errnoOf } from '../../internal/errno';
import {
  assertDirectoryNotSymlink,
  MACOS_BUNDLE_RECOVERY_MARKER,
  type MacosBundleStagingRoot,
  removeDirIfEmpty,
} from './bundle-staging';
import { macosPathExists } from './runner';

/** The name says whose it is, so another installation that still runs keeps its own. */
const CANDIDATE = /^candidate-(\d+)-/;

export const createCandidateDirectory = (root: string): Promise<string> =>
  mkdtemp(join(root, `candidate-${process.pid}-`));

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as somebody else.
    return errnoOf(error) !== 'ESRCH';
  }
}

async function namesIn(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return [];
    throw error;
  }
}

/** Removes what killed installations left, but not what one of them marked as the only copy of an app. */
export async function removeAbandonedCandidates({
  stagingRoot,
  forget,
}: {
  readonly stagingRoot: MacosBundleStagingRoot;
  /** Has macOS forget an app that was removed. */
  readonly forget: ((app: string) => Promise<unknown>) | undefined;
}): Promise<void> {
  for (const root of new Set([stagingRoot.root, stagingRoot.fallbackRoot])) {
    await assertDirectoryNotSymlink(root);
    for (const name of await namesIn(root)) {
      const pid = Number(CANDIDATE.exec(name)?.[1] ?? Number.NaN);
      if (Number.isNaN(pid) || isRunning(pid)) continue;
      const directory = join(root, name);
      if (await macosPathExists(join(directory, MACOS_BUNDLE_RECOVERY_MARKER))) continue;
      const apps = [directory, join(directory, 'backup')].map(async (each) =>
        (await namesIn(each)).flatMap((app) =>
          app.endsWith('.app') ? [join(each, app)] : [],
        ),
      );
      const known = (await Promise.all(apps)).flat();
      await rm(directory, { recursive: true, force: true });
      for (const app of known) await forget?.(app);
    }
    await removeDirIfEmpty(root);
  }
}
