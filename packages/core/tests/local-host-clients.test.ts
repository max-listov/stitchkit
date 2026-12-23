import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createRealtimeClient, defineRealtimeContract } from '../src/entrypoints/index';
import {
  bindRealtimeServer,
  createLocalHostClients,
  createLocalHostGuard,
  createServer,
  createSocketIOServer,
  DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER,
  respondJson,
} from '../src/entrypoints/server';
import { shaped } from './support/narrow';

const HOST_SECRET = '0123456789abcdef-local-host-clients-secret';
const ORIGIN = 'tauri://localhost';

const LabelSchema = z.object({
  windowId: z.string().min(1),
  kind: z.enum(['main', 'popout']),
});

const hostContract = defineRealtimeContract({
  serverToClient: {
    notify: { args: z.tuple([z.object({ text: z.string() })]) },
    pingWindow: {
      args: z.tuple([z.object({ nonce: z.string() })]),
      ack: z.object({ echoed: z.string() }),
    },
  },
  clientToServer: {
    echo: {
      args: z.tuple([z.object({ msg: z.string() })]),
      ack: z.object({ from: z.string(), windowId: z.string(), msg: z.string() }),
    },
  },
});

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

describe('createLocalHostClients', () => {
  test('two windows identify via handshake, caller reaches socket & HTTP handlers, sendTo targets one (including ack), and onClientGone/onLastClientGone fire cleanly', async () => {
    const guard = createLocalHostGuard({ secret: HOST_SECRET, origins: [ORIGIN] });
    const connected: Array<{ client: string; windowId: string }> = [];
    const gone: Array<{ client: string; windowId: string }> = [];
    const lastGone: Array<{ client: string; windowId: string }> = [];
    const loggedErrors: string[] = [];

    const setup = createLocalHostClients({
      guard,
      labelSchema: LabelSchema,
      onClientConnected: (caller) => {
        connected.push({ client: caller.client, windowId: caller.label.windowId });
      },
      onClientGone: (caller) => {
        gone.push({ client: caller.client, windowId: caller.label.windowId });
        if (caller.label.windowId === 'win-b') {
          // Throwing from onClientGone must NEVER suppress onLastClientGone.
          throw new Error('simulated cleanup failure');
        }
      },
      onLastClientGone: (caller) => {
        lastGone.push({ client: caller.client, windowId: caller.label.windowId });
      },
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: (msg) => loggedErrors.push(msg),
      },
    });

    const socket = await createSocketIOServer({
      allowRequest: guard.allowRequest,
      handshake: setup.handshake,
      cors: setup.cors,
    });
    const realtime = bindRealtimeServer(hostContract, socket);
    const hostClients = setup.attach(realtime);

    // Double attach without detach is refused.
    expect(() => setup.attach(realtime)).toThrow('already attached');

    hostClients.on('echo', (caller, input, ack) => {
      ack({ from: caller.client, windowId: caller.label.windowId, msg: input.msg });
    });

    const server = createServer({
      hostname: '127.0.0.1',
      port: 0,
      services: [],
      socket,
      cors: setup.cors,
      hooks: { onRequest: (req) => guard.onRequest(req) },
      rawRoutes: [
        {
          method: 'GET',
          path: '/whoami',
          handler: (req) => {
            const caller = hostClients.callerFromRequest(req);
            return respondJson({ caller: caller ?? null });
          },
        },
      ],
    });

    const baseUrl = `http://127.0.0.1:${server.port}`;

    // CORS preflight allows x-stitchkit-client alongside default headers.
    const preflight = await fetch(`${baseUrl}/whoami`, {
      method: 'OPTIONS',
      headers: {
        Origin: ORIGIN,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER,
      },
    });
    expect(preflight.status).toBe(204);
    expect(
      preflight.headers.get('access-control-allow-headers')?.toLowerCase(),
    ).toContain(DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER);

    const clientA = createRealtimeClient(hostContract, {
      url: baseUrl,
      auth: { secret: HOST_SECRET, label: { windowId: 'win-a', kind: 'main' } },
      extraHeaders: { origin: ORIGIN },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });
    const clientB = createRealtimeClient(hostContract, {
      url: baseUrl,
      auth: { secret: HOST_SECRET, label: { windowId: 'win-b', kind: 'popout' } },
      extraHeaders: { origin: ORIGIN },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });
    const badLabelClient = createRealtimeClient(hostContract, {
      url: baseUrl,
      auth: { secret: HOST_SECRET, label: { windowId: '', kind: 'main' } },
      extraHeaders: { origin: ORIGIN },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });

    const receivedA: string[] = [];
    const receivedB: string[] = [];
    clientA.on('notify', (payload) => receivedA.push(payload.text));
    clientB.on('notify', (payload) => receivedB.push(payload.text));
    clientA.on('pingWindow', (payload, ack) => ack({ echoed: `A:${payload.nonce}` }));

    let badRejected = false;
    badLabelClient.connect();
    await Bun.sleep(150);
    badRejected = !badLabelClient.connected;
    badLabelClient.disconnect();
    expect(badRejected).toBe(true);

    try {
      clientA.connect();
      clientB.connect();
      const idA = await waitFor(() => clientA.id);
      const idB = await waitFor(() => clientB.id);
      await waitFor(() => (hostClients.clients().length === 2 ? true : undefined));

      // 1. Two clients: handler sees exact caller { client, label } for each.
      const resA = await clientA.request('echo', { msg: 'hi-a' }, { timeoutMs: 2_000 });
      const resB = await clientB.request('echo', { msg: 'hi-b' }, { timeoutMs: 2_000 });
      expect(resA).toEqual({ from: idA, windowId: 'win-a', msg: 'hi-a' });
      expect(resB).toEqual({ from: idB, windowId: 'win-b', msg: 'hi-b' });

      // End-to-end HTTP callerFromRequest using clientA.id + negative control for unknown id.
      const whoA = shaped(
        await (
          await fetch(`${baseUrl}/whoami`, {
            headers: {
              Authorization: `Bearer ${HOST_SECRET}`,
              Origin: ORIGIN,
              [DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER]: idA,
            },
          })
        ).json(),
        z.looseObject({
          caller: z
            .looseObject({
              client: z.string(),
              label: z.looseObject({ windowId: z.string(), kind: z.string() }),
            })
            .nullable(),
        }),
      );
      expect(whoA.caller).toEqual({
        client: idA,
        label: { windowId: 'win-a', kind: 'main' },
      });

      const whoForged = shaped(
        await (
          await fetch(`${baseUrl}/whoami`, {
            headers: {
              Authorization: `Bearer ${HOST_SECRET}`,
              Origin: ORIGIN,
              [DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER]: 'non-existent-client-id',
            },
          })
        ).json(),
        z.looseObject({ caller: z.unknown() }),
      );
      expect(whoForged.caller).toBeNull();

      // Defense-in-depth: callerFromRequest returns undefined if request fails guard.check().
      expect(
        hostClients.callerFromRequest(
          new Request('http://127.0.0.1/whoami', {
            headers: {
              Host: 'evil.example',
              Authorization: `Bearer ${HOST_SECRET}`,
              [DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER]: idA,
            },
          }),
        ),
      ).toBeUndefined();

      // 2. sendTo delivers ONLY to clientA (negative control: clientB receives nothing) + supports ack!
      expect(hostClients.sendTo(idA, 'notify', { text: 'only-for-a' })).toBe(true);
      await waitFor(() => (receivedA.length === 1 ? true : undefined));
      await Bun.sleep(60);
      expect(receivedA).toEqual(['only-for-a']);
      expect(receivedB).toEqual([]);

      let ackResult: { echoed: string } | undefined;
      expect(
        hostClients.sendTo(idA, 'pingWindow', { nonce: '42' }, (reply) => {
          ackResult = reply;
        }),
      ).toBe(true);
      await waitFor(() => ackResult);
      expect(ackResult).toEqual({ echoed: 'A:42' });
      expect(hostClients.sendTo('missing', 'notify', { text: 'drop' })).toBe(false);

      // 3. Closing one client fires onClientGone for A ONLY, NOT onLastClientGone.
      clientA.disconnect();
      await waitFor(() => (gone.length === 1 ? true : undefined));
      expect(gone).toEqual([{ client: idA, windowId: 'win-a' }]);
      expect(lastGone).toEqual([]);
      expect(hostClients.clients()).toEqual([
        { client: idB, label: { windowId: 'win-b', kind: 'popout' } },
      ]);
      expect(hostClients.sendTo(idA, 'notify', { text: 'after-gone' })).toBe(false);

      // Closing the last client fires onClientGone AND (even though it throws!) still fires onLastClientGone.
      clientB.disconnect();
      await waitFor(() => (lastGone.length === 1 ? true : undefined));
      expect(gone).toEqual([
        { client: idA, windowId: 'win-a' },
        { client: idB, windowId: 'win-b' },
      ]);
      expect(lastGone).toEqual([{ client: idB, windowId: 'win-b' }]);
      expect(hostClients.clients()).toEqual([]);
      expect(loggedErrors.some((msg) => msg.includes('onClientGone'))).toBe(true);
      expect(connected.map((c) => c.windowId).sort()).toEqual(['win-a', 'win-b']);
    } finally {
      clientA.disconnect();
      clientB.disconnect();
      hostClients.detach();
      await server.shutdown({ gracePeriodMs: 2_000 });
    }
  });

  test('validates header name & maxClients, fails closed when handshake is bypassed, and detach() does not fire gone hooks', async () => {
    expect(() =>
      createLocalHostClients({
        labelSchema: LabelSchema,
        clientIdHeader: 'bad header\r\n',
      }),
    ).toThrow(TypeError);
    expect(() =>
      createLocalHostClients({ labelSchema: LabelSchema, maxClients: 0 }),
    ).toThrow(TypeError);

    const gone: string[] = [];
    const setup = createLocalHostClients({
      labelSchema: LabelSchema,
      maxClients: 1,
      onClientGone: (caller) => {
        gone.push(caller.client);
      },
    });
    expect(setup.cors).toBeUndefined();

    // Missing handshake provenance: server created WITHOUT setup.handshake must reject and disconnect.
    const rawSocket = await createSocketIOServer({});
    const rawRealtime = bindRealtimeServer(hostContract, rawSocket);
    const attached = setup.attach(rawRealtime);
    const server = createServer({
      hostname: '127.0.0.1',
      port: 0,
      services: [],
      socket: rawSocket,
    });
    const rogue = createRealtimeClient(hostContract, {
      url: `http://127.0.0.1:${server.port}`,
      auth: { label: { windowId: 'forged', kind: 'main' } },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });
    try {
      rogue.connect();
      await Bun.sleep(150);
      expect(attached.clients()).toEqual([]);
      expect(gone).toEqual([]);
    } finally {
      rogue.disconnect();
      attached.detach();
      await server.shutdown({ gracePeriodMs: 1_000 });
    }

    // maxClients: 1 rejects 2nd client, and detach() cleans up without firing onClientGone.
    const guardedSocket = await createSocketIOServer({ handshake: setup.handshake });
    const guardedRealtime = bindRealtimeServer(hostContract, guardedSocket);
    const attached2 = setup.attach(guardedRealtime);
    const server2 = createServer({
      hostname: '127.0.0.1',
      port: 0,
      services: [],
      socket: guardedSocket,
    });
    const first = createRealtimeClient(hostContract, {
      url: `http://127.0.0.1:${server2.port}`,
      auth: { label: { windowId: 'w1', kind: 'main' } },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });
    const second = createRealtimeClient(hostContract, {
      url: `http://127.0.0.1:${server2.port}`,
      auth: { label: { windowId: 'w2', kind: 'popout' } },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });
    try {
      first.connect();
      await waitFor(() => (attached2.clients().length === 1 ? true : undefined));
      second.connect();
      await Bun.sleep(150);
      expect(attached2.clients().length).toBe(1);
      expect(attached2.clients()[0]?.label.windowId).toBe('w1');
      attached2.detach();
      expect(attached2.clients()).toEqual([]);
      expect(gone).toEqual([]);
    } finally {
      first.disconnect();
      second.disconnect();
      await server2.shutdown({ gracePeriodMs: 1_000 });
    }
  });

  test('off() unsubscribes clients connected after registration and custom clientIdHeader wires through CORS and callerFromRequest', async () => {
    const customHeader = 'x-window-id';
    const guard = createLocalHostGuard({ secret: HOST_SECRET, origins: [ORIGIN] });
    const setup = createLocalHostClients({
      guard,
      labelSchema: LabelSchema,
      clientIdHeader: customHeader,
    });

    const socket = await createSocketIOServer({
      allowRequest: guard.allowRequest,
      handshake: setup.handshake,
      cors: setup.cors,
    });
    const realtime = bindRealtimeServer(hostContract, socket);
    const hostClients = setup.attach(realtime);

    // Register handler BEFORE any client connects so off() must cover newly connected sockets too.
    const receivedMsgs: string[] = [];
    const off = hostClients.on('echo', (caller, input, ack) => {
      receivedMsgs.push(input.msg);
      ack({ from: caller.client, windowId: caller.label.windowId, msg: input.msg });
    });

    const server = createServer({
      hostname: '127.0.0.1',
      port: 0,
      services: [],
      socket,
      cors: setup.cors,
      hooks: { onRequest: (req) => guard.onRequest(req) },
      rawRoutes: [
        {
          method: 'GET',
          path: '/whoami',
          handler: (req) =>
            respondJson({ caller: hostClients.callerFromRequest(req) ?? null }),
        },
      ],
    });

    const baseUrl = `http://127.0.0.1:${server.port}`;
    const client = createRealtimeClient(hostContract, {
      url: baseUrl,
      auth: { secret: HOST_SECRET, label: { windowId: 'late-win', kind: 'main' } },
      extraHeaders: { origin: ORIGIN },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });

    try {
      // Preflight allows the configured custom header (and does NOT advertise the default one).
      const preflight = await fetch(`${baseUrl}/whoami`, {
        method: 'OPTIONS',
        headers: {
          Origin: ORIGIN,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': customHeader,
        },
      });
      expect(preflight.status).toBe(204);
      const allowedHeaders =
        preflight.headers.get('access-control-allow-headers')?.toLowerCase() ?? '';
      expect(allowedHeaders).toContain(customHeader);
      expect(allowedHeaders).not.toContain(DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER);

      client.connect();
      const id = await waitFor(() => client.id);
      await waitFor(() => (hostClients.clients().length === 1 ? true : undefined));

      // Before off(): event handler fires for the client connected after on().
      const reply = await client.request(
        'echo',
        { msg: 'before-off' },
        { timeoutMs: 2_000 },
      );
      expect(reply).toEqual({ from: id, windowId: 'late-win', msg: 'before-off' });
      expect(receivedMsgs).toEqual(['before-off']);

      // HTTP callerFromRequest reads customHeader and ignores the default header name.
      const withCustom = shaped(
        await (
          await fetch(`${baseUrl}/whoami`, {
            headers: {
              Authorization: `Bearer ${HOST_SECRET}`,
              Origin: ORIGIN,
              [customHeader]: id,
            },
          })
        ).json(),
        z.looseObject({
          caller: z
            .looseObject({
              client: z.string(),
              label: z.looseObject({ windowId: z.string(), kind: z.string() }),
            })
            .nullable(),
        }),
      );
      expect(withCustom.caller).toEqual({
        client: id,
        label: { windowId: 'late-win', kind: 'main' },
      });

      const withDefault = shaped(
        await (
          await fetch(`${baseUrl}/whoami`, {
            headers: {
              Authorization: `Bearer ${HOST_SECRET}`,
              Origin: ORIGIN,
              [DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER]: id,
            },
          })
        ).json(),
        z.looseObject({ caller: z.unknown() }),
      );
      expect(withDefault.caller).toBeNull();

      // After off(): listener is removed from already-connected late sockets too.
      off();
      client.emit('echo', { msg: 'after-off' }, () => undefined);
      await Bun.sleep(100);
      expect(receivedMsgs).toEqual(['before-off']);
    } finally {
      client.disconnect();
      hostClients.detach();
      await server.shutdown({ gracePeriodMs: 1_000 });
    }
  });

  test('regression: labelSchema with .transform() parses once, and detach() inside onClientGone suppresses onLastClientGone', async () => {
    const TransformedLabelSchema = z.object({
      numericId: z.string().transform((s) => Number.parseInt(s, 10)),
    });
    let lastGoneCount = 0;
    let hostHandle: { detach(): void } | undefined;

    const setup = createLocalHostClients({
      labelSchema: TransformedLabelSchema,
      onClientGone: () => {
        hostHandle?.detach();
      },
      onLastClientGone: () => {
        lastGoneCount += 1;
      },
    });

    const socket = await createSocketIOServer({ handshake: setup.handshake });
    const realtime = bindRealtimeServer(hostContract, socket);
    const attached = setup.attach(realtime);
    hostHandle = attached;
    const server = createServer({
      hostname: '127.0.0.1',
      port: 0,
      services: [],
      socket,
    });
    const client = createRealtimeClient(hostContract, {
      url: `http://127.0.0.1:${server.port}`,
      auth: { label: { numericId: '42' } },
      transports: ['websocket'],
      reconnectionAttempts: 0,
    });

    try {
      client.connect();
      await waitFor(() => (attached.clients().length === 1 ? true : undefined));
      expect(attached.clients()[0]?.label).toEqual({ numericId: 42 });

      // Calling detach() inside onClientGone must prevent onLastClientGone from firing.
      client.disconnect();
      await Bun.sleep(120);
      expect(lastGoneCount).toBe(0);
    } finally {
      client.disconnect();
      attached.detach();
      await server.shutdown({ gracePeriodMs: 1_000 });
    }
  });
});
