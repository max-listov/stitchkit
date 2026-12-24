/** The Swift files, compiled and run against AppKit. */
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { macosAppSources, macosLiveSources } from '../src/index';

async function run(command: readonly string[]): Promise<string> {
  const child = Bun.spawn([...command], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command[0]} exited with ${code}\n${out}\n${err}`);
  return out;
}

test.skipIf(process.platform !== 'darwin')(
  'the panel, the ways out, the login item, the light of a button and the start work against AppKit',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stitchkit-macos-'));
    try {
      const program = join(directory, 'ShellCheck');
      const strict = ['-swift-version', '6', '-warnings-as-errors', '-parse-as-library'];
      const sources = [
        ...macosAppSources(),
        join(import.meta.dir, '../Checks/ShellCheck.swift'),
      ];
      await run(['/usr/bin/xcrun', 'swiftc', ...strict, ...sources, '-o', program]);
      // Only a whole build looks for data races, `-typecheck` does not.
      const live = [...strict, '-D', 'STITCH_LIVE', ...macosLiveSources(), ...sources];
      await run(['/usr/bin/xcrun', 'swiftc', ...live, '-o', join(directory, 'Live')]);
      expect(await run([program, '--menu-only'])).toBe('ok\n');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  180_000,
);
