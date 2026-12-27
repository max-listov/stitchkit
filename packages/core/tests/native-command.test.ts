import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNativeCommand } from '../src/entrypoints/process';
import { raceAbort } from '../src/internal/abort-race';
import { waitForCommandClose } from '../src/process/group';
import { reapAfterEachTest, trackPidFile, trackProcess } from './support/process-reaper';
import { processAlive } from './support/process-state';
import { eventLoopTurn, until } from './support/until';

let root: string;
reapAfterEachTest();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stitchkit-command-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const NODE = spawnSync('node', ['-p', 'process.execPath']).stdout.toString().trim();
if (!NODE) throw new Error('native Node executable unavailable');
const command = (script: string) => ({ executable: NODE, args: ['-e', script] });
const fixture = (name: string, ...args: string[]) => ({
  executable: NODE,
  args: [fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), ...args],
});

test('native capture preserves raw bytes and counts actual combined bytes', async () => {
  const input = command(
    'process.stdout.write(Buffer.from([255,0,97]));process.stderr.write(Buffer.from([98]));',
  );
  const result = await runNativeCommand({
    ...input,
    capture: true,
    maxOutputBytes: 4,
    timeoutMs: 2000,
  });
  expect(Array.from(result.stdout)).toEqual([255, 0, 97]);
  expect(Array.from(result.stderr)).toEqual([98]);
  await expect(
    runNativeCommand({ ...input, capture: true, maxOutputBytes: 3, timeoutMs: 2000 }),
  ).rejects.toMatchObject({ code: 'COMMAND_LIMIT' });
  expect((await runNativeCommand({ ...input, timeoutMs: 2000 })).stdout.length).toBe(0);
});

test('declared-only missing env stays empty and ambient is explicit', async () => {
  const input = command('process.stdout.write(process.env.PATH?"ambient":"empty")');
  const capture = { capture: true, maxOutputBytes: 100, timeoutMs: 2000 };
  expect(
    new TextDecoder().decode((await runNativeCommand({ ...input, ...capture })).stdout),
  ).toBe('empty');
  expect(
    new TextDecoder().decode(
      (await runNativeCommand({ ...input, ...capture, envPolicy: 'ambient' })).stdout,
    ),
  ).toBe('ambient');
});

test('command cwd args environment and bounded stdin are applied', async () => {
  const input = {
    executable: NODE,
    args: [
      '-e',
      'process.stdin.pipe(process.stdout); process.stderr.write(process.cwd()+":"+process.env.MARK+":"+process.argv[1]);process.exitCode=7;',
      'arg',
    ],
  };
  const result = await runNativeCommand({
    ...input,
    cwd: root,
    env: { MARK: 'set' },
    stdin: new Uint8Array([0, 255]),
    maxStdinBytes: 2,
    capture: true,
    maxOutputBytes: 2000,
    timeoutMs: 2000,
  });
  expect(result.exitCode).toBe(7);
  expect(Array.from(result.stdout)).toEqual([0, 255]);
  expect(new TextDecoder().decode(result.stderr)).toBe(`${root}:set:arg`);
  expect(() =>
    runNativeCommand({
      ...input,
      stdin: new Uint8Array(3),
      maxStdinBytes: 2,
      timeoutMs: 100,
    }),
  ).toThrow();
});

test('native streaming fully drains multi-megabyte output per channel before completion', async () => {
  const chunks: Record<'stdout' | 'stderr', Uint8Array[]> = { stdout: [], stderr: [] };
  const result = await runNativeCommand({
    ...command(
      'for(let i=0;i<32;i++){process.stdout.write(Buffer.alloc(65536,i));process.stderr.write(Buffer.alloc(65536,255-i));}',
    ),
    timeoutMs: 5000,
    onOutput: async (bytes, channel) => {
      await eventLoopTurn();
      chunks[channel].push(bytes);
    },
  });
  for (const channel of ['stdout', 'stderr'] as const) {
    const expected = Buffer.concat(
      Array.from({ length: 32 }, (_, i) =>
        Buffer.alloc(65536, channel === 'stdout' ? i : 255 - i),
      ),
    );
    expect(Buffer.concat(chunks[channel]).equals(expected)).toBe(true);
    expect(result[channel].length).toBe(0);
  }
});

