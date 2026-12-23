import { expect, test } from 'bun:test';
import {
  type AgentBrowserRequest,
  type AgentControlDelivery,
  agentControlRealtimeContract,
  createAgentController,
} from '../src/entrypoints/agent-runtime/browser';
import { bindAgentHarnessRealtime } from '../src/entrypoints/agent-runtime/realtime';
import { bindRealtimeClient, createSocketIOClient } from '../src/entrypoints/index';
import { createServer, createSocketIOServer } from '../src/entrypoints/server';
import { compositionHarness, eventually } from './support/agent-composition';
import { until } from './support/until';

const current = { context: { owner: 'current' } };
const stale = { context: { owner: 'stale' } };
const attach: AgentBrowserRequest = {
  schemaVersion: 1,
  requestId: 'attach',
  conversationId: 'one',
  operation: 'attach',
  access: 'control',
};

async function session(
  decide: (
    request: AgentBrowserRequest,
    source: 'delivery' | 'request',
    identity: { owner: string },
    signal: AbortSignal,
  ) => Promise<typeof current | null> | typeof current | null,
) {
  const harness = compositionHarness();
  const socket = await createSocketIOServer({});
  socket.io.on('connection', (raw) => {
    raw.data = current.context;
  });
  const errors: unknown[] = [];
  const binding = bindAgentHarnessRealtime(harness, socket, {
    authorize: ({ request, source, identity, signal }) =>
      decide(request, source, identity, signal),
    onError: (error) => errors.push(error),
  });
  const server = createServer({ port: 0, socket });
  const transport = createSocketIOClient({
    url: `http://localhost:${server.port}`,
    transports: ['websocket'],
  });
  const client = bindRealtimeClient(agentControlRealtimeContract, transport);
  const frames: AgentControlDelivery[] = [];
  client.on('agent:delivery', (delivery) => frames.push(delivery));
  transport.connect();
  await eventually(() => transport.connected);
  return {
    binding,
    transport,
    errors,
    frames,
    harness,
    replaceIdentity(owner: string) {
      for (const raw of socket.io.sockets.sockets.values()) raw.data = { owner };
    },
    onOutgoing(callback: (event: string) => void) {
      for (const raw of socket.io.sockets.sockets.values()) raw.onAnyOutgoing(callback);
    },
    request: (request: AgentBrowserRequest) =>
      client.request('agent:control', request, { timeoutMs: 2_000 }),
    turn: () =>
      harness.submit({
        conversationId: 'one',
        idempotencyKey: crypto.randomUUID(),
        ...current,
        parts: [{ type: 'text', text: 'server turn' }],
      }).result,
    async stop() {
      transport.disconnect();
      binding.close();
      await harness.close();
      await server.shutdown({ gracePeriodMs: 0 });
    },
  };
}

test('revoke during attach and submit admits the owner once with the fresh context', async () => {
  const gates = {
    attach: Promise.withResolvers<void>(),
    submit: Promise.withResolvers<void>(),
  };
  const calls = { attach: 0, submit: 0 };
  const s = await session(async ({ operation }) => {
    if (operation !== 'attach' && operation !== 'submit') return current;
    if (++calls[operation] > 1) return current;
    await gates[operation].promise;
    return stale;
  });
  const controller = createAgentController({
    transport: s.transport,
    conversationId: 'one',
    access: 'control',
  });
  try {
    await eventually(() => calls.attach === 1);
    s.binding.revoke('one');
    gates.attach.resolve();
    await eventually(() => ['ready', 'error'].includes(controller.getSnapshot().status));
    expect(controller.getSnapshot().error?.code).toBeUndefined();
    expect(controller.getSnapshot().status).toBe('ready');
    const sent = controller.request({
      operation: 'submit',
      idempotencyKey: 'send',
      parts: [{ type: 'text', text: 'hello' }],
    });
    await eventually(() => calls.submit === 1);
    s.binding.revoke('one');
    gates.submit.resolve();
    expect((await sent).outcome).toBe('ok');
    await until(
      async () => (await s.harness.snapshot('one')).runs[0]?.state === 'completed',
      'the admitted run',
    );
    const snapshot = await s.harness.snapshot('one');
    expect(snapshot.runs).toHaveLength(1);
    expect(JSON.stringify(snapshot.messages)).toContain('Hello current');
    expect(calls).toEqual({ attach: 2, submit: 2 });
    expect(s.errors).toEqual([]);
  } finally {
    gates.attach.resolve();
    gates.submit.resolve();
    await controller.close();
    await s.stop();
  }
});

