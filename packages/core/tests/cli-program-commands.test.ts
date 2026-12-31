/**
 * A program that its installer starts puts itself in the list of the machine: by `install.sh`, by an
 * update, and `uninstall` takes both the entry and the file away.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createCli,
  defineRegisterCommand,
  defineUninstallCommand,
  type UninstallCommandOptions,
} from '../src/entrypoints/cli';
import { ProgramRegistrationSchema } from '../src/entrypoints/products';
import { renderCliInstaller } from '../src/tools/cli/installer';
import { type CliBuildManifest, currentCliBuildTarget } from '../src/tools/cli/manifest';
import { applyCliUpdate } from '../src/tools/cli/update';
import { shaped } from './support/narrow';

let home: string;
let assets: ReturnType<typeof Bun.serve>;
let binary: Buffer<ArrayBuffer>;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'program-commands-')));
  mkdirSync(join(home, 'reader'));
  assets = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(new Uint8Array(binary)),
  });
});
afterEach(async () => {
  await assets.stop(true);
  rmSync(home, { recursive: true, force: true });
});

const programs = () => join(home, 'reader', 'programs');
const installed = () => join(home, 'bin', 'studio');

/** A program that writes down how it was started, and what was left of its input. */
const recording = (exitCode = 0) =>
  Buffer.from(
    `#!/bin/sh\n{ printf '%s|' "$@"; printf 'steps=%s|' "$STITCHKIT_STEPS"; cat; } > "${join(home, 'started')}"\necho no >&2\nexit ${exitCode}\n`,
  );
const started = () => readFileSync(join(home, 'started'), 'utf8');

function manifest(): CliBuildManifest {
  return {
    name: 'studio',
    version: '1.2.0',
    commit: 'a'.repeat(40),
    builtAt: '2026-12-26T00:00:00.000Z',
    assets: [
      {
        ...currentCliBuildTarget(),
        url: `http://127.0.0.1:${assets.port}/studio`,
        compression: 'none',
        size: binary.length,
        sha256: createHash('sha256').update(binary).digest('hex'),
      },
    ],
  };
}

