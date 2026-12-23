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

// `windows` is privileged: only the server may command it. `media` is an ordinary peer capability.
const contract = createDevicePresenceContract({
  windows: {
    state: z.strictObject({ open: z.number().int().nonnegative() }),
    command: z.strictObject({ action: z.literal('focus'), windowId: z.string().min(1) }),
    result: z.strictObject({ focused: z.boolean() }),
    serverOnly: true,
  },
  media: {
    state: z.strictObject({ playing: z.boolean() }),
    command: z.strictObject({ action: z.literal('play') }),
    result: z.strictObject({ accepted: z.boolean() }),
  },
});
type Caps = typeof contract.capabilities;

// Two tabs of one account.
const accounts: Record<string, { accountId: string }> = {
  'alice-a': { accountId: 'alice' },
  'alice-b': { accountId: 'alice' },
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
      verify: ({ token }) => accounts[token] ?? null,
    },
  });
  const presence = bindDevicePresence(contract, socket, {
    accountOf: (identity) => identity.accountId,
    commandTimeoutMs: 2_000,
  });
  const server = createServer({ port: 0, hostname: '127.0.0.1', socket });
  const transports: ReturnType<typeof createSocketIOClient>[] = [];
  const devices: DevicePresenceClient<Caps>[] = [];

  const transport = (token: string) => {
    const created = createSocketIOClient({
      url: `http://127.0.0.1:${server.port}`,
      auth: { token },
      transports: ['websocket'],
    });
    transports.push(created);
    return created;
  };
  const client = (token: string, deviceId: string, onError?: (error: Error) => void) => {
    const created = transport(token);
    const device = createDevicePresenceClient(contract, {
      transport: created,
      device: { deviceId, name: token, platform: 'test' },
      ...(onError && { onError }),
    });
    devices.push(device);
    return { transport: created, device };
  };

  const harness = {
    presence,
    client,
    /** One raw socket of `token`, connected, for frames the typed client would not send. */
    async raw(token: string) {
      const created = transport(token);
      created.connect();
      await eventually(() => created.connected, 5_000);
      return created;
    },
    /** One announced device of `token`, listed by the server before it returns. */
    async device(
      token: string,
      deviceId: string,
      setup: (device: DevicePresenceClient<Caps>) => void = () => undefined,
    ) {
      const { transport: created, device } = client(token, deviceId);
      setup(device);
      created.connect();
      await eventually(
        () => presence.listDevices('alice').some((d) => d.deviceId === deviceId),
        5_000,
      );
      return device;
    },
    async stop() {
      for (const device of devices) device.close();
      for (const created of transports) created.disconnect();
      presence.unbind();
      await server.shutdown({ gracePeriodMs: 0 });
    },
  };
  running.push(harness);
  return harness;
}

function announce(deviceId: string) {
  return [
    { schemaVersion: 1, deviceId, name: 'Tab', platform: 'web', capabilities: ['media'] },
  ];
}

/** Tab B handles both capabilities and counts what reaches it, with the sender it was told. */
async function twoTabs() {
  const harness = await startHarness();
  const received: { capability: string; from: string }[] = [];
  await harness.device('alice-b', 'tab-b', (device) => {
    device.onCommand('windows', (_command, context) => {
      received.push({ capability: 'windows', from: context.fromDeviceId });
      return { focused: true };
    });
    device.onCommand('media', (_command, context) => {
      received.push({ capability: 'media', from: context.fromDeviceId });
      return { accepted: true };
    });
  });
  const tabA = await harness.device('alice-a', 'tab-a');
  return { harness, tabA, received };
}

