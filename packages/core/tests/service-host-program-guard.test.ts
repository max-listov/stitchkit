/** The small guard beside a program: built with it, carried by an installation, and used by its commands. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { buildBunProgram, installProgram } from '../src/entrypoints/service-host';
import { installMacosProgram } from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';
import { nativeOwnerLossGuardBinaryPath } from '../src/process/native-guard';
import { keepFiles } from '../src/service-host/kept-files';
import { carryGuard, placeGuard } from '../src/service-host/program-guard';

const PACKAGE = join(import.meta.dir, '..');
const TEAM = 'A1B2C3D4E5';
/** Says what file the parent of its guarded command is. */
const PROGRAM = `
import { bootstrapPackageProcess } from ${JSON.stringify(join(PACKAGE, 'src/process/bootstrap.ts'))};
import { runNativeCommand } from ${JSON.stringify(join(PACKAGE, 'src/entrypoints/process.ts'))};
if (!bootstrapPackageProcess()) {
  const { stdout } = await runNativeCommand({
    executable: '/bin/sh',
    args: ['-c', 'readlink /proc/$PPID/exe'],
    ownerLoss: 'terminate',
    timeoutMs: 20_000,
    capture: true,
    maxOutputBytes: 4_096,
    stop: { target: 'group', graceMs: 0 },
  });
  process.stdout.write(stdout);
}
`;

let root = '';
const path = (...names: string[]) => join(root, ...names);
const shipped = nativeOwnerLossGuardBinaryPath('linux', 'x64') ?? '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-guard-')));
  writeFileSync(path('entry.ts'), PROGRAM);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A program and, with `guard`, the shipped guard with these last words beside it. */
function programAt(name: string, guard?: string): string {
  const program = path(name);
  mkdirSync(dirname(program), { recursive: true });
  writeFileSync(program, `program ${name}`);
  if (guard === undefined) return program;
  writeFileSync(
    `${program}-guard`,
    Buffer.concat([readFileSync(shipped), Buffer.from(guard)]),
    { mode: 0o755 },
  );
  return program;
}

describe('a program with a guard', () => {
  test.skipIf(process.platform !== 'linux')(
    'starts its commands by it, also from where it is installed',
    async () => {
      const entry = path('entry.ts');
      const parentOf = (program: string) =>
        Bun.spawnSync([program], { env: {}, timeout: 30_000 }).stdout.toString().trim();
      const without = await buildBunProgram({
        entry,
        outputPath: path('without', 'home'),
      });
      expect(without.guard).toBeNull();
      expect(readdirSync(path('without'))).toEqual(['home']);
      expect(parentOf(without.path)).toBe(without.path);

      const built = await buildBunProgram({
        ...{ entry, guard: true, outputPath: path('with', 'home') },
      });
      expect(built.guard).toBe(path('with', 'home-guard'));
      expect(readdirSync(path('with')).sort()).toEqual(['home', 'home-guard']);
      expect(statSync(path('with', 'home-guard')).size).toBeLessThan(200_000);
      expect(parentOf(built.path)).toBe(path('with', 'home-guard'));

      const place = path('bin', 'home');
      const install = () => installProgram({ source: built.path, path: place });
      expect((await install()).state).toBe('installed');
      expect(parentOf(place)).toBe(path('bin', 'home-guard'));
      expect((await install()).state).toBe('current');
      expect(readdirSync(path('bin')).sort()).toEqual(['home', 'home-guard']);
    },
    60_000,
  );

  test.each([
    ['arm64', 0x0100000c],
    ['x64', 0x01000007],
  ] as const)('ships for a Mac with %s', (architecture, processor) => {
    const file = nativeOwnerLossGuardBinaryPath('darwin', architecture);
    if (!file) throw new Error('the package has no guard for a Mac');
    const bytes = readFileSync(file);
    expect(bytes.readUInt32LE(0)).toBe(0xfeedfacf);
    expect(bytes.readUInt32LE(4)).toBe(processor);
    expect(bytes.length).toBeLessThan(200_000);
    // It leans on the system alone, and the folder it was built in is nobody's business.
    expect(bytes.toString('latin1').match(/\/[\w./-]+\.dylib/g)).toEqual([
      '/usr/lib/libSystem.B.dylib',
    ]);
    expect(bytes.includes('/home/')).toBe(false);
  });

  test('has one for a Mac when it is built elsewhere', async () => {
    const outputPath = path('mac-build', 'home');
    const target = 'bun-darwin-arm64';
    const entry = path('entry.ts');
    const built = await buildBunProgram({ entry, outputPath, target, guard: true });
    const own = nativeOwnerLossGuardBinaryPath('darwin', 'arm64') ?? '';
    expect(readFileSync(built.guard ?? '').equals(readFileSync(own))).toBe(true);
  }, 60_000);

  test('is built for the system that is named', async () => {
    const other = process.arch === 'x64' ? 'arm64' : 'x64';
    await placeGuard(
      nativeOwnerLossGuardBinaryPath('linux', other) ?? '',
      path('of-other'),
      undefined,
    );
    // The processor stands in the header of the file.
    const machine = readFileSync(path('of-other-guard')).readUInt16LE(18);
    expect(machine).toBe(other === 'arm64' ? 183 : 62);
  });
});

