#!/usr/bin/env bun

import { basename, resolve } from 'node:path';
import { spawn } from 'bun';
import { addDevKit, readPartsUnderDevKit, removeDevKit } from './devkit';
import { nextSteps, roleAddresses, stepsAfterParts } from './next-steps';
import {
  type AddPartCommand,
  type Database,
  DatabaseSchema,
  DEFAULT_DATABASE,
  type DevKitCommand,
  helpText,
  parseOptions,
} from './options';
import { addParts } from './parts';
import { scaffoldProject, stitchkitRange } from './scaffold';

export async function run(args: string[]): Promise<number> {
  try {
    const options = parseOptions(args);
    if (options === 'help') {
      process.stdout.write(helpText());
      return 0;
    }

    if ('add' in options) {
      await runAddCommand(options);
      return 0;
    }
    if ('project' in options) {
      await runDevKitCommand(options);
      return 0;
    }

    const destination = resolve(options.destination);
    const templateDirectory =
      options.template === 'application'
        ? resolve(import.meta.dir, '../template')
        : resolve(import.meta.dir, `../templates/${options.template}`);
    const database =
      options.template === 'application'
        ? (options.database ?? askForDatabase(options.parts.includes('inquiries')))
        : undefined;
    const overlays = [
      ...(database && database !== 'none' ? [`databases/${database}`] : []),
      ...(options.example ? [`examples/${options.example}`] : []),
    ].map((layer) => resolve(import.meta.dir, '..', layer));
    await scaffoldProject(templateDirectory, destination, {
      overlays,
      ...(options.displayName && { displayName: options.displayName }),
      ...(options.template !== 'application' && {
        identityModule: false,
        // The others are locked to the StitchKit of the source tree; a site has none.
        lockfile: options.template === 'site',
        stitchkitCatalogTarget: await stitchkitRange(),
      }),
    });

    if (options.parts.length > 0) await addParts(destination, options.parts);

    if (options.install) await installDependencies(destination);
    if (options.devkit) await addDevKit(destination);

    const mode =
      options.template !== 'application'
        ? ` from the ${options.template} template`
        : options.example
          ? ` with the ${options.example} example`
          : '';
    process.stdout.write(
      `\nCreated ${options.displayName ?? basename(destination)}${mode}\n`,
    );
    if (database) process.stdout.write(`Database: ${DATABASE_WORDS[database]}\n`);
    process.stdout.write('\n');
    for (const step of await nextSteps(destination, {
      directory: options.destination,
      install: options.install,
    })) {
      process.stdout.write(`  ${step}\n`);
    }
    process.stdout.write('\n');
    // Read back from the project that was just written, never restated here:
    // a port printed from memory is wrong the moment someone edits `.env`,
    // and it was the last copy of two numbers whose home is that file.
    for (const line of await roleAddresses(destination)) {
      process.stdout.write(`${line}\n`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`create-stitchkit: ${message}\n`);
    return 1;
  }
}

async function installDependencies(project: string): Promise<void> {
  const install = spawn(['bun', 'install'], {
    cwd: project,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const exitCode = await install.exited;
  if (exitCode !== 0) throw new Error(`bun install failed with exit code ${exitCode}`);
}

const DATABASE_WORDS: Record<Database, string> = {
  none: 'none',
  sqlite: 'SQLite, one file beside the application',
  postgres: 'PostgreSQL through Prisma',
};

/** Asks a person. A program without a terminal gets the default, and the last lines name it. */
function askForDatabase(needed: boolean): Database {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return DEFAULT_DATABASE;
  const choices = DatabaseSchema.options.filter((name) => !needed || name !== 'none');
  process.stdout.write('\nWhere does the application keep its data?\n');
  choices.forEach((choice, index) => {
    process.stdout.write(`  ${index + 1}  ${DATABASE_WORDS[choice]}\n`);
  });
  const standard = String(choices.indexOf(DEFAULT_DATABASE) + 1);
  for (;;) {
    const answer = prompt('Number or name:', standard)?.trim().toLowerCase();
    if (answer === undefined) throw new Error('No database was chosen.');
    const choice = choices.find(
      (name, index) => answer === name || answer === String(index + 1),
    );
    if (choice) return choice;
  }
}

/** What a part needs before it works, for the person who just added it. */
async function runAddCommand({ add, project }: AddPartCommand): Promise<void> {
  const root = resolve(project);
  const added = await addParts(root, [add]);
  await installDependencies(root);
  await readPartsUnderDevKit(root);
  process.stdout.write(
    `\nAdded: ${added.join(', ')}. ${added.map((part) => `docs/${part.toUpperCase()}.md`).join(' and ')} says how it works.\n\n`,
  );
  for (const step of await stepsAfterParts(root, added)) {
    process.stdout.write(`  ${step}\n`);
  }
}

/** Says which code rules the project has now: they change, and nobody should have to find out. */
async function runDevKitCommand({ devkit, project }: DevKitCommand): Promise<void> {
  const root = resolve(project);
  if (devkit === 'add') {
    await addDevKit(root);
    process.stdout.write(
      '\nStitchDevKit is added. `bun run lint` now applies its strict rules.\n',
    );
    return;
  }
  await removeDevKit(root);
  process.stdout.write(
    '\nStitchDevKit is removed, and its strict rules with it. `bun run lint` applies the recommended rules of Biome.\n',
  );
}

if (import.meta.main) {
  process.exitCode = await run(Bun.argv.slice(2));
}
