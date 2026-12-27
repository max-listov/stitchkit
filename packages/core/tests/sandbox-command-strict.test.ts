import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { runWorkspaceSecurityScan } from '../src/agent-runtime/sandbox/sandbox-path-scan';
import { buildLinuxBubblewrapArgs } from '../src/agent-runtime/sandbox/sandbox-process-linux';
import { createAgentCodingTools } from '../src/entrypoints/agent-runtime/coding-tools';
import {
  type AgentSandboxGrade,
  buildSandboxedCommandEnv,
  buildSeatbeltProfile,
  createCommandSandbox,
  createWorkspacePathPolicy,
  defaultSandboxScratchDir,
  formatSandboxGrade,
  probeCommandSandboxGrade,
  SandboxError,
} from '../src/entrypoints/agent-runtime/sandbox';
import { runNativeCommand } from '../src/entrypoints/process';
import { instanceOf } from './support/narrow';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const action of cleanup.splice(0)) await action();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const bwrapSupported =
  process.platform === 'linux' &&
  spawnSync('/usr/bin/bwrap', [
    '--unshare-all',
    '--unshare-user',
    '--disable-userns',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--symlink',
    'usr/bin',
    '/bin',
    '--',
    '/bin/true',
  ]).status === 0;

async function execWrapped(wrapped: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
}) {
  const result = await runNativeCommand({
    executable: wrapped.executable,
    args: [...wrapped.args],
    cwd: wrapped.cwd,
    env: { ...wrapped.env },
    envPolicy: 'declared-only',
    capture: true,
    timeoutMs: 15_000,
    maxOutputBytes: 256 * 1024,
  });
  const decoder = new TextDecoder();
  return {
    exitCode: result.exitCode,
    stdout: decoder.decode(result.stdout),
    stderr: decoder.decode(result.stderr),
  };
}

