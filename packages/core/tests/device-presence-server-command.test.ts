import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createSocketIOClient } from '../src/entrypoints/index';
import {
  createDevicePresenceClient,
  createDevicePresenceContract,
  type DevicePresenceClient,
} from '../src/entrypoints/realtime';
import {
  bindDevicePresence,
  createServer,
  createSocketIOServer,
} from '../src/entrypoints/server';
import { eventually } from './support/agent-composition';

const contract = createDevicePresenceContract({
  media: {
    state: z.strictObject({ playing: z.boolean() }),
    command: z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('play') }),
      z.strictObject({
        action: z.literal('seek'),
        positionSec: z.number().nonnegative(),
      }),
    ]),
    result: z.strictObject({ accepted: z.boolean() }),
  },
  windows: {
    state: z.strictObject({ open: z.number().int().nonnegative() }),
    command: z.strictObject({ action: z.literal('focus'), windowId: z.string().min(1) }),
  },
});

const identities: Record<string, { accountId: string; deviceId: string }> = {
  'alice-mac': { accountId: 'alice', deviceId: 'mac-alice' },
  'bob-web': { accountId: 'bob', deviceId: 'web-bob' },
};

const running: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const harness of running.splice(0)) await harness.stop();
});

async function startHarness() {
  const socket = await createSocketIOServer({
    transports: ['websocket'],
    handshake: {
      schema: z.object({ token: z.string() }),
      verify: ({ token }) => identities[token] ?? null,
    },
  });
  const presence = bindDevicePresence(contract, socket, {
    accountOf: (identity) => identity.accountId,
    commandTimeoutMs: 2_000,
  });
  const server = createServer({ port: 0, hostname: '127.0.0.1', socket });
  const clients: {
    transport: ReturnType<typeof createSocketIOClient>;
    device: DevicePresenceClient<typeof contract.capabilities>;
  }[] = [];

  const harness = {
    presence,
    /** Connect one announced device and wait until the server lists it. */
    async device(
      token: string,
      setup: (device: DevicePresenceClient<typeof contract.capabilities>) => void,
    ) {
      const identity = identities[token];
      if (!identity) throw new Error(`unknown token ${token}`);
      const transport = createSocketIOClient({
        url: `http://127.0.0.1:${server.port}`,
        auth: { token },
        transports: ['websocket'],
      });
      const device = createDevicePresenceClient(contract, {
        transport,
        device: { deviceId: identity.deviceId, name: token, platform: 'test' },
      });
      setup(device);
      clients.push({ transport, device });
      transport.connect();
      await eventually(
        () =>
          presence
            .listDevices(identity.accountId)
            .some((d) => d.deviceId === identity.deviceId),
        5_000,
      );
      return { transport, device };
    },
    async stop() {
      for (const { transport, device } of clients) {
        device.close();
        transport.disconnect();
      }
      presence.unbind();
      await server.shutdown({ gracePeriodMs: 0 });
    },
  };
  running.push(harness);
  return harness;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('DevicePresenceServer.sendCommand', () => {
  test('delivers a typed command to the device, returns its checked result and counts it as pending meanwhile', async () => {
    const harness = await startHarness();
    const seen: { command: unknown; from: string }[] = [];
    const release = deferred<{ accepted: boolean }>();
    await harness.device('alice-mac', (device) => {
      device.onCommand('media', (command, context) => {
        seen.push({ command, from: context.fromDeviceId });
        return release.promise;
      });
    });

    const reply = harness.presence.sendCommand({
      accountId: 'alice',
      targetDeviceId: 'mac-alice',
      capability: 'media',
      command: { action: 'seek', positionSec: 42 },
    });
    await eventually(() => harness.presence.snapshot().pendingCommands === 1, 3_000);
    release.resolve({ accepted: true });
    const result = await reply;

    expect(result).toMatchObject({
      schemaVersion: 1,
      outcome: 'ok',
      result: { accepted: true },
    });
    // The result is typed by the capability's `result` schema.
    if (result.outcome === 'ok') expect(result.result?.accepted).toBe(true);
    expect(seen).toEqual([
      { command: { action: 'seek', positionSec: 42 }, from: 'server' },
    ]);
    expect(harness.presence.snapshot().pendingCommands).toBe(0);

    const labelled = await harness.presence.sendCommand({
      accountId: 'alice',
      targetDeviceId: 'mac-alice',
      capability: 'media',
      command: { action: 'play' },
      from: 'agent-tool',
    });
    expect(labelled.outcome).toBe('ok');
    expect(seen[1]?.from).toBe('agent-tool');
  }, 15_000);

  test('refuses another account, an offline device and a capability the device does not announce, without delivering', async () => {
    const harness = await startHarness();
    let delivered = 0;
    await harness.device('alice-mac', (device) => {
      device.onCommand('media', () => {
        delivered += 1;
        return { accepted: true };
      });
    });
    await harness.device('bob-web', () => undefined);

    const send = (
      accountId: string,
      targetDeviceId: string,
      capability: 'media' | 'windows',
    ) =>
      capability === 'media'
        ? harness.presence.sendCommand({
            accountId,
            targetDeviceId,
            capability,
            command: { action: 'play' },
          })
        : harness.presence.sendCommand({
            accountId,
            targetDeviceId,
            capability,
            command: { action: 'focus', windowId: 'w1' },
          });

    expect(await send('bob', 'mac-alice', 'media')).toMatchObject({
      outcome: 'error',
      code: 'FORBIDDEN',
    });
    expect(await send('carol', 'mac-alice', 'media')).toMatchObject({
      outcome: 'error',
      code: 'FORBIDDEN',
    });
    expect(await send('alice', 'ipad-alice', 'media')).toMatchObject({
      outcome: 'error',
      code: 'DEVICE_OFFLINE',
    });
    expect(await send('alice', 'mac-alice', 'windows')).toMatchObject({
      outcome: 'error',
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'Target device "mac-alice" does not announce capability "windows"',
    });
    expect(delivered).toBe(0);

    // Positive control: the same account, device and capability is delivered.
    expect(await send('alice', 'mac-alice', 'media')).toMatchObject({ outcome: 'ok' });
    expect(delivered).toBe(1);
  }, 15_000);

  test('times out a silent device and frees the pending slot', async () => {
    const harness = await startHarness();
    await harness.device('alice-mac', (device) => {
      device.onCommand('media', () => new Promise(() => undefined));
    });
    const result = await harness.presence.sendCommand({
      accountId: 'alice',
      targetDeviceId: 'mac-alice',
      capability: 'media',
      command: { action: 'play' },
      timeoutMs: 80,
    });
    expect(result).toMatchObject({ outcome: 'error', code: 'TIMEOUT' });
    expect(harness.presence.snapshot().pendingCommands).toBe(0);

    const tooLong = await harness.presence.sendCommand({
      accountId: 'alice',
      targetDeviceId: 'mac-alice',
      capability: 'media',
      command: { action: 'play' },
      timeoutMs: 600_000,
    });
    expect(tooLong).toMatchObject({ outcome: 'error', code: 'INVALID_COMMAND' });
  }, 15_000);

  test('an aborted signal rejects with its reason, frees the slot and ignores the late result', async () => {
    const harness = await startHarness();
    const release = deferred<{ accepted: boolean }>();
    let delivered = 0;
    await harness.device('alice-mac', (device) => {
      device.onCommand('media', () => {
        delivered += 1;
        return release.promise;
      });
    });

    const controller = new AbortController();
    const reply = harness.presence.sendCommand({
      accountId: 'alice',
      targetDeviceId: 'mac-alice',
      capability: 'media',
      command: { action: 'play' },
      signal: controller.signal,
    });
    await eventually(
      () => delivered === 1 && harness.presence.snapshot().pendingCommands === 1,
      3_000,
    );
    const reason = new Error('the agent tool was cancelled');
    controller.abort(reason);
    await expect(reply).rejects.toBe(reason);
    expect(harness.presence.snapshot().pendingCommands).toBe(0);
    release.resolve({ accepted: true });

    const already = new AbortController();
    already.abort(new Error('before send'));
    await expect(
      harness.presence.sendCommand({
        accountId: 'alice',
        targetDeviceId: 'mac-alice',
        capability: 'media',
        command: { action: 'play' },
        signal: already.signal,
      }),
    ).rejects.toThrow('before send');
    expect(delivered).toBe(1);
  }, 15_000);

  test('a device that disconnects or a server that unbinds settles the wait with DEVICE_OFFLINE', async () => {
    const harness = await startHarness();
    let delivered = 0;
    const mac = await harness.device('alice-mac', (device) => {
      device.onCommand('media', () => {
        delivered += 1;
        return new Promise(() => undefined);
      });
    });
    const command = {
      accountId: 'alice',
      targetDeviceId: 'mac-alice',
      capability: 'media',
      command: { action: 'play' },
    } as const;

    const dropped = harness.presence.sendCommand(command);
    await eventually(() => delivered === 1, 3_000);
    mac.transport.disconnect();
    expect(await dropped).toMatchObject({ outcome: 'error', code: 'DEVICE_OFFLINE' });
    expect(harness.presence.snapshot().pendingCommands).toBe(0);

    mac.transport.connect();
    await eventually(() => harness.presence.listDevices('alice').length === 1, 5_000);
    const unbound = harness.presence.sendCommand(command);
    await eventually(() => delivered === 2, 3_000);
    harness.presence.unbind();
    expect(await unbound).toMatchObject({ outcome: 'error', code: 'DEVICE_OFFLINE' });
    expect(await harness.presence.sendCommand(command)).toMatchObject({
      outcome: 'error',
      code: 'DEVICE_OFFLINE',
    });
  }, 15_000);

  test('a command failing its schema, an unknown capability or an empty address throws before anything is sent', async () => {
    const harness = await startHarness();
    await expect(
      harness.presence.sendCommand({
        accountId: 'alice',
        targetDeviceId: 'mac-alice',
        capability: 'media',
        // @ts-expect-error — `positionSec` must be a non-negative number.
        command: { action: 'seek', positionSec: 'end' },
      }),
    ).rejects.toThrow();
    await expect(
      harness.presence.sendCommand({
        accountId: 'alice',
        targetDeviceId: 'mac-alice',
        // @ts-expect-error — not a declared capability.
        capability: 'lights',
        command: { action: 'play' },
      }),
    ).rejects.toThrow('Unknown device presence capability "lights"');
    await expect(
      harness.presence.sendCommand({
        accountId: ' ',
        targetDeviceId: 'mac-alice',
        capability: 'media',
        command: { action: 'play' },
      }),
    ).rejects.toThrow('accountId cannot be empty');
    expect(harness.presence.snapshot().pendingCommands).toBe(0);
  });
});
