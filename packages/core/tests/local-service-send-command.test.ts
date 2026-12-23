/** A program sends a command over a connection that breaks at the worst moments. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer as createNetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ApiError, AppError, createClient, defineContract } from '../src/entrypoints';
import {
  CommandRequestIdSchema,
  createCommandReceipts,
  sendCommand,
} from '../src/entrypoints/local-service';
import {
  createServer,
  createUnixClientTransport,
  implement,
} from '../src/entrypoints/server';
import { localServiceDatabase } from './support/local-service-database';

const contract = defineContract(
  { prefix: 'home' },
  {
    set: {
      method: 'POST',
      path: '/set',
      desc: 'Switch the lamp',
      input: z.object({ requestId: CommandRequestIdSchema, on: z.boolean() }),
      output: z.object({ on: z.boolean() }),
    },
  },
);

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/** A service with receipts, and a wire to it that loses the answers it is told to lose. */
async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'sk-cmd-'));
  closing.push(() => rmSync(directory, { recursive: true, force: true }));
  const home: { switched: number; asked: number; refuse: AppError | undefined } = {
    switched: 0,
    asked: 0,
    refuse: undefined,
  };
  const receipts = createCommandReceipts({ db: localServiceDatabase() });
  const server = createServer({
    unix: { path: join(directory, 'home.sock'), mode: 0o600 },
    services: [
      implement(contract, {
        async set({ input }) {
          home.asked += 1;
          if (home.refuse) throw home.refuse;
          const outcome = await receipts.run(
            {
              clientId: 'panel',
              requestId: input.requestId,
              operation: 'set',
              input,
              result: contract.endpoints.set.output,
            },
            async (command) => {
              if (!input.on) throw command.failed('STUCK', 'The switch is stuck');
              command.sent();
              home.switched += 1;
              return { on: input.on };
            },
          );
          if (outcome.state === 'succeeded') return outcome.result;
          throw new AppError(outcome.code, {
            status: 502,
            retryable: false,
            details: { outcome: outcome.state },
          });
        },
      }),
    ],
  });
  closing.push(() => server.shutdown({ gracePeriodMs: 50 }));

  const wire = { lose: 0 };
  const open = new Set<Socket>();
  const wirePath = join(directory, 'wire.sock');
  const relay = createNetServer((program) => {
    const service = connect(join(directory, 'home.sock'));
    for (const socket of [program, service]) {
      open.add(socket);
      socket.on('error', () => undefined).on('close', () => open.delete(socket));
    }
    program.pipe(service);
    service.on('data', (answer) => {
      // The service has done its work by now; only the program does not hear of it.
      if (wire.lose > 0) {
        wire.lose -= 1;
        program.destroy();
        service.destroy();
      } else program.write(answer);
    });
    program.on('close', () => service.destroy());
  });
  await new Promise<void>((resolve) => relay.listen(wirePath, resolve));
  const cut = () =>
    new Promise<void>((resolve) => {
      relay.close(() => resolve());
      for (const socket of open) socket.destroy();
    });
  closing.push(cut);
  const transport = createUnixClientTransport({ socketPath: wirePath });
  closing.push(() => transport.close());
  const client = createClient(contract, {
    baseUrl: 'http://home',
    fetch: transport.fetch,
    retry: { limit: 0 },
  });
  const set = (on: boolean) => (requestId: string) => client.set({ requestId, on });
  return { home, wire, cut, set };
}

describe('sendCommand', () => {
  test('answers with what the service answered, and makes an ID for each command', async () => {
    const { set } = await setup();
    const one = await sendCommand(set(true));
    expect(one).toMatchObject({ state: 'answered', answer: { on: true } });
    expect((await sendCommand(set(true))).requestId).not.toBe(one.requestId);
    expect((await sendCommand(set(true), { requestId: 'mine' })).requestId).toBe('mine');
  });

  test('a lost answer is asked for again, and the command runs once', async () => {
    const { set, wire, home } = await setup();
    wire.lose = 2;
    expect(await sendCommand(set(true))).toMatchObject({
      state: 'answered',
      answer: { on: true },
    });
    expect(home).toMatchObject({ switched: 1, asked: 3 });
  });

  test('without an answer in time the outcome is unknown and not a failure', async () => {
    const { set, wire, cut, home } = await setup();
    wire.lose = Number.POSITIVE_INFINITY;
    expect(await sendCommand(set(true), { repeatForMs: 0 })).toMatchObject({
      state: 'unknown',
    });
    expect(home).toMatchObject({ switched: 1, asked: 1 });
    // The service goes away after the first attempt: what was not sent again says nothing of it.
    const sending = sendCommand(set(true), { repeatForMs: 300 });
    await Bun.sleep(100);
    await cut();
    expect(await sending).toMatchObject({ state: 'unknown' });
    expect(home.switched).toBe(2);
  });

  test('a command that never left is a failure, and so is a refusal', async () => {
    const { set, cut, home } = await setup();
    home.refuse = new AppError('CONTROL_NOT_ALLOWED', { status: 403 });
    await expect(sendCommand(set(true))).rejects.toMatchObject({
      code: 'CONTROL_NOT_ALLOWED',
    });
    expect(home.asked).toBe(1);
    await cut();
    const started = performance.now();
    await expect(sendCommand(set(true))).rejects.toThrow('Unix socket connection failed');
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('a stored failure is told from an error that says nothing of the command', async () => {
    const { set, wire, home } = await setup();
    const isOutcome = (error: unknown) =>
      ApiError.is(error) &&
      z.object({ outcome: z.string() }).safeParse(error.details).success;
    wire.lose = 1;
    await expect(sendCommand(set(false), { isOutcome })).rejects.toMatchObject({
      code: 'STUCK',
    });

    wire.lose = 1;
    const sending = sendCommand(set(true), { isOutcome });
    while (home.asked < 3) await Bun.sleep(1);
    home.refuse = new AppError('CLIENT_KEY_REVOKED', { status: 401, retryable: false });
    // The lamp is on; "your key was revoked" must not read as "the lamp was not switched".
    expect(await sending).toMatchObject({
      state: 'unknown',
      cause: { code: 'CLIENT_KEY_REVOKED' },
    });
    expect(home.switched).toBe(1);
  });

  test('its signal ends the wait', async () => {
    const { set, wire } = await setup();
    wire.lose = Number.POSITIVE_INFINITY;
    const signal = AbortSignal.timeout(80);
    await expect(sendCommand(set(true), { signal })).rejects.toThrow('timed out');
  });
});
