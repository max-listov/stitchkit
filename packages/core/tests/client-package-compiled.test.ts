import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { runNativeCommand } from '../src/entrypoints/process';
import { resolveClientTscCommand } from '../src/files/client-package';
import { ClientPackageError } from '../src/files/client-package-contract';
import { TSC, writeFiles } from './support/client-package-fixture';
import { reapAfterEachTest, trackGroupLeader } from './support/process-reaper';

const CORE_ROOT = resolve(import.meta.dir, '..');
const PACKAGING_ENTRY = join(CORE_ROOT, 'src/entrypoints/files/packaging.ts');
const POSIX = process.platform === 'linux' || process.platform === 'darwin';
const TYPESCRIPT_VERSION = z
  .object({ version: z.string() })
  .parse(
    JSON.parse(readFileSync(join(dirname(dirname(TSC)), 'package.json'), 'utf8')),
  ).version;

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const TscProbeRecordSchema = z.object({
  args: z.array(z.string()),
  hasBunBeBun: z.boolean(),
  bunBeBun: z.string().nullable(),
});

const BuildReportSchema = z.object({
  tarball: z.string(),
  exports: z.record(z.string(), z.array(z.string())),
  typescript: z.string(),
  runtimes: z.array(z.string()),
  resolutions: z.array(z.string()),
});

