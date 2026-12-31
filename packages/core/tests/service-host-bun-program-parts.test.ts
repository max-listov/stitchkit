/** What `buildBunProgram` makes of the code: bytecode, parts that load later and modules of a plugin. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BunPlugin } from 'bun';
import {
  type BuildBunProgramOptions,
  buildBunProgram,
} from '../src/entrypoints/service-host';
import { createTestMac } from '../src/entrypoints/testing/macos';
import { withIsolatedBuildCwd } from './support/isolated-build-cwd';

const NATIVE_ASSETS = join(import.meta.dir, '..', 'native-assets.json');

const CODE_SIGNATURE = 0x1d;

/** The load commands of a program for a Mac, and where the last segment of it ends. */
function layoutOf(program: Buffer) {
  const commands: { kind: number; at: number }[] = [];
  let at = 32;
  let linkedit = 0;
  for (let left = program.readUInt32LE(16); left > 0; left -= 1) {
    commands.push({ kind: program.readUInt32LE(at), at });
    if (program.toString('latin1', at + 8, at + 18) === '__LINKEDIT')
      linkedit = Number(
        program.readBigUInt64LE(at + 40) + program.readBigUInt64LE(at + 48),
      );
    at += program.readUInt32LE(at + 4);
  }
  return { commands, linkedit, end: at };
}

/** The signature in a program for a Mac, and whether its first page is the one that was signed. */
function signatureOf(program: Buffer) {
  const { commands } = layoutOf(program);
  const command = commands.find(({ kind }) => kind === CODE_SIGNATURE);
  if (!command) return undefined;
  const start = program.readUInt32LE(command.at + 8);
  const directory = start + program.readUInt32BE(start + 16);
  const hashes = directory + program.readUInt32BE(directory + 16);
  const page = 2 ** program.readUInt8(directory + 39);
  const first = new Bun.CryptoHasher('sha256').update(program.subarray(0, page)).digest();
  return {
    isLast: start + program.readUInt32LE(command.at + 12) === program.length,
    isOfThisFile: program.subarray(hashes, hashes + 32).equals(first),
  };
}