test('only a fresh refusal denies attach and a later check can supersede a stale refusal', async () => {
  const gate = Promise.withResolvers<void>();
  let count = 0;
  let allow = false;
  const s = await session(async () => {
    if (++count === 1) {
      await gate.promise;
      return stale;
    }
    if (count === 3) {
      s.binding.revoke('one');
      return null;
    }
    return allow ? current : null;
  });
  try {
    const first = s.request(attach);
    await eventually(() => count === 1);
    s.binding.revoke('one');
    gate.resolve();
    expect(await first).toMatchObject({ outcome: 'error', error: { code: 'FORBIDDEN' } });
    expect(count).toBe(2);
    allow = true;
    expect((await s.request(attach)).outcome).toBe('ok');
    expect(count).toBe(4);
  } finally {
    gate.resolve();
    await s.stop();
  }
});

test('a targeted revoke and its retry both read the current socket identity', async () => {
  const gate = Promise.withResolvers<void>();
  const checks: { owner: string; signal: AbortSignal }[] = [];
  const s = await session(async (_, __, { owner }, signal) => {
    checks.push({ owner, signal });
    if (checks.length === 1) await gate.promise;
    return owner === 'current' ? current : null;
  });
  try {
    const pending = s.request(attach);
    await eventually(() => checks.length === 1);
    s.replaceIdentity('logged-out');
    s.binding.revoke('one', ({ owner }) => owner === 'logged-out');
    gate.resolve();
    expect(await pending).toMatchObject({
      outcome: 'error',
      error: { code: 'FORBIDDEN' },
    });
    expect(checks.map((check) => check.owner)).toEqual(['current', 'logged-out']);
    expect(checks[0]?.signal).not.toBe(checks[1]?.signal);
    expect(checks.every((check) => check.signal.aborted)).toBe(true);
  } finally {
    gate.resolve();
    await s.stop();
  }
});

test('a missing JavaScript hook result cannot grant a stream after revoke', async () => {
  // @ts-expect-error A JavaScript hook can forget its return value.
  const s = await session((_, source) => (source === 'request' ? current : undefined));
  try {
    expect((await s.request(attach)).outcome).toBe('ok');
    s.binding.revoke('one');
    await s.turn();
    await eventually(() => s.frames.length > 0);
    expect(s.frames.map((frame) => frame.type)).toEqual(['access-denied']);
    expect(s.errors[0]).toBeInstanceOf(TypeError);
  } finally {
    await s.stop();
  }
});

test('revoking on the first outgoing frame guards the rest of the batch', async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const s = await session(async (_, source) => {
    if (source === 'request') return current;
    if (++calls > 1) return null;
    await gate.promise;
    return current;
  });
  try {
    expect((await s.request(attach)).outcome).toBe('ok');
    s.binding.revoke('one');
    let first = true;
    s.onOutgoing((event) => {
      if (first && event === 'agent:delivery') {
        first = false;
        s.binding.revoke('one');
      }
    });
    await s.turn();
    await eventually(() => calls === 1);
    gate.resolve();
    await eventually(() => s.frames.length >= 2);
    expect(s.frames.map((frame) => frame.type)).toEqual(['event', 'access-denied']);
    expect(calls).toBe(2);
  } finally {
    gate.resolve();
    await s.stop();
  }
});