/** The script as people run it: the shell reads it from its input. */
async function install(afterInstall?: readonly string[]) {
  const script = renderCliInstaller({
    manifest: manifest(),
    ...(afterInstall && { afterInstall }),
  });
  const run = Bun.spawn({
    cmd: ['sh'],
    env: {
      ...process.env,
      INSTALL_DIR: join(home, 'bin'),
      STITCHKIT_STEPS: join(home, 'steps'),
    },
    // Longer than a shell reads ahead, so a program that reads the input takes the end of it.
    stdin: Buffer.from(
      `${script}${'# more\n'.repeat(20_000)}echo "the script went on"\n`,
    ),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  return { out, err, code };
}

describe('the installer starts what it installed', () => {
  test('with the words it was given, a closed input and no steps', async () => {
    binary = recording();
    const { out, err, code } = await install(['register-program', "it's"]);
    expect(code).toBe(0);
    expect(started()).toBe("register-program|it's|steps=|");
    expect(out).toContain('the script went on');
    expect(err).not.toContain('did not succeed');
  });

  test('a refusal leaves the program installed and says so', async () => {
    binary = recording(2);
    const { err, code } = await install(['register-program']);
    expect(code).toBe(0);
    expect(existsSync(installed())).toBe(true);
    expect(err).toContain(
      'note: studio is installed, but register-program did not succeed',
    );
  });

  test('without words nothing is started', async () => {
    binary = recording();
    expect((await install()).code).toBe(0);
    expect(existsSync(join(home, 'started'))).toBe(false);
  });
});

describe('an update starts the new program', () => {
  const update = () => {
    mkdirSync(join(home, 'bin'));
    writeFileSync(installed(), 'old', { mode: 0o755 });
    const [asset] = manifest().assets;
    if (asset === undefined) throw new Error('the manifest has one asset');
    return applyCliUpdate({
      asset,
      targetPath: installed(),
      allowPrivateHosts: true,
      afterInstall: ['register-program'],
    });
  };

  test('once it is in its place', async () => {
    binary = recording();
    const applied = await update();
    expect(started()).toBe('register-program|steps=|');
    expect(applied).not.toHaveProperty('afterInstallProblem');
  });

  test('and stands when the program refuses', async () => {
    binary = recording(2);
    const applied = await update();
    expect(readFileSync(installed())).toEqual(binary);
    expect(applied.afterInstallProblem).toContain('ended with code 2: no');
  });
});

describe('the commands of an installed program', () => {
  async function run(
    name: string,
    program: string | null,
    more: Partial<UninstallCommandOptions> = {},
  ) {
    const out: string[] = [];
    let code = 0;
    const one = { directory: programs(), id: 'studio', name: 'Studio', program };
    await createCli({
      name: 'studio',
      version: '1.0.0',
      commands: [
        defineRegisterCommand({
          ...one,
          socket: '/run/studio.sock',
          icon: '/opt/studio.png',
          ...words,
        }),
        defineUninstallCommand({
          ...one,
          ...more,
          keeps: ['/home/example-user/.config/studio'],
        }),
      ],
      argv: [name, '--json'],
      stdout: (text) => out.push(text),
      stderr: (text) => out.push(text),
      exit: (given) => {
        code = given;
      },
    });
    return { text: out.join(''), code };
  }

  const words = {
    app: 'com.example.studio',
    brand: 'telegram',
    project: 'studio',
    tells: ['machines'],
    service: '/run/studio/service.json',
    capabilities: ['pictures'],
  };

  test('register puts the entry, uninstall takes it and the file away', async () => {
    mkdirSync(join(home, 'bin'));
    writeFileSync(installed(), 'program');
    chmodSync(installed(), 0o755);
    expect(JSON.parse((await run('register-program', installed())).text)).toEqual({
      status: 'registered',
    });
    const entry: unknown = JSON.parse(
      readFileSync(join(programs(), 'studio.json'), 'utf8'),
    );
    expect(shaped(entry, ProgramRegistrationSchema)).toEqual({
      name: 'Studio',
      command: [installed()],
      socket: '/run/studio.sock',
      icon: '/opt/studio.png',
      ...words,
      contract: 1,
    });
    expect(JSON.parse((await run('uninstall', installed())).text)).toEqual({
      removed: [installed()],
      kept: ['/home/example-user/.config/studio'],
    });
    expect(existsSync(programs())).toBe(false);
    expect(existsSync(installed())).toBe(false);
  });

  test('uninstall takes its other names and what the updates left, and nothing of others', async () => {
    const bin = join(home, 'bin');
    const state = join(home, 'state');
    mkdirSync(bin);
    mkdirSync(state);
    const write = (path: string) => {
      writeFileSync(path, 'x');
      return path;
    };
    write(installed());
    const other = write(join(bin, 'other'));
    symlinkSync('studio', join(bin, 'st'));
    symlinkSync(installed(), join(state, 'far'));
    symlinkSync(other, join(bin, 'taken'));
    symlinkSync(join(bin, 'nowhere'), join(bin, 'dangling'));
    write(join(bin, 'file'));
    const update = {
      backupPath: write(`${installed()}.previous`),
      partialPath: write(join(state, 'part')),
      statePath: join(state, 'never-written.json'),
    };
    write(`${update.partialPath}.json`);
    const { text } = await run('uninstall', installed(), {
      links: ['st', 'taken', 'dangling', 'file', 'absent', join(state, 'far')],
      update,
    });
    expect(
      shaped(JSON.parse(text), z.object({ removed: z.array(z.string()) })).removed,
    ).toEqual([
      join(bin, 'st'),
      join(state, 'far'),
      update.backupPath,
      update.partialPath,
      `${update.partialPath}.json`,
      installed(),
    ]);
    expect(readdirSync(bin).sort()).toEqual(['dangling', 'file', 'other', 'taken']);
    expect(readdirSync(state)).toEqual([]);
  });

  test('a list that cannot be written fails the registration and not the removal', async () => {
    mkdirSync(join(home, 'bin'));
    writeFileSync(installed(), 'x');
    writeFileSync(programs(), 'not a folder');
    const registration = await run('register-program', installed());
    expect(registration.code).toBe(1);
    expect(registration.text).toContain('ENOTDIR');
    const removal = await run('uninstall', installed());
    expect(removal.code).toBe(0);
    expect(removal.text).toContain('ENOTDIR');
    expect(existsSync(installed())).toBe(false);
  });

  test('a removal that stopped halfway leaves the program to be started again', async () => {
    mkdirSync(join(home, 'bin'));
    writeFileSync(installed(), 'x');
    const backupPath = join(home, 'folder');
    mkdirSync(backupPath);
    expect(
      (await run('uninstall', installed(), { update: { backupPath } })).code,
    ).not.toBe(0);
    expect(existsSync(installed())).toBe(true);
    expect(existsSync(backupPath)).toBe(true);
  });

  test('a program that runs from source registers nothing and removes nothing', async () => {
    expect(JSON.parse((await run('register-program', null)).text)).toEqual({
      status: 'not-installed',
    });
    expect(existsSync(programs())).toBe(false);
    for (const program of [null, process.execPath]) {
      const { text, code } = await run('uninstall', program);
      expect(code).not.toBe(0);
      expect(text).toContain('runs from its source');
    }
    expect(existsSync(process.execPath)).toBe(true);
  });
});
