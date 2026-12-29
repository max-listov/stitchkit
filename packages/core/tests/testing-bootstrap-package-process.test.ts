import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { probeBootstrapPackageProcess } from '../src/entrypoints/testing';
import { reapAfterEachTest, trackPidFile } from './support/process-reaper';
import { processAlive } from './support/process-state';

const SRC = resolve(import.meta.dir, '../src');
const POSIX = process.platform === 'linux' || process.platform === 'darwin';

async function buildBundle(dir: string, name: string, source: string): Promise<string> {
  const srcFile = join(dir, `${name}.ts`);
  const outDir = join(dir, `${name}-out`);
  await writeFile(srcFile, source, 'utf8');
  const built = await Bun.build({
    entrypoints: [srcFile],
    outdir: outDir,
    target: 'bun',
  });
  expect(built.success).toBe(true);
  return join(outDir, `${name}.js`);
}

async function compileBinary(dir: string, name: string, source: string): Promise<string> {
  const srcFile = join(dir, `${name}.ts`);
  const outFile = join(dir, name);
  await writeFile(srcFile, source, 'utf8');
  // compiles-in: the temporary folder of the test, which goes with it.
  const result = Bun.spawnSync(
    [process.execPath, 'build', '--compile', srcFile, '--outfile', outFile],
    { cwd: dir, stdout: 'pipe', stderr: 'pipe' },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `bun build --compile failed (${result.exitCode}): ${result.stderr.toString()}`,
    );
  }
  return outFile;
}

