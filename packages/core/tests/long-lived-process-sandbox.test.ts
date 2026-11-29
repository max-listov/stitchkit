import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildLinuxBubblewrapArgs } from '../src/agent-runtime/sandbox/sandbox-process-linux';
import {
  buildSeatbeltProfile,
  createProcessSandbox,
  ProcessSandboxSpecSchema,
  probeProcessSandbox,
  SandboxError,
} from '../src/entrypoints/agent-runtime/sandbox';
import { runNativeCommand } from '../src/entrypoints/process';
import { reapAfterEachTest } from './support/process-reaper';

reapAfterEachTest();

const bwrapSupported =
  process.platform === 'linux' &&
  spawnSync('/usr/bin/bwrap', [
    '--unshare-all',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--',
    '/usr/bin/true',
  ]).status === 0;

const seatbeltSupported =
  process.platform === 'darwin' &&
  spawnSync('/usr/bin/sandbox-exec', [
    '-p',
    '(version 1)(allow default)',
    '--',
    '/usr/bin/true',
  ]).status === 0;

function listenUnixSocket(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function runWrapped(wrapped: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
}) {
  return runNativeCommand({
    executable: wrapped.executable,
    args: [...wrapped.args],
    cwd: wrapped.cwd,
    env: { ...wrapped.env },
    envPolicy: 'declared-only',
    capture: true,
    maxOutputBytes: 256 * 1024,
    timeoutMs: 15_000,
  });
}