test('blocked sink abort releases wait and terminates TERM-resistant descendant without touching unrelated child', async () => {
  const counter = join(root, 'counter');
  const pidfile = join(root, 'pid');
  const cleanupTimeoutMs = 1000;
  const unrelated = spawn(NODE, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  trackProcess(unrelated.pid);
  trackPidFile(pidfile);
  const controller = new AbortController();
  let sinkEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    sinkEntered = resolve;
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const promise = runNativeCommand({
    ...fixture('native-term-resistant-leader.mjs', counter, pidfile),
    signal: controller.signal,
    stop: { target: 'group', graceMs: 10 },
    cleanupTimeoutMs,
    onOutput: async () => {
      sinkEntered();
      await held;
    },
  });
  try {
    await entered;
    controller.abort(new Error('cancel'));
    await expect(promise).rejects.toThrow('cancel');
    const descendant = Number(await readFile(pidfile, 'utf8'));
    await until(
      () => !processAlive(descendant),
      'the TERM-resistant descendant to observe SIGKILL',
      cleanupTimeoutMs,
    );
    expect(unrelated.exitCode).toBeNull();
  } finally {
    release();
    unrelated.kill('SIGKILL');
    await new Promise<void>((resolve) => unrelated.once('close', () => resolve()));
  }
}, 5000);

test('parent exit with helper holding pipes remains cancellable and sink failure cleans up', async () => {
  const controller = new AbortController();
  await expect(
    runNativeCommand({
      ...fixture('native-orphaned-pipe-holder.mjs'),
      signal: controller.signal,
      stop: { target: 'group', graceMs: 0 },
      // The helper outlives the leader and keeps the pipes; only the caller's abort ends it.
      descendants: 'leave',
      onOutput: () => controller.abort(new Error('cancel after leader exit')),
    }),
  ).rejects.toThrow('cancel after leader exit');
  await expect(
    runNativeCommand({
      ...command("process.stdout.write('x');setInterval(()=>{},1000)"),
      timeoutMs: 1000,
      onOutput: () => {
        throw new Error('sink failure');
      },
    }),
  ).rejects.toThrow('sink failure');
});

test('pre-spawn abort creates no command and deadlines bound a live command', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already cancelled'));
  expect(() =>
    runNativeCommand({
      ...command('throw new Error("must not spawn")'),
      signal: controller.signal,
    }),
  ).toThrow('already cancelled');
  await expect(
    runNativeCommand({ ...command('setInterval(()=>{},1000)'), timeoutMs: 20 }),
  ).rejects.toMatchObject({ code: 'COMMAND_LIMIT' });
  expect(() => runNativeCommand(command(''))).toThrow('caller signal');
  expect(() =>
    runNativeCommand({ ...command(''), capture: true, timeoutMs: 100 }),
  ).toThrow('output budget');
});

test('an option the type never saw is refused by name, a removed one with its replacement', () => {
  // A spread is not checked for excess properties; the runtime refusal is the only one.
  const removed: Record<string, unknown> = { killGraceMs: 500 };
  expect(() => runNativeCommand({ ...command(''), timeoutMs: 100, ...removed })).toThrow(
    "Unknown runNativeCommand option killGraceMs; use stop: { target: 'group', graceMs }",
  );
  const unknown: Record<string, unknown> = { graceMillis: 500 };
  expect(() => runNativeCommand({ ...command(''), timeoutMs: 100, ...unknown })).toThrow(
    'Unknown runNativeCommand option graceMillis',
  );
});

