/** `runTextCommand`: what a command said, and a refusal in its own words. */
import { describe, expect, test } from 'bun:test';
import {
  NativeCommandError,
  runTextCommand,
  TextCommandError,
  TextCommandLimitError,
} from '../src/entrypoints/process';
import { instanceOf } from './support/narrow';

const sh = (script: string, options = {}) =>
  runTextCommand({
    ...{ executable: '/bin/sh', args: ['-c', script], timeoutMs: 10_000 },
    ...options,
  });
const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

describe('runTextCommand', () => {
  test('answers both channels as they were written', async () => {
    expect(await sh("printf 'où\\n'; printf 'a note' >&2")).toEqual({
      ...{ exitCode: 0, signal: null },
      ...{ stdout: 'où\n', stderr: 'a note' },
    });
  });

  test('gives a text to the command and closes its input', async () => {
    const { stdout } = await sh('cat', { stdin: 'première\n' });
    expect(stdout).toBe('première\n');
  });

  test('refuses another end with the last words of the command, and keeps all of them', async () => {
    const failed = instanceOf(
      await refusal(sh("echo said; echo 'no such lamp' >&2; exit 3")),
      TextCommandError,
    );
    expect(failed.message).toBe('/bin/sh ended with code 3: no such lamp');
    expect(failed).toMatchObject({
      ...{ code: 'COMMAND_FAILED', executable: '/bin/sh' },
      result: { exitCode: 3, stdout: 'said\n', stderr: 'no such lamp\n' },
    });
    // One that is silent on stderr is heard on stdout.
    expect(await refusal(sh('echo said; exit 1'))).toMatchObject({
      message: '/bin/sh ended with code 1: said',
    });
    expect(await refusal(sh('kill -TERM $$'))).toMatchObject({
      message: '/bin/sh ended by SIGTERM',
      result: { exitCode: null, signal: 'SIGTERM' },
    });
    const long = instanceOf(
      await refusal(sh('head -c 9000 /dev/zero | tr "\\0" x >&2; echo end >&2; exit 1')),
      TextCommandError,
    );
    expect(long.message).toEndWith('xend');
    expect(long.message.length).toBeLessThan(2_100);
    expect(long.result.stderr).toHaveLength(9_004);
  });

  test('leaves the codes to the caller that names them', async () => {
    expect((await sh('exit 3', { exitCodes: [0, 3] })).exitCode).toBe(3);
    expect(await refusal(sh('exit 4', { exitCodes: [0, 3] }))).toBeInstanceOf(
      TextCommandError,
    );
    expect((await sh('exit 4', { exitCodes: 'any' })).exitCode).toBe(4);
    const { signal } = await sh('kill -TERM $$', { exitCodes: 'any' });
    expect(signal).toBe('SIGTERM');
  });

  test('is bounded: by a megabyte unless the caller says otherwise, and by its time', async () => {
    const many = (count: number) => `head -c ${count} /dev/zero`;
    expect((await sh(many(1024 * 1024))).stdout).toHaveLength(1024 * 1024);
    const limited = { code: 'COMMAND_LIMIT', reason: 'output-budget' };
    expect(await refusal(sh(many(1024 * 1024 + 1)))).toMatchObject(limited);
    expect(await refusal(sh(many(11), { maxOutputBytes: 10 }))).toMatchObject(limited);
    const late = instanceOf(
      await refusal(sh('exec sleep 5', { timeoutMs: 50 })),
      NativeCommandError,
    );
    expect(late.reason).toBe('deadline');
  });

  test('a command that is stopped is refused with what it said until then', async () => {
    const seen: string[] = [];
    const late = instanceOf(
      await refusal(
        sh("echo step one; echo 'waiting for the lamp' >&2; exec sleep 5", {
          timeoutMs: 700,
          onOutput: (_: Uint8Array, channel: string) => void seen.push(channel),
        }),
      ),
      TextCommandLimitError,
    );
    expect(late).toMatchObject({
      ...{ code: 'COMMAND_LIMIT', reason: 'deadline', executable: '/bin/sh' },
      message: '/bin/sh: Command deadline exceeded: waiting for the lamp',
      result: { stdout: 'step one\n', stderr: 'waiting for the lamp\n' },
    });
    expect(late.cause).toBeInstanceOf(NativeCommandError);
    expect(seen.toSorted()).toEqual(['stderr', 'stdout']);
  });
});
