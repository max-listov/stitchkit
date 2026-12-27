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
/** What the queue does when the turn comes. */
const TURN = 'shift 8; exec "$@"';
/** A directory with a program that has the name of the queue. */
function machineWith(help: string, run: string) {
  const root = mkdtempSync(join(tmpdir(), 'sk-queue-'));
  roots.push(root);
  const script = `#!/bin/sh\nif [ "$2" = --help ]; then ${help}; exit 0; fi\n${run}\n`;
  writeFileSync(join(root, 'devkit'), script, { mode: 0o755 });
  delete process.env.STITCHKIT_NODE_QUEUE;
  return (compiler: string, times: Partial<Parameters<typeof runInBuildQueue>[0]> = {}) =>
    runInBuildQueue({
      directories: ['/nowhere', root],
      moduleName: '_StitchHome_Tools2',
      executable: '/bin/sh',
      args: ['-c', compiler],
      timeoutMs: 5_000,
      probeTimeoutMs: 500,
      ...times,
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
  // The compiler itself may end with the same number, and say the same words.
  const ended = await machineWith(
    HELP,
    TURN,
  )('echo "command not started: x" >&2; exit 75');
  expect(ended?.exitCode).toBe(75);
  expect(ended?.stderr).toBe('command not started: x\n');
});

test('a queue that ends in any other way before the turn says so too', async () => {
  const compile = machineWith(HELP, 'echo "the machine is full" >&2; kill -9 $$');
  await expect(compile('true')).rejects.toMatchObject({
    code: 'BUILD_NOT_STARTED',
    message: expect.stringContaining('the machine is full'),
  });
});

test('the wait is as long as the caller says, and takes nothing from the time of the compiler', async () => {
  const compile = machineWith(HELP, `echo "$*" >&2; sleep 1; ${TURN}`);
  const done = await compile('echo built', { timeoutMs: 600, waitMs: 4 * 3_600_000 });
  expect(done?.stdout).toBe('built\n');
  expect(done?.stderr).toContain('--wait 14400 --');
});

test('a compiler that is stuck is stopped by its own time', async () => {
  const compile = machineWith(HELP, TURN);
  await expect(compile('sleep 30', { timeoutMs: 300 })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'The compiler did not finish within 0.3 s',
  });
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
  machineWith(HELP, `echo "$*" > "$0.ran"; ${TURN}`);
  const root = roots.at(-1) ?? '';
  const path = process.env.PATH;
  process.env.PATH = `${root}:/usr/bin:/bin`;
  try {
    const program = { queueWaitMs: 60_000 };
    const input = { moduleName: 'Home', runner: undefined, program };
    const compile = (isSmall: boolean) =>
      runSwiftCompiler(input, ['swiftc', 'Home.swift'], { byFile: true, isSmall });
    // There is no such compiler here, or no such file.
    await expect(compile(false)).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    const ran = readFileSync(join(root, 'devkit.ran'), 'utf8');
    expect(ran).toMatch(/--label home-swift .*--wait 60 .* swiftc Home\.swift -j \d+\n$/);
    rmSync(join(root, 'devkit.ran'));
    await expect(compile(true)).rejects.toThrow();
    expect(existsSync(join(root, 'devkit.ran'))).toBe(false);
  } finally {
    process.env.PATH = path;
  }
});