test('onLeaderStarted reports the pid of the leader itself, once, before it exits', async () => {
  const started: unknown[] = [];
  const result = await runNativeCommand({
    executable: '/bin/sh',
    args: ['-c', 'echo $$'],
    timeoutMs: 5000,
    capture: true,
    maxOutputBytes: 64,
    onLeaderStarted: (event) => started.push(event),
  });
  const pid = Number(new TextDecoder().decode(result.stdout).trim());
  expect(started).toEqual([{ pid, commandPid: pid }]);
});

test('a throwing onLeaderStarted stops the command with that error', async () => {
  const marker = new Error('observer refused');
  await expect(
    runNativeCommand({
      ...command('setInterval(()=>{},1000)'),
      timeoutMs: 10_000,
      onLeaderStarted: () => {
        throw marker;
      },
    }),
  ).rejects.toBe(marker);
});

/**
 * Shell that starts a pipe holder in a session of its own and waits until it has left the group.
 * `setsid -f` returns before its child calls `setsid()`, so a leader that exits at once can still
 * catch the holder in its group; the holder writes its pid only after it left, and the wait is on that.
 */
function holderOutsideTheGroup(pidFile: string): string {
  return `setsid -f /bin/sh -c 'echo $$ > "${pidFile}"; exec sleep 30'; while [ ! -s "${pidFile}" ]; do :; done`;
}

test('drainTimeoutMs bounds the pipe a descendant outside the group keeps open', async () => {
  if (!Bun.which('setsid')) return;
  const holder = join(root, 'holder-pid');
  const other = join(root, 'unbounded-holder-pid');
  trackPidFile(holder);
  trackPidFile(other);
  const started = performance.now();
  // The leader exits at once; a session leader of its own keeps the output pipe.
  const error = await runNativeCommand({
    executable: '/bin/sh',
    args: ['-c', `${holderOutsideTheGroup(holder)}; exit 0`],
    envPolicy: 'ambient',
    timeoutMs: 20_000,
    drainTimeoutMs: 300,
  }).catch((caught: unknown) => caught);
  const pid = Number((await readFile(holder, 'utf8')).trim());
  try {
    expect(error).toMatchObject({ code: 'COMMAND_CLEANUP' });
    // The cause is the drain bound's failure, not the stop-cleanup one.
    expect(error).toMatchObject({
      cause: { message: expect.stringContaining('after leader exit') },
    });
    expect(performance.now() - started).toBeLessThan(5000);
    // Without the bound the same holder keeps the command until its deadline.
    const unbounded = await runNativeCommand({
      executable: '/bin/sh',
      args: ['-c', `${holderOutsideTheGroup(other)}; exit 0`],
      envPolicy: 'ambient',
      timeoutMs: 1500,
    }).catch((caught: unknown) => caught);
    expect(unbounded).toMatchObject({ code: 'COMMAND_LIMIT', reason: 'deadline' });
    process.kill(Number((await readFile(other, 'utf8')).trim()), 'SIGKILL');
  } finally {
    process.kill(pid, 'SIGKILL');
  }
});

test('caller-lifetime streaming has no hidden sixty-second deadline', async () => {
  const controller = new AbortController();
  const result = await runNativeCommand({
    ...command("setTimeout(()=>process.stdout.write('done'),61000)"),
    signal: controller.signal,
    capture: true,
    maxOutputBytes: 10,
  });
  expect(new TextDecoder().decode(result.stdout)).toBe('done');
  // The command takes 61 s by itself; the budget is the wait plus what a loaded host adds.
}, 120_000);

