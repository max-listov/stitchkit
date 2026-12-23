import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  copyFile,
  cp,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readEnvFile } from 'stitchkit/env/file';
import { applicationEnv } from '../packages/config/src/variables';
import { ensureLocalEnvironment } from './local-env';

const root = resolve(import.meta.dir, '..');

/** `.env.example` in a project; `_env.example` in the source tree it is generated from. */
const exampleName = existsSync(join(root, '.env.example'))
  ? '.env.example'
  : '_env.example';

describe('the environment file is read by one grammar', () => {
  test('the example, and the .env rendered from it, read without a refusal', async () => {
    const example = readEnvFile(join(root, exampleName), { required: true }).values;
    expect(Object.keys(example)).toContain('DATABASE_URL');

    const project = await mkdtemp(join(tmpdir(), 'app-env-example-'));
    try {
      await copyFile(join(root, exampleName), join(project, '.env.example'));
      ensureLocalEnvironment(project);
      const rendered = readEnvFile(join(project, '.env'), { required: true }).values;
      expect(Object.keys(rendered)).toEqual(Object.keys(example));
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });

  test('every variable the example sets for the application is one it declares', () => {
    const example = readEnvFile(join(root, exampleName), { required: true }).values;
    // Tooling variables are the checks' own, declared in `scripts/tooling-env.ts`.
    const tooling = new Set([
      'ACCEPTANCE_DATABASE_URL',
      'SMOKE_API_ORIGIN',
      'SMOKE_WEB_ORIGIN',
    ]);
    const undeclared = Object.keys(example).filter(
      (name) => !tooling.has(name) && !Object.hasOwn(applicationEnv.shape, name),
    );
    expect(undeclared).toEqual([]);
  });
});

/**
 * A `$` in `.env` reaches the API role as written.
 *
 * Run as a real process in a copy of this project's layout — `bunfig.toml`, a
 * `.env` from the example beside it and `packages/config` as it is — because the failure is
 * Bun's: without `env = false` it loads `.env` into the process first, expands
 * `$db` to nothing, and the process's value wins over the file's.
 */
describe('a value with $ reaches the application unchanged', () => {
  const written = {
    DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/app$db',
    BOARD_STORE_PATH: '.data/$HOME/$USER.sqlite',
  };

  async function readByTheApiRole(withBunfig: boolean): Promise<Record<string, unknown>> {
    const project = await mkdtemp(join(tmpdir(), 'app-env-dollar-'));
    try {
      await cp(join(root, 'packages/config/src'), join(project, 'packages/config/src'), {
        recursive: true,
      });
      await symlink(join(root, 'node_modules'), join(project, 'node_modules'), 'dir');
      if (withBunfig)
        await copyFile(join(root, 'bunfig.toml'), join(project, 'bunfig.toml'));
      // The example supplies what the application requires; the two lines under
      // test replace its own.
      const example = (await readFile(join(root, exampleName), 'utf8'))
        .split('\n')
        .filter(
          (line) => !Object.keys(written).some((name) => line.startsWith(`${name}=`)),
        );
      await writeFile(
        join(project, '.env'),
        [
          ...example,
          ...Object.entries(written).map(([name, value]) => `${name}=${value}`),
          '',
        ].join('\n'),
      );
      await writeFile(
        join(project, 'probe.ts'),
        "import { env } from './packages/config/src/server.ts';\n" +
          'console.log(JSON.stringify({ DATABASE_URL: env.DATABASE_URL, BOARD_STORE_PATH: env.BOARD_STORE_PATH }));\n',
      );
      const child = Bun.spawn(['bun', 'probe.ts'], {
        cwd: project,
        // Nothing of this run's environment: the file is the only source.
        env: { PATH: Bun.env.PATH ?? '', HOME: project, USER: 'someone' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe('');
      expect(code).toBe(0);
      return JSON.parse(stdout);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }

  test('with this project’s bunfig.toml the file’s literal value arrives', async () => {
    expect(await readByTheApiRole(true)).toEqual(written);
  }, 30_000);

  test('without it Bun expands $ first — the failure the setting prevents', async () => {
    const read = await readByTheApiRole(false);
    expect(read.DATABASE_URL).toBe('postgresql://user:password@127.0.0.1:5432/app');
  }, 30_000);
});
