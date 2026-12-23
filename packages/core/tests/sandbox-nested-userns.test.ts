import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBubblewrapSandboxBackend,
  createProcessSandbox,
  probeProcessSandbox,
} from '../src/entrypoints/agent-runtime/sandbox';
import { runNativeCommand } from '../src/entrypoints/process';
import { reapAfterEachTest, trackGroupLeader } from './support/process-reaper';
import { unprivilegedSpawnIds } from './support/unprivileged';

reapAfterEachTest();

/**
 * A process inside a user namespace it created holds every capability there: it can mount over
 * its own view of the filesystem and rearrange the namespaces Bubblewrap built. Both Linux
 * launches — the session backend and the long-lived process sandbox — start Bubblewrap with
 * `--disable-userns`, so `unshare -U` inside the sandbox is refused by the kernel (`ENOSPC`: the
 * nested namespace limit is 1 and already used). The same holds for root and for an ordinary
 * user, and an ordinary command in the same sandbox still runs.
 */
const UNSHARE = '/usr/bin/unshare';
const NESTED_REFUSED = /No space left on device/;
const bwrapSupported =
  process.platform === 'linux' &&
  // The plain launch every Bubblewrap test gates on: a host that runs it but cannot lock user
  // namespaces must fail these tests, not skip them.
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

test('the Bubblewrap availability probe asks for the same user-namespace lock the launch uses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sk-userns-probe-'));
  try {
    const argvFile = join(root, 'argv');
    const fakeBwrap = join(root, 'bwrap');
    await writeFile(fakeBwrap, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\n`, {
      mode: 0o700,
    });
    const verdict = await probeProcessSandbox({
      platform: 'linux',
      bwrapExecutable: fakeBwrap,
    });
    expect(verdict).toEqual({ available: true, backend: 'bwrap', executable: fakeBwrap });
    const argv = (await readFile(argvFile, 'utf8')).split('\n');
    expect(argv).toContain('--unshare-user');
    expect(argv).toContain('--disable-userns');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe.skipIf(!bwrapSupported)(
  'a sandboxed process cannot create a user namespace',
  () => {
    test('session backend: unshare -U is refused while an ordinary command runs', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sk-userns-backend-'));
      try {
        const backend = await createBubblewrapSandboxBackend({
          stateDirectory: root,
          onBrokerError: console.error,
        });
        const template = await backend.prewarm({ template: 'userns' });
        const handle = await backend.create({
          template: template.templateKey,
          network: 'deny-all',
        });
        try {
          const ordinary = await handle.session.run({ executable: '/usr/bin/true' });
          expect(ordinary.exitCode).toBe(0);
          const nested = await handle.session.run({
            executable: UNSHARE,
            args: ['-U', '/usr/bin/true'],
          });
          expect(nested.exitCode).not.toBe(0);
          expect(nested.stderr).toMatch(NESTED_REFUSED);
        } finally {
          await handle.delete();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test('process sandbox as the test user: unshare -U is refused while an ordinary command runs', async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sk-userns-process-'));
      try {
        const sandbox = createProcessSandbox({ profile: 'workspace-strict', workspace });
        const run = async (executable: string, args: string[]) => {
          const wrapped = await sandbox.wrapCommand({
            executable,
            args,
            cwd: workspace,
            env: {},
          });
          return runNativeCommand({
            executable: wrapped.executable,
            args: [...wrapped.args],
            cwd: wrapped.cwd,
            env: { ...wrapped.env },
            envPolicy: 'declared-only',
            capture: true,
            maxOutputBytes: 64 * 1024,
            timeoutMs: 15_000,
            onLeaderStarted: trackGroupLeader,
          });
        };
        expect((await run('/usr/bin/true', [])).exitCode).toBe(0);
        const nested = await run(UNSHARE, ['-U', '/usr/bin/true']);
        expect(nested.exitCode).not.toBe(0);
        expect(new TextDecoder().decode(nested.stderr)).toMatch(NESTED_REFUSED);
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    });

    test('process sandbox as an unprivileged user: unshare -U is refused while an ordinary command runs', async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sk-userns-nobody-'));
      try {
        // The unprivileged user binds the workspace itself, so it must be able to reach it.
        await chmod(workspace, 0o777);
        const sandbox = createProcessSandbox({ profile: 'workspace-strict', workspace });
        const run = async (executable: string, args: string[]) => {
          const wrapped = await sandbox.wrapCommand({
            executable,
            args,
            cwd: workspace,
            env: {},
          });
          return spawnSync(wrapped.executable, wrapped.args, {
            cwd: wrapped.cwd,
            env: {},
            encoding: 'utf8',
            timeout: 15_000,
            ...unprivilegedSpawnIds(),
          });
        };
        const ordinary = await run('/usr/bin/id', ['-u']);
        expect(ordinary.status).toBe(0);
        expect(ordinary.stdout.trim()).toBe(
          String(unprivilegedSpawnIds().uid ?? process.getuid?.()),
        );
        const nested = await run(UNSHARE, ['-U', '/usr/bin/true']);
        expect(nested.status).not.toBe(0);
        expect(nested.stderr).toMatch(NESTED_REFUSED);
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    });
  },
);
