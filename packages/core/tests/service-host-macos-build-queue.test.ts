/** The compiler waits for its turn where StitchDevKit is, and starts at once everywhere else. */
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInBuildQueue } from '../src/service-host/macos/build-queue';
import { runSwiftCompiler } from '../src/service-host/macos/swift-program';

const before = process.env.STITCHKIT_NODE_QUEUE;
const roots: string[] = [];
afterEach(() => {
  if (before === undefined) delete process.env.STITCHKIT_NODE_QUEUE;
  else process.env.STITCHKIT_NODE_QUEUE = before;
  delete process.env.SK_CALLER;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HELP = 'echo "Usage: devkit run --label <name> --kind <kind> [--wait <seconds>]"';
/** A directory with a program that has the name of the queue. */
function machineWith(help: string, run: string) {
  const root = mkdtempSync(join(tmpdir(), 'sk-queue-'));
  roots.push(root);
  const script = `#!/bin/sh\nif [ "$2" = --help ]; then ${help}; exit 0; fi\n${run}\n`;
  writeFileSync(join(root, 'devkit'), script, { mode: 0o755 });
  delete process.env.STITCHKIT_NODE_QUEUE;
  return (compiler: string) =>
    runInBuildQueue({
      directories: ['/nowhere', root],
      moduleName: '_StitchHome_Tools2',
      executable: '/bin/sh',
      args: ['-c', compiler],
      timeoutMs: 5_000,
      probeTimeoutMs: 500,
    });
}

test('the queue knows its caller, and the compiler gets the declared environment', async () => {
  const compile = machineWith(
    HELP,
    'echo "$*" >&2; echo "queue $SK_CALLER"; shift 8; exec "$@"',
  );
  process.env.SK_CALLER = 'outer run';
  const result = await compile('echo "compiler [$SK_CALLER] $HOME"; exit 3');
  expect(result?.stdout).toBe(`queue outer run\ncompiler [] ${process.env.HOME}\n`);
  expect(result?.stderr).toContain(
    'run --label stitchhome-tools2-swift --kind build --wait 7200 --',
  );
  expect(result?.exitCode).toBe(3);
});

test('a queue that gives no place is not an error of the compiler', async () => {
  const compile = machineWith(
    HELP,
    'echo "devkit: command not started: no place" >&2; exit 75',
  );
  await expect(compile('true')).rejects.toMatchObject({
    code: 'BUILD_NOT_STARTED',
    message: expect.stringContaining('command not started: no place'),
  });
  // The compiler itself may end with the same number.
  const ended = machineWith(HELP, 'exit 75');
  expect((await ended('true'))?.exitCode).toBe(75);
});

test('it can be switched off', async () => {
  const compile = machineWith(HELP, 'exit 1');
  process.env.STITCHKIT_NODE_QUEUE = '0';
  expect(await compile('true')).toBeUndefined();
});

test('another program with the name is left alone', async () => {
  const compile = machineWith('echo "Usage: devkit <something else>"', 'echo ran');
  expect(await compile('true')).toBeUndefined();
});

test('a queue that is too busy to answer is not taken for no queue', async () => {
  const compile = machineWith('exec sleep 30', 'echo ran');
  await expect(compile('true')).rejects.toMatchObject({
    code: 'BUILD_NOT_STARTED',
    message: expect.stringContaining('STITCHKIT_NODE_QUEUE=0'),
  });
});

test('many files wait for a place and few do not, with the processors of each', async () => {
  machineWith(HELP, 'echo "$*" > "$0.ran"');
  const root = roots.at(-1) ?? '';
  const path = process.env.PATH;
  process.env.PATH = `${root}:/usr/bin:/bin`;
  try {
    const input = { moduleName: 'Home', runner: undefined };
    const compile = (isSmall: boolean) =>
      runSwiftCompiler(input, ['swiftc', 'Home.swift'], { byFile: true, isSmall });
    await compile(false);
    const ran = readFileSync(join(root, 'devkit.ran'), 'utf8');
    expect(ran).toMatch(/--label home-swift .* swiftc Home\.swift -j \d+\n$/);
    rmSync(join(root, 'devkit.ran'));
    // There is no such compiler here, or no such file.
    await expect(compile(true)).rejects.toThrow();
    expect(existsSync(join(root, 'devkit.ran'))).toBe(false);
  } finally {
    process.env.PATH = path;
  }
});
