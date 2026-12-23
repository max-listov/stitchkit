import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { parseProjectDeclaration } from './identity';

const ScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()).default({}) });

/**
 * What the person who just ran the scaffolder types next, read from the project
 * that was just written — never restated here from memory.
 *
 * - `bun install` when they chose `--no-install`;
 * - the step that creates `.env`: the project's own `env:ensure` when it has one
 *   (it renders `.env` and names what is still a placeholder), otherwise a copy
 *   of `.env.example`, followed by the required variables that example leaves
 *   blank, because nothing starts until they are set;
 * - `bun run dev`.
 */
export async function nextSteps(
  destination: string,
  shown: { directory: string; install: boolean },
): Promise<string[]> {
  const scripts = ScriptsSchema.parse(
    JSON.parse(await readFile(join(destination, 'package.json'), 'utf8')),
  ).scripts;
  const steps = [
    `cd ${/\s/.test(shown.directory) ? JSON.stringify(shown.directory) : shown.directory}`,
  ];
  if (!shown.install) steps.push('bun install');
  if (scripts['env:ensure']) {
    steps.push(
      'bun run env:ensure   # writes .env and names the values still to replace',
    );
  } else {
    const blank = await requiredBlankVariables(destination);
    steps.push(
      blank.length > 0
        ? `cp .env.example .env   # then set ${blank.join(', ')} in .env`
        : 'cp .env.example .env',
    );
  }
  steps.push('bun run dev');
  return steps;
}

/** Required by the declaration and empty in `.env.example`: what the person must fill in. */
async function requiredBlankVariables(destination: string): Promise<string[]> {
  const declaration = parseProjectDeclaration(
    JSON.parse(await readFile(join(destination, 'project.json'), 'utf8')),
  );
  const example = readEnvironmentExample(
    await readFile(join(destination, '.env.example'), 'utf8'),
  );
  return declaration.env.variables
    .filter((variable) => variable.required && !example[variable.name])
    .map((variable) => variable.name);
}

/**
 * Where each declared role will answer, read from the generated project.
 *
 * The roles and the variables that carry their ports come from `project.json`;
 * the values come from the `.env` the project creates from its own example. If
 * either is missing the scaffolder stays quiet rather than guessing — a wrong
 * address is worse than none.
 */
export async function roleAddresses(destination: string): Promise<string[]> {
  try {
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
