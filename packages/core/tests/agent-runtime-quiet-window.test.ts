import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentQuietWindow,
  type AgentRuntimeConfig,
  composeAgentPrompt,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { MAX_TIMER_MS } from '../src/internal/timers';

const TEST_USAGE = {
  inputTokens: { provenance: 'provider-reported' as const, value: 10 },
  outputTokens: { provenance: 'provider-reported' as const, value: 5 },
};

function textStep(text: string) {
  return [
    { type: 'text-delta' as const, id: 't1', delta: text },
    { type: 'finish' as const, finishReason: 'stop' as const, usage: TEST_USAGE },
  ];
}

function userTextsOf(messages: readonly { role: string; content: unknown }[]): string[] {
  const out: string[] = [];
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    if (typeof msg.content === 'string') {
      out.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          typeof part === 'object' &&
          part !== null &&
          'type' in part &&
          part.type === 'text' &&
          'text' in part &&
          typeof part.text === 'string'
        ) {
          out.push(part.text);
        }
      }
    }
  }
  return out;
}

function buildRuntime(options: {
  store?: ReturnType<typeof createMemoryAgentRuntimeStore>;
  steps: readonly ReturnType<typeof textStep>[];
  onRequest?: (messages: readonly { role: string; content: unknown }[]) => void;
  runs?: AgentRuntimeConfig<Record<string, never>>['runs'];
  preflight?: AgentRuntimeConfig<Record<string, never>>['models']['preflight'];
}) {
  const store = options.store ?? createMemoryAgentRuntimeStore();
  const driver = createScriptedModelDriver({
    steps: [...options.steps],
    ...(options.onRequest && {
      onRequest: (req) => options.onRequest?.(req.messages),
    }),
  });
  const runtime = createAgentRuntime({
    protocol: defineAgentProtocol({
      context: z.object({}),
      inputMetadata: z.object({}).optional(),
    }),
    store,
    models: {
      ...(options.preflight && { preflight: options.preflight }),
      resolve: () => ({
        driver,
        descriptor: {
          provider: driver.provider,
          modelId: driver.modelId,
          contextWindow: 128_000,
          capabilities: ['tools'],
        },
      }),
    },
    prompt: composeAgentPrompt([]),
    tools: () => ({}),
    ...(options.runs && { runs: options.runs }),
  });
  return { runtime, store };
}

