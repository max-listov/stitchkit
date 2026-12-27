import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { parseProjectDeclaration } from './identity';
import type { Part } from './options';

const ScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()).default({}) });

async function readScripts(destination: string): Promise<Record<string, string>> {
  return ScriptsSchema.parse(
    JSON.parse(await readFile(join(destination, 'package.json'), 'utf8')),
  ).scripts;
}

/**
 * What the person who just ran the scaffolder types next, read from the project
 * that was just written — never restated here from memory.
 *
 * - `bun install` when they chose `--no-install`;
 * - the step that creates `.env`: the project's own `env:ensure` when it has one
 *   and a value of `.env` waits for the person; one with nothing to fill in writes
 *   `.env` itself when it starts. Otherwise a copy
 *   of `.env.example` when it sets anything, followed by the required variables that example leaves
 *   blank, because nothing starts until they are set;
 * - the step that prepares a database server, in a project that has one;
 * - `bun run dev`, which prints the address in a project that picks its own ports.
 */
export async function nextSteps(
  destination: string,
  shown: { directory: string; install: boolean },
): Promise<string[]> {
  const scripts = await readScripts(destination);
  const steps = [
    `cd ${/\s/.test(shown.directory) ? JSON.stringify(shown.directory) : shown.directory}`,
  ];
  if (!shown.install) steps.push('bun install');
  if (scripts['db:setup']) {
    steps.push(
      'bun run env:ensure   # writes .env: put a user of your PostgreSQL in DATABASE_URL',
      'bun run db:setup     # prepares the database',
    );
  } else if (!scripts['env:ensure']) {
    const { blank, given } = await exampleVariables(destination);
    if (blank.length > 0)
      steps.push(`cp .env.example .env   # then set ${blank.join(', ')} in .env`);
    else if (given) steps.push('cp .env.example .env');
  }
  steps.push(
    scripts['env:ports']
      ? 'bun run dev          # starts the application and prints its address'
      : 'bun run dev',
  );
  return steps;
}

/** What makes the parts work in a project that has them now. */
export async function stepsAfterParts(
  destination: string,
  parts: readonly Part[],
): Promise<string[]> {
  const scripts = await readScripts(destination);
  return [
    ...(scripts['db:deploy'] && parts.includes('inquiries')
      ? ['bun run db:setup          # makes the table']
      : []),
    ...(parts.includes('owner')
      ? ['bun run owner:password    # makes the password of the owner']
      : []),
    ...(scripts['surface:snapshot']
      ? [
          'bun run surface:snapshot && bun run surface:ratchet   # writes down the new operations',
        ]
      : []),
    'bun run dev',
  ];
}

/** Whether `.env.example` has a value to copy, and the required ones a person must fill in. */
async function exampleVariables(
  destination: string,
): Promise<{ given: boolean; blank: string[] }> {
  const declaration = parseProjectDeclaration(
    JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
  );
  const example = readEnvironmentExample(
    await readFile(join(destination, '.env.example'), 'utf8').catch(() => ''),
  );
  const blank = declaration.env.variables
    .filter((variable) => variable.required && !example[variable.name])
    .map((variable) => variable.name);
  return { given: Object.keys(example).length > 0, blank };
}

/**
 * Where each declared role will answer, read from the generated project.
 *
 * The roles and the variables that carry their ports come from `project.json`;
 * the values come from the `.env` the project creates from its own example. If
 * either is missing the scaffolder stays quiet rather than guessing — a wrong
 * address is worse than none. So it does for a project that takes free ports when
 * its `.env` is written: `bun run dev` prints those.
 */
export async function roleAddresses(destination: string): Promise<string[]> {
  try {
    if ((await readScripts(destination))['env:ports']) return [];
    const declaration = parseProjectDeclaration(
      JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
    );
    const environment = readEnvironmentExample(
      await readFile(join(destination, '.env.example'), 'utf8'),
    );
    const host = environment.BIND_HOST ?? '127.0.0.1';
    return declaration.roles.flatMap((role) => {
      const port = role.listener && environment[role.listener.portVariable];
      if (!role.listener || !port) return [];
      return [`${role.name}: http://${host}:${port}${role.listener.readinessPath}`];
    });
  } catch {
    return [];
  }
}

/** The `KEY=value` lines of an example environment. No dependency for five lines. */
function readEnvironmentExample(source: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of source.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match?.[1]) values[match[1]] = match[2] ?? '';
  }
  return values;
}
