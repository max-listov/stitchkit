/** The Swift files, compiled and run against AppKit. */
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { macosAppSources } from '../src/index';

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
  'the panel opens, closes and stays on the screen, and Quit leaves the app in the menu bar',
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
      expect(await run([program])).toBe('ok\n');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  180_000,
);