describe('device presence: the reserved server sender and serverOnly capabilities', () => {
  test('refuses a device announcing the reserved server sender, trimmed or not, before it is registered', async () => {
    const harness = await startHarness();
    const socketA = await harness.raw('alice-a');

    for (const deviceId of ['server', ' server ', '\tserver\n']) {
      const ack = await socketA.emitWithAck(
        contract.events.announce,
        announce(deviceId),
        {
          timeoutMs: 2_000,
        },
      );
      expect(ack).toEqual({
        schemaVersion: 1,
        outcome: 'error',
        code: 'FORBIDDEN',
        message: 'Device id "server" is reserved for server-initiated commands',
      });
    }
    expect(harness.presence.listDevices('alice')).toEqual([]);
    expect(harness.presence.getAccountSnapshot('alice').revision).toBe(0);

    // The typed client gets the same refusal through `onError`.
    const errors: Error[] = [];
    const spoof = harness.client('alice-b', ' server ', (error) => errors.push(error));
    spoof.transport.connect();
    await eventually(() => errors.length === 1, 5_000);
    expect(errors[0]?.message).toBe(
      'Device presence announce failed (FORBIDDEN): Device id "server" is reserved for server-initiated commands',
    );
    expect(harness.presence.listDevices('alice')).toEqual([]);

    // Positive control: the same socket registers an ordinary id, and a later attempt to take the
    // reserved one leaves that registration untouched.
    const ok = await socketA.emitWithAck(contract.events.announce, announce('tab-a'), {
      timeoutMs: 2_000,
    });
    expect(ok).toMatchObject({ outcome: 'ok' });
    const refused = await socketA.emitWithAck(
      contract.events.announce,
      announce(' server'),
      {
        timeoutMs: 2_000,
      },
    );
    expect(refused).toMatchObject({ outcome: 'error', code: 'FORBIDDEN' });
    expect(harness.presence.listDevices('alice').map((d) => d.deviceId)).toEqual([
      'tab-a',
    ]);
  }, 15_000);

  test('refuses a device command to a serverOnly capability with FORBIDDEN and never delivers it', async () => {
    const { harness, tabA, received } = await twoTabs();
    expect(contract.capabilities.windows.serverOnly).toBe(true);

    const reply = await tabA.sendCommand({
      targetDeviceId: 'tab-b',
      capability: 'windows',
      command: { action: 'focus', windowId: 'w1' },
    });
    expect(reply).toMatchObject({
      schemaVersion: 1,
      outcome: 'error',
      code: 'FORBIDDEN',
      message: 'Capability "windows" accepts commands from the server only',
    });
    expect(received).toEqual([]);
    expect(harness.presence.snapshot().pendingCommands).toBe(0);
  }, 15_000);

  test('the server still commands a serverOnly capability, and the device sees it from "server"', async () => {
    const { harness, received } = await twoTabs();

    const reply = await harness.presence.sendCommand({
      accountId: 'alice',
      targetDeviceId: 'tab-b',
      capability: 'windows',
      command: { action: 'focus', windowId: 'w1' },
    });
    expect(reply).toMatchObject({ outcome: 'ok', result: { focused: true } });
    expect(received).toEqual([{ capability: 'windows', from: 'server' }]);
  }, 15_000);

  test('a capability without serverOnly still passes from one device to another', async () => {
    const { tabA, received } = await twoTabs();

    const reply = await tabA.sendCommand({
      targetDeviceId: 'tab-b',
      capability: 'media',
      command: { action: 'play' },
    });
    expect(reply).toMatchObject({ outcome: 'ok', result: { accepted: true } });
    expect(received).toEqual([{ capability: 'media', from: 'tab-a' }]);
  }, 15_000);

  test("a device result failing the capability's result schema settles HANDLER_ERROR", async () => {
    const harness = await startHarness();
    await harness.device('alice-b', 'tab-b', (device) => {
      // @ts-expect-error — `focused` must be a boolean; the result schema refuses it.
      device.onCommand('windows', () => ({ focused: 'yes' }));
    });
    const reply = await harness.presence.sendCommand({
      accountId: 'alice',
      targetDeviceId: 'tab-b',
      capability: 'windows',
      command: { action: 'focus', windowId: 'w1' },
    });
    expect(reply).toMatchObject({
      outcome: 'error',
      code: 'HANDLER_ERROR',
      message: 'Command handler for "windows" returned an invalid result',
    });
  }, 15_000);

  test('createDevicePresenceContract refuses a serverOnly that is not a boolean', () => {
    expect(() =>
      createDevicePresenceContract({
        windows: {
          state: z.null(),
          command: z.null(),
          // @ts-expect-error — `serverOnly` is a boolean.
          serverOnly: 'yes',
        },
      }),
    ).toThrow('Device presence capability "windows".serverOnly must be a boolean');
    expect(
      createDevicePresenceContract({
        windows: { state: z.null(), command: z.null(), serverOnly: false },
      }).capabilities.windows.serverOnly,
    ).toBe(false);
  });
});
