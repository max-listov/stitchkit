/**
 * The single-package templates as a user receives them.
 *
 * Each template's own lane installs the template directory, where StitchKit is
 * a `file:` dependency on this checkout. What a user runs is different: the
 * scaffolder rewrites that dependency, writes a fresh project and installs it
 * from the registry. Both templates shipped a manifest that `bun install`
 * refused — `catalog:` outside a workspace — and no lane saw it, because none
 * installed a generated project. This one does, then checks, tests and builds it.
 *
 * It resolves the published StitchKit the starter catalog names, so it runs in
 * the scaffolder's release profile, after that version is on the registry.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { readReleaseTrain } from './release-train';

const root = resolve(import.meta.dir, '..');
const cli = join(root, 'packages/create-stitchkit/src/cli.ts');
/** `needs` is the first StitchKit a template runs on, while that version may still be unpublished. */
const TEMPLATES: readonly {
  name: string;
  needs?: string;
  scripts?: readonly string[];
}[] = [
  { name: 'agent', needs: '0.152.0' },
  { name: 'telegram-bot' },
  // The first version whose `connectLocalService` opens nothing.
  { name: 'local-service', needs: '0.154.0', scripts: ['sdk:pack'] },
  { name: 'site' },
];

/** The range the scaffolder writes into a project, from the starter's catalog. */
async function catalogRange(): Promise<string> {
  const manifest: unknown = JSON.parse(
    await readFile(join(root, 'packages/create-stitchkit/template/package.json'), 'utf8'),
  );
  return z.object({ catalog: z.object({ stitchkit: z.string() }) }).parse(manifest)
    .catalog.stitchkit;
}

/**
 * The starter is being released now. The train keeps naming its last release until the next one, so
 * notes that wait for a release say that this one is over.
 */
async function isStarterRelease(): Promise<boolean> {
  const { releases } = await readReleaseTrain(root);
  if (!releases.some(({ target }) => target === 'create-stitchkit')) return false;
  const changelog = await readFile(
    join(root, 'packages/create-stitchkit/CHANGELOG.md'),
    'utf8',
  );
  const waiting = /^## \[Unreleased\]\n([\s\S]*?)(?=^## \[)/m.exec(changelog)?.[1] ?? '';
  return waiting.trim() === '';
}

async function run(command: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(command, { cwd, stdout: 'inherit', stderr: 'inherit' });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${command.join(' ')} failed with exit code ${code}`);
}

const parent = await mkdtemp(join(tmpdir(), 'stitchkit-generated-'));
try {
  const range = await catalogRange();
  const isRelease = await isStarterRelease();
  for (const { name: template, needs, scripts = [] } of TEMPLATES) {
    if (needs && Bun.semver.order(range.replace(/^[^\d]*/, ''), needs) < 0) {
      const why = `${template} needs StitchKit ${needs}, and the starter catalog names ${range}`;
      // Between trains this is the ordinary order: the framework first, the starter after it.
      if (isRelease) throw new Error(why);
      console.log(
        `[generated-templates-lane] ${why}: not checked until the catalog moves`,
      );
      continue;
    }
    const destination = join(parent, `generated-${template}`);
    const started = performance.now();
    await run(['bun', cli, destination, '--template', template], parent);
    await run(['bun', 'run', 'check'], destination);
    await run(['bun', 'run', 'lint'], destination);
    await run(['bun', 'test'], destination);
    for (const script of ['build', ...scripts])
      await run(['bun', 'run', script], destination);
    console.log(
      `[generated-templates-lane] ${template}: generated, installed, checked, linted, tested, built in ${Math.round(performance.now() - started)} ms`,
    );
  }
} finally {
  await rm(parent, { recursive: true, force: true });
}
