import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCli } from '../src/entrypoints/cli';
import { runNativeCommand } from '../src/process/command';
import {
  profileGlobals,
  profileStore,
  profileTool,
} from './fixtures/cli-profile-executable';
import { reapAfterEachTest, trackGroupLeader } from './support/process-reaper';

reapAfterEachTest();

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function soleProfile(announce?: (line: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'stitchkit-quiet-profile-'));
  directories.push(directory);
  const store = profileStore(directory, announce);
  const file = store.write('prod', {
    url: 'https://prod.example.test',
    token: 'fixture-key',
  });
  return { store, file, notice: `[prod] using the only configured profile (${file})` };
}

async function runExecutable(directory: string, argv: string[]) {
  const result = await runNativeCommand({
    executable: process.execPath,
    args: [
      '--no-env-file',
      join(import.meta.dir, 'fixtures/cli-profile-executable.ts'),
      ...argv,
    ],
    env: { STITCHKIT_TEST_CLI_PROFILE_DIR: directory },
    capture: true,
    timeoutMs: 4000,
    maxOutputBytes: 8192,
    onLeaderStarted: trackGroupLeader,
  });
  const decoder = new TextDecoder();
  return {
    code: result.exitCode,
    out: decoder.decode(result.stdout),
    err: decoder.decode(result.stderr),
  };
}

async function runEmbedded(argv: string[], store: ReturnType<typeof profileStore>) {
  let out = '';
  let err = '';
  let code = -1;
  let catalogBuilds = 0;
  await createCli({
    access: { open: 'local-operator' },
    name: 'profile-fixture',
    version: '1.0.0',
    argv,
    defaultCommand: 'endpoint',
    globalOptions: profileGlobals,
    resolveAuth: async ({ profile }) => {
      await Promise.resolve();
      return store.resolve(profile).name;
    },
    runtimeTools: (profile) => {
      catalogBuilds++;
      if (profile === undefined) throw new Error('Expected a resolved profile');
      return [profileTool(profile)];
    },
    exit: (value) => {
      code = value;
    },
    stdout: (line) => {
      out += line;
    },
    stderr: (line) => {
      err += line;
    },
  });
  return { out, err, code, catalogBuilds };
}

test('--quiet suppresses sole-profile stderr before the managed CLI starts', async () => {
  const { store, notice } = soleProfile();
  const cases = [
    { flags: [], expected: `${notice}\n` },
    { flags: ['--quiet'], expected: '' },
    { flags: ['--quiet=YES'], expected: '' },
    { flags: ['--quiet', 'true'], expected: '' },
    { flags: ['--quiet=false'], expected: `${notice}\n` },
    { flags: ['--quiet', 'false'], expected: `${notice}\n` },
    { flags: ['--', '--quiet'], expected: `${notice}\n`, text: '--quiet' },
  ];
  for (const { flags, expected, text } of cases) {
    const result = await runExecutable(store.directory, ['endpoint', '--json', ...flags]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      profile: 'prod',
      input: text === undefined ? {} : { text },
    });
    expect(result.err).toBe(expected);
  }
}, 15_000);

test('a leading --quiet runs the same discovered command with the same profile', async () => {
  const { store, notice } = soleProfile();
  const endpoint = (argv: string[]) => runExecutable(store.directory, argv);
  const trailing = await endpoint(['endpoint', '--quiet', '--json']);
  expect(trailing).toEqual({ code: 0, out: '{"profile":"prod","input":{}}\n', err: '' });
  expect(await endpoint(['--quiet', 'endpoint', '--json'])).toEqual(trailing);
  expect(await endpoint(['--quiet', 'false', 'endpoint', '--json'])).toEqual({
    ...trailing,
    err: `${notice}\n`,
  });
  expect(await endpoint(['--quiet=true', 'endpoint', 'false', '--json'])).toEqual({
    ...trailing,
    out: '{"profile":"prod","input":{"text":"false"}}\n',
  });
  const brokenExec = await endpoint(['--quiet', 'endpoint', 'false', '--json']);
  expect(brokenExec.code).not.toBe(0);
  expect(brokenExec.out).toBe('');
  expect(brokenExec.err).toContain('--quiet=false');
}, 15_000);

test('profile notices follow each concurrent invocation including dynamic help', async () => {
  const { store, notice } = soleProfile();
  const [quiet, loud] = await Promise.all([
    runEmbedded(['--quiet', '--help'], store),
    runEmbedded(['endpoint', '--quiet', 'false', '--label', 'fixture', '--json'], store),
  ]);
  expect(quiet.code).toBe(0);
  expect(quiet.catalogBuilds).toBe(1);
  expect(quiet.out).toContain('Report the selected profile');
  expect(quiet.err).toBe('');
  expect(loud).toEqual({
    code: 0,
    catalogBuilds: 1,
    out: '{"profile":"prod","input":{}}\n',
    err: `${notice}\n`,
  });
});

test('profile notices refuse a broken quiet boolean boundary and honour explicit inline spelling', async () => {
  const { store, notice } = soleProfile();
  const quiet = {
    code: 0,
    catalogBuilds: 1,
    out: '{"profile":"prod","input":{"text":"false"}}\n',
    err: '',
  };
  for (const brokenArgv of [
    ['--quiet', 'endpoint', 'false', '--json'],
    ['endpoint', '--quiet', '--label', 'fixture', 'false', '--json'],
  ]) {
    const refused = await runEmbedded(brokenArgv, store);
    expect(refused).toMatchObject({ code: 2, catalogBuilds: 0, out: '' });
    expect(refused.err).toContain('--quiet=false');
  }
  expect(
    await runEmbedded(['--quiet=true', 'endpoint', 'false', '--json'], store),
  ).toEqual(quiet);
  expect(
    await runEmbedded(
      ['endpoint', '--quiet=true', '--label', 'fixture', 'false', '--json'],
      store,
    ),
  ).toEqual(quiet);
  expect(await runEmbedded(['--quiet', 'false', 'endpoint', '--json'], store)).toEqual({
    code: 0,
    catalogBuilds: 1,
    out: '{"profile":"prod","input":{}}\n',
    err: `${notice}\n`,
  });
});