test('a stream shares a fresh decision and a refusal detaches without leaking queued events', async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const s = await session(async (_, source) => {
    if (source === 'request') return current;
    if (++calls === 1) {
      await gate.promise;
      return stale;
    }
    return null;
  });
  try {
    expect((await s.request(attach)).outcome).toBe('ok');
    s.binding.revoke('one');
    await s.turn();
    await eventually(() => calls === 1);
    s.binding.revoke('one');
    expect(s.frames).toEqual([]);
    gate.resolve();
    await eventually(() => s.frames.length > 0);
    expect(calls).toBe(2);
    expect(
      await s.request({
        schemaVersion: 1,
        operation: 'snapshot',
        requestId: 'after',
        conversationId: 'one',
      }),
    ).toMatchObject({ outcome: 'error', error: { code: 'NOT_ATTACHED' } });
    expect(s.frames).toEqual([
      { schemaVersion: 1, type: 'access-denied', conversationId: 'one' },
    ]);
  } finally {
    gate.resolve();
    await s.stop();
  }
});

test('continuous revocation cancels the request and refreshes a stalled stream without a false denial', async () => {
  const gate = Promise.withResolvers<void>();
  let revoke = true;
  let calls = 0;
  const s = await session(async (request, source) => {
    if (revoke || source === 'delivery') {
      calls++;
      if (calls === 4) await gate.promise;
      s.binding.revoke(request.conversationId);
    }
    return current;
  });
  try {
    expect(await s.request(attach)).toMatchObject({
      outcome: 'error',
      error: { code: 'REQUEST_CANCELLED' },
    });
    expect(calls).toBe(3);
    revoke = false;
    const controller = createAgentController({
      transport: s.transport,
      conversationId: 'one',
      access: 'control',
    });
    await eventually(() => controller.getSnapshot().status === 'ready');
    s.binding.revoke('one');
    await s.turn();
    await eventually(() => calls === 4);
    gate.resolve();
    await eventually(
      () =>
        controller.getSnapshot().view.conversations.one?.snapshot?.runs.at(-1)?.state ===
        'completed',
    );
    expect(s.frames).toEqual([
      {
        schemaVersion: 1,
        type: 'resync-required',
        conversationId: 'one',
        reason: 'authorization-changed',
      },
    ]);
    expect(calls).toBe(6);
    expect(controller.getSnapshot().status).toBe('ready');
    expect(s.errors).toHaveLength(2);
    await controller.close();
  } finally {
    gate.resolve();
    await s.stop();
  }
});

test('a late detach or delivery decision cannot remove a new attachment', async () => {
  const delivery = Promise.withResolvers<void>();
  const detach = Promise.withResolvers<void>();
  let delivering = false;
  let detaching = false;
  const s = await session(async (request, source) => {
    if (source === 'delivery') {
      delivering = true;
      await delivery.promise;
      return null;
    }
    if (request.operation === 'detach') {
      detaching = true;
      await detach.promise;
    }
    return current;
  });
  try {
    expect((await s.request(attach)).outcome).toBe('ok');
    s.binding.revoke('one');
    await s.turn();
    await eventually(() => delivering);
    const detached = s.request({
      schemaVersion: 1,
      requestId: 'leave',
      conversationId: 'one',
      operation: 'detach',
    });
    await eventually(() => detaching);
    expect((await s.request(attach)).outcome).toBe('ok');
    delivery.resolve();
    detach.resolve();
    expect((await detached).outcome).toBe('ok');
    expect(
      (
        await s.request({
          schemaVersion: 1,
          requestId: 'read',
          conversationId: 'one',
          operation: 'snapshot',
        })
      ).outcome,
    ).toBe('ok');
    expect(s.frames).toEqual([]);
  } finally {
    delivery.resolve();
    detach.resolve();
    await s.stop();
  }
});
