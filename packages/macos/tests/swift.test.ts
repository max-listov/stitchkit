/** The Swift files, compiled and run against AppKit. */
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkMarks } from '../Checks/marks';
import { macosAppSources, macosCheckSources, macosLiveSources } from '../src/index';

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
  'the menu bar, the start and the ways out, the windows and what stands around them work against AppKit',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stitchkit-macos-'));
    try {
      const program = join(directory, 'ShellCheck');
      const strict = ['-swift-version', '6', '-warnings-as-errors', '-parse-as-library'];
      const marks = join(directory, 'CheckMarks.swift');
      await Bun.write(marks, checkMarks);
      const sources = [
        marks,
        ...macosAppSources(),
        ...macosCheckSources(),
        join(import.meta.dir, '../Checks/ShellCheck.swift'),
        join(import.meta.dir, '../Checks/WindowChecks.swift'),
        join(import.meta.dir, '../Checks/HandChecks.swift'),
        join(import.meta.dir, '../Checks/HintChecks.swift'),
        join(import.meta.dir, '../Checks/PopoverChecks.swift'),
        join(import.meta.dir, '../Checks/HiddenChecks.swift'),
        join(import.meta.dir, '../Checks/ViewerChecks.swift'),
        join(import.meta.dir, '../Checks/PartsChecks.swift'),
        join(import.meta.dir, '../Checks/DataChecks.swift'),
        join(import.meta.dir, '../Checks/TableChecks.swift'),
        join(import.meta.dir, '../Checks/AccessChecks.swift'),
        join(import.meta.dir, '../Checks/PhonesChecks.swift'),
      ];
      await run(['/usr/bin/xcrun', 'swiftc', ...strict, ...sources, '-o', program]);
      // Only a whole build looks for data races, `-typecheck` does not.
      const live = [...strict, '-D', 'STITCH_LIVE', ...macosLiveSources(), ...sources];
      await run(['/usr/bin/xcrun', 'swiftc', ...live, '-o', join(directory, 'Live')]);
      // Nobody works at the virtual Mac of a CI, so only there the windows and the Dock icon are seen.
      const place = process.env.CI === 'true' ? ['--on-screen'] : [];
      for (const start of ['--menu-only', '--behind'])
        expect(await run([program, start, ...place])).toMatch(/\nok, \d+ checks\n$/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  180_000,
);