test('--quiet leaves custom profile announcements with their caller', async () => {
  const lines: string[] = [];
  const { store, notice } = soleProfile((line) => lines.push(line));
  const result = await runEmbedded(['endpoint', '--quiet', '--json'], store);
  expect(result.code).toBe(0);
  expect(result.err).toBe('');
  expect(lines).toEqual([notice]);
});

test('--quiet preserves profile refusals and their diagnostics', async () => {
  const { store, file } = soleProfile();
  const missing = await runEmbedded(
    ['endpoint', '--quiet', '--json', '--profile', 'absent'],
    store,
  );
  expect(missing.code).toBe(4);
  expect(missing.out).toBe('');
  expect(missing.catalogBuilds).toBe(0);
  expect(JSON.parse(missing.err)).toMatchObject({
    error: 'NOT_FOUND',
    details: {
      message: `profile "absent" is not configured; expected ${store.pathFor('absent')}`,
    },
  });

  chmodSync(file, 0o644);
  const unsafe = await runEmbedded(['endpoint', '--quiet', '--json'], store);
  expect(unsafe.code).toBe(3);
  expect(unsafe.out).toBe('');
  expect(unsafe.catalogBuilds).toBe(0);
  expect(JSON.parse(unsafe.err)).toMatchObject({
    error: 'FORBIDDEN',
    details: {
      message: `profile "prod" is readable by other users — run: chmod 600 ${file}`,
    },
  });
});

test('invalid framework flags before createCli exit cleanly with code 2, no profile notice and no stack trace', async () => {
  const { store, notice } = soleProfile();
  const cases: readonly (readonly [string[], string])[] = [
    [['--top', '5', 'endpoint'], '--top'],
    [['--json', '--json', 'endpoint'], '--json'],
    [['--wait-timeout', '0', 'endpoint'], '--wait-timeout'],
    [['--quiet=maybe', 'endpoint'], '--quiet'],
  ];
  for (const [argv, expectedFlag] of cases) {
    const result = await runExecutable(store.directory, argv);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect(result.err).toContain(expectedFlag);
    expect(result.err).not.toContain(notice);
    expect(result.err).not.toContain('using the only configured profile');
    expect(result.err).not.toContain('CliArgumentError:');
    expect(result.err).not.toContain('at ');
  }
}, 15_000);

test('--quiet suppresses default-profile stderr across embedded and executable invocations, and broken default emits clean JSON', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stitchkit-quiet-default-'));
  directories.push(directory);
  const store = profileStore(directory);
  const firstFile = store.write('first', {
    url: 'https://first.example.test',
    token: 'key-1',
  });
  store.write('second', { url: 'https://second.example.test', token: 'key-2' });
  store.setDefault('first');
  const defaultNotice = `[first] using the default profile (${firstFile})`;

  const loudEmbedded = await runEmbedded(['endpoint', '--json'], store);
  expect(loudEmbedded).toMatchObject({
    code: 0,
    out: '{"profile":"first","input":{}}\n',
    err: `${defaultNotice}\n`,
  });

  const quietEmbedded = await runEmbedded(['endpoint', '--quiet', '--json'], store);
  expect(quietEmbedded).toMatchObject({
    code: 0,
    out: '{"profile":"first","input":{}}\n',
    err: '',
  });

  const loudExec = await runExecutable(directory, ['endpoint', '--json']);
  expect(loudExec).toEqual({
    code: 0,
    out: '{"profile":"first","input":{}}\n',
    err: `${defaultNotice}\n`,
  });

  const quietExec = await runExecutable(directory, ['endpoint', '--quiet', '--json']);
  expect(quietExec).toEqual({
    code: 0,
    out: '{"profile":"first","input":{}}\n',
    err: '',
  });

  // Corrupt default profile without --quiet must not print a profile notice before the JSON error.
  chmodSync(firstFile, 0o644);
  const broken = await runEmbedded(['endpoint', '--json'], store);
  expect(broken.code).toBe(3);
  expect(broken.out).toBe('');
  expect(broken.err).not.toContain('using the default profile');
  expect(JSON.parse(broken.err)).toMatchObject({
    error: 'FORBIDDEN',
    details: {
      message: `default profile "first" is readable by other users — run: chmod 600 ${firstFile}`,
    },
  });

  // Corrupt sole profile without .default and without --quiet must also emit clean JSON without notice.
  const sole = soleProfile();
  chmodSync(sole.file, 0o644);
  const brokenSole = await runEmbedded(['endpoint', '--json'], sole.store);
  expect(brokenSole.code).toBe(3);
  expect(brokenSole.out).toBe('');
  expect(brokenSole.err).not.toContain('using the only configured profile');
  expect(JSON.parse(brokenSole.err)).toMatchObject({
    error: 'FORBIDDEN',
    details: {
      message: `profile "prod" is readable by other users — run: chmod 600 ${sole.file}`,
    },
  });
}, 15_000);
