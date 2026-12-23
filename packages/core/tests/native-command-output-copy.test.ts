import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { startNativeCommand } from '../src/process/command-owner';
import { NativeCommandOptionsSchema } from '../src/process/contract';
import type {
  NativeCommandLaunchedOutput,
  NativeCommandLaunchedProcess,
} from '../src/process/launch';
import { createOutputDrain } from '../src/process/output-drain';

function createStructuralOutput() {
  const emitter = new EventEmitter();
  let destroyed = false;
  const output: NativeCommandLaunchedOutput = {
    get destroyed() {
      return destroyed;
    },
    on(event, listener) {
      emitter.on(event, listener);
      return output;
    },
    destroy() {
      destroyed = true;
    },
  };
  return {
    output,
    emitData(chunk: Uint8Array) {
      emitter.emit('data', chunk);
    },
  };
}

function createStructuralChild() {
  const emitter = new EventEmitter();
  const stdout = createStructuralOutput();
  const stderr = createStructuralOutput();
  let exitCode: number | null = null;
  let signalCode: string | null = null;
  function on(
    event: 'error',
    listener: (error: Error) => void,
  ): NativeCommandLaunchedProcess;
  function on(
    event: 'exit' | 'close',
    listener: (code: number | null, signal: string | null) => void,
  ): NativeCommandLaunchedProcess;
  function on(
    event: 'error' | 'exit' | 'close',
    listener:
      | ((error: Error) => void)
      | ((code: number | null, signal: string | null) => void),
  ): NativeCommandLaunchedProcess {
    emitter.on(event, listener);
    return child;
  }
  const child: NativeCommandLaunchedProcess = {
    pid: 424242,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    stdout: stdout.output,
    stderr: stderr.output,
    kill() {
      return true;
    },
    on,
  };
  return {
    child,
    stdout,
    stderr,
    finish(code = 0) {
      exitCode = code;
      signalCode = null;
      emitter.emit('exit', code, null);
      emitter.emit('close', code, null);
    },
  };
}

test('createOutputDrain copies each pooled Buffer chunk before reuse or in-flight mutation', async () => {
  const controller = new AbortController();
  const seenInSink: string[] = [];
  const options = NativeCommandOptionsSchema.parse({
    executable: '/bin/true',
    capture: true,
    maxOutputBytes: 1024,
    timeoutMs: 2000,
    onOutput(chunk: Uint8Array, channel: 'stdout' | 'stderr') {
      seenInSink.push(`${channel}:${new TextDecoder().decode(chunk)}`);
      // Mutate the yielded Buffer inside onOutput while capture is active:
      // captured chunks must already hold independent copies before onOutput runs.
      chunk.fill(0x58);
    },
  });
  const drain = createOutputDrain(options, controller.signal);

  const pool = Buffer.alloc(128, 0xaa);
  const stdoutView = pool.subarray(16, 22);
  const stderrView = pool.subarray(64, 70);

  async function* reusedStream(view: Buffer, payloads: readonly string[]) {
    for (const payload of payloads) {
      view.write(payload, 0, 'utf8');
      yield view;
      // Reuse the exact same backing memory immediately after yielding.
      view.fill(0x21);
    }
  }

  await Promise.all([
    drain.drain(reusedStream(stdoutView, ['alpha1', 'bravo2', 'charl3']), 'stdout'),
    drain.drain(reusedStream(stderrView, ['err001', 'err002']), 'stderr'),
  ]);

  const captured = drain.captured();
  expect(new TextDecoder().decode(captured.stdout)).toBe('alpha1bravo2charl3');
  expect(new TextDecoder().decode(captured.stderr)).toBe('err001err002');
  expect(seenInSink.filter((entry) => entry.startsWith('stdout:'))).toEqual([
    'stdout:alpha1',
    'stdout:bravo2',
    'stdout:charl3',
  ]);
});

test('structural launch outputStream isolates reused pooled Buffers and enforces truncation without capture', async () => {
  const fake = createStructuralChild();
  const received: { channel: 'stdout' | 'stderr'; bytes: Uint8Array; text: string }[] =
    [];

  const owner = startNativeCommand(
    {
      executable: '/bin/true',
      capture: false,
      timeoutMs: 2000,
      onOutput(chunk: Uint8Array, channel: 'stdout' | 'stderr') {
        received.push({ channel, bytes: chunk, text: new TextDecoder().decode(chunk) });
      },
    },
    undefined,
    {
      group: false,
      launch: () => fake.child,
    },
  );

  // Emit two pooled Buffer subarrays synchronously and overwrite the shared pool immediately
  // before the async iterator drains the queue (capture is false, isolating launch.ts).
  const pool = Buffer.alloc(128, 0xcc);
  const shared = pool.subarray(32, 38);
  shared.write('first1', 0, 'utf8');
  fake.stdout.emitData(shared);
  shared.fill(0x5a);

  shared.write('secnd2', 0, 'utf8');
  fake.stdout.emitData(shared);
  shared.fill(0x5a);

  shared.write('err111', 0, 'utf8');
  fake.stderr.emitData(shared);
  shared.fill(0x5a);

  fake.finish(0);
  const result = await owner.result;
  expect(result.exitCode).toBe(0);
  expect(result.stdout.byteLength).toBe(0);
  expect(
    received.filter((entry) => entry.channel === 'stdout').map((entry) => entry.text),
  ).toEqual(['first1', 'secnd2']);
  expect(
    received.filter((entry) => entry.channel === 'stderr').map((entry) => entry.text),
  ).toEqual(['err111']);
  for (const entry of received) {
    expect(Buffer.isBuffer(entry.bytes)).toBe(false);
    expect(entry.bytes.byteOffset).toBe(0);
    expect(entry.bytes.buffer.byteLength).toBe(entry.bytes.byteLength);
    expect(entry.bytes.buffer).not.toBe(pool.buffer);
  }

  // Truncation path (available < chunk.byteLength): kept prefix is copied before failure surfaces.
  const truncated = createStructuralChild();
  const keptBeforeLimit: string[] = [];
  const limitedOwner = startNativeCommand(
    {
      executable: '/bin/true',
      capture: false,
      timeoutMs: 2000,
      onOutput(chunk) {
        keptBeforeLimit.push(new TextDecoder().decode(chunk));
      },
    },
    undefined,
    {
      group: false,
      maxBufferedBytes: 4,
      launch: () => truncated.child,
    },
  );
  const overPool = Buffer.alloc(32, 0xdd);
  const overView = overPool.subarray(8, 16);
  overView.write('abcdefgh', 0, 'utf8');
  truncated.stdout.emitData(overView);
  overView.fill(0x5a);
  truncated.finish(0);

  await expect(limitedOwner.result).rejects.toMatchObject({
    code: 'COMMAND_LIMIT',
    reason: 'output-budget',
  });
  expect(keptBeforeLimit).toEqual(['abcd']);
});