test('physically undrained native pipe abort completes before reader teardown', async () => {
  const reader = spawn(NODE, ['-e', 'process.stdin.pause();setInterval(()=>{},1000)'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  trackProcess(reader.pid);
  reader.stdin.on('error', () => undefined);
  // The reader never reads: this backlog exceeds any pipe buffer, so every later write stays pending.
  expect(reader.stdin.write(Buffer.alloc(4 * 1024 * 1024))).toBe(false);
  const controller = new AbortController();
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let sinks = 0;
  let outputSignal: AbortSignal | undefined;
  const producer = runNativeCommand({
    ...command(
      "const b=Buffer.alloc(65536);function write(){while(process.stdout.write(b)){}process.stdout.once('drain',write)}write();",
    ),
    signal: controller.signal,
    stop: { target: 'group', graceMs: 0 },
    onOutput: (bytes, _channel, signal) => {
      sinks++;
      outputSignal = signal;
      return new Promise<void>((resolve, reject) => {
        reader.stdin.write(bytes, (error) => (error ? reject(error) : resolve()));
        entered();
      });
    },
  });
  try {
    await waiting;
    const began = performance.now();
    controller.abort(new Error('undrained pipe cancelled'));
    await expect(producer).rejects.toThrow('undrained pipe cancelled');
    expect(performance.now() - began).toBeLessThan(1500);
    expect(reader.exitCode).toBeNull();
    expect(outputSignal?.aborted).toBe(true);
    const count = sinks;
    await eventLoopTurn();
    expect(sinks).toBe(count);
  } finally {
    reader.kill('SIGKILL');
    await new Promise<void>((resolve) => reader.once('close', () => resolve()));
  }
}, 5000);

test('early stdin close is handled without an unhandled EPIPE', async () => {
  const result = await runNativeCommand({
    ...command('process.stdin.destroy();process.exit(0)'),
    stdin: new Uint8Array(1024 * 1024),
    capture: true,
    maxOutputBytes: 10,
    timeoutMs: 2000,
  });
  expect(result.exitCode).toBe(0);
});

test('command grace and cleanup options control their native budgets', async () => {
  await expect(
    waitForCommandClose(new Promise<number>(() => undefined), 1),
  ).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(await waitForCommandClose(Promise.resolve(0), 100)).toBe(0);
  const controller = new AbortController();
  let began = 0;
  await expect(
    runNativeCommand({
      ...command(
        "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)",
      ),
      signal: controller.signal,
      stop: { target: 'group', graceMs: 80 },
      onOutput: () => {
        began = performance.now();
        controller.abort(new Error('grace control'));
      },
    }),
  ).rejects.toThrow('grace control');
  expect(performance.now() - began).toBeGreaterThanOrEqual(65);
});

test('synchronous spawn failure releases the caller listener and deadline', async () => {
  const controller = new AbortController();
  await expect(
    runNativeCommand({
      executable: NODE,
      args: ['\u0000'],
      signal: controller.signal,
      timeoutMs: 1000,
    }),
  ).rejects.toThrow('Command could not start');
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});

test('signal termination reports the observed signal without synthesizing an exit code', async () => {
  const result = await runNativeCommand({
    ...command("process.kill(process.pid,'SIGTERM')"),
    timeoutMs: 2000,
  });
  expect(result.exitCode).toBeNull();
  expect(result.signal).toBe('SIGTERM');
});

test('native deadline refuses timer overflow instead of silently firing after one millisecond', async () => {
  const input = command("setTimeout(()=>process.stdout.write('done'),40)");
  expect(() => runNativeCommand({ ...input, timeoutMs: 2_147_483_648 })).toThrow();
  const result = await runNativeCommand({
    ...input,
    timeoutMs: 2_147_483_647,
    capture: true,
    maxOutputBytes: 4,
  });
  expect(new TextDecoder().decode(result.stdout)).toBe('done');
});

test('an already aborted race observes a late producer rejection', async () => {
  const controller = new AbortController();
  const reason = new Error('already aborted');
  controller.abort(reason);
  await expect(
    raceAbort(Promise.reject(new Error('producer failure')), controller.signal),
  ).rejects.toBe(reason);
  await eventLoopTurn();
});
