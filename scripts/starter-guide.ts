/**
 * The first-feature guide of a generated project, carried out to the letter.
 *
 * A guide that nobody runs drifts from the code it describes. Its fenced blocks name
 * their file, so they can be applied: a block with a path is that file, a `diff` block
 * is a change to it. The project with all of them applied has to pass its own checks,
 * migrate its database and answer.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { applyDiff as changeLines } from '../packages/create-stitchkit/src/overlay';
import { stopProcessGroup } from './lane-processes';

const BLOCK = /^```(\w+) (\S+)\n([\s\S]*?)^```$/gm;

export interface GuideBlock {
  readonly language: string;
  readonly path: string;
  readonly text: string;
}

export function guideBlocks(guide: string): GuideBlock[] {
  return [...guide.matchAll(BLOCK)].map(([, language = '', path = '', text = '']) => ({
    language,
    path,
    text,
  }));
}

/** `source` with every hunk applied where its context stands; a hunk that fits nowhere is refused. */
export function applyDiff(source: string, diff: string, path: string): string {
  let changed: string;
  try {
    changed = changeLines(source, diff);
  } catch (cause) {
    throw new Error(`The guide changes ${path} at a place that is not in it`, { cause });
  }
  if (changed === source) throw new Error(`The guide changes nothing in ${path}`);
  return changed;
}

async function applyGuide(project: string): Promise<number> {
  const blocks = guideBlocks(
    await readFile(join(project, 'docs/ADDING_A_FEATURE.md'), 'utf8'),
  );
  for (const { language, path, text } of blocks) {
    const file = join(project, path);
    if (language === 'diff') {
      await writeFile(file, applyDiff(await readFile(file, 'utf8'), text, path));
    } else {
      await mkdir(dirname(file), { recursive: true });
      // `wx`: a guide that creates a file the project already has is wrong.
      await writeFile(file, text, { flag: 'wx' });
    }
  }
  return blocks.length;
}

const GuestbookSchema = z.object({
  items: z.array(z.object({ name: z.string(), message: z.string() })),
  total: z.number(),
});

/** What the guide promises to its reader, asked of the API role it built. */
async function assertGuideAnswers(apiOrigin: string): Promise<void> {
  const sign = (body: unknown) =>
    fetch(`${apiOrigin}/api/guestbook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  const refused = await sign({ name: '', message: 'x' });
  if (refused.status !== 400)
    throw new Error(`An entry without a name was answered ${refused.status}`);
  const signed = await sign({ name: 'Ada', message: 'The first entry' });
  if (!signed.ok) throw new Error(`Signing the guestbook returned ${signed.status}`);
  const listed = GuestbookSchema.parse(
    await (await fetch(`${apiOrigin}/api/guestbook`)).json(),
  );
  if (listed.total !== 1 || listed.items[0]?.name !== 'Ada')
    throw new Error(`The guestbook lists ${JSON.stringify(listed)}`);
}

const ManifestSchema = z.object({ scripts: z.record(z.string(), z.string()) });

export type LaneRole = Parameters<typeof stopProcessGroup>[0];

/** The guide of a generated project: what it says to write, and the commands it says to run. */
export async function proveStarterGuide(lane: {
  readonly generated: string;
  readonly env: Record<string, string | undefined>;
  readonly apiOrigin: string;
  run(
    command: string[],
    cwd: string,
    options: { env: Record<string, string | undefined> },
  ): Promise<void>;
  waitFor(url: string, name: string, process: Bun.Subprocess): Promise<void>;
  /** Names what an interrupted lane has to stop. */
  track(...running: LaneRole[]): void;
}): Promise<void> {
  const { generated, env, apiOrigin } = lane;
  const applied = await applyGuide(generated);
  const { scripts } = ManifestSchema.parse(
    JSON.parse(await readFile(join(generated, 'package.json'), 'utf8')),
  );
  for (const command of [
    // SQLite applies its migrations when the role starts.
    ...(scripts['db:migrate']
      ? [['bun', 'run', 'db:migrate', '--name', 'guestbook']]
      : []),
    // The width of an import depends on the name of the project.
    ['bun', 'run', 'lint:fix'],
    ['bun', 'run', 'lint'],
    ['bun', 'run', 'surface:snapshot'],
    ['bun', 'run', 'surface:ratchet'],
    ['bun', 'run', 'check'],
    ['bun', 'test', './packages'],
  ])
    await lane.run(command, generated, { env });
  const api = Bun.spawn(['bun', 'packages/backend/src/index.ts'], {
    cwd: generated,
    env,
    detached: true,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  lane.track(api);
  try {
    await lane.waitFor(`${apiOrigin}/health`, 'the API of the guide', api);
    await assertGuideAnswers(apiOrigin);
  } finally {
    await stopProcessGroup(api);
    lane.track();
  }
  console.log(`The guide holds: ${applied} files written and changed`);
}
