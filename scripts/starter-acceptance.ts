import { Database } from 'bun:sqlite';
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database as StarterDatabase } from '../packages/create-stitchkit/src/options';
import { createStarterLaneDatabase } from './starter-database';
import { browserProjects, type StarterLaneBrowser } from './starter-lane-options';

const ASSERT_CURRENT =
  "import { assertArtifactMatchesSource } from './scripts/build-stamp.ts'; assertArtifactMatchesSource();";

/**
 * Run the generated project's own `acceptance:local` on the artifact just built, and prove it
 * leaves nothing behind: the file the environment names is untouched, the run's temporary
 * directory is gone, and the artifact is still this source's. An edit must still be refused, or
 * the last check would prove nothing.
 */
export async function runStarterAcceptance(input: {
  readonly generated: string;
  readonly workspace: string;
  readonly mode: 'target' | 'head';
  readonly browser: StarterLaneBrowser;
  readonly env: Record<string, string | undefined>;
  readonly database: StarterDatabase;
}): Promise<void> {
  const { generated, workspace, mode, browser } = input;
  const scratch = join(workspace, 'acceptance-tmp');
  await mkdir(scratch, { recursive: true });
  const sentinel = join(workspace, 'sentinel.sqlite');
  const store = new Database(sentinel, { create: true });
  store.run('CREATE TABLE kept (n INTEGER)');
  store.close();
  const before = await readFile(sentinel);

  const exec = async (command: string[], env: Record<string, string | undefined>) =>
    Bun.spawn(command, {
      cwd: generated,
      env,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    }).exited;
  const server =
    input.database === 'postgres' ? await createStarterLaneDatabase(mode) : undefined;
  try {
    const exitCode = await exec(
      ['bun', 'run', 'acceptance:local', ...browserProjects(browser)],
      {
        ...input.env,
        ...(server && { ACCEPTANCE_DATABASE_URL: server.url }),
        // What a role would write to if the run did not give it a file of its own.
        ...(input.database === 'sqlite' && { DATABASE_PATH: sentinel }),
        TMPDIR: scratch,
      },
    );
    if (exitCode !== 0)
      throw new Error(`acceptance:local failed with exit code ${exitCode}`);
  } finally {
    await server?.dispose();
  }

  if (!before.equals(await readFile(sentinel))) {
    throw new Error('acceptance:local wrote to the store the environment names');
  }
  const left = (await readdir(scratch)).filter((name) =>
    name.startsWith('acceptance-state-'),
  );
  if (left.length > 0) {
    throw new Error(`acceptance:local left its state behind: ${left.join(', ')}`);
  }
  if ((await exec(['bun', '-e', ASSERT_CURRENT], input.env)) !== 0) {
    throw new Error('acceptance:local made the artifact it checked stale');
  }
  const source = join(generated, 'packages/backend/src/index.ts');
  const original = await readFile(source);
  await appendFile(source, '\n// edited after the build\n');
  try {
    if ((await exec(['bun', '-e', ASSERT_CURRENT], input.env)) === 0) {
      throw new Error('the build stamp accepted a source edited after the build');
    }
  } finally {
    await writeFile(source, original);
  }
}