async function expectSandboxUnavailable(fn: () => Promise<unknown>): Promise<void> {
  let thrown: unknown;
  try {
    await fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(SandboxError);
  expect((thrown as SandboxError).code).toBe('SANDBOX_UNAVAILABLE');
}

describe('long-lived OS process sandbox', () => {
  test('validates ProcessSandboxSpec strictly and refuses writableDirs overlapping workspace in workspace-readonly', () => {
    expect(() =>
      ProcessSandboxSpecSchema.parse({
        profile: 'workspace-readonly',
        workspace: '/tmp/ws',
        writableDirs: ['/tmp/ws/sub'],
      }),
    ).toThrow();
    expect(() =>
      ProcessSandboxSpecSchema.parse({
        profile: 'workspace-strict',
        workspace: 'relative/path',
      }),
    ).toThrow();
    const valid = ProcessSandboxSpecSchema.parse({
      profile: 'workspace-readonly',
      workspace: '/tmp/ws',
      writableDirs: ['/tmp/profile'],
      denyPaths: ['/tmp/state/control/api.sock'],
    });
    expect(valid.profile).toBe('workspace-readonly');
  });

  test('fails closed with SANDBOX_UNAVAILABLE when bwrap binary is missing or platform is unsupported', async () => {
    const missingProbe = await probeProcessSandbox({
      platform: 'linux',
      bwrapExecutable: '/nonexistent/stitchkit-missing-bwrap',
    });
    expect(missingProbe.available).toBe(false);
    if (!missingProbe.available) {
      expect(missingProbe.backend).toBe('bwrap');
      expect(missingProbe.reason.length).toBeGreaterThan(0);
    }

    const sandbox = createProcessSandbox(
      {
        profile: 'workspace-strict',
        workspace: '/tmp',
        bwrapExecutable: '/nonexistent/stitchkit-missing-bwrap',
      },
      { platform: 'linux' },
    );
    await expectSandboxUnavailable(() =>
      sandbox.wrapCommand({ executable: '/bin/true', args: [], cwd: '/tmp', env: {} }),
    );

    const unsupported = createProcessSandbox(
      { profile: 'workspace-readonly', workspace: '/tmp' },
      { platform: 'win32' },
    );
    expect((await unsupported.probe()).available).toBe(false);
    await expectSandboxUnavailable(() =>
      unsupported.wrapCommand({ executable: '/bin/true', args: [], cwd: '/tmp', env: {} }),
    );
  });

  test('buildSeatbeltProfile denies writes to workspace in workspace-readonly and enforces denyPaths and network policy', () => {
    const roProfile = buildSeatbeltProfile({
      profile: 'workspace-readonly',
      workspace: '/Users/example-user/space-a',
      writableDirs: ['/Users/example-user/profile-a'],
      homeDir: '/Users/example-user/home-a',
      denyPaths: ['/Users/example-user/state/control/api.sock'],
      unixSockets: [{ hostPath: '/Users/example-user/space-a/mcp.sock' }],
      network: 'deny',
    });
    expect(roProfile).toContain('(deny file-write*)');
    expect(roProfile).toContain(
      '(allow file-write* (subpath "/Users/example-user/profile-a"))',
    );
    expect(roProfile).toContain('(allow file-write* (subpath "/Users/example-user/home-a"))');
    const denyWsRule = '(deny file-write* (subpath "/Users/example-user/space-a"))';
    const allowSockRule =
      '(allow file-read* file-write* (literal "/Users/example-user/space-a/mcp.sock"))';
    const denyControlRule =
      '(deny file-read* file-write* (literal "/Users/example-user/state/control/api.sock") (subpath "/Users/example-user/state/control/api.sock"))';
    const denyControlSockOutbound =
      '(deny network-outbound (remote unix-socket (path-literal "/Users/example-user/state/control/api.sock")) (remote unix-socket (subpath "/Users/example-user/state/control/api.sock")))';
    const denyControlSockBind =
      '(deny network-bind network-inbound (local unix-socket (path-literal "/Users/example-user/state/control/api.sock")) (local unix-socket (subpath "/Users/example-user/state/control/api.sock")))';
    const allowSockNetworkRule =
      '(allow network-outbound (remote unix-socket (path-literal "/Users/example-user/space-a/mcp.sock")))';
    expect(roProfile).toContain(denyWsRule);
    expect(roProfile).toContain(allowSockRule);
    expect(roProfile).toContain(denyControlRule);
    expect(roProfile).toContain(denyControlSockOutbound);
    expect(roProfile).toContain(denyControlSockBind);
    // SBPL is last-match-wins: explicit socket allows follow workspace-readonly/network denies and precede denyPaths.
    expect(roProfile.indexOf(allowSockRule)).toBeGreaterThan(roProfile.indexOf(denyWsRule));
    expect(roProfile.indexOf(denyControlRule)).toBeGreaterThan(
      roProfile.indexOf(allowSockRule),
    );
    expect(roProfile).toContain('(deny network*)');
    expect(roProfile).toContain(allowSockNetworkRule);
    expect(roProfile.indexOf(denyControlSockOutbound)).toBeGreaterThan(
      roProfile.indexOf(allowSockNetworkRule),
    );

    const strictProfile = buildSeatbeltProfile({
      profile: 'workspace-strict',
      workspace: '/Users/example-user/space-a',
      unixSockets: [
        {
          hostPath: '/Users/example-user/space-a/mcp.sock',
          mountPath: '/Users/example-user/space-a/mcp.sock',
        },
      ],
      network: 'allow',
    });
    expect(strictProfile).toContain(
      '(allow file-write* (subpath "/Users/example-user/space-a"))',
    );
    expect(strictProfile).not.toContain(
      '(deny file-write* (subpath "/Users/example-user/space-a"))',
    );
    expect(strictProfile).not.toContain('(deny network*)');

    // Negative control: remapping mountPath !== hostPath is unsupported by macOS Seatbelt and fails closed.
    expect(() =>
      buildSeatbeltProfile({
        profile: 'workspace-strict',
        workspace: '/Users/example-user/space-a',
        unixSockets: [
          {
            hostPath: '/Users/example-user/host.sock',
            mountPath: '/Users/example-user/remapped.sock',
          },
        ],
      }),
    ).toThrow(/cannot remap Unix socket mountPath/);
  });

  test('buildSeatbeltProfile denies Unix socket connect and bind inside denyPaths under network allow, resolves symlink ancestors, and preserves allowed unixSockets', async () => {
    const allowNetProfile = buildSeatbeltProfile({
      profile: 'workspace-strict',
      workspace: '/Users/example-user/space-a',
      denyPaths: [
        '/Users/example-user/state/control/api.sock',
        '/Users/example-user/state/control/',
      ],
      unixSockets: [{ hostPath: '/Users/example-user/space-a/mcp.sock' }],
      network: 'allow',
    });

    expect(allowNetProfile).not.toContain('(deny network*)');
    expect(allowNetProfile).toContain(
      '(deny network-outbound (remote unix-socket (path-literal "/Users/example-user/state/control/api.sock")) (remote unix-socket (subpath "/Users/example-user/state/control/api.sock")))',
    );
    expect(allowNetProfile).toContain(
      '(deny network-bind network-inbound (local unix-socket (path-literal "/Users/example-user/state/control/api.sock")) (local unix-socket (subpath "/Users/example-user/state/control/api.sock")))',
    );
    // Trailing slashes are stripped so subpath/path-literal match both the directory and children cleanly.
    expect(allowNetProfile).toContain(
      '(deny network-outbound (remote unix-socket (path-literal "/Users/example-user/state/control")) (remote unix-socket (subpath "/Users/example-user/state/control")))',
    );
    expect(allowNetProfile).not.toContain('/Users/example-user/state/control/"');
    expect(allowNetProfile).not.toContain(
      '(deny network-outbound (remote unix-socket (path-literal "/Users/example-user/space-a/mcp.sock"))',
    );

    // Overlapping unixSockets inside denyPaths lose to denyPaths even under network: 'deny'.
    const overlapProfile = buildSeatbeltProfile({
      profile: 'workspace-strict',
      workspace: '/Users/example-user/space-a',
      denyPaths: ['/Users/example-user/state/control'],
      unixSockets: [
        { hostPath: '/Users/example-user/space-a/mcp.sock' },
        { hostPath: '/Users/example-user/state/control/api.sock' },
      ],
      network: 'deny',
    });
    const allowedOverlapRule =
      '(allow network-outbound (remote unix-socket (path-literal "/Users/example-user/state/control/api.sock")))';
    const deniedDirRule =
      '(deny network-outbound (remote unix-socket (path-literal "/Users/example-user/state/control")) (remote unix-socket (subpath "/Users/example-user/state/control")))';
    expect(overlapProfile).toContain(allowedOverlapRule);
    expect(overlapProfile).toContain(deniedDirRule);
    expect(overlapProfile.indexOf(deniedDirRule)).toBeGreaterThan(
      overlapProfile.indexOf(allowedOverlapRule),
    );

    // Ancestor symlink resolution covers denyPaths even before the socket file exists on disk.
    const root = await mkdtemp(join(tmpdir(), 'sk-sb-sym-'));
    try {
      const realState = join(root, 'real-state');
      const linkState = join(root, 'link-state');
      await mkdir(realState, { recursive: true });
      await symlink(realState, linkState);
      const realStateCanonical = await realpath(realState);
      const futureSocketViaLink = join(linkState, 'control', 'api.sock');
      const futureSocketReal = join(realStateCanonical, 'control', 'api.sock');

      const symlinkProfile = buildSeatbeltProfile({
        profile: 'workspace-strict',
        workspace: join(root, 'ws'),
        denyPaths: [futureSocketViaLink],
        network: 'allow',
      });
      expect(symlinkProfile).toContain(
        `(deny network-outbound (remote unix-socket (path-literal "${futureSocketViaLink}")) (remote unix-socket (subpath "${futureSocketViaLink}")))`,
      );
      expect(symlinkProfile).toContain(
        `(deny network-outbound (remote unix-socket (path-literal "${futureSocketReal}")) (remote unix-socket (subpath "${futureSocketReal}")))`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('refuses symlink writableDirs and privateTmpDir that resolve into workspace under workspace-readonly, and cancels aborted probes promptly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-symlink-'));
    try {
      const workspace = join(root, 'workspace');
      const otherDir = join(root, 'other');
      const linkToWs = join(root, 'escape-link');
      const linkToOther = join(root, 'safe-link');
      await mkdir(workspace, { recursive: true });
      await mkdir(otherDir, { recursive: true });
      await symlink(workspace, linkToWs);
      await symlink(otherDir, linkToOther);

      expect(() =>
        ProcessSandboxSpecSchema.parse({
          profile: 'workspace-readonly',
          workspace,
          writableDirs: [linkToWs],
        }),
      ).toThrow(/overlap workspace/);
      expect(() =>
        ProcessSandboxSpecSchema.parse({
          profile: 'workspace-readonly',
          workspace,
          writableDirs: [join(linkToWs, 'future-child')],
        }),
      ).toThrow(/overlap workspace/);
      expect(() =>
        ProcessSandboxSpecSchema.parse({
          profile: 'workspace-readonly',
          workspace,
          privateTmpDir: linkToWs,
        }),
      ).toThrow(/overlap workspace/);
      expect(() =>
        ProcessSandboxSpecSchema.parse({
          profile: 'workspace-readonly',
          workspace,
          homeDir: linkToWs,
        }),
      ).toThrow(/overlap workspace/);

      // Positive control: symlink resolving outside workspace is accepted.
      expect(
        ProcessSandboxSpecSchema.parse({
          profile: 'workspace-readonly',
          workspace,
          writableDirs: [linkToOther],
        }).writableDirs,
      ).toEqual([linkToOther]);

      // Aborted signal rejects with the abort reason rather than misreporting SANDBOX_UNAVAILABLE.
      const controller = new AbortController();
      const abortMarker = new Error('probe-cancelled');
      controller.abort(abortMarker);
      await expect(
        probeProcessSandbox({ platform: 'linux', signal: controller.signal }),
      ).rejects.toBe(abortMarker);
      const sandbox = createProcessSandbox(
        { profile: 'workspace-strict', workspace },
        { platform: 'linux' },
      );
      await expect(
        sandbox.wrapCommand({
          executable: '/bin/true',
          args: [],
          cwd: workspace,
          env: {},
          signal: controller.signal,
        }),
      ).rejects.toBe(abortMarker);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('prevents ancestor homeDir tmpfs from hiding workspace in workspace-strict and forbids homeDir overlapping workspace in workspace-readonly', () => {
    // 1. workspace-readonly refuses homeDir ancestor, equal, or descendant of workspace.
    for (const badHome of ['/srv/tenant', '/srv/tenant/ws', '/srv/tenant/ws/home']) {
      expect(() =>
        ProcessSandboxSpecSchema.parse({
          profile: 'workspace-readonly',
          workspace: '/srv/tenant/ws',
          homeDir: badHome,
        }),
      ).toThrow(/homeDir must not overlap workspace/);
      expect(() =>
        buildLinuxBubblewrapArgs(
          {
            profile: 'workspace-readonly',
            workspace: '/srv/tenant/ws',
            homeDir: badHome,
          },
          { executable: '/bin/true', args: [], cwd: '/srv/tenant/ws', env: {} },
        ),
      ).toThrow(/homeDir must not overlap workspace/);
    }

    // 2. workspace-strict mounts --tmpfs homeDir BEFORE --bind workspace so workspace is never masked.
    const strictArgs = buildLinuxBubblewrapArgs(
      {
        profile: 'workspace-strict',
        workspace: '/srv/tenant/ws',
        homeDir: '/srv/tenant',
      },
      { executable: '/bin/true', args: [], cwd: '/srv/tenant/ws', env: {} },
    );
    const homeTmpfsIdx = strictArgs.indexOf('/srv/tenant');
    const wsBindIdx = strictArgs.indexOf('/srv/tenant/ws');
    expect(homeTmpfsIdx).toBeGreaterThan(0);
    expect(strictArgs[homeTmpfsIdx - 1]).toBe('--tmpfs');
    expect(wsBindIdx).toBeGreaterThan(homeTmpfsIdx);
    expect(strictArgs[wsBindIdx - 1]).toBe('--bind');

    // 3. workspace-readonly with non-overlapping workspace still mounts ancestor homeDir BEFORE child readOnlyPaths/writableDirs.
    const roWithChildBind = buildLinuxBubblewrapArgs(
      {
        profile: 'workspace-readonly',
        workspace: '/srv/other-ws',
        homeDir: '/srv/tenant',
        readOnlyPaths: ['/srv/tenant/bin'],
      },
      { executable: '/bin/true', args: [], cwd: '/srv/other-ws', env: {} },
    );
    const roHomeIdx = roWithChildBind.indexOf('/srv/tenant');
    const roBinIdx = roWithChildBind.indexOf('/srv/tenant/bin');
    expect(roHomeIdx).toBeGreaterThan(0);
    expect(roWithChildBind[roHomeIdx - 1]).toBe('--tmpfs');
    expect(roBinIdx).toBeGreaterThan(roHomeIdx);
    expect(roWithChildBind[roBinIdx - 1]).toBe('--ro-bind');

    // 4. homeDir '/' never emits '--tmpfs /' that would clobber system mounts.
    const rootHomeArgs = buildLinuxBubblewrapArgs(
      {
        profile: 'workspace-strict',
        workspace: '/srv/ws',
        homeDir: '/',
      },
      { executable: '/bin/true', args: [], cwd: '/srv/ws', env: {} },
    );
    const hasRootTmpfs = rootHomeArgs.some(
      (arg, idx) => arg === '--tmpfs' && rootHomeArgs[idx + 1] === '/',
    );
    expect(hasRootTmpfs).toBe(false);
  });

  describe.skipIf(!bwrapSupported)('real Linux Bubblewrap isolation', () => {
    test('workspace-strict preserves real workspace path and streaming stdio while hiding sibling space, control socket, host secrets and unallowed env', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-'));
      const spaceA = join(root, 'space-a');
      const spaceB = join(root, 'space-b');
      const profileDir = join(root, 'profile');
      const controlDir = join(root, 'control');
      const insideDenySock = join(spaceA, 'hidden.sock');
      const controlSock = join(controlDir, 'api.sock');
      const mcpSock = join(root, 'space-a-mcp.sock');
      const hiddenServer = createServer();
      const controlServer = createServer();
      const mcpServer = createServer((socket) => {
        socket.end('MCP_PONG\n');
      });

      try {
        await mkdir(spaceA, { recursive: true });
        await mkdir(spaceB, { recursive: true });
        await mkdir(profileDir, { recursive: true });
        await mkdir(controlDir, { recursive: true });
        await writeFile(join(spaceB, 'secret.txt'), 'SIBLING_SECRET');
        await listenUnixSocket(hiddenServer, insideDenySock);
        await listenUnixSocket(controlServer, controlSock);
        await listenUnixSocket(mcpServer, mcpSock);

        const sandbox = createProcessSandbox({
          profile: 'workspace-strict',
          workspace: spaceA,
          writableDirs: [profileDir],
          readOnlyPaths: [dirname(process.execPath)],
          denyPaths: [insideDenySock, controlSock],
          unixSockets: [{ hostPath: mcpSock }],
          envAllowlist: ['ALLOWED_VAR', 'PATH'],
          homeDir: profileDir,
          network: 'deny',
        });

        const probe = await sandbox.probe();
        expect(probe).toEqual({
          available: true,
          backend: 'bwrap',
          executable: '/usr/bin/bwrap',
        });

        const checkScript = [
          'import { existsSync, writeFileSync, statSync } from "node:fs";',
          'import { createConnection } from "node:net";',
          'writeFileSync("created.txt", "ok");',
          'writeFileSync(process.env.HOME + "/profile.txt", "p-ok");',
          'const mcpReply = await new Promise((resolve) => {',
          '  const s = createConnection(process.argv[4]); let data = "";',
          '  s.on("data", (c) => { data += c.toString(); });',
          '  s.on("end", () => resolve(data.trim())); s.on("error", (e) => resolve("ERR:" + e.code));',
          '});',
          'console.log(JSON.stringify({ cwd: process.cwd(), home: process.env.HOME,',
          '  allowed: process.env.ALLOWED_VAR ?? null, leaked: process.env.HOST_SECRET ?? null,',
          '  siblingVisible: existsSync(process.argv[1]), controlVisible: existsSync(process.argv[2]),',
          '  hiddenIsSock: statSync(process.argv[3]).isSocket(), mcpReply }));',
        ].join('\n');

        const wrapped = await sandbox.wrapCommand({
          executable: process.execPath,
          args: [
            '-e',
            checkScript,
            join(spaceB, 'secret.txt'),
            controlSock,
            insideDenySock,
            mcpSock,
          ],
          cwd: spaceA,
          env: {
            PATH: '/usr/bin:/bin',
            ALLOWED_VAR: 'yes',
            HOST_SECRET: 'must-not-leak',
          },
        });

        const res = await runWrapped(wrapped);
        expect(res.exitCode).toBe(0);
        const report = JSON.parse(new TextDecoder().decode(res.stdout).trim()) as Record<
          string,
          unknown
        >;
        expect(report).toEqual({
          cwd: spaceA,
          home: profileDir,
          allowed: 'yes',
          leaked: null,
          siblingVisible: false,
          controlVisible: false,
          hiddenIsSock: false,
          mcpReply: 'MCP_PONG',
        });
        expect(await readFile(join(spaceA, 'created.txt'), 'utf8')).toBe('ok');
        expect(await readFile(join(profileDir, 'profile.txt'), 'utf8')).toBe('p-ok');
      } finally {
        hiddenServer.close();
        controlServer.close();
        mcpServer.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    test('workspace-readonly permits reading workspace and writing writableDirs while refusing writes to workspace', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-ro-'));
      const workspace = join(root, 'ws');
      const profileDir = join(root, 'profile');
      try {
        await mkdir(workspace, { recursive: true });
        await mkdir(profileDir, { recursive: true });
        await writeFile(join(workspace, 'readme.txt'), 'READ_ONLY_CONTENT');

        const sandbox = createProcessSandbox({
          profile: 'workspace-readonly',
          workspace,
          writableDirs: [profileDir],
          homeDir: profileDir,
          network: 'deny',
        });

        const wrapped = await sandbox.wrapCommand({
          executable: '/bin/sh',
          args: [
            '-c',
            'cat readme.txt && echo profile-ok > "$HOME/state.txt" && (echo fail > mutated.txt 2>/dev/null && exit 0 || exit 42)',
          ],
          cwd: workspace,
          env: { PATH: '/usr/bin:/bin' },
        });

        const res = await runWrapped(wrapped);
        expect(res.exitCode).toBe(42);
        expect(new TextDecoder().decode(res.stdout).trim()).toBe('READ_ONLY_CONTENT');
        expect(await readFile(join(profileDir, 'state.txt'), 'utf8')).toContain('profile-ok');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test('bind-mounts privateTmpDir, masks denyPaths under /bin, and falls back to workspace when cwd is outside mounted roots', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-tmp-'));
      const workspace = join(root, 'ws');
      const privateTmp = join(root, 'priv-tmp');
      const unmountedHostDir = join(root, 'outside-host-dir');
      try {
        await mkdir(workspace, { recursive: true });
        await mkdir(privateTmp, { recursive: true });
        await mkdir(unmountedHostDir, { recursive: true });

        const sandbox = createProcessSandbox({
          profile: 'workspace-readonly',
          workspace,
          privateTmpDir: privateTmp,
          denyPaths: ['/bin/true'],
          network: 'deny',
        });

        const wrapped = await sandbox.wrapCommand({
          executable: '/bin/sh',
          args: [
            '-c',
            'pwd && echo tmp-ok > "$TMPDIR/out.txt" && [ ! -s /bin/true ] && echo masked-ok',
          ],
          cwd: unmountedHostDir,
          env: { PATH: '/usr/bin:/bin' },
        });
        const realBinTrue = await realpath('/bin/true');
        expect(wrapped.args).toContain('--bind');
        expect(wrapped.args).toContain(privateTmp);
        expect(wrapped.args).toContain('/dev/null');
        expect(wrapped.args).toContain(realBinTrue);
        if (realBinTrue.startsWith('/usr/bin/')) {
          expect(wrapped.args).toContain(join('/bin', realBinTrue.slice('/usr/bin/'.length)));
        }
        expect(wrapped.cwd).toBe(workspace);

        const res = await runWrapped(wrapped);
        expect(res.exitCode, new TextDecoder().decode(res.stderr)).toBe(0);
        const lines = new TextDecoder().decode(res.stdout).trim().split('\n');
        expect(lines).toEqual([workspace, 'masked-ok']);
        expect((await readFile(join(privateTmp, 'out.txt'), 'utf8')).trim()).toBe('tmp-ok');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test('mounts ancestor homeDir tmpfs before workspace so workspace stays visible while host siblings stay hidden', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-home-ancestor-'));
      const tenantHome = join(root, 'tenant');
      const workspace = join(tenantHome, 'ws');
      const hostSibling = join(tenantHome, 'host-secret.txt');
      try {
        await mkdir(workspace, { recursive: true });
        await writeFile(join(workspace, 'data.txt'), 'WS_VISIBLE\n');
        await writeFile(hostSibling, 'HIDDEN_SIBLING');

        const sandbox = createProcessSandbox({
          profile: 'workspace-strict',
          workspace,
          homeDir: tenantHome,
          denyPaths: [hostSibling],
          network: 'deny',
        });

        const wrapped = await sandbox.wrapCommand({
          executable: '/bin/sh',
          args: [
            '-c',
            `cat data.txt && echo home-ok > "$HOME/ephemeral.txt" && echo ws-ok > written.txt && [ ! -e "${hostSibling}" ] && echo sibling-hidden`,
          ],
          cwd: workspace,
          env: { PATH: '/usr/bin:/bin' },
        });
        // Isolated --tmpfs homeDir is not host-backed, so denyPaths inside it must not materialize /dev/null stubs.
        expect(wrapped.args).not.toContain(hostSibling);
        // homeDir remains in allMountedRoots for cwd resolution.
        const homeCwdWrapped = await sandbox.wrapCommand({
          executable: '/bin/true',
          args: [],
          cwd: tenantHome,
          env: {},
        });
        expect(homeCwdWrapped.cwd).toBe(tenantHome);
        const res = await runWrapped(wrapped);
        expect(res.exitCode, new TextDecoder().decode(res.stderr)).toBe(0);
        const lines = new TextDecoder().decode(res.stdout).trim().split('\n');
        expect(lines).toEqual(['WS_VISIBLE', 'sibling-hidden']);
        expect((await readFile(join(workspace, 'written.txt'), 'utf8')).trim()).toBe('ws-ok');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    interface BwrapProbeEntry {
      size: number | string | null;
      isSocket: boolean | null;
      read: string | null;
      readErr: string | null;
      writeErr: string | null;
    }

    const bwrapProbeScript = [
      'import { readFileSync, statSync, writeFileSync } from "node:fs";',
      'function probe(spec) {',
      '  const sep = spec.indexOf(":");',
      '  const mode = spec.slice(0, sep);',
      '  const target = spec.slice(sep + 1);',
      '  let size = null; let read = null; let readErr = null; let writeErr = null; let isSocket = null;',
      '  try { const st = statSync(target); size = st.size; isSocket = st.isSocket(); } catch (e) { size = "ERR:" + (e.code ?? String(e)); }',
      '  if (mode !== "sock") {',
      '    try { read = readFileSync(target, "utf8"); } catch (e) { readErr = e.code ?? String(e); }',
      '  }',
      '  if (mode === "rw") {',
      '    try { writeFileSync(target, "MUTATED"); } catch (e) { writeErr = e.code ?? String(e); }',
      '  }',
      '  return { size, isSocket, read, readErr, writeErr };',
      '}',
      'const results = {};',
      'for (let i = 1; i < process.argv.length; i += 2) {',
      '  results[process.argv[i]] = probe(process.argv[i + 1]);',
      '}',
      'console.log(JSON.stringify(results));',
    ].join('\n');

    const runBwrapProbe = async (
      sandbox: ReturnType<typeof createProcessSandbox>,
      cwd: string,
      entries: ReadonlyArray<readonly [string, string]>,
    ): Promise<Record<string, BwrapProbeEntry>> => {
      const wrapped = await sandbox.wrapCommand({
        executable: process.execPath,
        args: ['-e', bwrapProbeScript, ...entries.flat()],
        cwd,
        env: { PATH: '/usr/bin:/bin' },
      });
      const res = await runWrapped(wrapped);
      expect(res.exitCode, new TextDecoder().decode(res.stderr)).toBe(0);
      return JSON.parse(new TextDecoder().decode(res.stdout).trim());
    };

    const expectMaskedFile = (entry: BwrapProbeEntry | undefined) => {
      expect(entry).toBeDefined();
      // Under Linux bwrap `--ro-bind /dev/null`, open() fails with EACCES (nodev) or returns 0 bytes.
      if (entry?.readErr === null) {
        expect(entry?.read).toBe('');
      } else {
        expect(['EACCES', 'EPERM']).toContain(entry?.readErr ?? '');
        expect(entry?.read).toBeNull();
      }
      expect(entry?.size).toBe(0);
      expect(['EACCES', 'EROFS', 'EPERM']).toContain(entry?.writeErr ?? '');
    };

    test('masks denyPaths file specified via symlinked parent directory while keeping sibling files readable', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-deny-link-parent-'));
      try {
        const realParent = join(root, 'real-parent');
        const linkParent = join(root, 'link-parent');
        await mkdir(realParent, { recursive: true });
        await writeFile(join(realParent, 'secret.txt'), 'TOP-SECRET');
        await writeFile(join(realParent, 'public.txt'), 'PUBLIC-DATA');
        await symlink(realParent, linkParent);

        const sandbox = createProcessSandbox({
          profile: 'workspace-strict',
          workspace: realParent,
          readOnlyPaths: [dirname(process.execPath)],
          denyPaths: [join(linkParent, 'secret.txt')],
          network: 'deny',
        });
        const report = await runBwrapProbe(sandbox, realParent, [
          ['secret', `rw:${join(realParent, 'secret.txt')}`],
          ['pub', `r:${join(realParent, 'public.txt')}`],
        ]);
        expectMaskedFile(report.secret);
        expect(report.pub?.read).toBe('PUBLIC-DATA');
        expect(await readFile(join(realParent, 'secret.txt'), 'utf8')).toBe('TOP-SECRET');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test('masks denyPaths file given via real path when workspace is mounted through a symlink', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-deny-link-ws-'));
      try {
        const wsReal = join(root, 'ws-real');
        const wsLink = join(root, 'ws-link');
        await mkdir(wsReal, { recursive: true });
        await writeFile(join(wsReal, 'secret.txt'), 'TOP-SECRET');
        await writeFile(join(wsReal, 'public.txt'), 'PUBLIC-DATA');
        await symlink(wsReal, wsLink);

        const sandbox = createProcessSandbox({
          profile: 'workspace-strict',
          workspace: wsLink,
          readOnlyPaths: [dirname(process.execPath)],
          denyPaths: [join(wsReal, 'secret.txt')],
          network: 'deny',
        });
        const report = await runBwrapProbe(sandbox, wsLink, [
          ['secret', `rw:${join(wsLink, 'secret.txt')}`],
          ['pub', `r:${join(wsLink, 'public.txt')}`],
        ]);
        expectMaskedFile(report.secret);
        expect(report.pub?.read).toBe('PUBLIC-DATA');
        expect(await readFile(join(wsReal, 'secret.txt'), 'utf8')).toBe('TOP-SECRET');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test('masks symlink to directory with tmpfs, deduplicates child masks under tmpfs, and ignores unmounted symlink targets', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-deny-link-dir-'));
      try {
        const dirWs = join(root, 'dir-ws');
        const secretDir = join(dirWs, 'secret-dir');
        const nestedDir = join(secretDir, 'nested');
        const dirLink = join(dirWs, 'dir-link');
        const unmountedSecret = join(root, 'unmounted.txt');
        const outsideLink = join(dirWs, 'outside-link');
        await mkdir(nestedDir, { recursive: true });
        await writeFile(join(secretDir, 'secret.txt'), 'DIR-SECRET');
        await writeFile(join(nestedDir, 'deep.txt'), 'DEEP-SECRET');
        await writeFile(join(dirWs, 'public.txt'), 'PUBLIC-DATA');
        await writeFile(unmountedSecret, 'UNMOUNTED-SECRET');
        await symlink('secret-dir', dirLink);
        await symlink(unmountedSecret, outsideLink);

        const sandbox = createProcessSandbox({
          profile: 'workspace-strict',
          workspace: dirWs,
          readOnlyPaths: [dirname(process.execPath)],
          denyPaths: [
            join(nestedDir, 'deep.txt'),
            dirLink,
            outsideLink,
            join(root, 'genuinely-absent.txt'),
          ],
          network: 'deny',
        });
        const wrapped = await sandbox.wrapCommand({
          executable: process.execPath,
          args: ['-e', 'console.log("ok")'],
          cwd: dirWs,
          env: { PATH: '/usr/bin:/bin' },
        });
        const tmpfsIdx = wrapped.args.indexOf(secretDir);
        expect(tmpfsIdx).toBeGreaterThan(0);
        expect(wrapped.args[tmpfsIdx - 1]).toBe('--tmpfs');
        expect(wrapped.args).not.toContain(join(nestedDir, 'deep.txt'));
        expect(wrapped.args).not.toContain(outsideLink);

        const report = await runBwrapProbe(sandbox, dirWs, [
          ['direct', `r:${join(secretDir, 'secret.txt')}`],
          ['viaLink', `r:${join(dirLink, 'secret.txt')}`],
          ['deep', `r:${join(nestedDir, 'deep.txt')}`],
          ['outside', `r:${outsideLink}`],
          ['pub', `r:${join(dirWs, 'public.txt')}`],
        ]);
        expect(report.direct?.readErr).toBe('ENOENT');
        expect(report.viaLink?.readErr).toBe('ENOENT');
        expect(report.deep?.readErr).toBe('ENOENT');
        expect(report.outside?.readErr).toBe('ENOENT');
        expect(report.pub?.read).toBe('PUBLIC-DATA');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test('masks descendant workspace and remapped unixSockets when an ancestor directory is listed in denyPaths', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-deny-ancestor-'));
      const sockServer = createServer();
      try {
        const ancestorRoot = join(root, 'ancestor-real');
        const ancestorSub = join(ancestorRoot, 'sub');
        const sockDir = join(ancestorRoot, 'socks');
        const hostSock = join(sockDir, 'api.sock');
        const otherRoDir = join(root, 'other-ro');
        const remappedSock = '/tmp/remapped-api.sock';
        await mkdir(ancestorSub, { recursive: true });
        await mkdir(sockDir, { recursive: true });
        await mkdir(otherRoDir, { recursive: true });
        await writeFile(join(ancestorSub, 'secret.txt'), 'ANCESTOR-SECRET');
        await writeFile(join(otherRoDir, 'public.txt'), 'PUBLIC-DATA');
        await listenUnixSocket(sockServer, hostSock);

        const sandbox = createProcessSandbox({
          profile: 'workspace-strict',
          workspace: ancestorSub,
          readOnlyPaths: [dirname(process.execPath), otherRoDir],
          unixSockets: [{ hostPath: hostSock, mountPath: remappedSock }],
          denyPaths: [ancestorRoot],
          network: 'deny',
        });
        const report = await runBwrapProbe(sandbox, ancestorSub, [
          ['subSecret', `r:${join(ancestorSub, 'secret.txt')}`],
          ['remappedSock', `sock:${remappedSock}`],
          ['unmaskedRo', `r:${join(otherRoDir, 'public.txt')}`],
        ]);
        expect(report.subSecret?.read).toBeNull();
        expect(report.subSecret?.readErr).toBe('ENOENT');
        expect(report.remappedSock?.isSocket).toBe(false);
        expect(report.remappedSock?.size).toBe(0);
        expect(report.unmaskedRo?.read).toBe('PUBLIC-DATA');
        expect(await readFile(join(ancestorSub, 'secret.txt'), 'utf8')).toBe(
          'ANCESTOR-SECRET',
        );
      } finally {
        sockServer.close();
        await rm(root, { recursive: true, force: true });
      }
    });

    test('fails closed with SANDBOX_UNAVAILABLE on broken symlink or symlink loop in denyPaths', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-proc-sandbox-deny-failclosed-'));
      try {
        const workspace = join(root, 'ws');
        await mkdir(workspace, { recursive: true });
        const brokenInside = join(workspace, 'broken-link');
        const brokenOutside = join(root, 'broken-outside');
        const loopA = join(workspace, 'loop-a');
        const loopB = join(workspace, 'loop-b');
        await symlink(join(root, 'does-not-exist'), brokenInside);
        await symlink(join(root, 'does-not-exist-2'), brokenOutside);
        await symlink(loopB, loopA);
        await symlink(loopA, loopB);

        for (const badDeny of [
          brokenInside,
          brokenOutside,
          loopA,
          join(loopA, 'secret.txt'),
        ]) {
          const sandbox = createProcessSandbox({
            profile: 'workspace-strict',
            workspace,
            denyPaths: [badDeny],
            network: 'deny',
          });
          let caught: unknown;
          try {
            await sandbox.wrapCommand({
              executable: '/bin/true',
              args: [],
              cwd: workspace,
              env: {},
            });
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(SandboxError);
          if (caught instanceof SandboxError) {
            expect(caught.code).toBe('SANDBOX_UNAVAILABLE');
            expect(caught.cause).toBeDefined();
          }
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  describe.skipIf(!seatbeltSupported)('real macOS Seatbelt isolation', () => {
    test('workspace-readonly reads workspace and refuses writes to workspace under sandbox-exec', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-seatbelt-ro-'));
      const workspace = join(root, 'ws');
      const profileDir = join(root, 'profile');
      try {
        await mkdir(workspace, { recursive: true });
        await mkdir(profileDir, { recursive: true });
        await writeFile(join(workspace, 'readme.txt'), 'MAC_RO_CONTENT');

        const sandbox = createProcessSandbox({
          profile: 'workspace-readonly',
          workspace,
          writableDirs: [profileDir],
          homeDir: profileDir,
          network: 'deny',
        });
        const wrapped = await sandbox.wrapCommand({
          executable: '/bin/sh',
          args: [
            '-c',
            'cat readme.txt && echo ok > "$HOME/state.txt" && (echo fail > mutated.txt 2>/dev/null && exit 0 || exit 42)',
          ],
          cwd: workspace,
          env: { PATH: '/usr/bin:/bin' },
        });
        const res = await runWrapped(wrapped);
        expect(res.exitCode).toBe(42);
        expect(new TextDecoder().decode(res.stdout).trim()).toBe('MAC_RO_CONTENT');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test('workspace-strict with network allow blocks connect() to Unix sockets inside denyPaths while allowing sockets outside denyPaths under sandbox-exec', async () => {
      // Keep paths short so Unix socket paths stay well under macOS SUN_LEN (104 bytes).
      const root = await mkdtemp(join(tmpdir(), 'sk-sb-'));
      const workspace = join(root, 'ws');
      const controlDir = join(root, 'c');
      const dirDeniedSock = join(controlDir, 'a.sock');
      const exactDeniedSock = join(root, 'e.sock');
      const allowedSock = join(root, 'ok.sock');
      const secretFile = join(controlDir, 's.txt');
      const dirDeniedServer = createServer((socket) => {
        socket.end('DIR_DENIED_PONG\n');
      });
      const exactDeniedServer = createServer((socket) => {
        socket.end('EXACT_DENIED_PONG\n');
      });
      const allowedServer = createServer((socket) => {
        socket.end('ALLOWED_PONG\n');
      });
      try {
        await mkdir(workspace, { recursive: true });
        await mkdir(controlDir, { recursive: true });
        await writeFile(secretFile, 'HOST_CONTROL_SECRET');
        await listenUnixSocket(dirDeniedServer, dirDeniedSock);
        await listenUnixSocket(exactDeniedServer, exactDeniedSock);
        await listenUnixSocket(allowedServer, allowedSock);

        const probeUnixSocketDirect = (
          target: string,
        ): Promise<{ ok: boolean; code?: string; data?: string }> =>
          new Promise((resolve) => {
            const sock = createConnection(target);
            let data = '';
            sock.on('data', (chunk) => {
              data += chunk.toString();
            });
            sock.on('end', () => resolve({ ok: true, data: data.trim() }));
            sock.on('error', (err: NodeJS.ErrnoException) =>
              resolve({ ok: false, code: err.code ?? err.message }),
            );
          });

        // Unsandboxed negative control before Seatbelt: all three sockets are live and reachable.
        expect(await probeUnixSocketDirect(dirDeniedSock)).toEqual({
          ok: true,
          data: 'DIR_DENIED_PONG',
        });
        expect(await probeUnixSocketDirect(exactDeniedSock)).toEqual({
          ok: true,
          data: 'EXACT_DENIED_PONG',
        });
        expect(await probeUnixSocketDirect(allowedSock)).toEqual({
          ok: true,
          data: 'ALLOWED_PONG',
        });

        const sandbox = createProcessSandbox({
          profile: 'workspace-strict',
          workspace,
          denyPaths: [controlDir, exactDeniedSock],
          unixSockets: [{ hostPath: allowedSock }],
          network: 'allow',
        });

        const probeScript = [
          'const { readFileSync } = require("node:fs");',
          'const { createConnection } = require("node:net");',
          'function tryConnect(target) {',
          '  return new Promise((resolve) => {',
          '    const sock = createConnection(target);',
          '    let data = "";',
          '    sock.on("data", (chunk) => { data += chunk.toString(); });',
          '    sock.on("end", () => resolve({ ok: true, data: data.trim() }));',
          '    sock.on("error", (err) => resolve({ ok: false, code: err.code ?? err.message }));',
          '  });',
          '}',
          '(async () => {',
          '  let fileCode = "READ_OK";',
          '  try { readFileSync(process.argv[4], "utf8"); } catch (err) { fileCode = err.code ?? String(err); }',
          '  const [dirSock, exactSock, okSock] = await Promise.all([',
          '    tryConnect(process.argv[1]),',
          '    tryConnect(process.argv[2]),',
          '    tryConnect(process.argv[3]),',
          '  ]);',
          '  console.log(JSON.stringify({ dirSock, exactSock, okSock, fileCode }));',
          '})();',
        ].join('\n');

        type SeatbeltSocketProbeReport = {
          dirSock: { ok: boolean; code?: string; data?: string };
          exactSock: { ok: boolean; code?: string; data?: string };
          okSock: { ok: boolean; code?: string; data?: string };
          fileCode: string;
        };

        const runProbeWith = async (
          executable: string,
        ): Promise<SeatbeltSocketProbeReport> => {
          const wrapped = await sandbox.wrapCommand({
            executable,
            args: [
              '-e',
              probeScript,
              '--',
              dirDeniedSock,
              exactDeniedSock,
              allowedSock,
              secretFile,
            ],
            cwd: workspace,
            env: { PATH: '/usr/bin:/bin' },
          });
          const res = await runWrapped(wrapped);
          expect(res.exitCode, new TextDecoder().decode(res.stderr)).toBe(0);
          return JSON.parse(
            new TextDecoder().decode(res.stdout).trim(),
          ) as SeatbeltSocketProbeReport;
        };

        // Under Bun 1.4.5, uSockets maps syscall connect(AF_UNIX) EPERM to ECONNREFUSED,
        // while pre/post unsandboxed probes prove both denied listeners stayed live.
        const bunReport = await runProbeWith(process.execPath);
        expect(bunReport.dirSock.ok).toBe(false);
        expect(['EPERM', 'EACCES', 'ECONNREFUSED']).toContain(bunReport.dirSock.code ?? '');
        expect(bunReport.exactSock.ok).toBe(false);
        expect(['EPERM', 'EACCES', 'ECONNREFUSED']).toContain(bunReport.exactSock.code ?? '');
        expect(['EPERM', 'EACCES']).toContain(bunReport.fileCode);
        expect(bunReport.okSock).toEqual({ ok: true, data: 'ALLOWED_PONG' });

        // When Node is present (including Darwin CI), verify raw kernel EPERM/EACCES directly.
        const nodeExecutable = Bun.which('node');
        if (nodeExecutable !== null) {
          const nodeReport = await runProbeWith(nodeExecutable);
          expect(nodeReport.dirSock.ok).toBe(false);
          expect(['EPERM', 'EACCES']).toContain(nodeReport.dirSock.code ?? '');
          expect(nodeReport.exactSock.ok).toBe(false);
          expect(['EPERM', 'EACCES']).toContain(nodeReport.exactSock.code ?? '');
          expect(['EPERM', 'EACCES']).toContain(nodeReport.fileCode);
          expect(nodeReport.okSock).toEqual({ ok: true, data: 'ALLOWED_PONG' });
        }

        // Unsandboxed post-check: both denied sockets remained live throughout the test.
        expect(await probeUnixSocketDirect(dirDeniedSock)).toEqual({
          ok: true,
          data: 'DIR_DENIED_PONG',
        });
        expect(await probeUnixSocketDirect(exactDeniedSock)).toEqual({
          ok: true,
          data: 'EXACT_DENIED_PONG',
        });
      } finally {
        dirDeniedServer.close();
        exactDeniedServer.close();
        allowedServer.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
