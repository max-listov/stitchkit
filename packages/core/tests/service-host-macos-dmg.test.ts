import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  buildSignedDmg,
  CODESIGN_PATH,
  HDIUTIL_PATH,
  type MacosCommandRunner,
  MacosDmgError,
  SECURITY_PATH,
  verifySignedDmg,
} from '../src/entrypoints/service-host/macos';

const VALID_SHA1 = '0123456789ABCDEF0123456789ABCDEF01234567';
const VALID_DEV_ID = 'Developer ID Application: Example Corp (A1B2C3D4E5)';
const VALID_CDHASH = 'abcdef0123456789abcdef0123456789abcdef01';

function dmgDvvvStderr(dmgPath: string, teamId = 'A1B2C3D4E5', extra = ''): string {
  return [
    `Executable=${dmgPath}`,
    `Identifier=${basename(dmgPath, '.dmg')}`,
    'Format=disk image',
    'CodeDirectory v=20400 size=256 flags=0x0(none) hashes=1+2 location=embedded',
    `CDHash=${VALID_CDHASH}`,
    'Signature size=9024',
    `Authority=Developer ID Application: Example Corp (${teamId})`,
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    `TeamIdentifier=${teamId}`,
    extra,
  ]
    .filter(Boolean)
    .join('\n');
}

