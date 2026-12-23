import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { z } from 'zod';
import type { SqliteDatabase } from '../src/entrypoints/application';
import { AppError } from '../src/entrypoints/contract';
import {
  type CommandReceipts,
  type CommandReceiptsConfig,
  createCommandReceipts,
  type RunningCommand,
} from '../src/entrypoints/local-service';
import { handClock, localServiceDatabase } from './support/local-service-database';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';
import { sqliteScratchDir } from './support/sqlite-scratch';

reapAfterEachTest();

const StateSchema = z.object({ on: z.boolean() });
const CALL = {
  clientId: 'panel',
  requestId: 'pump-1',
  operation: 'pump.toggle',
  input: { on: true, room: 'cellar' },
  result: StateSchema,
};

function setup(config: Partial<CommandReceiptsConfig> = {}) {
  const db = config.db ?? localServiceDatabase();
  const logged: unknown[] = [];
  const log = (_message: string, data?: Record<string, unknown>) =>
    void logged.push(data);
  const receipts = createCommandReceipts({
    logger: { info: log, warn: log, error: log, debug: log },
    ...config,
    db,
  });
  return { db, receipts, logged };
}

/** A pump that counts how often it was switched. */
function pump() {
  const switched = { times: 0 };
  return {
    switched,
    async toggle(command: RunningCommand) {
      command.sent();
      switched.times += 1;
      await Bun.sleep(5);
      return { on: true };
    },
  };
}

const neverRuns = (): never => {
  throw new Error('a repeat must not run');
};

const repeat = (receipts: CommandReceipts) => receipts.run(CALL, neverRuns);

describe('one execution', () => {
  test('calls made at once run once and get one outcome', async () => {
    const { receipts } = setup();
    const { switched, toggle } = pump();
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () => receipts.run(CALL, toggle)),
    );
    expect(switched.times).toBe(1);
    expect(outcomes.filter((outcome) => !outcome.repeated)).toHaveLength(1);
    for (const outcome of outcomes)
      expect(outcome).toMatchObject({ state: 'succeeded', result: { on: true } });
  });

  test('two stores on one database run it once', async () => {
    const { db, receipts } = setup();
    const { switched, toggle } = pump();
    await Promise.all([
      receipts.run(CALL, toggle),
      setup({ db }).receipts.run(CALL, toggle),
    ]);
    expect(switched.times).toBe(1);
  });

  test('a repeat after the end gets the stored outcome', async () => {
    const { receipts } = setup();
    await receipts.run(CALL, pump().toggle);
    expect(await repeat(receipts)).toEqual({
      state: 'succeeded',
      result: { on: true },
      repeated: true,
    });
  });

  test('the same ID of another client is another command', async () => {
    const { receipts } = setup();
    const { switched, toggle } = pump();
    await receipts.run(CALL, toggle);
    await receipts.run({ ...CALL, clientId: 'phone' }, toggle);
    expect(switched.times).toBe(2);
  });

  test('the same ID with other content is refused, while it runs and after', async () => {
    const { receipts } = setup();
    const running = receipts.run(CALL, pump().toggle);
    const other = { ...CALL, input: { on: false, room: 'cellar' } };
    const refused = { code: 'REQUEST_ID_REUSED', status: 409 };
    await expect(receipts.run(other, neverRuns)).rejects.toMatchObject(refused);
    await running;
    await expect(receipts.run(other, neverRuns)).rejects.toMatchObject(refused);
    await expect(
      receipts.run({ ...CALL, operation: 'pump.stop' }, neverRuns),
    ).rejects.toMatchObject(refused);
  });

  test('the order of the input’s keys is not content', async () => {
    const { receipts } = setup();
    await receipts.run(CALL, pump().toggle);
    const outcome = await receipts.run(
      { ...CALL, input: { room: 'cellar', on: true } },
      neverRuns,
    );
    expect(outcome.repeated).toBe(true);
  });

  test('a caller that leaves does not stop the command, and its repeat gets the outcome', async () => {
    const { receipts } = setup();
    const { switched, toggle } = pump();
    const controller = new AbortController();
    const left = receipts.run({ ...CALL, signal: controller.signal }, toggle);
    controller.abort(new Error('left'));
    await expect(left).rejects.toThrow('left');
    expect(await receipts.run(CALL, toggle)).toMatchObject({
      state: 'succeeded',
      repeated: true,
    });
    expect(switched.times).toBe(1);
  });

  test('a caller that left before the call starts nothing', async () => {
    const { receipts } = setup();
    const { switched, toggle } = pump();
    await expect(
      receipts.run({ ...CALL, signal: AbortSignal.abort(new Error('left')) }, toggle),
    ).rejects.toThrow('left');
    expect(switched.times).toBe(0);
  });
});

