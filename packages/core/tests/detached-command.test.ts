import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  probeWorkBoundary,
  startDetachedCommand,
} from '../src/entrypoints/service-host/work';
import { runNativeCommand } from '../src/process/command';
import { startDetachedWith, stoppingManager } from '../src/service-host/work/detached';
import { createFakeWorkHost } from './support/fake-work-host';
import { trackProcess } from './support/process-reaper';

let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sk-detached-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Waits for the file to hold `text`, and gives what it holds. */
async function holding(path: string, text: string, budgetMs = 5_000): Promise<string> {
  const deadline = performance.now() + budgetMs;
  for (;;) {
    const written = readFileSync(path, 'utf8');
    if (written.includes(text) || performance.now() > deadline) return written;
    await Bun.sleep(20);
  }
}

test('goes on when the process that started it and its group are killed', async () => {
  const log = join(root, 'update.log');
  writeFileSync(log, 'from an earlier update');
  chmodSync(log, 0o640);
  const owner = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'fixtures/detached-owner.ts'), log],
    { stdout: 'pipe', stderr: 'inherit', detached: true },
  );
  trackProcess(owner.pid);
  const pid = Number(await new Response(owner.stdout).text());
  trackProcess(pid);
  expect(pid).toBeGreaterThan(0);
  await owner.exited;
  try {
    process.kill(-owner.pid, 'SIGKILL');
  } catch {
    // Nobody was left in its group.
  }
  expect(await holding(log, 'last')).toBe('first\nsecond\nlast\n');
  // Whoever made the file has decided who reads it; a new one is closed.
  expect(statSync(log).mode & 0o777).toBe(0o640);
  const fresh = join(root, 'fresh.log');
  await startDetachedWith(createFakeWorkHost().host, {
    executable: '/bin/true',
    outputPath: fresh,
  });
  expect(statSync(fresh).mode & 0o777).toBe(0o600);
});

test('says when there is no such program, and refuses an option it cannot honour', async () => {
  await expect(
    startDetachedWith(createFakeWorkHost().host, { executable: join(root, 'none') }),
  ).rejects.toMatchObject({ code: 'COMMAND_UNAVAILABLE' });
  await expect(
    startDetachedCommand({
      executable: '/bin/true',
      // @ts-expect-error: nobody is left who could stop it
      timeoutMs: 1,
    }),
  ).rejects.toThrow('timeoutMs');
});

/** A host whose own control group is `path`. */
const inUnit = (path: string, uid = 0) =>
  createFakeWorkHost({ uid, files: new Map([['/proc/self/cgroup', `0::${path}\n`]]) });

test('knows which manager would stop it with the service', async () => {
  for (const [path, manager] of [
    ['/system.slice/home.service', 'system'],
    ['/system.slice/home.service/worker', 'system'],
    ['/system.slice/agent-1.scope', 'system'],
    ['/user.slice/user-7.slice/user@7.service/app.slice/home.service', 'user'],
    ['/user.slice/user-7.slice/session-3.scope', undefined],
    ['/user.slice/user-7.slice', undefined],
    ['/', undefined],
  ] as const)
    expect([path, await stoppingManager(inUnit(path).host)]).toEqual([path, manager]);
});

test('does not start what would end with the service', async () => {
  const log = join(root, 'update.log');
  const command = { executable: '/bin/sh', args: ['-c', 'echo ran'], outputPath: log };
  const service = '/system.slice/home.service';
  const old = inUnit(service);
  old.state.answer = () => ({ exitCode: 0, stdout: 'systemd 235 (235)\n', stderr: '' });
  await expect(startDetachedWith(old.host, command)).rejects.toMatchObject({
    reason: 'systemd-too-old',
  });
  // Another account may not ask the system manager, and has no manager of its own here.
  await expect(startDetachedWith(inUnit(service, 7).host, command)).rejects.toMatchObject(
    { reason: 'user-manager-unreachable' },
  );
  expect(existsSync(log)).toBe(false);
});

const real = await probeWorkBoundary({
  ...{ kind: 'transient-scope', manager: 'system', slice: 'system.slice' },
});
test.skipIf(real.state !== 'available')(
  'goes on when systemd stops the service that started it',
  async () => {
    const run = (name: string, args: string[]) =>
      runNativeCommand({
        ...{ executable: `/usr/bin/${name}`, args, timeoutMs: 20_000 },
        env: { PATH: '/usr/bin:/bin' },
      });
    const fixture = join(import.meta.dir, 'fixtures/detached-owner.ts');
    const outlived = async (way: 'service' | 'plain') => {
      const unit = `stitchkit-test-detached-${process.pid}-${way}.service`;
      const log = join(root, `${way}.log`);
      writeFileSync(log, '');
      try {
        const service = [`--unit=${unit}`, '--collect', '--quiet', '--'];
        const program = [process.execPath, fixture, log, way];
        expect((await run('systemd-run', [...service, ...program])).exitCode).toBe(0);
        expect(await holding(log, 'first')).toBe('first\n');
      } finally {
        await run('systemctl', ['stop', unit]);
      }
      return holding(log, 'last', way === 'plain' ? 1_500 : undefined);
    };
    expect(await Promise.all([outlived('service'), outlived('plain')])).toEqual([
      'first\nsecond\nlast\n',
      'first\n',
    ]);
  },
  20_000,
);
