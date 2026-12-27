import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLANG_PATH,
  compileMacosLauncher,
  LAUNCHER_EXIT_NOT_LAUNCHD,
  type MacosCommandRunner,
  MacosLauncherError,
  renderMacosLauncherSource,
} from '../src/entrypoints/service-host/macos';

describe('service-host/macos C11 launcher generation and compilation', () => {
  test('encodes every string as C byte arrays (zero raw string injection), uses posix_spawn, enforces getppid()==1, and ignores runtime argv by default', () => {
    const hostileArg = '"); system("evil"); /* \\ \n';
    const source = renderMacosLauncherSource({
      targetExecutable: '/Users/example-user/.local/bin/daemon',
      fixedArgs: ['--flag', hostileArg],
      workingDirectory: '/Users/example-user/work',
      envOverrides: {
        B_VAR: 'two',
        A_VAR: 'one"/*injected*/',
      },
    });

    expect(source).not.toContain('system("evil")');
    expect(source).not.toContain('/Users/example-user/.local/bin/daemon');
    expect(source).not.toContain('posix_spawnp');
    expect(source).not.toContain('POSIX_SPAWN_SETEXEC');
    expect(source).not.toContain('responsibility_spawnattrs_setdisclaim');

    expect(source).toContain('#define _DARWIN_C_SOURCE');
    expect(source).toContain('#define _POSIX_C_SOURCE 200809L');
    expect(source).toContain('int saved_errno = errno;');
    expect(source).toContain('errno = saved_errno;');
    expect(source).toContain(
      'posix_spawn(&child, program, NULL, &attr, child_argv, environ)',
    );
    expect(source).toContain(`if (getppid() != 1) return ${LAUNCHER_EXIT_NOT_LAUNCHD};`);
    expect(source).toContain('(void)argc;');
    expect(source).toContain('(void)argv;');
    expect(source).toContain('if (chdir(k_working_dir) != 0)');
    expect(source).toContain('if (setenv(k_env_key_0, k_env_val_0, 1) != 0)');
  });

  test('gives the program the arguments of its commands, and runs without launchd when told so', () => {
    const source = renderMacosLauncherSource({
      targetExecutable: '/bin/echo',
      fixedArgs: ['hello'],
      commands: [[{ any: 'word' }]],
      requireLaunchdParent: false,
    });

    expect(source).not.toContain('getppid() != 1');
    expect(source).toContain('calloc(2u + extra_argc + 1u, sizeof(char *))');
    expect(source).toContain('argv[1 + (int)i]');
  });

  test.skipIf(!Bun.which('cc'))(
    'ends the way its program ended, and hands it the signals it gets',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'sk-launcher-'));
      try {
        const start = (script: string) => {
          const file = join(root, 'launcher');
          const source = renderMacosLauncherSource({
            targetExecutable: '/bin/sh',
            fixedArgs: ['-c', script, 'program'],
            commands: [['one', 'two words']],
            requireLaunchdParent: false,
          });
          writeFileSync(`${file}.c`, source);
          const strict = ['-std=c11', '-D_GNU_SOURCE', '-Wall', '-Wextra', '-Werror'];
          const built = Bun.spawnSync(['cc', ...strict, `${file}.c`, '-o', file]);
          expect(built.stderr.toString()).toBe('');
          return Bun.spawn([file, 'one', 'two words'], { stdout: 'pipe' });
        };
        const plain = start('echo "$1,$2"; exit 3');
        expect(await new Response(plain.stdout).text()).toBe('one,two words\n');
        expect(await plain.exited).toBe(3);
        const killed = start('kill -KILL $$');
        await killed.exited;
        expect(killed.signalCode).toBe('SIGKILL');
        const told = start('trap "exit 5" USR1; echo up; while :; do sleep 0.05; done');
        await told.stdout.getReader().read();
        told.kill('SIGUSR1');
        expect(await told.exited).toBe(5);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test('takes the program at the start only when nothing is written into it', () => {
    const own = { commands: 'any' as const, programIdentifiers: ['com.example.program'] };
    for (const config of [
      {},
      { fixedArgs: ['serve'], commands: 'any' as const },
      { commands: 'any' as const },
      { ...own, programIdentifiers: [] },
      { ...own, programIdentifiers: ['com.example" or anchor apple'] },
      // macOS would take such a program for the app.
      { ...own, appIdentifier: 'com.example.program' },
      { ...own, otherTeams: ['short'] },
      { targetExecutable: '/bin/echo', otherTeams: ['A1B2C3D4E5'] },
      { targetExecutable: '/bin/echo', programIdentifiers: own.programIdentifiers },
    ])
      expect(() => renderMacosLauncherSource(config)).toThrow(MacosLauncherError);
    expect(renderMacosLauncherSource(own)).toContain(
      'return supervise(argv[1], &argv[1]);',
    );
  });

  test('enforces strict I10 validation limits on targetExecutable, fixedArgs, and envOverrides', () => {
    expect(() =>
      renderMacosLauncherSource({ targetExecutable: 'relative/path' }),
    ).toThrow(MacosLauncherError);
    expect(() =>
      renderMacosLauncherSource({ targetExecutable: '/usr/bin/true\0bad' }),
    ).toThrow(MacosLauncherError);
    expect(() =>
      renderMacosLauncherSource({
        targetExecutable: '/usr/bin/true',
        fixedArgs: Array.from({ length: 65 }, (_, i) => String(i)),
      }),
    ).toThrow(MacosLauncherError);
    expect(() =>
      renderMacosLauncherSource({
        targetExecutable: '/usr/bin/true',
        envOverrides: { 'BAD=KEY': 'value' },
      }),
    ).toThrow(MacosLauncherError);
    expect(() =>
      renderMacosLauncherSource({
        targetExecutable: '/usr/bin/true',
        envOverrides: Object.fromEntries(
          Array.from({ length: 65 }, (_, i) => [`K_${i}`, 'v']),
        ),
      }),
    ).toThrow(MacosLauncherError);
  });

  test('compileMacosLauncher makes one universal launcher for an older system', async () => {
    const calls: string[][] = [];
    const runCommand = async (executable: string, args: readonly string[]) => {
      calls.push([executable, ...args]);
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    await compileMacosLauncher({
      config: { commands: [['serve']], programIdentifiers: ['com.example.program'] },
      architectures: ['arm64', 'x86_64'],
      minimumSystemVersion: '14.0',
      outputPath: join(tmpdir(), 'launcher'),
      runner: { runCommand },
    });
    expect(calls[0]?.join(' ')).toContain(
      '-arch arm64 -arch x86_64 -mmacosx-version-min=14.0 -framework Security',
    );
  });

  test('compileMacosLauncher invokes /usr/bin/clang with strict C11 hardening flags and cleans up temp staging', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-macos-launcher-test-'));
    try {
      const outputPath = join(dir, 'launcher');
      let seenTempSource = '';
      const calls: Array<{ exe: string; args: readonly string[] }> = [];
      const runner: MacosCommandRunner = {
        async runCommand(exe, args) {
          calls.push({ exe, args });
          seenTempSource = args[args.length - 1] ?? '';
          await writeFile(outputPath, 'fake-mach-o', 'utf8');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };

      const compiled = await compileMacosLauncher({
        config: { targetExecutable: '/Users/example-user/bin/daemon' },
        outputPath,
        arch: 'arm64',
        runner,
      });

      expect(compiled.outputPath).toBe(outputPath);
      expect(compiled.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(calls[0]?.exe).toBe(CLANG_PATH);
      expect(calls[0]?.args.slice(0, 9)).toEqual([
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-fstack-protector-strong',
        '-arch',
        'arm64',
        '-o',
      ]);
      // Temporary C source directory must be cleaned up after compilation
      await expect(stat(seenTempSource)).rejects.toThrow();

      // Explicit sourcePath is written verbatim, passed to clang, and preserved after compilation
      const explicitSourcePath = join(dir, 'custom-launcher.c');
      const explicitOutputPath = join(dir, 'custom-launcher');
      const explicitCalls: Array<{ exe: string; args: readonly string[] }> = [];
      const explicitRunner: MacosCommandRunner = {
        async runCommand(exe, args) {
          explicitCalls.push({ exe, args });
          await writeFile(explicitOutputPath, 'fake-mach-o-explicit', 'utf8');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      };
      const explicitConfig = { targetExecutable: '/Users/example-user/bin/daemon' };
      const compiledExplicit = await compileMacosLauncher({
        config: explicitConfig,
        outputPath: explicitOutputPath,
        sourcePath: explicitSourcePath,
        runner: explicitRunner,
      });
      expect(compiledExplicit.outputPath).toBe(explicitOutputPath);
      expect(explicitCalls[0]?.exe).toBe(CLANG_PATH);
      expect(explicitCalls[0]?.args.at(-1)).toBe(explicitSourcePath);
      expect(await readFile(explicitSourcePath, 'utf8')).toBe(
        renderMacosLauncherSource(explicitConfig),
      );

      // Compile failure throws MacosLauncherError('COMPILE_FAILED')
      const failingRunner: MacosCommandRunner = {
        async runCommand() {
          return { exitCode: 1, stdout: '', stderr: 'clang error: syntax error' };
        },
      };
      await expect(
        compileMacosLauncher({
          config: { targetExecutable: '/Users/example-user/bin/daemon' },
          outputPath,
          runner: failingRunner,
        }),
      ).rejects.toMatchObject({ code: 'COMPILE_FAILED' });

      // Rejects relative or newline-bearing sourcePath / outputPath
      await expect(
        compileMacosLauncher({
          config: { targetExecutable: '/Users/example-user/bin/daemon' },
          outputPath,
          sourcePath: 'relative/launcher.c',
          runner,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      await expect(
        compileMacosLauncher({
          config: { targetExecutable: '/Users/example-user/bin/daemon' },
          outputPath,
          sourcePath: '/tmp/bad\nlauncher.c',
          runner,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      await expect(
        compileMacosLauncher({
          config: { targetExecutable: '/Users/example-user/bin/daemon' },
          outputPath: '/tmp/bad\rlauncher',
          runner,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