describe('outcomes', () => {
  test('an error before sent() is rejected', async () => {
    const { receipts } = setup();
    const outcome = await receipts.run(CALL, () => {
      throw new AppError('PUMP_LOCKED', { status: 409, message: 'The pump is locked' });
    });
    const stored = {
      state: 'rejected',
      code: 'PUMP_LOCKED',
      message: 'The pump is locked',
    };
    expect(outcome).toMatchObject({ ...stored, repeated: false });
    expect(await repeat(receipts)).toMatchObject({ ...stored, repeated: true });
  });

  test('the other side’s no is failed', async () => {
    const { receipts } = setup();
    const outcome = await receipts.run(CALL, (command) => {
      command.sent();
      throw command.failed('PUMP_DRY', 'There is no water');
    });
    expect(outcome).toMatchObject({ state: 'failed', code: 'PUMP_DRY' });
    expect(await repeat(receipts)).toMatchObject({ state: 'failed', code: 'PUMP_DRY' });
  });

  test('a lost answer after sent() is unknown, with a code as well as without', async () => {
    const { receipts, logged } = setup();
    const lost = await receipts.run(CALL, (command) => {
      command.sent();
      throw new AppError('TIMEOUT', { status: 504, message: 'No answer' });
    });
    expect(lost).toMatchObject({ state: 'unknown', code: 'TIMEOUT' });
    expect(logged).toEqual([]);

    const cause = new Error('socket 192.0.2.7 closed');
    const broken = await receipts.run({ ...CALL, requestId: 'pump-2' }, (command) => {
      command.sent();
      throw cause;
    });
    expect(broken).toMatchObject({ state: 'unknown', code: 'INTERNAL_SERVER_ERROR' });
    expect(JSON.stringify(broken)).not.toContain('192.0.2.7');
    expect(logged).toEqual([
      expect.objectContaining({ error: cause, outcome: 'unknown' }),
    ]);
  });

  test('says whether a new command could succeed, and a repeat says the same', async () => {
    const { receipts } = setup();
    const outcome = async (
      requestId: string,
      execute: (command: RunningCommand) => { on: boolean },
    ) => {
      const first = await receipts.run({ ...CALL, requestId }, execute);
      const again = await receipts.run({ ...CALL, requestId }, neverRuns);
      if (first.state === 'succeeded' || again.state === 'succeeded')
        throw new Error('refused');
      expect(again.retryable).toBe(first.retryable);
      return first.retryable;
    };
    const refusal = (retryable?: boolean) =>
      new AppError('BUSY', {
        status: 503,
        ...(retryable !== undefined && { retryable }),
      });
    const refuse = (retryable?: boolean) => () => {
      throw refusal(retryable);
    };
    expect(await outcome('a', refuse(true))).toBe(true);
    expect(await outcome('b', refuse(false))).toBe(false);
    expect(await outcome('c', refuse())).toBeNull();
    expect(
      await outcome('d', (command) => {
        throw command.failed('DRY', 'No water', { retryable: true });
      }),
    ).toBe(true);
    expect(
      await outcome('e', (command) => {
        command.sent();
        throw refusal(true);
      }),
    ).toBe(false);
  });

  test('a command without a result succeeds with undefined, also on a repeat', async () => {
    const { receipts } = setup();
    const call = { ...CALL, result: z.void() };
    expect(await receipts.run(call, () => undefined)).toMatchObject({
      state: 'succeeded',
    });
    expect(await receipts.run(call, neverRuns)).toEqual({
      state: 'succeeded',
      result: undefined,
      repeated: true,
    });
  });

  test('a result that cannot be kept is unknown, never a success that a repeat could not get', async () => {
    const { receipts, logged } = setup();
    const outcome = await receipts.run({ ...CALL, result: z.string() }, (command) => {
      command.sent();
      return 'x'.repeat(70_000);
    });
    expect(outcome.state).toBe('unknown');
    expect(logged).toHaveLength(1);
  });
});