function sanitizedEnv(
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key !== 'BUN_BE_BUN' && value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

describe('resolveClientTscCommand', () => {
  test('sets BUN_BE_BUN=1 for POSIX, Windows, and --bytecode virtual Bun entries', async () => {
    const posix = await resolveClientTscCommand({
      root: CORE_ROOT,
      execPath: '/usr/local/bin/compiled-app',
      moduleUrl: pathToFileURL('/$bunfs/root/compiled-app').href,
      bunMain: '/$bunfs/root/compiled-app',
    });
    expect(posix).toEqual({
      executable: '/usr/local/bin/compiled-app',
      args: [TSC],
      env: { BUN_BE_BUN: '1' },
    });

    const windows = await resolveClientTscCommand({
      root: CORE_ROOT,
      execPath: 'C:\\app\\compiled-app.exe',
      moduleUrl: pathToFileURL('/build/src/entry.ts').href,
      bunMain: 'B:\\~BUN\\root\\compiled-app.exe',
    });
    expect(windows).toEqual({
      executable: 'C:\\app\\compiled-app.exe',
      args: [TSC],
      env: { BUN_BE_BUN: '1' },
    });

    // Under `--bytecode`, `import.meta.url` stays at the build-time path while `Bun.main` is virtual.
    const bytecode = await resolveClientTscCommand({
      root: CORE_ROOT,
      execPath: '/opt/app/bytecode-bin',
      moduleUrl: pathToFileURL('/build/packages/core/src/files/client-package.ts').href,
      bunMain: '/$bunfs/root/bytecode-bin',
    });
    expect(bytecode).toEqual({
      executable: '/opt/app/bytecode-bin',
      args: [TSC],
      env: { BUN_BE_BUN: '1' },
    });
  });

  test('omits BUN_BE_BUN under uncompiled Bun and Node', async () => {
    const bun = await resolveClientTscCommand({
      root: CORE_ROOT,
      execPath: '/usr/local/bin/bun',
      moduleUrl: pathToFileURL('/opt/app/src/client-package.ts').href,
      bunMain: '/opt/app/src/main.ts',
    });
    expect(bun).toEqual({ executable: '/usr/local/bin/bun', args: [TSC] });
    expect(Object.hasOwn(bun, 'env')).toBe(false);

    const node = await resolveClientTscCommand({
      root: CORE_ROOT,
      execPath: '/usr/bin/node',
      moduleUrl: pathToFileURL('/opt/app/dist/client-package.mjs').href,
      bunMain: undefined,
    });
    expect(node).toEqual({ executable: '/usr/bin/node', args: [TSC] });
    expect(Object.hasOwn(node, 'env')).toBe(false);
  });

  test('explicit tsc bypasses typescript resolution and omits BUN_BE_BUN even under virtual Bun.main', async () => {
    const missingRoot = join(tmpdir(), 'stitchkit-no-typescript-root');
    const explicit = await resolveClientTscCommand({
      root: missingRoot,
      explicitTsc: '/custom/bin/tsc',
      execPath: '/opt/app/compiled-bin',
      moduleUrl: pathToFileURL('/build/src/entry.ts').href,
      bunMain: '/$bunfs/root/compiled-bin',
    });
    expect(explicit).toEqual({ executable: '/custom/bin/tsc' });
    expect(Object.hasOwn(explicit, 'env')).toBe(false);

    // Negative control: without explicitTsc, the same root fails resolving `typescript`.
    const missing = await resolveClientTscCommand({
      root: missingRoot,
      execPath: '/opt/app/compiled-bin',
      moduleUrl: pathToFileURL('/build/src/entry.ts').href,
      bunMain: '/$bunfs/root/compiled-bin',
    }).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(ClientPackageError);
    if (missing instanceof ClientPackageError) expect(missing.reason).toBe('install');
  });
});

describe.skipIf(!POSIX)('buildClientPackage compiled binary integration', () => {
  let root: string;
  reapAfterEachTest();
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'stitchkit-client-compiled-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function runnerSource(): string {
    return `
import { join } from 'node:path';
import { buildClientPackage } from ${JSON.stringify(PACKAGING_ENTRY)};

const mode = process.argv[2];
if (mode !== 'run-build' && mode !== 'run-explicit-tsc') {
  process.stderr.write('COMPILED_SELF_REEXEC:' + JSON.stringify(process.argv.slice(2)) + '\\n');
  process.exit(42);
}

async function main() {
  const project = process.argv[3];
  const outDir = process.argv[4];
  const explicitTsc = process.argv[5];
  if (!project || !outDir) {
    process.stderr.write('missing project or outDir\\n');
    process.exitCode = 64;
    return;
  }

  const built = await buildClientPackage({
    name: '@example/compiled-client',
    version: '1.0.0',
    entries: { '.': join(project, 'src/index.ts') },
    tsconfig: join(project, 'tsconfig.json'),
    outDir,
    timeoutMs: 45_000,
    ...(mode === 'run-explicit-tsc' && explicitTsc ? { executables: { tsc: explicitTsc } } : {}),
    proof: { exports: { '.': ['greet'] } },
  });

  process.stdout.write(
    JSON.stringify({
      tarball: built.tarball,
      exports: built.exports,
      typescript: built.proof.typescript,
      runtimes: built.proof.runtimes,
      resolutions: built.proof.resolutions,
    }) + '\\n',
  );
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;
  }

  async function createBareFixture(name: string): Promise<{
    project: string;
    outDir: string;
    probeFile: string;
    proxyTsc: string;
  }> {
    const base = join(root, name);
    const project = join(base, 'project');
    const outDir = join(base, 'out');
    const probeFile = join(base, 'tsc-probe.jsonl');
    const proxyTsc = join(project, 'node_modules/typescript/bin/tsc');

    await writeFiles(project, {
      'tsconfig.json': `${JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'Preserve',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          types: [],
        },
        include: ['src'],
      })}\n`,
      'src/index.ts': "export const greet = (name: string): string => 'hello ' + name;\n",
      'node_modules/typescript/package.json': `${JSON.stringify({
        name: 'typescript',
        version: TYPESCRIPT_VERSION,
        type: 'module',
      })}\n`,
      'node_modules/typescript/bin/tsc':
        "import { appendFileSync } from 'node:fs';\n" +
        "import { pathToFileURL } from 'node:url';\n" +
        `appendFileSync(${JSON.stringify(probeFile)}, JSON.stringify({\n` +
        '  args: process.argv.slice(2),\n' +
        "  hasBunBeBun: Object.hasOwn(process.env, 'BUN_BE_BUN'),\n" +
        '  bunBeBun: process.env.BUN_BE_BUN ?? null,\n' +
        "}) + '\\n');\n" +
        `await import(pathToFileURL(${JSON.stringify(TSC)}).href);\n`,
    });
    await mkdir(outDir, { recursive: true });
    return { project, outDir, probeFile, proxyTsc };
  }

  async function compileRunner(
    name: string,
    options?: { readonly bytecode?: boolean },
  ): Promise<string> {
    const entry = join(root, `${name}.ts`);
    const outfile = join(root, name);
    await writeFile(entry, runnerSource());
    const compiled = await runNativeCommand({
      executable: process.execPath,
      args: [
        'build',
        '--compile',
        ...(options?.bytecode ? ['--bytecode'] : []),
        entry,
        '--outfile',
        outfile,
      ],
      // Bun keeps its unfinished program where it runs.
      cwd: root,
      envPolicy: 'declared-only',
      env: sanitizedEnv(),
      timeoutMs: 90_000,
      capture: true,
      maxOutputBytes: 4 * 1024 * 1024,
      onLeaderStarted: trackGroupLeader,
    });
    if (compiled.exitCode !== 0) {
      throw new Error(
        `bun build --compile failed (${compiled.exitCode}): ${decode(compiled.stderr)}`,
      );
    }
    return outfile;
  }

  function runChild(executable: string, args: readonly string[]) {
    return runNativeCommand({
      executable,
      args: [...args],
      envPolicy: 'declared-only',
      env: sanitizedEnv(),
      timeoutMs: 90_000,
      capture: true,
      maxOutputBytes: 4 * 1024 * 1024,
      onLeaderStarted: trackGroupLeader,
    });
  }

  async function assertBuildSucceeded(
    result: Awaited<ReturnType<typeof runChild>>,
    probeFile: string,
    expectedBunBeBun: boolean,
  ): Promise<void> {
    const stderr = decode(result.stderr);
    const stdout = decode(result.stdout);
    expect(result.exitCode, `stderr:\n${stderr}\nstdout:\n${stdout}`).toBe(0);
    const report = BuildReportSchema.parse(JSON.parse(stdout.trim()));
    expect(existsSync(report.tarball)).toBe(true);
    expect(report.exports['.']).toEqual(['greet']);
    expect(report.runtimes).toEqual(['node', 'bun']);
    expect(report.resolutions).toEqual(['bundler', 'NodeNext']);
    expect(report.typescript.length).toBeGreaterThan(0);

    const records = (await readFile(probeFile, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => TscProbeRecordSchema.parse(JSON.parse(line)));
    expect(records).toHaveLength(4);
    expect(records[0]?.args[0]).toBe('-p');
    expect(records[0]?.args[1]?.endsWith('/tsconfig.json')).toBe(true);
    expect(records[1]?.args).toEqual(['--version']);
    expect(records[2]?.args).toEqual(['-p', 'tsconfig.bundler.json']);
    expect(records[3]?.args).toEqual(['-p', 'tsconfig.nodenext.json']);
    for (const record of records) {
      expect(record.hasBunBeBun).toBe(expectedBunBeBun);
      expect(record.bunBeBun).toBe(expectedBunBeBun ? '1' : null);
    }
  }

  test('negative control and plain bun build --compile pass BUN_BE_BUN=1 to all 4 tsc invocations', async () => {
    const binary = await compileRunner('plain-compiled-app');
    const fixture = await createBareFixture('plain-compiled');

    // Negative control: executing the compiled binary on the tsc script without BUN_BE_BUN
    // re-executes the compiled entrypoint instead of running tsc.
    const selfReexec = await runChild(binary, [fixture.proxyTsc, '--version']);
    expect(selfReexec.exitCode).toBe(42);
    expect(decode(selfReexec.stderr)).toContain('COMPILED_SELF_REEXEC:');
    expect(existsSync(fixture.probeFile)).toBe(false);

    const built = await runChild(binary, ['run-build', fixture.project, fixture.outDir]);
    await assertBuildSucceeded(built, fixture.probeFile, true);
  }, 120_000);

  test('bun build --compile --bytecode passes BUN_BE_BUN=1 to all 4 tsc invocations', async () => {
    const binary = await compileRunner('bytecode-compiled-app', { bytecode: true });
    const fixture = await createBareFixture('bytecode-compiled');

    const selfReexec = await runChild(binary, [fixture.proxyTsc, '--version']);
    expect(selfReexec.exitCode).toBe(42);
    expect(decode(selfReexec.stderr)).toContain('COMPILED_SELF_REEXEC:');
    expect(existsSync(fixture.probeFile)).toBe(false);

    const built = await runChild(binary, ['run-build', fixture.project, fixture.outDir]);
    await assertBuildSucceeded(built, fixture.probeFile, true);
  }, 120_000);

  test('compiled binary with explicit executables.tsc does not inject BUN_BE_BUN', async () => {
    const binary = await compileRunner('explicit-tsc-compiled-app');
    const fixture = await createBareFixture('explicit-tsc');
    const explicitWrapper = join(root, 'explicit-tsc.sh');
    await writeFile(
      explicitWrapper,
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fixture.proxyTsc)} "$@"\n`,
    );
    await chmod(explicitWrapper, 0o755);

    const built = await runChild(binary, [
      'run-explicit-tsc',
      fixture.project,
      fixture.outDir,
      explicitWrapper,
    ]);
    await assertBuildSucceeded(built, fixture.probeFile, false);
  }, 120_000);

  test('uncompiled bun and uncompiled node succeed without injecting BUN_BE_BUN', async () => {
    const runnerTs = join(root, 'uncompiled-runner.ts');
    await writeFile(runnerTs, runnerSource());

    const bunFixture = await createBareFixture('uncompiled-bun');
    const bunRun = await runChild(process.execPath, [
      runnerTs,
      'run-build',
      bunFixture.project,
      bunFixture.outDir,
    ]);
    await assertBuildSucceeded(bunRun, bunFixture.probeFile, false);

    const nodeBundleDir = join(root, 'node-bundle');
    const bundled = await Bun.build({
      entrypoints: [runnerTs],
      outdir: nodeBundleDir,
      target: 'node',
      format: 'esm',
      naming: 'runner.mjs',
    });
    expect(bundled.success).toBe(true);

    const nodeFixture = await createBareFixture('uncompiled-node');
    const nodeRun = await runChild('node', [
      join(nodeBundleDir, 'runner.mjs'),
      'run-build',
      nodeFixture.project,
      nodeFixture.outDir,
    ]);
    await assertBuildSucceeded(nodeRun, nodeFixture.probeFile, false);
  }, 120_000);
});
