/**
 * The lockfile of each database that brings dependencies of its own.
 *
 * A clean project installs from the template's `bun.lock`. PostgreSQL adds Prisma and its driver,
 * so that layer carries a whole lockfile: Bun has no way to add to one. It is written from the
 * template's, so what the two share resolves to the same versions (`starter-locks.test.ts`).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSchema } from '../packages/create-stitchkit/src/options';
import { scaffoldProject } from '../packages/create-stitchkit/src/scaffold';

const scaffolder = resolve(import.meta.dir, '../packages/create-stitchkit');
export const TEMPLATE_LOCK = join(scaffolder, 'template/bun.lock');

export const DATABASE_LOCKS = DatabaseSchema.options
  .map((name) => ({ layer: join(scaffolder, 'databases', name) }))
  .map(({ layer }) => ({ layer, lock: join(layer, 'bun.lock') }))
  .filter(({ lock }) => existsSync(lock));

/** The slug of the template itself, so that nothing but the package scope has to be put back. */
const SLUG = 'stitchkit-starter';

export async function writeDatabaseLocks(): Promise<void> {
  for (const { layer, lock } of DATABASE_LOCKS) {
    const parent = await mkdtemp(join(tmpdir(), 'starter-lock-'));
    try {
      const project = join(parent, SLUG);
      await scaffoldProject(join(scaffolder, 'template'), project, { overlays: [layer] });
      await copyFile(TEMPLATE_LOCK, join(project, 'bun.lock'));
      const { status } = spawnSync(
        'bun',
        ['install', '--lockfile-only', '--ignore-scripts'],
        { cwd: project, stdio: 'inherit' },
      );
      if (status !== 0) throw new Error(`bun install exited with ${status}`);
      const written = await readFile(join(project, 'bun.lock'), 'utf8');
      await writeFile(lock, written.replaceAll(`@${SLUG}/`, '@app/'));
      process.stdout.write(`Wrote ${lock}\n`);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) await writeDatabaseLocks();