describe('a process that died', () => {
  async function crash(moment: 'before-sent' | 'after-sent'): Promise<SqliteDatabase> {
    const path = join(await sqliteScratchDir('stitchkit-receipts-'), 'home.db');
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'fixtures/command-receipts-crash.ts'),
        path,
        moment,
      ],
      { stdout: 'ignore', stderr: 'pipe' },
    );
    trackProcess(child.pid);
    await child.exited;
    if (child.signalCode !== 'SIGKILL')
      throw new Error(await new Response(child.stderr).text());
    return localServiceDatabase(path);
  }

  test('before sent(): nothing happened, the command is rejected', async () => {
    const { receipts } = setup({ db: await crash('before-sent') });
    expect(receipts.recover()).toEqual({ rejected: 1, unknown: 0 });
    expect(await receipts.run({ ...CALL, input: { on: true } }, neverRuns)).toMatchObject(
      {
        state: 'rejected',
        code: 'SERVICE_INTERRUPTED',
        retryable: true,
        repeated: true,
      },
    );
  });

  test('between sent() and the answer: nobody knows, the command is unknown', async () => {
    const { receipts } = setup({ db: await crash('after-sent') });
    expect(receipts.recover()).toEqual({ rejected: 0, unknown: 1 });
    expect(receipts.recover()).toEqual({ rejected: 0, unknown: 0 });
    expect(await receipts.run({ ...CALL, input: { on: true } }, neverRuns)).toMatchObject(
      {
        state: 'unknown',
        code: 'SERVICE_INTERRUPTED',
      },
    );
  });

  test('a service that forgot to recover still never runs it again', async () => {
    const { receipts } = setup({ db: await crash('after-sent') });
    expect(await receipts.run({ ...CALL, input: { on: true } }, neverRuns)).toMatchObject(
      {
        state: 'unknown',
      },
    );
  });

  test('recovery leaves alone what this process runs now', async () => {
    const { receipts } = setup();
    const running = receipts.run(CALL, pump().toggle);
    await Bun.sleep(1);
    expect(receipts.recover()).toEqual({ rejected: 0, unknown: 0 });
    expect((await running).state).toBe('succeeded');
  });
});

describe('what is remembered', () => {
  test('a finished command is forgotten after the retention, and only then', async () => {
    const clock = handClock();
    const { receipts } = setup({ now: clock.now, retentionMs: 1_000 });
    const { switched, toggle } = pump();
    await receipts.run(CALL, toggle);
    clock.pass(999);
    await receipts.run(CALL, toggle);
    expect(switched.times).toBe(1);
    clock.pass(1);
    await receipts.run(CALL, toggle);
    expect(switched.times).toBe(2);
  });

  test('a full client is refused instead of forgetting a command; another one is not', async () => {
    const { receipts } = setup({ maxPerClient: 1 });
    const { toggle } = pump();
    await receipts.run(CALL, toggle);
    const next = { ...CALL, requestId: 'pump-2' };
    await expect(receipts.run(next, neverRuns)).rejects.toMatchObject({
      code: 'COMMAND_RECEIPTS_FULL',
      status: 429,
    });
    expect((await repeat(receipts)).repeated).toBe(true);
    expect((await receipts.run({ ...next, clientId: 'phone' }, toggle)).repeated).toBe(
      false,
    );
  });

  test('a receipt that cannot be written fails the call, and a repeat does not run it', async () => {
    const { db, receipts, logged } = setup();
    db.exec(`CREATE TRIGGER refuse BEFORE UPDATE ON stitchkit_command_receipts
      WHEN NEW.state = 'succeeded' BEGIN SELECT RAISE(ABORT, 'disk is full'); END`);
    const { switched, toggle } = pump();
    await expect(receipts.run(CALL, toggle)).rejects.toThrow('disk is full');
    expect(logged).toHaveLength(1);
    expect(await repeat(receipts)).toMatchObject({ state: 'unknown' });
    expect(switched.times).toBe(1);
  });
});
