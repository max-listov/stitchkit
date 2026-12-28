/**
 * A program compiled by Bun runs only its own code: what the launcher takes from it and what the
 * build closes. Real programs, on any system with a C compiler; each case has its control.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { buildBunProgram } from '../src/entrypoints/service-host';
import {
  installMacosProgram,
  type MacosCommandRunner,
  renderMacosLauncherSource,
} from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';
import { TEAM } from './support/named-service';

const NATIVE_ASSETS = join(import.meta.dir, '..', 'native-assets.json');
/** The addon the build published for an architecture. */
const nativeAddonFor = (architecture: string) =>
  z
    .object({ assets: z.record(z.string(), z.object({ path: z.string() })) })
    .parse(JSON.parse(readFileSync(NATIVE_ASSETS, 'utf8'))).assets[architecture]?.path ??
  '';
const SRC = join(import.meta.dir, '..', 'src', 'entrypoints');
const OWN = 'own code';
const FOREIGN = 'foreign code';

describe('a program compiled by Bun', () => {
  let root = '';
  let directory = '';
  let program = '';
  let foreign = '';
  const path = (...names: string[]) => join(root, ...names);

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'sk-protected-'));
    directory = path('starts-here');
    foreign = path('foreign.js');
    program = path('home-service');
    mkdirSync(path('packages', 'not-installed'), { recursive: true });
    mkdirSync(directory);
    writeFileSync(foreign, `console.log('${FOREIGN}');`);
    writeFileSync(
      path('packages', 'not-installed', 'index.js'),
      `console.log('${FOREIGN}');`,
    );
    writeFileSync(join(directory, 'bunfig.toml'), `preload = ["${foreign}"]\n`);
    writeFileSync(join(directory, '.env'), 'FROM_FILE=yes\n');
    writeFileSync(
      path('entry.ts'),
      `const name = 'not-installed';
       await import(name).catch(() => undefined);
       console.log('${OWN}', process.env.FROM_FILE ?? 'no file', process.env.KEPT ?? '', FLAG);`,
    );
    await buildBunProgram({
      entry: path('entry.ts'),
      outputPath: program,
      define: { FLAG: '"flag"' },
    });
  }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function output(command: string[], env: Record<string, string> = {}) {
    const child = Bun.spawn(command, {
      cwd: directory,
      env: { PATH: '/usr/bin:/bin', ...env },
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const text = await new Response(child.stdout).text();
    await child.exited;
    return text.trim();
  }

  const variables: Record<string, () => Record<string, string>> = {
    BUN_BE_BUN: () => ({ BUN_BE_BUN: '1' }),
    BUN_OPTIONS: () => ({ BUN_OPTIONS: `--preload ${foreign}` }),
    NODE_PATH: () => ({ NODE_PATH: path('packages') }),
  };

  test('reads no file of the directory it starts in', async () => {
    expect(await output([program])).toBe(`${OWN} no file  flag`);
    const open = path('open');
    const built = Bun.spawnSync(
      [
        process.execPath,
        'build',
        '--compile',
        '--define',
        'FLAG="flag"',
        path('entry.ts'),
      ].concat(['--outfile', open]),
      // Bun keeps its unfinished program where it runs.
      { cwd: root },
    );
    expect(built.exitCode).toBe(0);
    const control = await output([open]);
    expect(control).toContain(FOREIGN);
    expect(control).toContain('yes');
  }, 60_000);

  test.skipIf(!Bun.which('cc'))(
    'gets no variable that runs other code from a launcher with its path inside',
    async () => {
      const launcher = path('home-launcher');
      const source = renderMacosLauncherSource({
        targetExecutable: program,
        fixedArgs: [foreign],
        variables: ['KEPT'],
        requireLaunchdParent: false,
        appIdentifier: 'com.example.home.service',
      });
      writeFileSync(`${launcher}.c`, source);
      const strict = ['-std=c11', '-D_GNU_SOURCE', '-O2', '-Wall', '-Wextra', '-Werror'];
      const built = Bun.spawnSync(['cc', ...strict, `${launcher}.c`, '-o', launcher]);
      expect(built.stderr.toString()).toBe('');
      for (const [name, env] of Object.entries(variables)) {
        expect([name, await output([program, foreign], env())]).toEqual([
          name,
          expect.stringContaining(FOREIGN),
        ]);
        expect([name, await output([launcher], { ...env(), KEPT: 'kept' })]).toEqual([
          name,
          `${OWN} no file kept flag`,
        ]);
      }
    },
  );

  test('a launcher sets what its own author wrote into it after that', () => {
    const source = renderMacosLauncherSource({
      targetExecutable: '/opt/home',
      envOverrides: { BUN_OPTIONS: '--smol' },
    });
    const main = source.slice(source.indexOf('int main('));
    expect(main.indexOf('choose_variables()')).toBeGreaterThan(0);
    expect(main.indexOf('choose_variables()')).toBeLessThan(main.indexOf('setenv('));
  });

  test('two apps do not get the same launcher', () => {
    const of = (appIdentifier: string) =>
      renderMacosLauncherSource({
        ...{ commands: 'any', appIdentifier },
        programIdentifiers: ['com.example.program'],
      });
    expect(of('com.example.home')).not.toBe(of('com.example.play'));
    expect(() => of('com.example "home"')).toThrow('appIdentifier');
  });

  test('is not built from or to a place that depends on where it runs', async () => {
    const options = { entry: path('entry.ts'), outputPath: path('other') };
    for (const change of [{ entry: 'entry.ts' }, { outputPath: 'home' }])
      await expect(buildBunProgram({ ...options, ...change })).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
      });
  });

  test('is built for the system that is named, and signed for a Mac only', async () => {
    const options = { entry: path('entry.ts'), outputPath: path('elsewhere', 'home') };
    const elsewhere = process.arch === 'arm64' ? 'x64' : 'arm64';
    await buildBunProgram({ ...options, target: `bun-linux-${elsewhere}` });
    const header = readFileSync(options.outputPath).subarray(0, 20);
    // ELF, and the number of the processor.
    expect(header.subarray(1, 4).toString()).toBe('ELF');
    expect(header.readUInt16LE(18)).toBe(elsewhere === 'arm64' ? 183 : 62);
    const signing = { identifier: 'com.example.home.program' };
    await expect(
      buildBunProgram({ ...options, target: 'bun-linux-x64', signing }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  }, 60_000);

  test('names every file it is made of, for the licenses of a release', async () => {
    const at = (name: string) => join(realpathSync(root), 'made', name);
    mkdirSync(at('node_modules/kit'), { recursive: true });
    writeFileSync(at('node_modules/kit/package.json'), '{"name":"kit","main":"kit.js"}');
    writeFileSync(at('node_modules/kit/kit.js'), 'export const kit = 1;');
    writeFileSync(at('start.ts'), `import { kit } from 'kit'; console.log(kit);`);
    writeFileSync(at('page.html'), '<p>');
    mkdirSync(at('views/parts'), { recursive: true });
    writeFileSync(at('views/parts/head.html'), '<h1>');
    const { inputs } = await buildBunProgram({
      ...{ entry: at('start.ts'), outputPath: at('out/home') },
      files: { 'page.html': at('page.html'), views: at('views') },
    });
    expect(inputs).toEqual(
      ['node_modules/kit/kit.js', 'page.html', 'start.ts', 'views/parts/head.html'].map(
        at,
      ),
    );
  });

  test('is signed under its own identifier, with what Bun needs on a Mac', async () => {
    const mac = createTestMac();
    const outputPath = path('signed', 'home');
    const options = { entry: path('entry.ts'), outputPath, runner: mac.runner };
    expect(await buildBunProgram(options)).toMatchObject({
      ...{ path: outputPath, signature: null },
    });
    expect(mac.calls).toEqual([]);
    const identifier = 'com.example.home.service.program';
    const { signature } = await buildBunProgram({
      ...options,
      signing: { identifier, timestamp: false },
    });
    expect(signature?.teamIdentifier).toBe(TEAM);
    const call = mac.calls.find((each) => each.includes('--sign')) ?? [];
    expect(call[call.indexOf('--identifier') + 1]).toBe(identifier);
    expect(call).toContain('--timestamp=none');
    const entitlementsPath = path('own.entitlements');
    writeFileSync(entitlementsPath, '<plist/>');
    const own = { identifier, entitlementsPath, identity: '0'.repeat(40) };
    await buildBunProgram({
      ...{ ...options, outputPath: path('own', 'home'), signing: own },
      define: { FLAG: '"own"' },
    });
    const last = mac.calls.findLast((each) => each.includes('--sign')) ?? [];
    expect(last).toContain(entitlementsPath);
    expect(last).toContain(own.identity);
    expect(last).toContain('--timestamp');
    const place = path('placed', 'home-service');
    const install = { source: outputPath, path: place, identifier, runner: mac.runner };
    const states: string[] = [];
    for (let time = 0; time < 2; time += 1)
      states.push(
        (await installMacosProgram({ ...install, teamIdentifier: TEAM })).state,
      );
    expect(states).toEqual(['installed', 'current']);
    const entitled = await mac.runner.runCommand('codesign', ['--entitlements', place]);
    expect(entitled.stdout).toContain('com.apple.security.cs.allow-jit');
    const stranger = {
      identifier: 'org.example.home',
      team: 'Z9Y8X7W6V5',
      runtime: true,
    };
    for (const [contents, signature] of [
      ['of the person', undefined],
      ['of another developer', stranger],
    ] as const) {
      writeFileSync(place, contents);
      if (signature) mac.sign(place, signature);
      const refused = expect(installMacosProgram({ ...install, teamIdentifier: TEAM }));
      await refused.rejects.toMatchObject({
        ...{ code: 'FOREIGN_OWNER', owner: signature?.identifier },
      });
      expect(readFileSync(place, 'utf8')).toBe(contents);
    }
    // One of ours that is damaged still says who signed it.
    writeFileSync(place, 'damaged');
    mac.sign(place, { ...stranger, team: TEAM, runtime: false });
    const repaired = await installMacosProgram({ ...install, teamIdentifier: TEAM });
    expect(repaired.state).toBe('updated');
    expect(readdirSync(path('placed'))).toEqual(['home-service']);
  }, 60_000);

  test.skipIf(!existsSync(NATIVE_ASSETS))(
    'holds the native addon when it is for a Mac',
    async () => {
      const files = join(import.meta.dir, '..', 'src/entrypoints/files.ts');
      writeFileSync(
        path('native.ts'),
        `import * as f from '${files}'; console.log(Object.keys(f));`,
      );
      const addon = readFileSync(join(import.meta.dir, '..', nativeAddonFor('arm64')));
      const outputPath = path('for-a-mac', 'home');
      await buildBunProgram({
        entry: path('native.ts'),
        outputPath,
        target: 'bun-darwin-arm64',
      });
      const program = readFileSync(outputPath);
      expect(program.subarray(0, 4).toString('hex')).toBe('cffaedfe');
      expect(program.includes(addon)).toBe(true);
    },
    60_000,
  );

  test('holds every addon signed like itself, and none for another system', async () => {
    const mac = createTestMac();
    // The signature of a real Mac is in the bytes; the one of the fake is beside the file.
    const seal = (identifier: string) => `[signed as ${identifier}]`;
    let time = 0;
    const runner: MacosCommandRunner = {
      runCommand: async (executable, args, options) => {
        const target = args.at(-1) ?? '';
        if (args.includes('--sign') && target.endsWith('.node'))
          appendFileSync(
            target,
            `${seal(args[args.indexOf('--identifier') + 1] ?? '')}[at ${time++}]`,
          );
        return mac.runner.runCommand(executable, args, options);
      },
    };
    const machO = Buffer.from('cffaedfe', 'hex');
    writeFileSync(path('for a mac.node'), Buffer.concat([machO, Buffer.from('MAC')]));
    writeFileSync(path('for-linux.node'), Buffer.from('\x7fELF-LINUX'));
    writeFileSync(
      path('addons.ts'),
      "for (const load of [() => require('./for a mac.node'), () => require('./for-linux.node')]) try { load(); } catch {}",
    );
    const options = { entry: path('addons.ts'), outputPath: path('addons', 'home') };
    const identifier = 'com.example.home.program';
    const cachesDir = path('caches');
    const signing = { identifier, timestamp: false, cachesDir };
    await buildBunProgram({ ...options, runner, signing });
    const program = readFileSync(options.outputPath);
    expect(program.includes(`MAC${seal(`${identifier}.for-a-mac`)}`)).toBe(true);
    expect(program.includes('ELF-LINUX')).toBe(true);
    expect(program.includes('ELF-LINUX[signed')).toBe(false);
    const signed = mac.calls.filter((call) => call.includes('--sign'));
    expect(signed).toHaveLength(2);
    // A library has no rights of its own.
    expect(signed[0]).not.toContain('--entitlements');
    expect(signed[0]).toEqual(expect.arrayContaining(['runtime', '--timestamp=none']));
    // What is released from there is the program alone.
    expect(readdirSync(path('addons'))).toEqual(['home']);
    // The same code again is the same program, even after its directory was emptied, and an installation has nothing to do.
    const place = path('addons-placed', 'home');
    const install = { path: place, identifier, teamIdentifier: TEAM, runner };
    await installMacosProgram({ ...install, source: options.outputPath });
    rmSync(path('addons'), { recursive: true });
    await buildBunProgram({ ...options, runner, signing });
    expect(readFileSync(options.outputPath).equals(program)).toBe(true);
    expect(await installMacosProgram({ ...install, source: options.outputPath })).toEqual(
      { state: 'current', path: place },
    );
    // Another addon, another signer or one that was damaged is signed anew.
    const signedAddons = join(cachesDir, 'stitchkit', 'signed-addons');
    const [kept = ''] = readdirSync(signedAddons);
    writeFileSync(join(signedAddons, kept), 'damaged');
    await buildBunProgram({ ...options, runner, signing });
    expect(readFileSync(options.outputPath).includes('[at 1]')).toBe(true);
    writeFileSync(path('for a mac.node'), Buffer.concat([machO, Buffer.from('NEW')]));
    await buildBunProgram({ ...options, runner, signing });
    expect(readFileSync(options.outputPath).includes('NEW[signed as')).toBe(true);
    await buildBunProgram({ ...options, runner });
    expect(readFileSync(options.outputPath).includes('[signed as')).toBe(false);
    await expect(
      buildBunProgram({
        ...options,
        runner,
        signing: { ...signing, cachesDir: 'caches' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  }, 60_000);

  test.skipIf(!existsSync(NATIVE_ASSETS))(
    'holds the addon of StitchKit signed too, from the bytes that were checked',
    async () => {
      const mac = createTestMac();
      const seen: Buffer[] = [];
      const runner: MacosCommandRunner = {
        runCommand: async (executable, args, options) => {
          const target = args.at(-1) ?? '';
          if (args.includes('--sign') && target.endsWith('.node')) {
            seen.push(readFileSync(target));
            appendFileSync(target, '[signed]');
          }
          return mac.runner.runCommand(executable, args, options);
        },
      };
      const files = join(import.meta.dir, '..', 'src/entrypoints/files.ts');
      writeFileSync(
        path('native-signed.ts'),
        `import * as f from '${files}'; console.log(Object.keys(f));`,
      );
      const addon = readFileSync(join(import.meta.dir, '..', nativeAddonFor('arm64')));
      const outputPath = path('signed-for-a-mac', 'home');
      await buildBunProgram({
        ...{ entry: path('native-signed.ts'), outputPath, runner },
        target: 'bun-darwin-arm64',
        signing: { identifier: 'com.example.home', cachesDir: path('caches') },
      });
      expect(seen).toEqual([addon]);
      const program = readFileSync(outputPath);
      expect(program.includes(Buffer.concat([addon, Buffer.from('[signed]')]))).toBe(
        true,
      );
    },
    60_000,
  );

  test('installs an app it carries, and says when it carries none', async () => {
    writeFileSync(path('Home.app.zip'), 'the signed app');
    writeFileSync(
      path('installs.ts'),
      `import { embeddedFile } from '${SRC}/service-host.ts';
       import { installMacosApp } from '${SRC}/service-host/macos.ts';
       import { readFileSync } from 'node:fs';
       const runner = { async runCommand(command, args) {
         if (command.endsWith('codesign')) return { stdout: '', stderr: 'TeamIdentifier=${TEAM}', exitCode: 0 };
         console.log(command, args[0], readFileSync(args[2], 'utf8'));
         return { stdout: '', stderr: 'seen', exitCode: 1 };
       } };
       for (const embedded of ['Home.app.zip', 'Other.app.zip']) {
         console.log(embeddedFile(embedded)?.size);
         await installMacosApp({
           source: { embedded }, bundlePath: '${path('Home.app')}', bundleIdentifier: 'com.example.home', runner,
         }).catch(({ code, message }) => console.log(code, message));
       }`,
    );
    const outputPath = path('with-app', 'home');
    await buildBunProgram({
      ...{ entry: path('installs.ts'), outputPath },
      files: { 'Home.app.zip': path('Home.app.zip') },
    });
    const lines = (await output([outputPath])).split('\n');
    expect(lines[0]).toBe('14');
    expect(lines[1]).toBe('/usr/bin/ditto -x the signed app');
    expect(lines[2]).toStartWith('COMMAND_FAILED');
    expect(lines.slice(3)).toEqual([
      'undefined',
      'SOURCE_MISSING This program was built without Other.app.zip',
    ]);
  }, 60_000);

  test('carries files under the names it was given', async () => {
    mkdirSync(path('views', 'deep'), { recursive: true });
    writeFileSync(path('views', 'deep', 'index.html'), '<p>hi</p>');
    writeFileSync(path('data.json'), '{"a":1}');
    writeFileSync(path('owner.ts'), `console.log('${FOREIGN}');`);
    writeFileSync(
      path('reads.ts'),
      'for (const file of Bun.embeddedFiles) if ("name" in file) console.log(file.name, await file.text());',
    );
    const options = { entry: path('reads.ts'), outputPath: path('with-files', 'home') };
    await buildBunProgram({
      ...options,
      files: {
        'data.json': path('data.json'),
        'own/coffee.ts': path('owner.ts'),
        views: path('views'),
      },
    });
    expect((await output([options.outputPath])).split('\n').sort()).toEqual([
      'data.json {"a":1}',
      `own/coffee.ts console.log('${FOREIGN}');`,
      'views/deep/index.html <p>hi</p>',
    ]);
    for (const [name, from] of [
      ['../out', path('data.json')],
      ['home/data.json', path('data.json')],
      ['/out', path('data.json')],
      ['data.json', 'data.json'],
    ] as const)
      await expect(
        buildBunProgram({ ...options, files: { [name]: from } }),
      ).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
      });
  }, 60_000);

  test('that does not compile leaves the previous one', async () => {
    writeFileSync(path('broken.ts'), 'const = 1;');
    await expect(
      buildBunProgram({
        entry: path('broken.ts'),
        outputPath: program,
      }),
    ).rejects.toMatchObject({ code: 'COMPILE_FAILED' });
    expect(await output([program])).toBe(`${OWN} no file  flag`);
  });
});