describe('runs.quietWindow', () => {
  test('joins two messages within quietMs into one run without coalescePending enabled', async () => {
    const seenPrompts: string[][] = [];
    const { runtime } = buildRuntime({
      steps: [textStep('combined answer')],
      onRequest: (messages) => seenPrompts.push(userTextsOf(messages)),
      runs: {
        quietWindow: () => ({ quietMs: 150, maxMs: 600 }),
      },
    });
    try {
      const first = runtime.submit({
        conversationId: 'c1',
        idempotencyKey: 'm1',
        context: {},
        parts: [{ type: 'text', text: 'first part' }],
      });
      await first.accepted;
      await Bun.sleep(15);
      const second = runtime.submit({
        conversationId: 'c1',
        idempotencyKey: 'm2',
        context: {},
        parts: [{ type: 'text', text: 'second part' }],
      });
      const [r1, r2] = await Promise.all([first.result, second.result]);
      expect(r1.run.id).toBe(r2.run.id);
      expect(seenPrompts).toEqual([['first part', 'second part']]);
    } finally {
      await runtime.close();
    }
  });

  test('joins human messages regardless of interrupt, interrupt-next, supersede, or inject policy without self-absorption', async () => {
    for (const policy of [
      'interrupt',
      'interrupt-next',
      'supersede',
      'inject',
    ] as const) {
      const seenPrompts: string[][] = [];
      const { runtime, store } = buildRuntime({
        steps: [textStep(`answer-${policy}`)],
        onRequest: (messages) => seenPrompts.push(userTextsOf(messages)),
        runs: {
          inputPolicy: policy,
          quietWindow: () => ({ quietMs: 60, maxMs: 300 }),
        },
      });
      try {
        const first = runtime.submit({
          conversationId: `c-${policy}`,
          idempotencyKey: 'm1',
          context: {},
          parts: [{ type: 'text', text: 'one' }],
        });
        await first.accepted;
        const second = runtime.submit({
          conversationId: `c-${policy}`,
          idempotencyKey: 'm2',
          context: {},
          parts: [{ type: 'text', text: 'two' }],
        });
        const [r1, r2] = await Promise.all([first.result, second.result]);
        expect(r1.reason).toBe('success');
        expect(r1.run.id).toBe(r2.run.id);
        expect(seenPrompts).toEqual([['one', 'two']]);
        // Joined inject message must NOT be offered to injection (would self-absorb).
        const snapshot = await store.loadSnapshot(`c-${policy}`);
        expect(snapshot.runs).toHaveLength(1);
        expect(snapshot.runs[0]?.inputMessageIds).toHaveLength(2);
      } finally {
        await runtime.close();
      }
    }
  });

  test('undefined from quietWindow on second message joins the run and closes the window immediately', async () => {
    const seenPrompts: string[][] = [];
    const { runtime } = buildRuntime({
      steps: [textStep('immediate')],
      onRequest: (messages) => seenPrompts.push(userTextsOf(messages)),
      runs: {
        quietWindow: (input) =>
          input.idempotencyKey === 'm2' ? undefined : { quietMs: 5_000, maxMs: 10_000 },
      },
    });
    try {
      const started = performance.now();
      const first = runtime.submit({
        conversationId: 'c-undef',
        idempotencyKey: 'm1',
        context: {},
        parts: [{ type: 'text', text: 'first' }],
      });
      await first.accepted;
      const second = runtime.submit({
        conversationId: 'c-undef',
        idempotencyKey: 'm2',
        context: {},
        parts: [{ type: 'text', text: 'answer now' }],
      });
      const [r1, r2] = await Promise.all([first.result, second.result]);
      const elapsed = performance.now() - started;
      expect(r1.run.id).toBe(r2.run.id);
      expect(seenPrompts).toEqual([['first', 'answer now']]);
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      await runtime.close();
    }
  });

  test('role tool does not join open window and closes it immediately', async () => {
    const seenPrompts: string[][] = [];
    const { runtime } = buildRuntime({
      steps: [textStep('first answer'), textStep('after tool')],
      onRequest: (messages) => seenPrompts.push(userTextsOf(messages)),
      runs: {
        quietWindow: () => ({ quietMs: 5_000, maxMs: 10_000 }),
      },
    });
    try {
      const started = performance.now();
      const first = runtime.submit({
        conversationId: 'c-tool',
        idempotencyKey: 'm1',
        context: {},
        parts: [{ type: 'text', text: 'human msg' }],
      });
      await first.accepted;
      const toolMsg = runtime.submit({
        conversationId: 'c-tool',
        idempotencyKey: 'tool-approval:a1',
        role: 'tool',
        context: {},
        parts: [
          {
            type: 'tool-approval-response',
            approvalId: 'a1',
            approved: true,
          },
        ],
      });
      const [r1, r2] = await Promise.all([first.result, toolMsg.result]);
      const elapsed = performance.now() - started;
      expect(r1.run.id).not.toBe(r2.run.id);
      expect(elapsed).toBeLessThan(1_000);
      expect(seenPrompts[0]).toEqual(['human msg']);
    } finally {
      await runtime.close();
    }
  });

  test('extends up to maxMs from first submit, does not wait after queue delay, and extends pending run under coalescePending', async () => {
    // 1) Extends quietMs up to maxMs ceiling from first submit.
    const seenPrompts: string[][] = [];
    const { runtime } = buildRuntime({
      steps: [textStep('capped')],
      onRequest: (messages) => seenPrompts.push(userTextsOf(messages)),
      runs: {
        quietWindow: () => ({ quietMs: 80, maxMs: 160 }),
      },
    });
    try {
      const t0 = performance.now();
      const a = runtime.submit({
        conversationId: 'c-cap',
        idempotencyKey: 'a',
        context: {},
        parts: [{ type: 'text', text: 'a' }],
      });
      await Bun.sleep(40);
      const b = runtime.submit({
        conversationId: 'c-cap',
        idempotencyKey: 'b',
        context: {},
        parts: [{ type: 'text', text: 'b' }],
      });
      await Bun.sleep(40);
      const c = runtime.submit({
        conversationId: 'c-cap',
        idempotencyKey: 'c',
        context: {},
        parts: [{ type: 'text', text: 'c' }],
      });
      const [ra, rb, rc] = await Promise.all([a.result, b.result, c.result]);
      const elapsed = performance.now() - t0;
      expect(ra.run.id).toBe(rb.run.id);
      expect(rb.run.id).toBe(rc.run.id);
      expect(seenPrompts).toEqual([['a', 'b', 'c']]);
      expect(elapsed).toBeGreaterThanOrEqual(140);
      expect(elapsed).toBeLessThan(400);
    } finally {
      await runtime.close();
    }

    // 2) Pending run under coalescePending extends its own window and does not wait past its deadline after head finishes.
    const releaseHead = Promise.withResolvers<void>();
    const pendingPrompts: string[][] = [];
    let callIndex = 0;
    let p1StreamStartedAt = 0;
    const store = createMemoryAgentRuntimeStore();
    const blockingDriver = {
      provider: 'scripted',
      modelId: 'scripted-1',
      async stream(request: {
        readonly messages: readonly { role: string; content: unknown }[];
      }) {
        const idx = callIndex++;
        if (idx === 1) p1StreamStartedAt = performance.now();
        pendingPrompts.push(userTextsOf(request.messages));
        if (idx === 0) await releaseHead.promise;
        return {
          parts: {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text-delta' as const, id: 't', delta: `step-${idx}` };
              yield {
                type: 'finish' as const,
                finishReason: 'stop' as const,
                usage: TEST_USAGE,
              };
            },
          },
        };
      },
    };
    const pendingRuntime = createAgentRuntime({
      protocol: defineAgentProtocol({
        context: z.object({}),
        inputMetadata: z.object({}).optional(),
      }),
      store,
      models: {
        resolve: () => ({
          driver: blockingDriver,
          descriptor: {
            provider: 'scripted',
            modelId: 'scripted-1',
            contextWindow: 128_000,
            capabilities: ['tools'],
          },
        }),
      },
      prompt: composeAgentPrompt([]),
      tools: () => ({}),
      runs: {
        coalescePending: true,
        quietWindow: (input) =>
          input.idempotencyKey === 'head' ? undefined : { quietMs: 200, maxMs: 250 },
      },
    });
    try {
      const head = pendingRuntime.submit({
        conversationId: 'c-pend',
        idempotencyKey: 'head',
        context: {},
        parts: [{ type: 'text', text: 'head' }],
      });
      await head.accepted;
      // Wait until head actually entered driver.stream.
      while (callIndex === 0) await Bun.sleep(5);

      const p1 = pendingRuntime.submit({
        conversationId: 'c-pend',
        idempotencyKey: 'p1',
        context: {},
        parts: [{ type: 'text', text: 'p1' }],
      });
      await p1.accepted;
      await Bun.sleep(40);
      const p2 = pendingRuntime.submit({
        conversationId: 'c-pend',
        idempotencyKey: 'p2',
        context: {},
        parts: [{ type: 'text', text: 'p2' }],
      });
      await p2.accepted;
      // Let pending's maxMs (250ms) expire while head is still running, then release head.
      await Bun.sleep(240);
      const afterRelease = performance.now();
      releaseHead.resolve();
      const [rHead, rP1, rP2] = await Promise.all([head.result, p1.result, p2.result]);
      const waitAfterHead = p1StreamStartedAt - afterRelease;
      expect(rHead.run.id).not.toBe(rP1.run.id);
      expect(rP1.run.id).toBe(rP2.run.id);
      expect(pendingPrompts[1]).toEqual(['head', 'p1', 'p2']);
      // Already waited out its 200ms/250ms window in queue — starts immediately without sleeping quietMs again.
      expect(waitAfterHead).toBeLessThan(120);
    } finally {
      await pendingRuntime.close();
    }
  });

  test('stop() ends a waiting run; close() leaves it queued for recovery, with or without a grace period', async () => {
    const { runtime: stopRuntime } = buildRuntime({
      steps: [textStep('should-not-complete')],
      runs: { quietWindow: () => ({ quietMs: 10_000, maxMs: 20_000 }) },
    });
    try {
      const started = performance.now();
      const ticket = stopRuntime.submit({
        conversationId: 'c-stop',
        idempotencyKey: 'm1',
        context: {},
        parts: [{ type: 'text', text: 'hello' }],
      });
      await ticket.accepted;
      await Bun.sleep(15);
      stopRuntime.stop('c-stop', 'user-interrupt');
      const result = await ticket.result;
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(result.reason).toBe('interrupted');
    } finally {
      await stopRuntime.close();
    }

    for (const options of [{}, { gracePeriodMs: 5_000, forceTimeoutMs: 1_000 }]) {
      const prompts: string[][] = [];
      const { runtime: closing, store } = buildRuntime({
        steps: [textStep('never asked')],
        onRequest: (messages) => prompts.push(userTextsOf(messages)),
        runs: { quietWindow: () => ({ quietMs: 10_000, maxMs: 20_000 }) },
      });
      const started = performance.now();
      const ticket = closing.submit({
        conversationId: 'c-close',
        idempotencyKey: 'm1',
        context: {},
        parts: [{ type: 'text', text: 'hello' }],
      });
      await ticket.accepted;
      const [closed] = await Promise.all([
        closing.close(options),
        expect(ticket.result).rejects.toThrow('closed'),
      ]);
      expect(closed.settled).toBe(true);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(prompts).toEqual([]);

      const { runtime: next } = buildRuntime({
        store,
        steps: [textStep('answered after the restart')],
        onRequest: (messages) => prompts.push(userTextsOf(messages)),
      });
      const outcomes = await next.recover({ resolveContext: () => ({}) });
      expect((await outcomes[0]?.result)?.reason).toBe('success');
      expect(prompts).toEqual([['hello']]);
      await next.close();
    }
  });

  test('process restart while window is open keeps the queued run durable and recover() runs immediately without waiting', async () => {
    const store = createMemoryAgentRuntimeStore();
    const { runtime: firstRuntime } = buildRuntime({
      store,
      steps: [textStep('never-called')],
      runs: { quietWindow: () => ({ quietMs: 10_000, maxMs: 20_000 }) },
    });
    const ticket = firstRuntime.submit({
      conversationId: 'c-restart',
      idempotencyKey: 'm1',
      context: {},
      parts: [{ type: 'text', text: 'saved before crash' }],
    });
    const admission = await ticket.admission;
    expect(admission.run.state).toBe('queued');
    // Verify durable queued run exists in store before restart.
    const beforeSnapshot = await store.loadSnapshot('c-restart');
    expect(beforeSnapshot.runs).toHaveLength(1);
    expect(beforeSnapshot.runs[0]?.state).toBe('queued');

    // A killed process leaves the store as it was, so the copy is taken before close().
    const crashSnapshot = await store.exportConversation('c-restart');
    await firstRuntime.close();

    const recoveredStore = createMemoryAgentRuntimeStore();
    await recoveredStore.importConversation(crashSnapshot);
    const recoveredPrompts: string[][] = [];
    const { runtime: secondRuntime } = buildRuntime({
      store: recoveredStore,
      steps: [textStep('recovered answer')],
      onRequest: (messages) => recoveredPrompts.push(userTextsOf(messages)),
      runs: { quietWindow: () => ({ quietMs: 10_000, maxMs: 20_000 }) },
    });
    try {
      const start = performance.now();
      const outcomes = await secondRuntime.recover({ resolveContext: () => ({}) });
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.outcome).toBe('resumed');
      const result = await outcomes[0]?.result;
      expect(performance.now() - start).toBeLessThan(1_000);
      expect(result?.reason).toBe('success');
      expect(recoveredPrompts).toEqual([['saved before crash']]);
    } finally {
      await secondRuntime.close();
    }
  });

  test('two conversations sharing one runs.key each join only their own messages', async () => {
    const seenByCall: string[][] = [];
    const { runtime } = buildRuntime({
      steps: [textStep('answer-a'), textStep('answer-b')],
      onRequest: (messages) => seenByCall.push(userTextsOf(messages)),
      runs: {
        key: () => 'shared-lane',
        quietWindow: () => ({ quietMs: 50, maxMs: 200 }),
      },
    });
    try {
      const a = runtime.submit({
        conversationId: 'conv-a',
        idempotencyKey: 'a1',
        context: {},
        parts: [{ type: 'text', text: 'from A' }],
      });
      await a.accepted;
      const b = runtime.submit({
        conversationId: 'conv-b',
        idempotencyKey: 'b1',
        context: {},
        parts: [{ type: 'text', text: 'from B' }],
      });
      const b2 = runtime.submit({
        conversationId: 'conv-b',
        idempotencyKey: 'b2',
        context: {},
        parts: [{ type: 'text', text: 'more from B' }],
      });
      const [ra, rb, rb2] = await Promise.all([a.result, b.result, b2.result]);
      expect(ra.run.id).not.toBe(rb.run.id);
      expect(rb2.run.id).toBe(rb.run.id);
      expect(ra.run.conversationId).toBe('conv-a');
      expect(rb.run.conversationId).toBe('conv-b');
      expect(seenByCall).toEqual([['from A'], ['from B', 'more from B']]);
    } finally {
      await runtime.close();
    }
  });

  test('failed write of second message rejects second ticket while first run still succeeds', async () => {
    let preflightCalls = 0;
    const seenPrompts: string[][] = [];
    const { runtime } = buildRuntime({
      steps: [textStep('first still succeeds')],
      onRequest: (messages) => seenPrompts.push(userTextsOf(messages)),
      preflight: () => {
        preflightCalls += 1;
        if (preflightCalls === 2) throw new Error('second preflight failed');
      },
      runs: { quietWindow: () => ({ quietMs: 50, maxMs: 200 }) },
    });
    try {
      const first = runtime.submit({
        conversationId: 'c-fail2',
        idempotencyKey: 'm1',
        context: {},
        parts: [{ type: 'text', text: 'keep me' }],
      });
      await first.accepted;
      const second = runtime.submit({
        conversationId: 'c-fail2',
        idempotencyKey: 'm2',
        context: {},
        parts: [{ type: 'text', text: 'broken second' }],
      });
      await expect(second.accepted).rejects.toThrow('second preflight failed');
      await expect(second.result).rejects.toThrow('second preflight failed');
      const r1 = await first.result;
      expect(r1.reason).toBe('success');
      expect(seenPrompts).toEqual([['keep me']]);
    } finally {
      await runtime.close();
    }
  });

  test('message arriving right at the window close boundary is never lost and never hangs', async () => {
    const seenPrompts: string[][] = [];
    let preflightCalls = 0;
    const { runtime } = buildRuntime({
      steps: [textStep('run-1'), textStep('run-2')],
      onRequest: (messages) => seenPrompts.push(userTextsOf(messages)),
      preflight: async () => {
        preflightCalls += 1;
        // Second message's async preflight spans past the window close deadline.
        if (preflightCalls === 2) await Bun.sleep(60);
      },
      runs: { quietWindow: () => ({ quietMs: 30, maxMs: 30 }) },
    });
    try {
      const first = runtime.submit({
        conversationId: 'c-edge',
        idempotencyKey: 'm1',
        context: {},
        parts: [{ type: 'text', text: 'msg-1' }],
      });
      await first.accepted;
      // Submit msg-2 right before the 30ms window closes; its preflight takes 60ms.
      await Bun.sleep(15);
      const second = runtime.submit({
        conversationId: 'c-edge',
        idempotencyKey: 'm2',
        context: {},
        parts: [{ type: 'text', text: 'msg-2' }],
      });
      // Submit msg-3 after the window closes.
      await Bun.sleep(30);
      const third = runtime.submit({
        conversationId: 'c-edge',
        idempotencyKey: 'm3',
        context: {},
        parts: [{ type: 'text', text: 'msg-3' }],
      });
      const [r1, r2, r3] = await Promise.all([first.result, second.result, third.result]);
      expect(r1.reason).toBe('success');
      expect(r2.reason).toBe('success');
      expect(r3.reason).toBe('success');
      // Every single message reached the model (either coalesced or in the following run).
      const allDelivered = seenPrompts.flat();
      expect(allDelivered).toContain('msg-1');
      expect(allDelivered).toContain('msg-2');
      expect(allDelivered).toContain('msg-3');
    } finally {
      await runtime.close();
    }
  });

  test('validates quietMs and maxMs via assertTimerMs and refuses maxMs < quietMs', async () => {
    const badWindows: Array<{ window: AgentQuietWindow; error: typeof Error }> = [
      { window: { quietMs: 0, maxMs: 100 }, error: RangeError },
      { window: { quietMs: -1, maxMs: 100 }, error: RangeError },
      { window: { quietMs: 1.5, maxMs: 100 }, error: RangeError },
      { window: { quietMs: 10, maxMs: MAX_TIMER_MS + 1 }, error: RangeError },
      { window: { quietMs: 200, maxMs: 100 }, error: RangeError },
    ];
    for (const { window, error } of badWindows) {
      const { runtime } = buildRuntime({
        steps: [textStep('x')],
        runs: { quietWindow: () => window },
      });
      try {
        expect(() =>
          runtime.submit({
            conversationId: 'c-bad',
            idempotencyKey: 'k1',
            context: {},
            parts: [{ type: 'text', text: 'hi' }],
          }),
        ).toThrow(error);
      } finally {
        await runtime.close();
      }
    }
  });
});