describe.skipIf(!POSIX)('probeBootstrapPackageProcess (stitchkit/testing)', () => {
  reapAfterEachTest();
  let root = '';
  let workDir = '';
  let bootstrappedBundle = '';
  let unbootstrappedBundle = '';
  let compiledBinary = '';

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'stitchkit-probe-bootstrap-'));
    workDir = await mkdtemp(join(root, 'work-'));
    const bootstrapImport = JSON.stringify(join(SRC, 'entrypoints/process/bootstrap.ts'));

    bootstrappedBundle = await buildBundle(
      root,
      'bootstrapped',
      `import { bootstrapPackageProcess } from ${bootstrapImport};
if (!bootstrapPackageProcess()) {
  console.error('application startup ran');
  process.exit(99);
}
`,
    );

    unbootstrappedBundle = await buildBundle(
      root,
      'unbootstrapped',
      `console.log('application dispatcher ran');
process.exit(64);
`,
    );

    compiledBinary = await compileBinary(
      root,
      'compiled-entry',
      `import { bootstrapPackageProcess } from ${bootstrapImport};
if (!bootstrapPackageProcess()) {
  console.error('compiled application startup ran');
  process.exit(99);
}
`,
    );
  }, 120_000);

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test('verifies a built JS bundle isolates bootstrapPackageProcess and forwards args, cwd and env', async () => {
    const realWorkDir = await realpath(workDir);
    const result = await probeBootstrapPackageProcess({
      entry: bootstrappedBundle,
      kind: 'module',
      executable: '/bin/sh',
      args: [
        '-c',
        'printf "%s|%s|%s|%s" "$1" "$(pwd -P)" "$PROBE_MARKER" "$__STITCHKIT_CARRIES"',
        'sh',
        'arg-one',
      ],
      cwd: workDir,
      env: {
        PATH: '/usr/bin:/bin',
        PROBE_MARKER: 'delivered',
        BUN_OPTIONS: '--nonexistent-flag-for-target-only',
      },
      timeoutMs: 15_000,
    });

    expect(result.outcome).toBe('started');
    if (result.outcome !== 'started') return;
    expect(result.commandPid).toBeGreaterThan(0);
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(`arg-one|${realWorkDir}|delivered|`);
  });

  test('reports unavailable outcome when the guarded target executable does not exist', async () => {
    const result = await probeBootstrapPackageProcess({
      entry: bootstrappedBundle,
      executable: '/nonexistent-stitchkit-probe-target',
      args: ['-version'],
      env: { PATH: '/usr/bin:/bin' },
    });

    expect(result.outcome).toBe('unavailable');
    if (result.outcome !== 'unavailable') return;
    expect(result.exitCode).toBe(127);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe('');
    expect(result.code).toBe('ENOENT');
    expect(result.message.length).toBeGreaterThan(0);
  });

  test('preserves non-zero exit code and stderr from a started target command', async () => {
    const result = await probeBootstrapPackageProcess({
      entry: bootstrappedBundle,
      executable: '/bin/sh',
      args: ['-c', 'echo target-err >&2; exit 42'],
      env: { PATH: '/usr/bin:/bin' },
    });

    expect(result.outcome).toBe('started');
    if (result.outcome !== 'started') return;
    expect(result.exitCode).toBe(42);
    expect(result.signal).toBeNull();
    expect(result.stderr.trim()).toBe('target-err');
  });

  test('verifies a compiled executable directly with kind: "compiled"', async () => {
    const started = await probeBootstrapPackageProcess({
      entry: compiledBinary,
      kind: 'compiled',
      executable: '/bin/sh',
      args: ['-c', 'printf "compiled:%s" "$CHECK_VAR"'],
      env: { PATH: '/usr/bin:/bin', CHECK_VAR: 'ok' },
      timeoutMs: 15_000,
    });

    expect(started.outcome).toBe('started');
    if (started.outcome !== 'started') return;
    expect(started.commandPid).toBeGreaterThan(0);
    expect(started.exitCode).toBe(0);
    expect(started.signal).toBeNull();
    expect(started.stderr).toBe('');
    expect(started.stdout).toBe('compiled:ok');

    const missing = await probeBootstrapPackageProcess({
      entry: compiledBinary,
      kind: 'compiled',
      executable: '/nonexistent-stitchkit-compiled-target',
      env: { PATH: '/usr/bin:/bin' },
    });

    expect(missing.outcome).toBe('unavailable');
    if (missing.outcome !== 'unavailable') return;
    expect(missing.exitCode).toBe(127);
    expect(missing.code).toBe('ENOENT');
  }, 30_000);

  test('negative control: reports outcome "ignored" when the entry does not call bootstrapPackageProcess', async () => {
    const startedProbe = await probeBootstrapPackageProcess({
      entry: unbootstrappedBundle,
      executable: '/bin/echo',
      args: ['should-not-run'],
      env: { PATH: '/usr/bin:/bin' },
    });

    expect(startedProbe.outcome).toBe('ignored');
    expect(startedProbe.exitCode).toBe(64);
    expect(startedProbe.stdout.trim()).toBe('application dispatcher ran');

    const missingProbe = await probeBootstrapPackageProcess({
      entry: unbootstrappedBundle,
      executable: '/nonexistent-stitchkit-probe-target',
      env: { PATH: '/usr/bin:/bin' },
    });

    expect(missingProbe.outcome).toBe('ignored');
    expect(missingProbe.exitCode).toBe(64);
  });

  test('enforces timeoutMs and kills the guarded process group without survivors', async () => {
    const pidFile = join(root, 'timed-out.pid');
    trackPidFile(pidFile);
    await expect(
      probeBootstrapPackageProcess({
        entry: bootstrappedBundle,
        executable: '/bin/sh',
        args: ['-c', 'echo $$ > "$1"; sleep 30', 'sh', pidFile],
        env: { PATH: '/usr/bin:/bin' },
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/timed out/i);

    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      expect(processAlive(pid)).toBe(false);
    }
  });

  test('refuses invalid options and missing entry before spawning', async () => {
    await expect(
      probeBootstrapPackageProcess({
        entry: '',
        executable: '/bin/echo',
      }),
    ).rejects.toThrow(/entry/i);

    await expect(
      probeBootstrapPackageProcess({
        entry: bootstrappedBundle,
        executable: '',
      }),
    ).rejects.toThrow(/executable/i);

    await expect(
      probeBootstrapPackageProcess({
        entry: join(root, 'does-not-exist.js'),
        executable: '/bin/echo',
      }),
    ).rejects.toThrow(/ENOENT|no such file/i);

    await expect(
      probeBootstrapPackageProcess({
        entry: bootstrappedBundle,
        executable: '/bin/echo',
        timeoutMs: 0,
      }),
    ).rejects.toThrow(RangeError);

    await expect(
      probeBootstrapPackageProcess({
        entry: bootstrappedBundle,
        executable: '/bin/echo',
        timeoutMs: 2 ** 31,
      }),
    ).rejects.toThrow(RangeError);
  });
});