describe('an installation', () => {
  test('changes the guard with the program and takes away one that is no more', async () => {
    const one = programAt('one/home', 'one');
    const two = programAt('two/home', 'two');
    const none = programAt('none/home');
    const place = path('placed', 'home');
    const guard = () => readFileSync(`${place}-guard`).subarray(-3).toString();
    const install = async (source: string) =>
      (await installProgram({ source, path: place })).state;
    expect(await install(one)).toBe('installed');
    expect(guard()).toBe('one');
    expect(await install(two)).toBe('updated');
    expect(guard()).toBe('two');
    // Only the guard is another one.
    copyFileSync(`${one}-guard`, `${two}-guard`);
    expect(await install(two)).toBe('updated');
    expect(guard()).toBe('one');
    expect(await install(none)).toBe('updated');
    expect(readdirSync(path('placed'))).toEqual(['home']);
    // A file of the person with that name is neither used nor touched.
    writeFileSync(`${place}-guard`, 'mine');
    expect(await install(one)).toBe('updated');
    expect(readFileSync(`${place}-guard`, 'utf8')).toBe('mine');
    // Installed over itself nothing is lost.
    expect(await carryGuard(one, one)).toBe(false);
    expect(existsSync(`${one}-guard`)).toBe(true);
  });

  test('that is taken back leaves the guard of before, and none where there was none', async () => {
    for (const [name, before] of [
      ['back-to-one', 'one'],
      ['back-to-none', undefined],
    ] as const) {
      const place = programAt(`${name}/home`, before);
      const next = programAt(`${name}-next/home`, 'new');
      const kept = await keepFiles([place], undefined, async () => false);
      await installProgram({ source: next, path: place });
      expect(readFileSync(`${place}-guard`).subarray(-3).toString()).toBe('new');
      expect(await kept.isChanged()).toBe(true);
      await kept.restore();
      expect(readdirSync(path(name)).sort()).toEqual(
        before ? ['home', 'home-guard'] : ['home'],
      );
      if (before)
        expect(readFileSync(`${place}-guard`).subarray(-3).toString()).toBe('one');
    }
  });
});

describe('on a Mac', () => {
  const identifier = 'com.example.home.program';

  test('the guard is signed like the program, without rights of its own, and once', async () => {
    const mac = createTestMac();
    const signing = {
      ...{ identifier, identity: '0'.repeat(40), runner: mac.runner, work: path('work') },
      ...{ kept: path('kept'), timestamp: false },
    };
    mkdirSync(signing.work);
    const guard = await placeGuard(shipped, path('mac-home'), signing);
    await placeGuard(shipped, path('mac-home'), signing);
    const signed = mac.calls.filter((call) => call.includes('--sign'));
    expect(signed).toHaveLength(1);
    expect(signed[0]).toEqual(
      expect.arrayContaining([`${identifier}.guard`, 'runtime', '--timestamp=none']),
    );
    expect(signed[0]).not.toContain('--entitlements');
    expect(statSync(guard).mode & 0o777).toBe(0o755);
    expect(basename(guard)).toBe('mac-home-guard');
  });

  test('a guard that another developer signed is refused, and nothing changes', async () => {
    const mac = createTestMac({ team: TEAM });
    const source = programAt('mac/home', 'one');
    const place = path('mac-placed', 'home');
    const install = () =>
      installMacosProgram({
        ...{ source, path: place, identifier, teamIdentifier: TEAM, runner: mac.runner },
      });
    mac.sign(source, { identifier, team: TEAM, runtime: true });
    const guard = {
      identifier: `${identifier}.guard`,
      team: 'Z9Y8X7W6V5',
      runtime: true,
    };
    mac.sign(`${source}-guard`, guard);
    await expect(install()).rejects.toThrow();
    expect(readdirSync(path('mac-placed'))).toEqual([]);
    mac.sign(`${source}-guard`, { ...guard, team: TEAM });
    expect((await install()).state).toBe('installed');
    expect(readdirSync(path('mac-placed')).sort()).toEqual(['home', 'home-guard']);
    expect((await install()).state).toBe('current');
  });
});
