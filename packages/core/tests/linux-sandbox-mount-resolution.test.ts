import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLinuxBubblewrapCommand } from '../src/agent-runtime/sandbox/sandbox-process-linux';
import {
  type ProcessSandboxSpec,
  SandboxError,
} from '../src/entrypoints/agent-runtime/sandbox';
import { reapAfterEachTest } from './support/process-reaper';

reapAfterEachTest();

/**
 * How a Linux mount source resolves when `denyPaths` are planned. Bubblewrap follows a mount
 * source at start, not at plan time, so a source that only resolves later must be planned as what
 * it will bind: a dangling symlink in an explicit mount is refused like a dangling denyPath, and an
 * optional system mount absent at plan time still takes the mask of a covering denyPath.
 */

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

// An optional system mount that is absent on this host is staged in a private mount namespace
// over an overlay of /etc; that needs root, `unshare` and overlayfs.
const namespaceSupported =
  bwrapSupported &&
  process.getuid?.() === 0 &&
  spawnSync('/usr/bin/unshare', ['--mount', '--propagation', 'private', '/usr/bin/true'])
    .status === 0;

function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe.skipIf(!bwrapSupported)('Linux mount sources under denyPaths', () => {
  test('refuses explicit mounts through a dangling symlink or a regular file instead of binding their later target', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sk-mount-source-')));
    try {
      const workspace = join(root, 'ws');
      const secret = join(root, 'secret');
      await mkdir(workspace);
      await mkdir(join(root, 'ro'));
      await writeFile(join(root, 'file'), 'plain\n');
      const dangling = join(root, 'ro', 'link');
      await symlink(secret, dangling);
      const command = { executable: '/usr/bin/true', args: [], cwd: workspace, env: {} };

      const refused: Array<{ path: string; spec: ProcessSandboxSpec }> = [
        {
          path: dangling,
          spec: {
            profile: 'workspace-strict',
            workspace,
            readOnlyPaths: [dangling],
            denyPaths: [secret],
          },
        },
        {
          path: dangling,
          spec: {
            profile: 'workspace-strict',
            workspace,
            writableDirs: [dangling],
            denyPaths: [secret],
          },
        },
        {
          path: join(root, 'file', 'sub'),
          spec: {
            profile: 'workspace-strict',
            workspace,
            readOnlyPaths: [join(root, 'file', 'sub')],
            denyPaths: [secret],
          },
        },
      ];
      for (const { path, spec } of refused) {
        const error = refusal(() => buildLinuxBubblewrapCommand(spec, command));
        expect(error).toBeInstanceOf(SandboxError);
        if (!(error instanceof SandboxError)) continue;
        expect(error.code).toBe('SANDBOX_UNAVAILABLE');
        expect(error.message).toContain(path);
        expect(error.message).toMatch(/\((ENOENT|ENOTDIR)\)/);
      }

      // Negative control: a genuinely absent explicit mount still plans (Bubblewrap reports it),
      // and a symlink whose target exists is masked by the deny of that target.
      await mkdir(secret);
      await writeFile(join(secret, 'token'), 'DENIED\n');
      const wrapped = buildLinuxBubblewrapCommand(
        {
          profile: 'workspace-strict',
          workspace,
          readOnlyPaths: [dangling, join(root, 'absent')],
          denyPaths: [secret],
        },
        {
          executable: '/usr/bin/cat',
          args: [join(dangling, 'token')],
          cwd: workspace,
          env: {},
        },
      );
      expect(wrapped.args.join(' ')).toContain(`--tmpfs ${dangling}`);
      expect(wrapped.args.join(' ')).toContain(`--ro-bind ${join(root, 'absent')}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!namespaceSupported)(
    'masks a denied optional system mount that is absent or dangling at plan time and appears before start',
    async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'sk-optional-mount-')));
      try {
        const probe = join(root, 'probe.ts');
        const linuxModule = join(
          import.meta.dir,
          '../src/agent-runtime/sandbox/sandbox-process-linux.ts',
        );
        await writeFile(
          probe,
          `import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const { buildLinuxBubblewrapCommand } = await import(${JSON.stringify(linuxModule)});
const workspace = process.argv[2];
const results = {};
for (const [name, deny, read, create] of [
  ['absent', '/etc/ca-certificates', '/etc/ca-certificates/token', () => { mkdirSync('/etc/ca-certificates'); writeFileSync('/etc/ca-certificates/token', 'DENIED-CA'); }],
  ['dangling', '/run/sk-resolver', '/etc/resolv.conf', () => { mkdirSync('/run/sk-resolver'); writeFileSync('/run/sk-resolver/resolv.conf', 'DENIED-RESOLVER'); }],
]) {
  const wrapped = buildLinuxBubblewrapCommand(
    { profile: 'workspace-strict', workspace, network: 'allow', denyPaths: [deny] },
    { executable: '/usr/bin/sh', args: ['-c', 'cat ' + read + ' 2>/dev/null; echo; ls /etc/ssl | head -n 1'], cwd: workspace, env: {} },
  );
  create();
  const run = spawnSync(wrapped.executable, wrapped.args, { encoding: 'utf8', timeout: 15000 });
  results[name] = { status: run.status, stdout: run.stdout, stderr: run.stderr };
}
console.log(JSON.stringify(results));
`,
        );
        const workspace = join(root, 'ws');
        await mkdir(workspace);
        const layer = join(root, 'layer');
        await mkdir(join(layer, 'upper'), { recursive: true });
        await mkdir(join(layer, 'work'));
        // The overlay whiteout hides /etc/ca-certificates; resolv.conf becomes a symlink into an
        // absent resolver directory. Both changes live only in the child's mount namespace.
        const stage = [
          'set -e',
          `mknod ${layer}/upper/ca-certificates c 0 0`,
          `ln -s /run/sk-resolver/resolv.conf ${layer}/upper/resolv.conf`,
          `mount -t overlay overlay -o lowerdir=/etc,upperdir=${layer}/upper,workdir=${layer}/work /etc`,
          'mount -t tmpfs none /run',
          `exec ${process.execPath} ${probe} ${workspace}`,
        ].join('\n');
        const child = spawnSync(
          '/usr/bin/unshare',
          ['--mount', '--propagation', 'private', '/usr/bin/sh', '-c', stage],
          { encoding: 'utf8', timeout: 45_000 },
        );
        expect(child.stderr).toBe('');
        expect(child.status).toBe(0);
        const results: Record<
          string,
          { status: number; stdout: string; stderr: string }
        > = JSON.parse(child.stdout);
        for (const name of ['absent', 'dangling']) {
          const result = results[name];
          expect(result?.status).toBe(0);
          expect(result?.stdout).not.toContain('DENIED');
          // Positive control: an undenied optional system mount is still bound.
          expect(result?.stdout.trim().length).toBeGreaterThan(0);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
