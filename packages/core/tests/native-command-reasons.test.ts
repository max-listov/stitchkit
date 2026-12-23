import { expect, test } from 'bun:test';
import {
  NativeCommandError,
  type NativeCommandOptions,
  runNativeCommand,
} from '../src/entrypoints/process';
import { reapAfterEachTest, trackGroupLeader } from './support/process-reaper';

reapAfterEachTest();

async function failure(input: NativeCommandOptions): Promise<NativeCommandError> {
  try {
    await runNativeCommand(input);
  } catch (error) {
    if (!(error instanceof NativeCommandError)) throw error;
    return error;
  }
  throw new Error('Expected a native command failure');
}

const command = (script: string) => ({
  executable: process.execPath,
  args: ['-e', script],
});

test('native deadline and combined binary overflow classify independently of identical messages', async () => {
  const deadline = await failure({
    ...command('setInterval(()=>{},1000)'),
    timeoutMs: 20,
    stop: { target: 'group', graceMs: 0 },
  });
  const budget = await failure({
    ...command(
      'process.stdout.write(Buffer.from([255,0,97]));process.stderr.write(Buffer.from([98]));',
    ),
    timeoutMs: 2000,
    capture: true,
    maxOutputBytes: 3,
    stop: { target: 'group', graceMs: 0 },
  });
  deadline.message = budget.message = 'same wording';
  expect(deadline).toMatchObject({ code: 'COMMAND_LIMIT', reason: 'deadline' });
  expect(budget).toMatchObject({ code: 'COMMAND_LIMIT', reason: 'output-budget' });
  expect(deadline.message).toBe(budget.message);
  const exact = await runNativeCommand({
    ...command(
      'process.stdout.write(Buffer.from([255,0,97]));process.stderr.write(Buffer.from([98]));',
    ),
    timeoutMs: 2000,
    capture: true,
    maxOutputBytes: 4,
  });
  expect([...exact.stdout]).toEqual([255, 0, 97]);
  expect([...exact.stderr]).toEqual([98]);
});

test('caller abort and output sink errors retain identity even with deadline wording', async () => {
  const caller = new Error('Command deadline exceeded');
  const controller = new AbortController();
  const pending = runNativeCommand({
    ...command("process.stdout.write('ready');setInterval(()=>{},1000)"),
    signal: controller.signal,
    stop: { target: 'group', graceMs: 0 },
    onOutput: () => controller.abort(caller),
  });
  await expect(pending).rejects.toBe(caller);
  const sink = new Error('Command output budget exceeded');
  await expect(
    runNativeCommand({
      ...command("process.stdout.write('ready');setInterval(()=>{},1000)"),
      timeoutMs: 2000,
      stop: { target: 'group', graceMs: 0 },
      onOutput: () => {
        throw sink;
      },
    }),
  ).rejects.toBe(sink);
});

test('native unavailability has its syscall cause and no limit reason', async () => {
  const error = await failure({
    executable: '/nonexistent-stitchkit-command',
    timeoutMs: 2000,
  });
  expect(error.code).toBe('COMMAND_UNAVAILABLE');
  expect(error.reason).toBeUndefined();
  expect(error.cause).toMatchObject({ code: 'ENOENT' });
});

test('command error constructor preserves existing calls and validates supplied limit evidence', () => {
  const cause = new Error('observed cause');
  for (const code of [
    'COMMAND_LIMIT',
    'COMMAND_UNAVAILABLE',
    'COMMAND_CLEANUP',
  ] satisfies NativeCommandError['code'][]) {
    const error = new NativeCommandError(code, 'caller wording', { cause });
    expect(error.code).toBe(code);
    expect(error.cause).toBe(cause);
    expect(error.reason).toBeUndefined();
  }
  const limit = new NativeCommandError('COMMAND_LIMIT', 'caller wording', {
    cause,
    reason: 'deadline',
  });
  expect(limit.cause).toBe(cause);
  expect(limit.reason).toBe('deadline');
  const stdinLimit = new NativeCommandError('COMMAND_LIMIT', 'caller wording', {
    cause,
    reason: 'stdin-budget',
  });
  expect(stdinLimit.cause).toBe(cause);
  expect(stdinLimit.reason).toBe('stdin-budget');
  expect(() =>
    Reflect.construct(NativeCommandError, [
      'COMMAND_LIMIT',
      'bad evidence',
      { reason: 'unknown' },
    ]),
  ).toThrow();
  expect(() =>
    Reflect.construct(NativeCommandError, [
      'COMMAND_CLEANUP',
      'bad evidence',
      { reason: 'deadline' },
    ]),
  ).toThrow('Only COMMAND_LIMIT');
  expect(() =>
    Reflect.construct(NativeCommandError, [
      'COMMAND_UNAVAILABLE',
      'bad evidence',
      { reason: 'stdin-budget' },
    ]),
  ).toThrow('Only COMMAND_LIMIT');
});

test('streamed stdin overflow classifies as COMMAND_LIMIT with reason stdin-budget', async () => {
  const stdin = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('0123456789'));
      controller.close();
    },
  });
  const error = await failure({
    ...command("process.stdin.on('data', () => {})"),
    stdin,
    maxStdinBytes: 8,
    timeoutMs: 2_000,
    stop: { target: 'group', graceMs: 0 },
    onLeaderStarted: trackGroupLeader,
  });
  error.message = 'same wording';
  expect(error).toMatchObject({ code: 'COMMAND_LIMIT', reason: 'stdin-budget' });
});

test('cleanup aggregate and exactly-once settlement preserve the initial structured deadline', async () => {
  const cleanupCause = new Error('external cleanup failed');
  let calls = 0;
  let eventCause: unknown;
  let leaderSignal: string | null = null;
  const error = await failure({
    ...command('setInterval(()=>{},1000)'),
    timeoutMs: 20,
    stop: { target: 'group', graceMs: 0 },
    onLeaderSettled: (event) => {
      calls++;
      // A stopped command settles with its cause and the exit the kernel reported after the stop.
      expect(event.kind).toBe('stopped');
      if (event.kind === 'stopped') {
        eventCause = event.cause;
        leaderSignal = event.signal;
      }
      throw cleanupCause;
    },
  });
  expect(leaderSignal).not.toBeNull();
  expect(error.code).toBe('COMMAND_CLEANUP');
  expect(error.reason).toBeUndefined();
  expect(error.cause).toBeInstanceOf(AggregateError);
  if (!(error.cause instanceof AggregateError)) throw error;
  const initial = error.cause.errors[0];
  expect(initial).toBe(eventCause);
  expect(initial).toMatchObject({ code: 'COMMAND_LIMIT', reason: 'deadline' });
  expect(error.cause.errors[1]).toMatchObject({
    code: 'COMMAND_CLEANUP',
    cause: { errors: [{ kind: 'stopped', cause: initial }, cleanupCause] },
  });
  expect(calls).toBe(1);
});
