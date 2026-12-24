/** `notarizeMacosApp` against a Mac whose commands are recorded and answered here. */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LSREGISTER_PATH,
  type MacosCommandOptions,
  type MacosCommandResult,
  type NotarizeMacosAppOptions,
  notarizeMacosApp,
} from '../src/entrypoints/service-host/macos';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ID = 'd0d37a38-dc80-4603-bca9-80705a49cbbd';
const KEY = {
  keyPath: '/keys/AuthKey_SECRET.p8',
  keyId: 'KEYID12345',
  issuer: '69a6de70-issuer',
};
const answer = (status: string): MacosCommandResult => ({
  exitCode: 0,
  stdout: JSON.stringify({ id: ID, status, message: 'Processing complete' }),
  stderr: '',
});

function setup(
  name = 'Home.app',
  answers: Record<string, Partial<MacosCommandResult>> = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'sk-notary-'));
  roots.push(root);
  const path = join(root, name);
  if (name.endsWith('.app')) mkdirSync(path);
  else writeFileSync(path, 'program');
  const calls: { command: string[]; options?: MacosCommandOptions }[] = [];
  const archives: string[] = [];
  const runner = {
    async runCommand(
      executable: string,
      args: readonly string[],
      options?: MacosCommandOptions,
    ) {
      calls.push({ command: [executable, ...args], options });
      const step = args[0] === 'stapler' ? (args[1] ?? '') : (args[0] ?? '');
      if (executable === '/usr/bin/ditto') {
        archives.push(args.at(-1) ?? '');
        writeFileSync(args.at(-1) ?? '', 'zip');
      }
      // The archive has to be there while Apple is being asked.
      if (step === 'notarytool') expect(existsSync(args[2] ?? '')).toBe(true);
      const usual = step === 'notarytool' ? answer('Accepted') : answer('');
      return { ...usual, ...answers[step] };
    },
  };
  const notarize = (options: Partial<NotarizeMacosAppOptions> = {}) =>
    notarizeMacosApp({
      path,
      credentials: { keychainProfile: 'release' },
      runner,
      ...options,
    });
  const ran = () => calls.map(({ command }) => command.slice(0, 3).join(' '));
  const sent = () => calls.find(({ command }) => command[1] === 'notarytool');
  return { path, calls, archives, notarize, ran, sent };
}