describe('service-host/macos DMG verification and atomic builder', () => {
  test('verifySignedDmg checks Developer ID chain, TeamIdentifier, Apple anchor -R=, and refuses ad-hoc or forged chains', async () => {
    const calls: Array<{ exe: string; args: readonly string[]; timeoutMs?: number }> = [];
    const makeRunner = (dvvvStderr: string, verifyExit = 0): MacosCommandRunner => ({
      async runCommand(exe, args, opts) {
        calls.push({ exe, args, timeoutMs: opts?.timeoutMs });
        if (args[0] === '--verify') {
          return {
            exitCode: verifyExit,
            stdout: '',
            stderr: verifyExit === 0 ? '' : 'test-requirement: failed',
          };
        }
        return { exitCode: 0, stdout: '', stderr: dvvvStderr };
      },
    });

    const verified = await verifySignedDmg({
      dmgPath: '/tmp/dist/Example-1.0.0.dmg',
      expectedTeamId: 'A1B2C3D4E5',
      timeoutMs: 11_000,
      runner: makeRunner(dmgDvvvStderr('/tmp/dist/Example-1.0.0.dmg')),
    });
    expect(verified).toEqual({
      dmgPath: '/tmp/dist/Example-1.0.0.dmg',
      identifier: 'Example-1.0.0',
      teamIdentifier: 'A1B2C3D4E5',
      cdHash: VALID_CDHASH,
      authorities: [
        VALID_DEV_ID,
        'Developer ID Certification Authority',
        'Apple Root CA',
      ],
    });
    expect(calls[1]?.args).toEqual([
      '--verify',
      '--strict',
      '--verbose=2',
      '-R=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "A1B2C3D4E5"',
      '/tmp/dist/Example-1.0.0.dmg',
    ]);
    expect(calls.every((call) => call.timeoutMs === 11_000)).toBe(true);

    // Refuses ad-hoc, wrong team, forged chain, and invalid dmgPath.
    await expect(
      verifySignedDmg({
        dmgPath: '/tmp/dist/Example-1.0.0.dmg',
        runner: makeRunner(
          dmgDvvvStderr('/tmp/dist/Example-1.0.0.dmg').replace(
            'Signature size=9024',
            'Signature=adhoc',
          ),
        ),
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });

    await expect(
      verifySignedDmg({
        dmgPath: '/tmp/dist/Example-1.0.0.dmg',
        expectedTeamId: 'Z9Y8X7W6V5',
        runner: makeRunner(dmgDvvvStderr('/tmp/dist/Example-1.0.0.dmg')),
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });

    await expect(
      verifySignedDmg({
        dmgPath: '/tmp/dist/Example-1.0.0.dmg',
        runner: makeRunner(dmgDvvvStderr('/tmp/dist/Example-1.0.0.dmg'), 3),
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });

    await expect(
      verifySignedDmg({ dmgPath: '/tmp/dist/Example.zip', runner: makeRunner('') }),
    ).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  test('buildSignedDmg stages into *.noindex with /Applications symlink, signs and verifies temp DMG before atomic rename, hashes in O(1) RAM, and cleans staging', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-dmg-'));
    try {
      const appPath = join(root, 'build', 'Example.app');
      await mkdir(join(appPath, 'Contents', 'MacOS'), { recursive: true });
      await writeFile(
        join(appPath, 'Contents', 'MacOS', 'Example'),
        'binary-bytes',
        'utf8',
      );
      await symlink('Example', join(appPath, 'Contents', 'MacOS', 'Current'));

      const outDir = join(root, 'dist');
      const outputPath = join(outDir, 'Example-1.0.0-arm64.dmg');
      const payload = Buffer.from('synthetic-udzo-dmg-payload-v1');
      const expectedSha256 = createHash('sha256').update(payload).digest('hex');

      const events: string[] = [];
      const observed: {
        stageDir: string | null;
        appSymlinkTarget: string | null;
        innerSymlinkTarget: string | null;
        signArgs: readonly string[];
        hdiutilArgs: readonly string[];
        timeoutMs: number | undefined;
        outputExistedDuringVerify: boolean;
      } = {
        stageDir: null,
        appSymlinkTarget: null,
        innerSymlinkTarget: null,
        signArgs: [],
        hdiutilArgs: [],
        timeoutMs: undefined,
        outputExistedDuringVerify: false,
      };

      const runner: MacosCommandRunner = {
        async runCommand(exe, args, opts) {
          observed.timeoutMs = opts?.timeoutMs;
          if (exe === SECURITY_PATH) {
            events.push(`security:${args.join(' ')}`);
            return {
              exitCode: 0,
              stdout: `  1) ${VALID_SHA1} "${VALID_DEV_ID}"\n`,
              stderr: '',
            };
          }
          if (exe === HDIUTIL_PATH) {
            events.push('hdiutil:create');
            observed.hdiutilArgs = args;
            const srcIdx = args.indexOf('-srcfolder');
            const stageDir = args[srcIdx + 1] ?? '';
            observed.stageDir = stageDir;
            observed.appSymlinkTarget = await readlink(join(stageDir, 'Applications'));
            observed.innerSymlinkTarget = await readlink(
              join(stageDir, 'Example.app', 'Contents', 'MacOS', 'Current'),
            );
            const tempDmg = args.at(-1) ?? '';
            await writeFile(tempDmg, payload);
            return { exitCode: 0, stdout: 'created', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args.includes('--sign')) {
            events.push('codesign:sign');
            observed.signArgs = args;
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '-dvvv') {
            events.push('codesign:dvvv');
            observed.outputExistedDuringVerify = await lstat(outputPath).then(
              () => true,
              () => false,
            );
            return { exitCode: 0, stdout: '', stderr: dmgDvvvStderr(args[1] ?? '') };
          }
          if (exe === CODESIGN_PATH && args[0] === '--verify') {
            events.push('codesign:verify');
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: `unexpected command: ${exe}` };
        },
      };

      const result = await buildSignedDmg({
        appPath,
        outputPath,
        volumeName: 'Example Installer',
        signingIdentity: VALID_SHA1,
        expectedTeamId: 'A1B2C3D4E5',
        keychain: '/Users/example-user/Library/Keychains/login.keychain-db',
        includeApplicationsSymlink: true,
        format: 'ULFO',
        timestamp: true,
        timeoutMs: 90_000,
        runner,
      });

      expect(result).toEqual({
        dmgPath: outputPath,
        volumeName: 'Example Installer',
        format: 'ULFO',
        byteLength: payload.byteLength,
        sha256: expectedSha256,
        signature: {
          dmgPath: outputPath,
          identifier: 'Example-1.0.0-arm64',
          teamIdentifier: 'A1B2C3D4E5',
          cdHash: VALID_CDHASH,
          authorities: [
            VALID_DEV_ID,
            'Developer ID Certification Authority',
            'Apple Root CA',
          ],
        },
      });
      expect(observed.stageDir?.endsWith('/stage.noindex')).toBe(true);
      expect(observed.appSymlinkTarget).toBe('/Applications');
      expect(observed.innerSymlinkTarget).toBe('Example');
      expect(observed.hdiutilArgs).toContain('-volname');
      expect(observed.hdiutilArgs).toContain('Example Installer');
      expect(observed.hdiutilArgs).toContain('-format');
      expect(observed.hdiutilArgs).toContain('ULFO');
      expect(observed.signArgs).toContain('--timestamp');
      expect(observed.signArgs).not.toContain('--options');
      expect(observed.signArgs).not.toContain('--deep');
      expect(observed.timeoutMs).toBe(90_000);
      expect(observed.outputExistedDuringVerify).toBe(false);
      expect(events.indexOf('hdiutil:create')).toBeLessThan(
        events.indexOf('codesign:sign'),
      );
      expect(events.indexOf('codesign:sign')).toBeLessThan(
        events.indexOf('codesign:verify'),
      );

      // Final DMG exists with exact bytes; staging directory was removed in finally.
      expect(await readFile(outputPath)).toEqual(payload);
      expect(await readdir(outDir)).toEqual(['Example-1.0.0-arm64.dmg']);

      // Exercise includeApplicationsSymlink: false and timestamp: false.
      let sawApplicationsLink = true;
      let secondSignArgs: readonly string[] = [];
      const secondRunner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === HDIUTIL_PATH) {
            const stageDir = args[args.indexOf('-srcfolder') + 1] ?? '';
            sawApplicationsLink = (await readdir(stageDir)).includes('Applications');
            await writeFile(args.at(-1) ?? '', Buffer.from('v2-bytes'));
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args.includes('--sign')) {
            secondSignArgs = args;
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '-dvvv') {
            return { exitCode: 0, stdout: '', stderr: dmgDvvvStderr(args[1] ?? '') };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      const rebuilt = await buildSignedDmg({
        appPath,
        outputPath,
        signingIdentity: VALID_DEV_ID,
        includeApplicationsSymlink: false,
        timestamp: false,
        runner: secondRunner,
      });
      expect(rebuilt.volumeName).toBe('Example');
      expect(rebuilt.format).toBe('UDZO');
      expect(sawApplicationsLink).toBe(false);
      expect(secondSignArgs).toContain('--timestamp=none');
      expect(secondSignArgs).not.toContain('--timestamp');
      expect(await readFile(outputPath, 'utf8')).toBe('v2-bytes');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('buildSignedDmg preserves existing outputPath and cleans staging on failure, and rejects invalid identities/paths/config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-dmg-neg-'));
    try {
      const appPath = join(root, 'Example.app');
      await mkdir(join(appPath, 'Contents', 'MacOS'), { recursive: true });
      const outDir = join(root, 'dist');
      await mkdir(outDir, { recursive: true });
      const outputPath = join(outDir, 'Example.dmg');
      await writeFile(outputPath, 'previous-good-dmg', 'utf8');

      let hdiutilInvoked = false;
      const zeroRunner: MacosCommandRunner = {
        async runCommand(exe) {
          if (exe === HDIUTIL_PATH) hdiutilInvoked = true;
          return { exitCode: 0, stdout: '0 valid identities found\n', stderr: '' };
        },
      };

      // Refuses ad-hoc and missing Developer ID before running hdiutil.
      await expect(
        buildSignedDmg({ appPath, outputPath, signingIdentity: '-', runner: zeroRunner }),
      ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
      await expect(
        buildSignedDmg({ appPath, outputPath, runner: zeroRunner }),
      ).rejects.toMatchObject({ code: 'NO_DEVELOPER_ID' });
      expect(hdiutilInvoked).toBe(false);

      // Failure during verification leaves previous outputPath intact and removes temp staging dir.
      const failVerifyRunner: MacosCommandRunner = {
        async runCommand(exe, args) {
          if (exe === HDIUTIL_PATH) {
            await writeFile(args.at(-1) ?? '', 'new-unsigned-bytes', 'utf8');
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args.includes('--sign')) {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (exe === CODESIGN_PATH && args[0] === '-dvvv') {
            return {
              exitCode: 0,
              stdout: '',
              stderr: dmgDvvvStderr(args[1] ?? '').replace(
                'Signature size=9024',
                'Signature=adhoc',
              ),
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      await expect(
        buildSignedDmg({
          appPath,
          outputPath,
          signingIdentity: VALID_DEV_ID,
          runner: failVerifyRunner,
        }),
      ).rejects.toMatchObject({ code: 'VERIFICATION_FAILED' });
      expect(await readFile(outputPath, 'utf8')).toBe('previous-good-dmg');
      expect(await readdir(outDir)).toEqual(['Example.dmg']);

      // hdiutil failure leaves previous outputPath intact and cleans staging.
      const failHdiutilRunner: MacosCommandRunner = {
        async runCommand(exe) {
          if (exe === HDIUTIL_PATH)
            return { exitCode: 1, stdout: '', stderr: 'disk full' };
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      await expect(
        buildSignedDmg({
          appPath,
          outputPath,
          signingIdentity: VALID_DEV_ID,
          runner: failHdiutilRunner,
        }),
      ).rejects.toThrow(MacosDmgError);
      expect(await readFile(outputPath, 'utf8')).toBe('previous-good-dmg');
      expect(await readdir(outDir)).toEqual(['Example.dmg']);

      // Protected system outputPath, output inside appPath, bad volumeName, symlink outputPath.
      const symlinkOut = join(outDir, 'Link.dmg');
      await symlink(outputPath, symlinkOut);
      for (const bad of [
        { appPath, outputPath: '/Applications/Example.dmg' },
        { appPath, outputPath: join(appPath, 'Nested.dmg') },
        { appPath, outputPath: symlinkOut },
        { appPath, outputPath: join(outDir, 'Example.zip') },
        { appPath: join(root, 'Missing.app'), outputPath },
      ]) {
        await expect(
          buildSignedDmg({ ...bad, signingIdentity: VALID_DEV_ID, runner: zeroRunner }),
        ).rejects.toMatchObject({ code: 'INVALID_PATH' });
      }
      await expect(
        buildSignedDmg({
          appPath,
          outputPath,
          volumeName: '-bad-flag',
          signingIdentity: VALID_DEV_ID,
          runner: zeroRunner,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      await expect(
        buildSignedDmg({
          appPath,
          outputPath,
          // @ts-expect-error not what the type asks for: the test hands over exactly this
          format: 'UDRW',
          signingIdentity: VALID_DEV_ID,
          runner: zeroRunner,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      await expect(
        buildSignedDmg({
          appPath,
          outputPath,
          timeoutMs: 0,
          signingIdentity: VALID_DEV_ID,
          runner: zeroRunner,
        }),
      ).rejects.toThrow(RangeError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
