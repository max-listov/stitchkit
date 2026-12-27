/** An installed app that takes new builds of itself, on a Mac with a signed-in person. */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { macosAppSources, macosInstalledLiveSources } from '../src/index';

async function run(...command: string[]): Promise<void> {
  const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const said = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if ((await child.exited) !== 0) throw new Error(`${command[0]}: ${said.join('\n')}`);
}

const strict = ['-swift-version', '6', '-warnings-as-errors', '-parse-as-library'];
const swiftc = (...args: string[]) => run('/usr/bin/xcrun', 'swiftc', ...strict, ...args);

async function until(
  what: string,
  isTrue: () => boolean,
  state: () => string,
): Promise<void> {
  const end = performance.now() + 20_000;
  while (!isTrue()) {
    if (performance.now() > end) throw new Error(`never: ${what}\n${state()}`);
    await Bun.sleep(50);
  }
}

test.skipIf(process.platform !== 'darwin')(
  // That the hardened runtime refuses a library of somebody else needs a Developer ID to show.
  'a new build takes the window over when a sheet is closed, the former one leaves memory, and a refused one changes nothing',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-live-'));
    const folder = join(root, 'folder');
    const contents = join(root, 'Check.app', 'Contents');
    const program = join(contents, 'MacOS', 'Check');
    const { host, app } = macosInstalledLiveSources();
    let child: Bun.Subprocess | undefined;
    const read = (name: string) =>
      existsSync(join(folder, name)) ? readFileSync(join(folder, name), 'utf8') : '';
    const state = () =>
      `exit ${child?.exitCode} | shown: ${read('shown')}| log: ${read('log')}`;
    const offer = (library: string) => {
      writeFileSync(join(folder, 'next.new'), library);
      renameSync(join(folder, 'next.new'), join(folder, 'next'));
    };
    try {
      await mkdir(join(contents, 'MacOS'), { recursive: true });
      await mkdir(folder);
      const entries = {
        CFBundleExecutable: 'Check',
        CFBundleIdentifier: 'com.example.stitchkit.livecheck',
        CFBundlePackageType: 'APPL',
        StitchLiveFolder: folder,
      };
      const keys = Object.entries(entries).map(
        ([key, value]) => `<key>${key}</key><string>${value}</string>`,
      );
      writeFileSync(
        join(contents, 'Info.plist'),
        `<?xml version="1.0"?><plist version="1.0"><dict>${keys.join('')}<key>LSUIElement</key><true/></dict></plist>`,
      );
      const source = await Bun.file(
        join(import.meta.dir, '../Checks/LiveCheck.swift'),
      ).text();
      const build = async (name: string, ...flags: string[]) => {
        const own = join(root, `${name}.swift`);
        writeFileSync(own, source.replace('"BUILD"', `"${name}"`));
        const library = join(root, `${name}.dylib`);
        const sources = [...macosAppSources(), ...app, own];
        const module = ['-module-name', 'Check', '-D', 'STITCH_LIVE_APP'];
        await swiftc('-emit-library', ...module, ...flags, ...sources, '-o', library);
        return library;
      };
      const [first, second] = await Promise.all([
        build('one'),
        build('two', '-D', 'SECOND'),
        swiftc('-module-name', 'Check', ...host, '-o', program),
      ]);
      const bundle = join(root, 'Check.app');
      await run('/usr/bin/codesign', '--force', '--sign', '-', bundle);
      offer(first);
      // macOS says "Class … is implemented in both one.dylib and two.dylib" for every class of the app.
      // That is meant: each build brings its own, and only plain values and objects of macOS go across.
      child = Bun.spawn([program], { stdout: 'ignore', stderr: 'inherit' });
      await until('the first build runs', () => read('log').includes('first |'), state);

      // It has a sheet open now.
      offer(second);
      await until(
        'the second build runs',
        () => read('shown') === `${second}\nok\n`,
        state,
      );
      await until(
        'the first build is gone from memory',
        () => read('log').includes('gone | build one'),
        state,
      );
      const log = read('log').trim().split('\n');
      expect(log.map((line) => line.split(' | ')[0])).toEqual([
        'first',
        'sheet closed',
        'left',
        'began',
        'gone',
      ]);
      const [before = '', , , after = ''] = log;
      const parts = (line: string) => line.split(' | ');
      expect(parts(before)[1]).toBe('build one 0');
      expect(parts(after)[1]).toBe('build two 3');
      // The same process, the same window at the same place, the same item, another content.
      expect(parts(after)[2]).toBe(parts(before)[2] ?? '');
      expect(parts(after)[3]).toBe((parts(before)[3] ?? '').replace(' one', ' two'));
      expect(parts(after)[4]).toBe('bar SK');
      expect(parts(after)[5]).toBe('journal');

      const broken = join(root, 'broken.dylib');
      writeFileSync(broken, 'no library');
      offer(broken);
      await until('the answer about it', () => read('shown').startsWith(broken), state);
      expect(read('shown').split('\n')[1]).not.toBe('ok');
      expect(child.exitCode).toBeNull();
    } finally {
      child?.kill('SIGKILL');
      await rm(root, { recursive: true, force: true });
    }
  },
  240_000,
);