describe('notarizeMacosApp', () => {
  test('sends an app, attaches the answer, checks it and forgets the build', async () => {
    const { path, notarize, ran, archives, calls } = setup();
    expect(await notarize()).toEqual({ submissionId: ID, stapled: true });
    expect(ran()).toEqual([
      '/usr/bin/ditto -c -k',
      '/usr/bin/xcrun notarytool submit',
      '/usr/bin/xcrun stapler staple',
      '/usr/bin/xcrun stapler validate',
      `${LSREGISTER_PATH} -u ${path}`,
    ]);
    expect(calls[0]?.command).toContain('--keepParent');
    expect(archives).toHaveLength(1);
    expect(existsSync(archives[0] ?? '')).toBe(false);
  });

  test('signs in with a keychain profile or with an App Store Connect key', async () => {
    const signIn = async (credentials: NotarizeMacosAppOptions['credentials']) => {
      const { notarize, sent } = setup();
      await notarize({ credentials });
      const command = sent()?.command ?? [];
      return command.slice(4, command.indexOf('--wait'));
    };
    expect(await signIn({ keychainProfile: 'release' })).toEqual([
      '--keychain-profile',
      'release',
    ]);
    expect(await signIn({ keychainProfile: 'ci', keychain: '/ci.keychain' })).toEqual([
      '--keychain-profile',
      'ci',
      '--keychain',
      '/ci.keychain',
    ]);
    expect(await signIn(KEY)).toEqual([
      '--key',
      KEY.keyPath,
      '--key-id',
      KEY.keyId,
      '--issuer',
      KEY.issuer,
    ]);
    // Apple answers 401 when an individual key comes with an issuer.
    expect(await signIn({ keyPath: KEY.keyPath, keyId: KEY.keyId })).toEqual([
      '--key',
      KEY.keyPath,
      '--key-id',
      KEY.keyId,
    ]);
  });

  test('a refusal of Apple fails although notarytool ended with 0', async () => {
    for (const status of ['Invalid', 'Rejected']) {
      const { notarize, ran, archives } = setup('Home.app', {
        notarytool: answer(status),
      });
      await expect(notarize({ credentials: KEY })).rejects.toMatchObject({
        code: 'NOTARIZATION_REFUSED',
        submissionId: ID,
        message: `Apple refused Home.app: ${status}. The reasons: xcrun notarytool log ${ID} with the same credentials`,
      });
      expect(ran().some((command) => command.includes('stapler'))).toBe(false);
      expect(existsSync(archives[0] ?? '')).toBe(false);
    }
  });

  test('waits as long as it is told and tells a late answer from a refusal', async () => {
    const { notarize, sent } = setup('Home.app', {
      notarytool: { ...answer('In Progress'), exitCode: 1 },
    });
    await expect(notarize({ timeoutMs: 90_500 })).rejects.toMatchObject({
      code: 'NOTARIZATION_PENDING',
      submissionId: ID,
      message: expect.stringContaining(`xcrun notarytool wait ${ID}`),
    });
    const { command = [], options } = sent() ?? {};
    expect(command[command.indexOf('--timeout') + 1]).toBe('91s');
    // The command outlives the wait, or its answer with the submission ID would be lost.
    expect(options?.timeoutMs).toBeGreaterThan(90_500);
  });

  test('names the submission when the wait of notarytool ends', async () => {
    // What notarytool 1.1.4 answered to `submit --wait --timeout 1s --output-format json`.
    const ended = setup('Home.app', {
      notarytool: {
        exitCode: 124,
        stdout: '',
        stderr: `{"id":"${ID}","message":"Timeout of 1 second(s) was reached before processing completed."}`,
      },
    });
    await expect(ended.notarize({ timeoutMs: 1_000 })).rejects.toMatchObject({
      code: 'NOTARIZATION_PENDING',
      submissionId: ID,
      message: `Apple has not answered about Home.app in time. It goes on: xcrun notarytool wait ${ID} with the same credentials`,
    });
    expect(ended.ran().some((command) => command.includes('stapler'))).toBe(false);

    // Without an ID the list of submissions is the only way back to it.
    const unnamed = setup('Home.app', {
      notarytool: { exitCode: 124, stdout: '', stderr: 'no JSON' },
    });
    await expect(unnamed.notarize()).rejects.toMatchObject({
      code: 'NOTARIZATION_PENDING',
      submissionId: undefined,
      message: expect.stringContaining('xcrun notarytool history'),
    });
  });

  test('a program without an app is sent too, and nothing is attached', async () => {
    const { notarize, ran } = setup('browser');
    expect(await notarize()).toEqual({ submissionId: ID, stapled: false });
    expect(ran()).toEqual(['/usr/bin/ditto -c -k', '/usr/bin/xcrun notarytool submit']);
  });

  test('a disk image is sent as it is and gets the answer', async () => {
    const { path, notarize, ran, sent } = setup('Home.dmg');
    expect(await notarize()).toEqual({ submissionId: ID, stapled: true });
    expect(sent()?.command[3]).toBe(path);
    expect(ran()).toEqual([
      '/usr/bin/xcrun notarytool submit',
      '/usr/bin/xcrun stapler staple',
      '/usr/bin/xcrun stapler validate',
    ]);
  });

  test('keeps the credentials out of the error', async () => {
    const { notarize } = setup('Home.app', {
      notarytool: {
        exitCode: 69,
        stdout: '',
        stderr: `Error: 401 for ${KEY.keyId} of ${KEY.issuer}, key ${KEY.keyPath}`,
      },
    });
    await expect(notarize({ credentials: KEY })).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      message: 'notarytool did not send Home.app (exit 69): Error: 401 for … of …, key …',
    });
  });

  test('forgets the build also when the answer cannot be attached', async () => {
    const failed = { exitCode: 65, stdout: '', stderr: 'no ticket' };
    const { path, notarize, ran } = setup('Home.app', {
      staple: failed,
      '-u': failed,
    });
    await expect(notarize()).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      message: expect.stringContaining('no ticket'),
    });
    expect(ran().at(-1)).toBe(`${LSREGISTER_PATH} -u ${path}`);
    expect(await setup('Home.app', { '-u': failed }).notarize()).toMatchObject({
      stapled: true,
    });
  });

  test('refuses what cannot be sent before any command runs', async () => {
    const { notarize, calls } = setup();
    for (const wrong of [
      { path: 'Home.app' },
      { path: join(homedir(), 'no such', 'Home.app') },
      { credentials: { keychainProfile: ' ' } },
      { credentials: { ...KEY, keyId: '--wait' } },
      { credentials: { ...KEY, keyPath: 'AuthKey.p8' } },
    ])
      await expect(notarize(wrong)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(notarize({ timeoutMs: 0 })).rejects.toBeInstanceOf(RangeError);
    expect(calls).toEqual([]);
  });
});