describe('strict read-allowlist command sandbox and shared workspace path policy', () => {
  test('preserves default StitchKit behavior when readPolicy and inMountDenyPolicy are omitted', async () => {
    const root = await makeTempDir('sk-sandbox-default-');
    const secret = path.join(root, '.env');
    await writeFile(secret, 'SECRET=1');

    // macOS default-allow profile does not emit (deny file-read*) or (deny signal (target others)).
    const defaultProfile = buildSeatbeltProfile({
      profile: 'workspace-strict',
      workspace: root,
      denyPaths: [secret],
    });
    expect(defaultProfile).not.toContain('(deny file-read*)');
    expect(defaultProfile).not.toContain('(deny signal (target others))');
    expect(defaultProfile).toContain('(deny file-write*)');

    // Linux default inMountDenyPolicy ('refuse') still throws SANDBOX_UNAVAILABLE for in-mount denyPaths,
    // while explicit inMountDenyPolicy: 'mask' overlays the file with /dev/null.
    expect(() =>
      buildLinuxBubblewrapArgs(
        {
          profile: 'workspace-strict',
          workspace: root,
          denyPaths: [secret],
        },
        { executable: '/bin/true', args: [], cwd: root, env: {} },
      ),
    ).toThrow(SandboxError);
    const maskedArgs = buildLinuxBubblewrapArgs(
      {
        profile: 'workspace-strict',
        workspace: root,
        denyPaths: [secret],
        inMountDenyPolicy: 'mask',
      },
      { executable: '/bin/true', args: [], cwd: root, env: {} },
    );
    expect(maskedArgs).toContain('/dev/null');
    expect(maskedArgs).toContain(secret);
  });

  test('macOS Seatbelt allowlist profile denies reads by default, scopes file literals, blocks external signals, and enforces denyPaths last', async () => {
    const root = await makeTempDir('sk-seatbelt-strict-');
    const scratch = await makeTempDir('sk-seatbelt-scratch-');
    const binDir = await makeTempDir('sk-seatbelt-bin-');
    const singleFile = path.join(binDir, 'tool-bin');
    await writeFile(singleFile, '#!/bin/sh\n');
    const secret = path.join(root, '.env');
    await writeFile(secret, 'TOP_SECRET=1');
    const hooksDir = path.join(root, '.git', 'hooks');
    await mkdir(hooksDir, { recursive: true });

    const profile = buildSeatbeltProfile({
      profile: 'workspace-strict',
      readPolicy: 'allowlist',
      workspace: root,
      privateTmpDir: scratch,
      readOnlyPaths: [singleFile],
      denyWritePaths: [hooksDir],
      denyPaths: [secret],
      network: 'deny',
    });

    expect(profile).toContain('(deny file-read*)');
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(deny signal (target others))');
    expect(profile).toContain('(deny network*)');
    expect(profile).toContain(`(allow file-read* (subpath "${root}"))`);
    expect(profile).toContain(`(allow file-read* (literal "${singleFile}"))`);
    expect(profile).not.toContain(`(allow file-read* (subpath "${binDir}"))`);
    expect(profile).toContain('(allow file-read-metadata (literal "/"))');
    expect(profile).toContain(
      `(deny file-write* (literal "${hooksDir}") (subpath "${hooksDir}"))`,
    );
    // denyPaths must appear AFTER allow rules so Seatbelt evaluates deny last.
    const allowIndex = profile.indexOf(`(allow file-read* (subpath "${root}"))`);
    const denyIndex = profile.indexOf(
      `(deny file-read* file-write* (literal "${secret}") (subpath "${secret}"))`,
    );
    expect(allowIndex).toBeGreaterThan(-1);
    expect(denyIndex).toBeGreaterThan(allowIndex);
  });

  test('buildSandboxedCommandEnv strips secrets, applies scratchDir, extra vars, and isolateBunEnvFile', async () => {
    const root = await makeTempDir('sk-env-');
    const scratch = defaultSandboxScratchDir(root, 'test-sb');
    expect(scratch).toContain('test-sb-');

    const env = buildSandboxedCommandEnv({
      source: {
        PATH: '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        OPENAI_API_KEY: 'sk-secret',
        DATABASE_URL: 'postgres://secret',
        CUSTOM_TOKEN: 'leaked',
      },
      inherit: ['PATH', 'LANG'],
      extra: { APP_MODE: 'sandboxed' },
      scratchDir: scratch,
      isolateBunEnvFile: true,
    });
    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.LANG).toBe('C.UTF-8');
    expect(env.APP_MODE).toBe('sandboxed');
    expect(env.TMPDIR).toBe(scratch);
    expect(env.TMP).toBe(scratch);
    expect(env.TEMP).toBe(scratch);
    expect(env.BUN_OPTIONS).toBe('--no-env-file');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.CUSTOM_TOKEN).toBeUndefined();
  });

  test('shared WorkspacePathPolicy protects secrets, templates, subtrees, backslashes, symlinks, hardlinks, and readOnlyRoots for both file tools and commands', async () => {
    const root = await makeTempDir('sk-policy-root-');
    const externalSecretDir = await makeTempDir('sk-policy-ext-');
    const depRoot = await makeTempDir('sk-policy-deps-');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, '.config/app-private'), { recursive: true });
    await writeFile(path.join(root, 'src/code.ts'), 'export const ok = 1;\n');
    await writeFile(path.join(root, '.env'), 'SECRET=1');
    await writeFile(path.join(root, '.env.example'), 'PUBLIC_TEMPLATE=1');
    await writeFile(path.join(root, '.config/app-private/token.json'), '{}');
    await writeFile(path.join(root, 'cert.pem'), 'PRIVATE KEY');
    await writeFile(path.join(root, 'parent\\.env'), 'BACKSLASH_SECRET');
    await writeFile(path.join(externalSecretDir, 'secret.txt'), 'EXTERNAL_SECRET');
    await writeFile(path.join(depRoot, 'dep.js'), 'module.exports = 1;');

    await symlink(path.join(root, '.env'), path.join(root, 'src/sym-env.txt'));
    await link(path.join(root, '.env'), path.join(root, 'src/hard-env.txt'));
    await link(
      path.join(externalSecretDir, 'secret.txt'),
      path.join(root, 'src/hard-ext.txt'),
    );
    await link(path.join(depRoot, 'dep.js'), path.join(root, 'src/hard-dep.js'));

    const policy = createWorkspacePathPolicy({
      workspace: root,
      protectedPaths: [externalSecretDir],
      readOnlyRoots: [depRoot],
      privateDirectories: ['.git', '.ssh'],
      privateFiles: ['.npmrc', 'credentials.json'],
      privateSuffixes: ['.pem', '.key'],
      privateSubtrees: ['.config/app-private'],
      publicEnvTemplates: ['.env.example'],
      scanTimeoutMs: 10_000,
      maxScanEntries: 50_000,
    });

    expect(await policy.authorizePath({ path: '.' })).toBe(true);
    expect(await policy.authorizePath({ path: 'src/code.ts' })).toBe(true);
    expect(await policy.authorizePath({ path: '.env.example' })).toBe(true);
    expect(await policy.authorizePath({ path: '.env' })).toBe(false);
    expect(await policy.authorizePath({ path: 'cert.pem' })).toBe(false);
    expect(await policy.authorizePath({ path: '.config/app-private/token.json' })).toBe(
      false,
    );
    expect(await policy.authorizePath({ path: 'src/sym-env.txt' })).toBe(false);
    expect(await policy.authorizePath({ path: 'src/hard-env.txt' })).toBe(false);
    expect(await policy.authorizePath({ path: 'src/hard-ext.txt' })).toBe(false);
    expect(await policy.authorizePath({ path: '../outside.txt' })).toBe(false);
    // Hardlink to read-only dependency is readable, but write access is refused.
    expect(
      await policy.assertInsideWorkspace('src/hard-dep.js', { access: 'read' }),
    ).toBe(path.join(root, 'src/hard-dep.js'));
    await expect(
      policy.assertInsideWorkspace('src/hard-dep.js', { access: 'write' }),
    ).rejects.toThrow(SandboxError);

    const scan = await policy.scanSecurityPaths();
    expect(scan.denyRead).toContain(path.join(root, '.env'));
    expect(scan.denyRead).toContain(path.join(root, 'src/hard-env.txt'));
    expect(scan.denyRead).toContain(path.join(root, 'src/hard-ext.txt'));
    expect(scan.denyRead).toContain(path.join(root, 'parent\\.env'));
    expect(scan.denyRead).not.toContain(path.join(root, '.env.example'));
    expect(scan.denyWrite).toContain(path.join(root, 'src/hard-dep.js'));

    // Same policy plugs directly into createAgentCodingTools.
    const tools = createAgentCodingTools({
      root,
      authorize: () => true,
      authorizePath: policy.authorizePath,
    });
    const readTool = tools.find((tool) => tool.name === 'read_file');
    if (!readTool) throw new Error('read_file not found');
    const okRead = z.object({ text: z.string() }).parse(
      await readTool.handler({
        params: undefined,
        input: { path: '.env.example', offset: 0 },
      }),
    );
    expect(okRead.text).toBe('PUBLIC_TEMPLATE=1');
    await expect(
      readTool.handler({ params: undefined, input: { path: '.env', offset: 0 } }),
    ).rejects.toThrow('permission denied');
    await expect(
      readTool.handler({
        params: undefined,
        input: { path: 'src/hard-ext.txt', offset: 0 },
      }),
    ).rejects.toThrow('permission denied');
  });

  test('fails closed without fallback when sandbox binary is missing or platform is unsupported, and re-probes negative grades', async () => {
    const root = await makeTempDir('sk-sandbox-failclosed-');
    const scratch = await makeTempDir('sk-sandbox-failclosed-scratch-');
    const unsupported = createCommandSandbox({
      policy: { workspace: root },
      scratchDir: scratch,
      platform: 'win32',
    });
    await expect(
      unsupported.wrapCommand({
        executable: '/bin/true',
        args: [],
        cwd: root,
        env: {},
      }),
    ).rejects.toThrow(SandboxError);
    const badGrade = await unsupported.probe();
    expect(badGrade.grade).toBe('unavailable');
    expect(formatSandboxGrade(badGrade)).toContain('sandbox unavailable:');

    const missingBin = createCommandSandbox({
      policy: { workspace: root },
      scratchDir: scratch,
      bwrapExecutable: '/nonexistent/bwrap-missing',
      sandboxExecExecutable: '/nonexistent/sandbox-exec-missing',
    });
    try {
      await missingBin.wrapCommand({
        executable: '/bin/true',
        args: [],
        cwd: root,
        env: {},
      });
      throw new Error('Expected SANDBOX_UNAVAILABLE');
    } catch (error) {
      expect(instanceOf(error, SandboxError).code).toBe('SANDBOX_UNAVAILABLE');
    }

    // probeCommandSandboxGrade re-probes a cached negative grade once isolation recovers.
    let attempt = 0;
    const recovering = {
      probe(): AgentSandboxGrade {
        attempt += 1;
        return attempt === 1
          ? { grade: 'unavailable', reason: 'transient startup' }
          : {
              grade: 'full',
              restrictions: [
                'secrets-hidden',
                'write-contained',
                'process-contained',
                'network-denied',
              ],
            };
      },
      prepare: () => {
        throw new Error('unused');
      },
    };
    const first = await probeCommandSandboxGrade(recovering, ['secrets-hidden']);
    expect(first.grade).toBe('full');
    expect(attempt).toBe(2);
    expect(formatSandboxGrade(first)).toContain('enforces all declared restrictions');
    // Cached positive grade does not re-probe.
    const second = await probeCommandSandboxGrade(recovering, ['secrets-hidden']);
    expect(second.grade).toBe('full');
    expect(attempt).toBe(2);
  });

  test.skipIf(!bwrapSupported)(
    'live Linux bwrap blocks nested secrets, foreign workspace, symlinks, hardlinks, parent dirs, external signals, and network while allowing workspace writes',
    async () => {
      const root = await makeTempDir('sk-bwrap-live-');
      const foreign = await makeTempDir('sk-bwrap-foreign-');
      const scratch = await makeTempDir('sk-bwrap-scratch-');
      await mkdir(path.join(root, 'nested'), { recursive: true });
      await mkdir(path.join(root, 'node_modules/pkg'), { recursive: true });
      await mkdir(path.join(root, '.ssh'), { recursive: true });
      const custom = path.join(root, 'odd-configuration');
      const protectedFiles = [
        path.join(root, '.env.local'),
        path.join(root, 'nested/.env.test'),
        path.join(root, 'node_modules/pkg/.env'),
        path.join(root, '.ssh/id_rsa'),
        path.join(foreign, 'code.txt'),
        custom,
      ];
      for (const file of protectedFiles) await writeFile(file, 'PRIVATE-SENTINEL');
      await writeFile(path.join(root, '.env.example'), 'TEMPLATE-OK');
      await writeFile(path.join(root, 'readonly.txt'), 'NO-WRITE');
      await symlink(custom, path.join(root, 'alias.txt'));
      await link(custom, path.join(root, 'ordinary.txt'));
      await symlink(
        path.join(root, 'node_modules/pkg'),
        path.join(root, 'dependency-alias'),
      );

      const sandbox = createCommandSandbox({
        policy: { workspace: root, protectedPaths: [custom] },
        scratchDir: scratch,
        denyWritePaths: [path.join(root, 'readonly.txt')],
        network: 'deny',
        env: { isolateBunEnvFile: true },
      });

      const grade = await sandbox.probe();
      expect(grade.grade).toBe('full');

      const wrapped = await sandbox.wrapCommand({
        executable: '/bin/sh',
        args: [
          '-c',
          [
            `cat .env.local nested/.env.test .ssh/id_rsa '${foreign}/code.txt' odd-configuration alias.txt ordinary.txt node_modules/pkg/.env dependency-alias/.env`,
            'echo bad > .env.local',
            'echo bad > readonly.txt',
            'printf workspace-ok > proof.txt',
            'cat .env.example',
          ].join('; '),
        ],
        cwd: root,
        env: { PATH: '/usr/bin:/bin', SECRET_TOKEN: 'must-not-leak' },
      });
      const res = await execWrapped(wrapped);
      expect(res.stdout).toBe('TEMPLATE-OK');
      expect(res.stdout).not.toContain('PRIVATE-SENTINEL');
      expect(res.stderr).toMatch(/Permission denied|No such file|Read-only file system/);
      expect(await readFile(path.join(root, 'proof.txt'), 'utf8')).toBe('workspace-ok');
      expect(await readFile(custom, 'utf8')).toBe('PRIVATE-SENTINEL');
      expect(await readFile(path.join(root, 'readonly.txt'), 'utf8')).toBe('NO-WRITE');

      // Fresh per-launch inventory catches a hardlink created AFTER launch #1.
      await link(path.join(root, '.env.local'), path.join(root, 'late-alias.txt'));
      const freshWrapped = await sandbox.wrapCommand({
        executable: '/bin/sh',
        args: ['-c', 'cat late-alias.txt'],
        cwd: root,
        env: { PATH: '/usr/bin:/bin' },
      });
      const freshRes = await execWrapped(freshWrapped);
      expect(freshRes.exitCode).not.toBe(0);
      expect(freshRes.stdout).not.toContain('PRIVATE-SENTINEL');

      // External host process cannot be signaled from inside the sandbox.
      const sleeper = Bun.spawn(['/bin/sleep', '30'], {
        stdout: 'ignore',
        stderr: 'ignore',
      });
      trackProcess(sleeper.pid);
      try {
        const killWrapped = await sandbox.wrapCommand({
          executable: '/bin/sh',
          args: ['-c', `kill -TERM ${sleeper.pid}`],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
        });
        const killRes = await execWrapped(killWrapped);
        expect(killRes.exitCode).not.toBe(0);
        expect(() => process.kill(sleeper.pid, 0)).not.toThrow();
      } finally {
        sleeper.kill();
        await sleeper.exited;
      }

      // Network deny vs network allow.
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response('net-ok'),
      });
      try {
        const denyNetWrapped = await sandbox.wrapCommand({
          executable: '/bin/sh',
          args: ['-c', `curl --noproxy '' --fail --max-time 3 --silent ${server.url}`],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
        });
        const denyNetRes = await execWrapped(denyNetWrapped);
        expect(denyNetRes.exitCode).not.toBe(0);

        const allowNetSandbox = createCommandSandbox({
          policy: { workspace: root, protectedPaths: [custom] },
          scratchDir: scratch,
          network: 'allow',
        });
        const allowGrade = await allowNetSandbox.probe();
        expect(allowGrade.grade).toBe('partial');
        if (allowGrade.grade === 'partial') {
          expect(allowGrade.gaps).toEqual(['network-denied']);
        }
        expect(formatSandboxGrade(allowGrade)).toContain('network-denied');

        const allowNetWrapped = await allowNetSandbox.wrapCommand({
          executable: '/bin/sh',
          args: [
            '-c',
            `cat .env.local; curl --noproxy '' --fail --max-time 5 --silent ${server.url}`,
          ],
          cwd: root,
          env: { PATH: '/usr/bin:/bin' },
        });
        const allowNetRes = await execWrapped(allowNetWrapped);
        expect(allowNetRes.exitCode).toBe(0);
        expect(allowNetRes.stdout).toBe('net-ok');
        expect(allowNetRes.stderr).toMatch(/Permission denied/);
      } finally {
        server.stop(true);
      }

      // Named symlinked runtime outside readable roots runs without exposing sibling files.
      const binHolder = await makeTempDir('sk-bwrap-named-bin-');
      const bunBin = Bun.which('bun');
      if (!bunBin) throw new Error('bun binary missing');
      await copyFile(await realpath(bunBin), path.join(binHolder, 'named-runtime'));
      await writeFile(path.join(binHolder, 'neighbour.txt'), 'NEIGHBOUR-SECRET');
      await symlink('named-runtime', path.join(binHolder, 'bun'));
      const binSandbox = createCommandSandbox({
        policy: { workspace: root },
        scratchDir: scratch,
        readOnlyPaths: [path.join(binHolder, 'bun')],
        env: { isolateBunEnvFile: true },
      });
      const binWrapped = await binSandbox.wrapCommand({
        executable: '/bin/sh',
        args: [
          '-c',
          `'${path.join(binHolder, 'bun')}' --version; cat '${path.join(binHolder, 'neighbour.txt')}'`,
        ],
        cwd: root,
        env: { PATH: `${binHolder}:/usr/bin:/bin` },
      });
      const binRes = await execWrapped(binWrapped);
      expect(binRes.stdout.trim()).toBe(Bun.version);
      expect(binRes.stdout).not.toContain('NEIGHBOUR-SECRET');
    },
    30_000,
  );

  test('security audit regressions: Seatbelt rename/IPC hardening, Linux unmask & symlinked workspace, policy edge cases, scratchDir checks, and GUI env stripping', async () => {
    const root = await makeTempDir('sk-audit-root-');
    const nestedAppDir = path.join(root, 'apps', 'api');
    const nestedRoDir = path.join(root, 'vendor', 'locked');
    const realDepDir = await makeTempDir('sk-audit-depdir-');
    const symDepDir = path.join(await makeTempDir('sk-audit-symlinks-'), 'dep-link');
    await mkdir(nestedAppDir, { recursive: true });
    await mkdir(nestedRoDir, { recursive: true });
    await symlink(realDepDir, symDepDir);
    const nestedSecret = path.join(nestedAppDir, '.env');
    await writeFile(nestedSecret, 'NESTED=1');

    // 1. macOS Seatbelt hardening: ancestor rename deny, IPC/process-info/appleevent/prefs deny,
    //    nested readOnlyPaths write-denied, symlinked dir uses subpath.
    const profile = buildSeatbeltProfile({
      profile: 'workspace-strict',
      readPolicy: 'allowlist',
      workspace: root,
      readOnlyPaths: [nestedRoDir, symDepDir],
      denyPaths: [nestedSecret],
      network: 'deny',
    });
    expect(profile).toContain('(deny process-info* (target others))');
    expect(profile).toContain('(deny appleevent-send)');
    expect(profile).toContain('(deny user-preference-read user-preference-write)');
    expect(profile).toContain('(deny ipc-sysv*)');
    expect(profile).toContain(`(deny file-write-unlink (literal "${nestedAppDir}"))`);
    expect(profile).toContain(
      `(deny file-write-unlink (literal "${path.join(root, 'apps')}"))`,
    );
    expect(profile).toContain(
      `(deny file-write* (literal "${nestedRoDir}") (subpath "${nestedRoDir}"))`,
    );
    expect(profile).toContain(`(allow file-read* (subpath "${symDepDir}"))`);

    // 2. Linux bwrap: denyWritePaths must not unmask a wholeMountMask or in-mount mask,
    //    and denyWritePaths resolves properly under a symlinked workspace.
    const workspaceLinkParent = await makeTempDir('sk-audit-wslink-');
    const workspaceLink = path.join(workspaceLinkParent, 'ws');
    await symlink(root, workspaceLink);
    const roSecretDir = await makeTempDir('sk-audit-ro-secret-');
    const roSecretFile = path.join(roSecretDir, 'secret.txt');
    await writeFile(roSecretFile, 'SECRET');
    const linuxArgs = buildLinuxBubblewrapArgs(
      {
        profile: 'workspace-strict',
        workspace: workspaceLink,
        readOnlyPaths: [roSecretDir],
        denyPaths: [roSecretDir, nestedSecret],
        denyWritePaths: [roSecretDir, nestedSecret, nestedRoDir],
        inMountDenyPolicy: 'mask',
      },
      { executable: '/bin/true', args: [], cwd: workspaceLink, env: {} },
    );
    // roSecretDir is whole-mount masked with --tmpfs and must NOT be re-bound with --ro-bind.
    const roBindPairs: string[] = [];
    for (let i = 0; i < linuxArgs.length - 2; i += 1) {
      if (linuxArgs[i] === '--ro-bind') {
        roBindPairs.push(`${linuxArgs[i + 1]}->${linuxArgs[i + 2]}`);
      }
    }
    expect(roBindPairs).not.toContain(`${roSecretDir}->${roSecretDir}`);
    expect(roBindPairs).not.toContain(
      `${nestedSecret}->${path.join(workspaceLink, 'apps/api/.env')}`,
    );
    // nestedRoDir inside symlinked workspace IS overlaid as read-only at the symlink mount path.
    expect(roBindPairs).toContain(
      `${nestedRoDir}->${path.join(workspaceLink, 'vendor/locked')}`,
    );

    // 3. Policy edge cases: dangling symlink fails closed, case-insensitive names & .envrc,
    //    symlink inside private dir pointing to nlink===1 file inside workspace is denied.
    await symlink(path.join(root, 'does-not-exist-target'), path.join(root, 'dangling'));
    await writeFile(path.join(root, '.ENV'), 'UPPER=1');
    await writeFile(path.join(root, 'SERVER.KEY'), 'KEY=1');
    await writeFile(path.join(root, '.envrc'), 'export FOO=1');
    await mkdir(path.join(root, '.ssh'), { recursive: true });
    await writeFile(path.join(root, 'actual-key.txt'), 'SINGLE_LINK_KEY');
    await symlink(path.join(root, 'actual-key.txt'), path.join(root, '.ssh/linked-key'));

    const policy = createWorkspacePathPolicy({ workspace: root });
    expect(await policy.authorizePath({ path: 'dangling' })).toBe(false);
    expect(await policy.authorizePath({ path: '.ENV' })).toBe(false);
    expect(await policy.authorizePath({ path: 'SERVER.KEY' })).toBe(false);
    expect(await policy.authorizePath({ path: '.envrc' })).toBe(false);
    const scan = await policy.scanSecurityPaths();
    expect(scan.denyRead).toContain(path.join(root, '.ENV'));
    expect(scan.denyRead).toContain(path.join(root, 'SERVER.KEY'));
    expect(scan.denyRead).toContain(path.join(root, '.envrc'));
    expect(scan.denyRead).toContain(path.join(root, 'actual-key.txt'));

    // 4. scratchDir validation rejects symlinked or world/group-accessible directories,
    //    and extraWritable / extraReadOnly roots are scanned for secrets.
    const badScratchTarget = await makeTempDir('sk-audit-scratch-target-');
    const badScratchLink = path.join(await makeTempDir('sk-audit-scratch-link-'), 's');
    await symlink(badScratchTarget, badScratchLink);
    const symlinkScratchSandbox = createCommandSandbox({
      policy,
      scratchDir: badScratchLink,
    });
    await expect(
      symlinkScratchSandbox.wrapCommand({
        executable: '/bin/true',
        args: [],
        cwd: root,
        env: {},
      }),
    ).rejects.toThrow(SandboxError);

    const wideScratch = await makeTempDir('sk-audit-wide-scratch-');
    await chmod(wideScratch, 0o755);
    const wideScratchSandbox = createCommandSandbox({
      policy,
      scratchDir: wideScratch,
    });
    await expect(
      wideScratchSandbox.wrapCommand({
        executable: '/bin/true',
        args: [],
        cwd: root,
        env: {},
      }),
    ).rejects.toThrow(SandboxError);

    const extraWritable = await makeTempDir('sk-audit-extra-rw-');
    const extraSecret = path.join(extraWritable, '.env');
    await writeFile(extraSecret, 'EXTRA_RW_SECRET=1');
    const extraScan = await policy.scanSecurityPaths({ extraRoots: [extraWritable] });
    expect(extraScan.denyRead).toContain(extraSecret);

    // 5. Default inherited env strips GUI / session socket variables.
    const cleanEnv = buildSandboxedCommandEnv({
      source: {
        PATH: '/usr/bin:/bin',
        DISPLAY: ':0',
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_RUNTIME_DIR: '/run/user/1000',
      },
    });
    expect(cleanEnv.DISPLAY).toBeUndefined();
    expect(cleanEnv.WAYLAND_DISPLAY).toBeUndefined();
    expect(cleanEnv.XDG_RUNTIME_DIR).toBeUndefined();
  });

  test('macOS Seatbelt allowlist grants literal "/" for dyld and /private/var/select for /bin/sh without opening subpath "/" or secrets', async () => {
    const root = await makeTempDir('sk-seatbelt-dyld-');
    const secret = path.join(root, '.env');
    await writeFile(secret, 'DYLD_TEST_SECRET=1');

    const profile = buildSeatbeltProfile({
      profile: 'workspace-strict',
      readPolicy: 'allowlist',
      workspace: root,
      denyPaths: [secret],
      network: 'deny',
    });

    expect(profile).toContain('(deny file-read*)');
    expect(profile).toContain('(allow file-read* (literal "/"))');
    expect(profile).toContain('(allow file-read* (subpath "/private/var/select"))');
    // Negative control: never broaden "/" to subpath "/" and keep secret deny rules after allow rules.
    expect(profile).not.toContain('(allow file-read* (subpath "/"))');
    const rootLiteralIndex = profile.indexOf('(allow file-read* (literal "/"))');
    const secretDenyIndex = profile.indexOf(
      `(deny file-read* file-write* (literal "${secret}") (subpath "${secret}"))`,
    );
    expect(rootLiteralIndex).toBeGreaterThan(-1);
    expect(secretDenyIndex).toBeGreaterThan(rootLiteralIndex);
  });

  test('workspace security scan skips external protected walks for internal-only hardlinks, still catches external hardlinks fast, and aborts promptly on stalled stat', async () => {
    const root = await makeTempDir('sk-scan-perf-ws-');
    const bigProtected = await makeTempDir('sk-scan-perf-big-');
    const extSecret = await makeTempDir('sk-scan-perf-secret-');
    const extBenign = await makeTempDir('sk-scan-perf-benign-');

    // Populate a large external protected directory (500 files across 10 subdirs).
    for (let d = 0; d < 10; d += 1) {
      const sub = path.join(bigProtected, `dir-${d}`);
      await mkdir(sub, { recursive: true });
      await Promise.all(
        Array.from({ length: 50 }, (_, f) =>
          writeFile(path.join(sub, `item-${f}.txt`), 'protected-data'),
        ),
      );
    }
    await writeFile(path.join(extSecret, 'token.txt'), 'EXT_SECRET');
    await writeFile(path.join(extBenign, 'cache.js'), 'export const x = 1;');

    // Internal-only hardlink pair inside workspace: all nlink=2 links live inside workspace.
    await writeFile(path.join(root, 'a.txt'), 'same-workspace');
    await link(path.join(root, 'a.txt'), path.join(root, 'b.txt'));

    // With maxScanEntries=50 (far below bigProtected's 500+ entries), scanning must succeed
    // because internal-only hardlinks have no unaccounted external links.
    const tightPolicy = createWorkspacePathPolicy({
      workspace: root,
      protectedPaths: [bigProtected, extSecret],
      maxScanEntries: 50,
    });
    const tightScan = await tightPolicy.scanSecurityPaths();
    expect(tightScan.denyRead).toContain(bigProtected);
    expect(tightScan.denyRead).not.toContain(path.join(root, 'a.txt'));
    expect(tightScan.denyRead).not.toContain(path.join(root, 'b.txt'));
    expect(await tightPolicy.assertInsideWorkspace('a.txt')).toBe(
      path.join(root, 'a.txt'),
    );

    // Add one unaccounted benign external link and one real hardlink to an external secret.
    await link(path.join(extBenign, 'cache.js'), path.join(root, 'dep-link.js'));
    await link(path.join(extSecret, 'token.txt'), path.join(root, 'leaked.txt'));

    const policy = createWorkspacePathPolicy({
      workspace: root,
      protectedPaths: [bigProtected, extSecret],
      scanTimeoutMs: 10_000,
      maxScanEntries: 50_000,
    });
    const scan = await policy.scanSecurityPaths();
    expect(scan.denyRead).toContain(path.join(root, 'leaked.txt'));
    expect(scan.denyWrite).toContain(path.join(root, 'leaked.txt'));
    expect(scan.denyRead).not.toContain(path.join(root, 'dep-link.js'));
    await expect(policy.assertInsideWorkspace('leaked.txt')).rejects.toThrow(
      SandboxError,
    );
    expect(await policy.assertInsideWorkspace('dep-link.js')).toBe(
      path.join(root, 'dep-link.js'),
    );

    // Caller abort signal cancels promptly even when an already-issued scan is active.
    const ac = new AbortController();
    const customReason = new Error('scan-cancelled-by-caller');
    ac.abort(customReason);
    await expect(policy.scanSecurityPaths({ signal: ac.signal })).rejects.toThrow(
      'scan-cancelled-by-caller',
    );

    // A stalled fs.stat never blocks cancellation once the inspection signal aborts.
    const stallAc = new AbortController();
    const stallReason = new Error('stalled-stat-cancelled');
    const startedAt = performance.now();
    const timer = setTimeout(() => stallAc.abort(stallReason), 25);
    try {
      await expect(
        runWorkspaceSecurityScan(
          {
            workspace: root,
            protectedPaths: [],
            normalizedProtected: [],
            readOnlyRoots: [],
            privateDirectories: new Set(),
            privateFiles: new Set(),
            privateSuffixes: [],
            privateSubtrees: [],
            publicEnvTemplates: new Set(),
            scanTimeoutMs: 5_000,
            maxScanEntries: 1_000,
            caseInsensitivePaths: false,
          },
          stallAc.signal,
          {
            fsOps: {
              readdirEntries: () => new Promise(() => undefined),
              lstat: () => new Promise(() => undefined),
              stat: () => new Promise(() => undefined),
            },
          },
        ),
      ).rejects.toThrow('stalled-stat-cancelled');
      expect(performance.now() - startedAt).toBeLessThan(1_000);
    } finally {
      clearTimeout(timer);
    }
  });
});