describe('the code of a program compiled by Bun', () => {
  let root = '';
  const path = (...names: string[]) => join(root, ...names);
  const write = (name: string, code: string) => writeFileSync(path(name), code);
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sk-parts-')));
    // Enough code for bytecode to show in the size.
    const many = Array.from({ length: 8000 }, (_, at) => `f${at}: (x) => x + ${at},`);
    write('large.js', `export const large = {${many.join('\n')}};`);
    write('shared.ts', `export const order = globalThis.isReady ? 'kept' : 'changed';`);
    write('ready.ts', 'globalThis.isReady = true;');
    write(
      'status.ts',
      `import { order } from './shared';
       import words from 'made:words';
       await Promise.resolve();
       console.log('status', order, words, import.meta.path);`,
    );
    write(
      'main.ts',
      `import './ready';
       import { order } from './shared';
       import { large } from './large.js';
       await Promise.resolve();
       if (process.argv[2] === 'status') await import('./status');
       else console.log('main', order, large.f7(1));`,
    );
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const words: BunPlugin = {
    name: 'words',
    setup(build) {
      build.onResolve({ filter: /^made:/ }, () => ({ path: 'words', namespace: 'made' }));
      build.onLoad({ filter: /.*/, namespace: 'made' }, () => ({
        contents: `export default 'from a plugin';`,
        loader: 'js',
      }));
    },
  };
  const build = (name: string, options: Partial<BuildBunProgramOptions> = {}) =>
    buildBunProgram({
      ...{ entry: path('main.ts'), outputPath: path('out', name), plugins: [words] },
      ...options,
    });
  const said = (program: string, ...args: string[]) => {
    const { stdout, stderr } = Bun.spawnSync([program, ...args], { env: {} });
    return `${stdout}${stderr}`.trim();
  };

  test('starts from bytecode, with an await at the top', async () => {
    const [plain, fast] = await Promise.all([
      build('plain'),
      build('fast', { bytecode: true }),
    ]);
    for (const { path: program } of [plain, fast]) {
      expect(said(program)).toBe('main kept 8');
      expect(said(program, 'status')).toBe(
        `status kept from a plugin /$bunfs/root/${program.split('/').at(-1)}`,
      );
    }
    // The bytecode of eight thousand functions.
    expect(statSync(fast.path).size - statSync(plain.path).size).toBeGreaterThan(500_000);
    // The same code is the same program.
    const again = await build('again/fast', { bytecode: true });
    expect(readFileSync(again.path).equals(readFileSync(fast.path))).toBe(true);
  }, 60_000);

  test('reads a part when it gets there', async () => {
    const both = { bytecode: true, splitting: true };
    const [parts, fast] = await Promise.all([
      build('parts', { splitting: true }),
      build('fast-parts', both),
    ]);
    for (const { path: program, inputs } of [parts, fast]) {
      // The guide says it: a shared module may run before the one that is imported above it.
      expect(said(program)).toBe('main changed 8');
      expect(said(program, 'status')).toMatch(
        /^status changed from a plugin \/\$bunfs\/root\/chunk-\w+\.js$/,
      );
      // Every file of every part, and none for what the plugin made.
      expect(inputs).toEqual(
        ['large.js', 'main.ts', 'ready.ts', 'shared.ts', 'status.ts'].map((name) =>
          path(name),
        ),
      );
    }
    // A module that imports what it needs first has it in parts too.
    mkdirSync(path('mended'));
    for (const name of ['main.ts', 'status.ts', 'ready.ts', 'large.js', 'shared.ts'])
      write(
        `mended/${name}`,
        `${name === 'shared.ts' ? "import './ready';\n" : ''}${readFileSync(path(name), 'utf8')}`,
      );
    const mended = await build('mended', { ...both, entry: path('mended', 'main.ts') });
    expect(said(mended.path)).toBe('main kept 8');
    expect(said(mended.path, 'status')).toStartWith('status kept');
  }, 60_000);

  test('leaves out what it is told to and can be small', async () => {
    writeFileSync(
      path('optional.ts'),
      "import 'not-installed-at-all'; console.log('ran');",
    );
    const options = { entry: path('optional.ts'), outputPath: path('small', 'home') };
    await expect(buildBunProgram(options)).rejects.toMatchObject({
      code: 'COMPILE_FAILED',
    });
    await buildBunProgram({ ...options, external: ['not-installed-at-all'] });
    expect(said(options.outputPath)).toContain('not-installed-at-all');
    const code =
      'const veryLongNameOfAValue = process.argv.length; console.log(veryLongNameOfAValue);';
    writeFileSync(path('long.ts'), code);
    const holdsName = async (
      minify: BuildBunProgramOptions['minify'],
      name = `${minify}`,
    ) => {
      const outputPath = path('small', `minify-${name}`);
      await buildBunProgram({ entry: path('long.ts'), outputPath, minify });
      return readFileSync(outputPath).includes('veryLongNameOfAValue');
    };
    expect(await holdsName(false)).toBe(true);
    expect(await holdsName(true)).toBe(false);
    expect(await holdsName({ whitespace: true, syntax: true }, 'names')).toBe(true);
    expect(readdirSync(path('small')).sort()).toEqual([
      'home',
      'minify-false',
      'minify-names',
      'minify-true',
    ]);
  });

  test('a plugin that fails leaves the previous program', async () => {
    const { path: program } = await build('kept');
    const broken: BunPlugin = {
      name: 'broken',
      setup(build) {
        build.onLoad({ filter: /status\.ts$/ }, () => {
          throw new Error('no words today');
        });
      },
    };
    await expect(build('kept', { plugins: [words, broken] })).rejects.toMatchObject({
      code: 'COMPILE_FAILED',
      message: expect.stringContaining('no words today'),
    });
    expect(said(program)).toBe('main kept 8');
  }, 60_000);

  test.skipIf(!existsSync(NATIVE_ASSETS))(
    'an addon is signed before a plugin of the program sees it',
    async () => {
      const addon = Buffer.concat([Buffer.from('cffaedfe', 'hex'), Buffer.from('MAC')]);
      writeFileSync(path('home.node'), addon);
      write('late.ts', `export const load = () => require('./home.node');`);
      write('addons.ts', `if (process.argv[2]) (await import('./late')).load();`);
      const asked: string[] = [];
      const greedy: BunPlugin = {
        name: 'greedy',
        setup(build) {
          build.onLoad({ filter: /\.(node|ts)$/ }, ({ path }) => {
            asked.push(path);
            return undefined;
          });
        },
      };
      const mac = createTestMac();
      await build('for-a-mac', {
        ...{ entry: path('addons.ts'), target: 'bun-darwin-arm64', runner: mac.runner },
        ...{ bytecode: true, splitting: true, plugins: [greedy] },
        signing: { identifier: 'com.example.home', cachesDir: path('caches') },
      });
      expect(asked.sort()).toEqual([path('addons.ts'), path('late.ts')]);
      const signed = mac.calls.filter((call) => call.includes('--sign'));
      expect(signed.map((call) => call[call.indexOf('--identifier') + 1])).toEqual([
        'com.example.home.home',
        'com.example.home',
      ]);
    },
    60_000,
  );

  test('leaves no signature of Bun in a program for Intel, where it would not fit', async () => {
    const target = 'bun-darwin-x64';
    const plain = path('out', 'plain');
    const compile = { outfile: plain, target } as const;
    // compiles-in: withIsolatedBuildCwd runs the build in a folder of its own and removes it.
    await withIsolatedBuildCwd(path('ready.ts'), () =>
      Bun.build({ entrypoints: [path('ready.ts')], format: 'esm', compile }),
    );
    const small = { entry: path('ready.ts'), target, plugins: [] } as const;
    await build('intel', small);
    const program = readFileSync(path('out', 'intel'));
    // What Bun leaves: the signature of its authors, over another first page.
    const foreign = signatureOf(readFileSync(plain));
    expect(foreign).toMatchObject({ isLast: true, isOfThisFile: false });
    expect(signatureOf(program)).toBeUndefined();
    const { commands, linkedit, end } = layoutOf(program);
    expect(commands.map(({ kind }) => kind)).not.toContain(CODE_SIGNATURE);
    // The commands fill the room the header states, and the last segment ends with the file.
    expect(end).toBe(32 + program.readUInt32LE(20));
    expect(linkedit).toBe(program.length);
  }, 60_000);

  test('gives one system the same program again, with bytecode for each', async () => {
    const targets = [
      'bun-darwin-arm64',
      'bun-darwin-x64',
      'bun-linux-arm64',
      'bun-linux-x64',
    ] as const;
    for (const target of targets) {
      const [first, second] = await Promise.all(
        ['one', 'two'].map((folder) =>
          build(`${folder}/${target}`, { target, bytecode: true, splitting: true }),
        ),
      );
      const bytes = readFileSync(first?.path ?? '');
      expect(bytes.equals(readFileSync(second?.path ?? ''))).toBeTrue();
      if (target.startsWith('bun-darwin')) {
        const isApple = target.endsWith('arm64');
        expect(signatureOf(bytes)?.isOfThisFile).toBe(isApple ? true : undefined);
      }
    }
  }, 120_000);

  test('never creates .bun-build temporary files in the caller working directory', async () => {
    const callerCwd = path('caller-repo');
    mkdirSync(callerCwd, { recursive: true });
    const previousCwd = process.cwd();
    const seenInCwd = new Set<string>();
    const watcher = watch(callerCwd, (_, filename) => {
      if (filename?.endsWith('.bun-build')) seenInCwd.add(filename);
    });
    try {
      process.chdir(callerCwd);
      const [first, second] = await Promise.all([
        build('clean-cwd-1'),
        build('clean-cwd-2'),
      ]);
      expect(first.inputs).toEqual(
        ['large.js', 'main.ts', 'ready.ts', 'shared.ts', 'status.ts'].map((name) =>
          path(name),
        ),
      );
      expect(second.inputs).toEqual(first.inputs);
      const broken: BunPlugin = {
        name: 'broken-cwd',
        setup(b) {
          b.onLoad({ filter: /status\.ts$/ }, () => {
            throw new Error('forced failure');
          });
        },
      };
      await expect(
        build('clean-cwd-fail', { plugins: [words, broken] }),
      ).rejects.toMatchObject({ code: 'COMPILE_FAILED' });
      expect(process.cwd()).toBe(callerCwd);
      expect(
        readdirSync(callerCwd).filter((name) => name.endsWith('.bun-build')),
      ).toEqual([]);
      expect([...seenInCwd]).toEqual([]);
    } finally {
      watcher.close();
      process.chdir(previousCwd);
    }
  }, 60_000);

  test('never leaks ancestor or home paths into a compiled binary when built from a repository with node_modules', async () => {
    const repoRoot = realpathSync(resolve(import.meta.dir, '../../..'));
    const entry = realpathSync(
      resolve(import.meta.dir, '../src/entrypoints/process/bootstrap.ts'),
    );
    const parentOfRepo = dirname(repoRoot);
    const parentSegment = parentOfRepo.replace(/^\/+/, '');
    const home = realpathSync(homedir());
    const homeSegment = home.replace(/^\/+/, '');
    const outputPath = path('out', 'no-home-leak-repo');
    const previousCwd = process.cwd();
    const seenInRepoRoot = new Set<string>();
    const watcher = watch(repoRoot, (_, filename) => {
      if (filename?.endsWith('.bun-build')) seenInRepoRoot.add(filename);
    });
    try {
      process.chdir(repoRoot);
      const built = await buildBunProgram({ entry, outputPath });
      expect(built.inputs).toContain(entry);
      const bytes = readFileSync(outputPath);
      expect(parentSegment.length).toBeGreaterThan(0);
      expect(bytes.includes(Buffer.from(parentSegment))).toBe(false);
      expect(bytes.includes(Buffer.from(parentSegment, 'utf16le'))).toBe(false);
      if (homeSegment.length > 0 && repoRoot.startsWith(`${home}/`)) {
        expect(bytes.includes(Buffer.from(home))).toBe(false);
        expect(bytes.includes(Buffer.from(home, 'utf16le'))).toBe(false);
        expect(bytes.includes(Buffer.from(homeSegment))).toBe(false);
        expect(bytes.includes(Buffer.from(homeSegment, 'utf16le'))).toBe(false);
      }
      expect([...seenInRepoRoot]).toEqual([]);
      const cacheDir = join(repoRoot, 'node_modules', '.cache');
      if (existsSync(cacheDir)) {
        expect(
          readdirSync(cacheDir).filter((name) => name.startsWith('stitchkit-bun-build-')),
        ).toEqual([]);
      }
    } finally {
      watcher.close();
      process.chdir(previousCwd);
    }
  }, 60_000);

  /** Builds a program of an app below `alice` and says where a folder for the build appeared. */
  async function whereItBuilds(name: string, prepare: (packages: string[]) => void) {
    const appRoot = path('fake-home', 'alice', name);
    const srcDir = join(appRoot, 'packages', 'one', 'src');
    const packages = [
      join(appRoot, 'packages', 'one', 'node_modules'),
      join(appRoot, 'node_modules'),
    ];
    for (const directory of [srcDir, ...packages])
      mkdirSync(directory, { recursive: true });
    prepare(packages);
    const entry = join(srcDir, 'index.ts');
    writeFileSync(entry, 'console.log("ok");\n');
    const outputPath = path('out', name);
    const seen = new Set<string>();
    const watchers = [srcDir, ...packages].map((directory) =>
      watch(directory, (_, filename) => {
        if (filename?.includes('stitchkit-bun-build-') || filename === '.cache')
          seen.add(directory);
      }),
    );
    const previousCwd = process.cwd();
    try {
      process.chdir(appRoot);
      await buildBunProgram({ entry, outputPath });
    } finally {
      process.chdir(previousCwd);
      for (const watcher of watchers) watcher.close();
    }
    const bytes = readFileSync(outputPath);
    expect(bytes.includes(Buffer.from('fake-home/alice'))).toBe(false);
    expect(bytes.includes(Buffer.from('fake-home/alice', 'utf16le'))).toBe(false);
    for (const directory of [srcDir, ...packages])
      expect(readdirSync(directory).filter((file) => file.includes('bun-build'))).toEqual(
        [],
      );
    return { seen: [...seen], packages };
  }

  test('builds in node_modules, not beside the source, when .cache cannot be written', async () => {
    // A file in its place refuses everybody, root as well.
    const { seen, packages } = await whereItBuilds('cache-of-another', ([nearest = '']) =>
      writeFileSync(join(nearest, '.cache'), ''),
    );
    expect(seen).toEqual(packages.slice(0, 1));
  }, 60_000);

  test('names no path of the machine when node_modules is a link out of the project', async () => {
    const { seen, packages } = await whereItBuilds(
      'packages-elsewhere',
      ([nearest = '']) => {
        const elsewhere = path('elsewhere', 'node_modules');
        mkdirSync(elsewhere, { recursive: true });
        rmSync(nearest, { recursive: true });
        symlinkSync(elsewhere, nearest);
      },
    );
    expect(seen).toEqual(packages.slice(1));
  }, 60_000);

  // Root writes in a folder that nobody may write in.
  test.skipIf(process.getuid?.() === 0)(
    'builds in the node_modules above when the nearest cannot be written',
    async () => {
      let closed = '';
      try {
        const { seen, packages } = await whereItBuilds(
          'packages-of-another',
          ([nearest = '', above = '']) => {
            writeFileSync(join(above, '.cache'), '');
            closed = nearest;
            chmodSync(nearest, 0o555);
          },
        );
        expect(seen).toEqual(packages.slice(1));
      } finally {
        chmodSync(closed, 0o755);
      }
    },
    60_000,
  );

  test('never leaks ancestor paths into a compiled binary even without node_modules', async () => {
    const appRoot = path('fake-home', 'alice', 'projects', 'plain-app');
    const srcDir = join(appRoot, 'src');
    mkdirSync(srcDir, { recursive: true });
    const entry = join(srcDir, 'index.ts');
    writeFileSync(entry, 'console.log("plain-app-ok");\n');
    const outputPath = path('out', 'no-home-leak-plain');
    const previousCwd = process.cwd();
    const seenInAppRoot = new Set<string>();
    const watcher = watch(appRoot, (_, filename) => {
      if (filename?.endsWith('.bun-build')) seenInAppRoot.add(filename);
    });
    try {
      process.chdir(appRoot);
      const built = await buildBunProgram({ entry, outputPath });
      expect(built.inputs).toContain(entry);
      const bytes = readFileSync(outputPath);
      expect(bytes.includes(Buffer.from('fake-home/alice'))).toBe(false);
      expect(bytes.includes(Buffer.from('fake-home/alice', 'utf16le'))).toBe(false);
      expect([...seenInAppRoot]).toEqual([]);
      expect(
        readdirSync(srcDir).filter((name) => name.startsWith('.stitchkit-bun-build-')),
      ).toEqual([]);
    } finally {
      watcher.close();
      process.chdir(previousCwd);
    }
  }, 60_000);
});
