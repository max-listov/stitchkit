import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/cli';

/*
 * What a person sees from `bun create stitchkit`: a refusal is one readable
 * line that names what is accepted, and the steps printed after generation are
 * the ones this template and these flags actually need.
 */

const created: string[] = [];
afterEach(async () => {
  await Promise.all(
    created.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function parentDirectory(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'stitchkit-cli-messages-'));
  created.push(parent);
  return parent;
}

async function invoke(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  const err = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  try {
    const code = await run(args);
    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

/** The indented command lines between "Created …" and the role addresses. */
function steps(stdout: string): string[] {
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('  '))
    .map((line) => line.trim());
}

test('a directory name that cannot be a slug is one readable line, and nothing is created', async () => {
  const parent = await parentDirectory();
  const result = await invoke([join(parent, 'My App'), '--no-install']);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe(
    'create-stitchkit: Invalid project directory name "My App": it becomes the project slug. ' +
      'Use lowercase letters, numbers and single hyphens (for example: talk-control)\n',
  );
  expect(await readdir(parent)).toEqual([]);
});

test('an unknown template or example lists the accepted values', async () => {
  const parent = await parentDirectory();
  const template = await invoke([join(parent, 'demo'), '--template', 'bot']);
  expect(template.code).toBe(1);
  expect(template.stderr).toBe(
    'create-stitchkit: Unknown template: bot (choose one of: application, agent, telegram-bot, local-service, site)\n',
  );
  const example = await invoke([join(parent, 'demo'), '--example', 'notes']);
  expect(example.stderr).toBe(
    'create-stitchkit: Unknown example: notes (choose one of: showcase, repository)\n',
  );
  const missing = await invoke([join(parent, 'demo'), '--template']);
  expect(missing.stderr).toBe(
    'create-stitchkit: --template requires a value (one of: application, agent, telegram-bot, local-service, site)\n',
  );
});

const expectedSteps = {
  // Nothing to fill in: `dev` writes `.env` itself.
  application: [],
  agent: ['cp .env.example .env   # then set OPENROUTER_API_KEY in .env'],
  'telegram-bot': ['cp .env.example .env   # then set BOT_TOKEN in .env'],
  'local-service': ['cp .env.example .env'],
  // It has no settings.
  site: [],
};

for (const [template, envSteps] of Object.entries(expectedSteps)) {
  test(`next steps for the ${template} template create .env and, with --no-install, install`, async () => {
    const parent = await parentDirectory();
    const destination = join(parent, `my-${template}`);
    const result = await invoke([destination, '--template', template, '--no-install']);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(steps(result.stdout)).toEqual([
      `cd ${destination}`,
      'bun install',
      ...envSteps,
      template === 'application'
        ? 'bun run dev          # starts the application and prints its address'
        : 'bun run dev',
    ]);
    // Its ports are chosen when `.env` is written, so an address here would be a guess.
    if (template === 'application') {
      expect(result.stdout).not.toContain('http://');
      // Nobody was asked, so the choice that was made is said.
      expect(result.stdout).toContain(
        'Database: SQLite, one file beside the application',
      );
    }
  });
}

test('a project with PostgreSQL says what to do before the first start', async () => {
  const destination = join(await parentDirectory(), 'with-server');
  const result = await invoke([destination, '--database', 'postgres', '--no-install']);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('Database: PostgreSQL through Prisma');
  expect(steps(result.stdout)).toEqual([
    `cd ${destination}`,
    'bun install',
    'bun run env:ensure   # writes .env: put a user of your PostgreSQL in DATABASE_URL',
    'bun run db:setup     # prepares the database',
    'bun run dev          # starts the application and prints its address',
  ]);
});
