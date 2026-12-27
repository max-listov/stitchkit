/** What a build for this Mac keeps from the one before, and what a release never does. */
import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BuildSwiftProgramOptions,
  buildSwiftProgram,
  type MacosCommandRunner,
} from '../src/entrypoints/service-host/macos';
import { createTestMac } from '../src/entrypoints/testing/macos';
import {
  compilerJobs,
  describeBuild,
  isSmallBuild,
  noteBuild,
} from '../src/service-host/macos/swift-cache';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'sk-cache-'));
  roots.push(root);
  const source = join(root, 'Main.swift');
  writeFileSync(source, 'one');
  const mac = createTestMac();
  const build = (options: Partial<BuildSwiftProgramOptions> = {}) =>
    buildSwiftProgram({
      outputPath: join(root, 'out', 'Home'),
      sources: [source],
      generated: { 'Gen.swift': ' gen' },
      architectures: ['arm64'],
      runner: mac.runner,
      ...options,
    });
  const compile = () => mac.calls.findLast((call) => call[1] === 'swiftc') ?? [];
  const cache = (name: string) => join(root, 'out', '.swift-cache', name);
  return { root, source, mac, build, compile, cache };
}

test('a build for this Mac compiles only what changed, and a release starts from nothing', async () => {
  const { build, compile, cache, root, source } = setup();
  await build();
  expect(compile().join(' ')).toContain('-O -whole-module-optimization');
  expect(compile().join(' ')).not.toMatch(/-incremental| -j /);
  expect(readdirSync(join(root, 'out'))).toEqual(['Home']);

  await build({ configuration: 'local', flags: ['-warnings-as-errors'] });
  const kept = cache('Home-local-arm64');
  const first = compile().join(' ');
  expect(first).toContain('-module-name Home -O -warnings-as-errors -incremental');
  expect(first).toMatch(/ -j [2-8]$/);
  // Another output would be another build to the compiler.
  expect(first).toContain(`-o ${join(kept, 'program')}`);
  expect(first).not.toMatch(/-enable-testing|-D DEBUG|whole-module/);

  const generated = join(kept, 'generated', 'Gen.swift');
  const past = new Date(1_000_000);
  utimesSync(generated, past, past);
  await build({ configuration: 'local', flags: ['-warnings-as-errors'] });
  expect(compile().slice(0, -1).join(' ')).toBe(first.split(' ').slice(0, -1).join(' '));
  expect(statSync(generated).mtimeMs).toBe(past.getTime());

  writeFileSync(source, 'two');
  const changed = { 'More.swift': ' more' };
  await build({ configuration: 'local', generated: changed });
  expect(readFileSync(join(root, 'out', 'Home'), 'utf8')).toContain('two more');
  expect(existsSync(generated)).toBe(false);
  expect(readFileSync(join(kept, 'files.json'), 'utf8')).not.toContain('Gen.swift');
});

test('two builds at the same moment do not share what they keep', async () => {
  const { build, mac, cache } = setup();
  const both = Promise.withResolvers<void>();
  let compiling = 0;
  const outputs: string[] = [];
  const runner: MacosCommandRunner = {
    async runCommand(executable, args) {
      if (args[0] === 'swiftc') {
        outputs.push(args[args.indexOf('-o') + 1] ?? '');
        compiling += 1;
        if (compiling === 2) both.resolve();
        await both.promise;
      }
      return mac.runner.runCommand(executable, args);
    },
  };
  await Promise.all([
    build({ configuration: 'debug', runner }),
    build({ configuration: 'debug', runner }),
  ]);
  expect(new Set(outputs).size).toBe(2);
  expect(outputs).toContain(join(cache('Home-debug-arm64'), 'program'));
  expect(existsSync(join(cache('Home-debug-arm64'), 'build.lock'))).toBe(false);
});

test('the compiler takes what is free, and never everything', () => {
  expect(compilerJobs()).toBeWithin(2, 9);
  expect(compilerJobs(4)).toBeWithin(2, 5);
});

test('few changed files are a small build, other settings and a first build are not', async () => {
  const { root } = setup();
  const paths = Array.from({ length: 12 }, (_, index) => join(root, `F${index}.swift`));
  const write = (count: number, text: string) => {
    for (const path of paths.slice(0, count)) writeFileSync(path, text);
  };
  write(12, 'one');
  const settings = ['-O'];
  const first = await describeBuild(settings, paths);
  expect(await isSmallBuild(root, first)).toBe(false);
  await noteBuild(root, first);
  expect(await isSmallBuild(root, await describeBuild(settings, paths))).toBe(true);
  writeFileSync(join(root, 'built.json'), '{"settings":');
  expect(await isSmallBuild(root, first)).toBe(false);
  await noteBuild(root, first);
  write(8, 'two');
  expect(await isSmallBuild(root, await describeBuild(settings, paths))).toBe(true);
  write(9, 'three');
  expect(await isSmallBuild(root, await describeBuild(settings, paths))).toBe(false);
  // The first eight are gone, and the ninth differs.
  const fewer = await describeBuild(settings, paths.slice(8));
  expect(await isSmallBuild(root, fewer)).toBe(false);
  expect(await isSmallBuild(root, { ...first, settings: 'other' })).toBe(false);
});
