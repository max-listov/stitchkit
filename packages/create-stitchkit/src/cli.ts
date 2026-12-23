#!/usr/bin/env bun

import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { spawn } from 'bun';
import { nextSteps, roleAddresses } from './next-steps';
import { helpText, parseOptions } from './options';
import { scaffoldProject } from './scaffold';

export async function run(args: string[]): Promise<number> {
  try {
    const options = parseOptions(args);
    if (options === 'help') {
      process.stdout.write(helpText());
      return 0;
    }

    const destination = resolve(options.destination);
    const applicationTemplateDirectory = resolve(import.meta.dir, '../template');
    const templateDirectory =
      options.template === 'application'
        ? applicationTemplateDirectory
        : resolve(import.meta.dir, `../templates/${options.template}`);
    const overlayDirectory = options.example
      ? resolve(import.meta.dir, `../examples/${options.example}`)
      : undefined;
    await scaffoldProject(templateDirectory, destination, {
      ...(overlayDirectory && { overlayDirectory }),
      ...(options.displayName && { displayName: options.displayName }),
      ...(options.template !== 'application' && {
        identityModule: false,
        lockfile: false,
        stitchkitCatalogTarget: await readStitchkitCatalogTarget(
          applicationTemplateDirectory,
        ),
      }),
    });

    if (options.install) {
      const install = spawn(['bun', 'install'], {
        cwd: destination,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      });
      const exitCode = await install.exited;
      if (exitCode !== 0)
        throw new Error(`bun install failed with exit code ${exitCode}`);
    }

    const mode =
      options.template !== 'application'
        ? ` from the ${options.template} template`
        : options.example
          ? ` with the ${options.example} example`
          : '';
    process.stdout.write(
      `\nCreated ${options.displayName ?? basename(destination)}${mode}\n\n`,
    );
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

async function readStitchkitCatalogTarget(templateDirectory: string): Promise<string> {
  const manifest: unknown = JSON.parse(
    await readFile(join(templateDirectory, 'package.json'), 'utf8'),
  );
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('catalog' in manifest) ||
    typeof manifest.catalog !== 'object' ||
    manifest.catalog === null ||
    !('stitchkit' in manifest.catalog) ||
    typeof manifest.catalog.stitchkit !== 'string'
  ) {
    throw new Error('Application template is missing catalog.stitchkit');
  }
  return manifest.catalog.stitchkit;
}

if (import.meta.main) {
  process.exitCode = await run(Bun.argv.slice(2));
}
