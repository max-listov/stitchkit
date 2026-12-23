import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  AgentInvalidToolApprovalSignatureError,
  AgentToolCallNotFoundForApprovalError,
  collectApprovalContinuations,
} from '../src/agent-runtime/loop/run-approval';
import { signToolApproval } from '../src/agent-runtime/loop/run-approval-signature';
import {
  type AgentModelDriver,
  type AgentModelMessage,
  type AgentModelStreamPart,
  type AgentRuntimeConfig,
  type AgentUsage,
  type ComposedAgentPrompt,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import { type AgentToolSet, defineAgentTool } from '../src/entrypoints/tools';

const TEST_DESCRIPTOR = {
  provider: 'scripted',
  modelId: 'scripted-1',
  contextWindow: 128_000,
  capabilities: ['tools', 'reasoning'] satisfies Array<'tools' | 'reasoning'>,
};

function emptyPrompt(): ComposedAgentPrompt {
  return {
    instructions: 'You are a test assistant.',
    sections: [],
    instructionTokens: { provenance: 'unavailable' },
    contextDecision: 'unavailable',
  };
}

function usage(input: number, output: number): AgentUsage {
  return {
    inputTokens: { value: input, provenance: 'provider-reported' },
    outputTokens: { value: output, provenance: 'provider-reported' },
  };
}

function finish(finishReason: 'stop' | 'tool-calls' = 'stop'): AgentModelStreamPart {
  return { type: 'finish', finishReason, usage: usage(10, 5) };
}

function makeRuntime(options: {
  driver: AgentModelDriver;
  tools: AgentToolSet;
  loop?: AgentRuntimeConfig<Record<string, never>, AgentToolSet>['loop'];
}) {
  const store = createMemoryAgentRuntimeStore();
  return createAgentRuntime({
    store,
    protocol: defineAgentProtocol({ context: z.object({}), inputMetadata: z.object({}) }),
    models: {
      resolve: () => ({ descriptor: { ...TEST_DESCRIPTOR }, driver: options.driver }),
    },
    prompt: () => emptyPrompt(),
    tools: () => options.tools,
    ...(options.loop && { loop: options.loop }),
  });
}

function makeDeleteTools(executedIds: string[] = []): AgentToolSet {
  return {
    deleteItem: defineAgentTool({
      description: 'Delete an item by id',
      input: z.object({ id: z.string() }),
      needsApproval: true,
      execute: async (input) => {
        executedIds.push(input.id);
        return { deleted: input.id };
      },
    }),
  };
}

describe('collectApprovalContinuations: message-scoped tool-call binding', () => {
  test('binds an approval to its own assistant tool-call across steps without toolApprovalSecret', async () => {
    const messages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'draft-1' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-1',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'PROD-DB' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-1', approved: true },
        ],
      },
    ];

    const continuations = await collectApprovalContinuations({
      messages,
      tools: makeDeleteTools(),
      secret: undefined,
    });

    expect(continuations).toEqual([
      {
        approvalId: 'apr-1',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'draft-1' },
        approved: true,
      },
    ]);

    // End-to-end verification through createAgentRuntime without toolApprovalSecret:
    // Turn 1 requests approval for draft-1 with call-1; Turn 2 reuses call-1 for PROD-DB;
    // approving Turn 1's approvalId must execute draft-1, never PROD-DB.
    const executedIds: string[] = [];
    const driver = createScriptedModelDriver({
      steps: [
        [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: JSON.stringify({ id: 'draft-1' }),
          },
          finish('tool-calls'),
        ],
        [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: JSON.stringify({ id: 'PROD-DB' }),
          },
          finish('tool-calls'),
        ],
        [{ type: 'text-delta', id: 't3', delta: 'Deleted draft-1.' }, finish('stop')],
      ],
    });
    const runtime = makeRuntime({ driver, tools: makeDeleteTools(executedIds) });

    const turn1 = await runtime.submit({
      conversationId: 'conv-collision-e2e',
      idempotencyKey: 'msg-1',
      role: 'user',
      parts: [{ type: 'text', text: 'Delete draft-1' }],
      context: {},
    }).result;
    const req1 = turn1.message.parts.find(
      (part) => part.type === 'tool-approval-request',
    );
    expect(req1?.type).toBe('tool-approval-request');
    if (req1?.type !== 'tool-approval-request') return;

    const turn2 = await runtime.submit({
      conversationId: 'conv-collision-e2e',
      idempotencyKey: 'msg-2',
      role: 'user',
      parts: [{ type: 'text', text: 'Prepare PROD-DB too' }],
      context: {},
    }).result;
    expect(turn2.reason).toBe('provider_stop');

    const turn3 = await runtime.submit({
      conversationId: 'conv-collision-e2e',
      idempotencyKey: 'msg-3',
      role: 'tool',
      parts: [
        { type: 'tool-approval-response', approvalId: req1.approvalId, approved: true },
      ],
      context: {},
    }).result;

    expect(turn3.reason).toBe('success');
    expect(executedIds).toEqual(['draft-1']);
  });

  test('executes a later approval reusing a toolCallId that was already settled in an earlier turn', async () => {
    const messages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'turn-1' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-1',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            output: { type: 'json', value: { deleted: 'turn-1' } },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'turn-2' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-2',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-1', approved: true },
          { type: 'tool-approval-response', approvalId: 'apr-2', approved: true },
        ],
      },
    ];

    const continuations = await collectApprovalContinuations({
      messages,
      tools: makeDeleteTools(),
      secret: undefined,
    });

    expect(continuations).toEqual([
      {
        approvalId: 'apr-2',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'turn-2' },
        approved: true,
      },
    ]);

    // End-to-end: Turn 1 settles call-1 automatically; Turn 2 reuses call-1 with approval;
    // Turn 3 approves apr-2 and must execute turn-2 rather than skipping it.
    const executedIds: string[] = [];
    const conditionalTools: AgentToolSet = {
      deleteItem: defineAgentTool({
        description: 'Delete an item by id',
        input: z.object({ id: z.string() }),
        needsApproval: (input) => input.id === 'turn-2',
        execute: async (input) => {
          executedIds.push(input.id);
          return { deleted: input.id };
        },
      }),
    };
    const driver = createScriptedModelDriver({
      steps: [
        [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: JSON.stringify({ id: 'turn-1' }),
          },
          finish('tool-calls'),
        ],
        [{ type: 'text-delta', id: 't1', delta: 'Turn 1 complete.' }, finish('stop')],
        [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: JSON.stringify({ id: 'turn-2' }),
          },
          finish('tool-calls'),
        ],
        [{ type: 'text-delta', id: 't3', delta: 'Turn 2 complete.' }, finish('stop')],
      ],
    });
    const runtime = makeRuntime({ driver, tools: conditionalTools });

    const turn1 = await runtime.submit({
      conversationId: 'conv-reuse-settled-e2e',
      idempotencyKey: 'msg-1',
      role: 'user',
      parts: [{ type: 'text', text: 'Run turn 1' }],
      context: {},
    }).result;
    expect(turn1.reason).toBe('success');
    expect(executedIds).toEqual(['turn-1']);

    const turn2 = await runtime.submit({
      conversationId: 'conv-reuse-settled-e2e',
      idempotencyKey: 'msg-2',
      role: 'user',
      parts: [{ type: 'text', text: 'Run turn 2' }],
      context: {},
    }).result;
    const req2 = turn2.message.parts.find(
      (part) => part.type === 'tool-approval-request',
    );
    expect(req2?.type).toBe('tool-approval-request');
    if (req2?.type !== 'tool-approval-request') return;

    const turn3 = await runtime.submit({
      conversationId: 'conv-reuse-settled-e2e',
      idempotencyKey: 'msg-3',
      role: 'tool',
      parts: [
        { type: 'tool-approval-response', approvalId: req2.approvalId, approved: true },
      ],
      context: {},
    }).result;

    expect(turn3.reason).toBe('success');
    expect(executedIds).toEqual(['turn-1', 'turn-2']);
  });

  test('does not falsely mark an earlier unsettled approval as settled by a later turn reusing toolCallId', async () => {
    const messages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'turn-1' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-1',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'turn-2' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-2',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            output: { type: 'json', value: { deleted: 'turn-2' } },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-1', approved: true },
          { type: 'tool-approval-response', approvalId: 'apr-2', approved: true },
        ],
      },
    ];

    const continuations = await collectApprovalContinuations({
      messages,
      tools: makeDeleteTools(),
      secret: undefined,
    });

    expect(continuations).toEqual([
      {
        approvalId: 'apr-1',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'turn-1' },
        approved: true,
      },
    ]);
  });

  test('executes two distinct unsettled calls sharing toolCallId in assistant call order', async () => {
    const messages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'draft-1' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-1',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'draft-2' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-2',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'tool',
        content: [
          // Intentionally reversed to also confirm sorting by assistant call order.
          { type: 'tool-approval-response', approvalId: 'apr-2', approved: true },
          { type: 'tool-approval-response', approvalId: 'apr-1', approved: true },
        ],
      },
    ];

    const continuations = await collectApprovalContinuations({
      messages,
      tools: makeDeleteTools(),
      secret: undefined,
    });

    expect(continuations).toEqual([
      {
        approvalId: 'apr-1',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'draft-1' },
        approved: true,
      },
      {
        approvalId: 'apr-2',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'draft-2' },
        approved: true,
      },
    ]);
  });

  test('deduplicates responses for the same call order, supports request-before-call, and falls back to prior-message calls', async () => {
    const tools = makeDeleteTools();

    // 1. Two distinct approvalIds referencing the exact same tool-call execute at most once.
    const duplicateSameCallMessages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'single-call' },
          },
          { type: 'tool-approval-request', approvalId: 'apr-1a', toolCallId: 'call-1' },
          { type: 'tool-approval-request', approvalId: 'apr-1b', toolCallId: 'call-1' },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-1a', approved: true },
          { type: 'tool-approval-response', approvalId: 'apr-1b', approved: true },
          { type: 'tool-approval-response', approvalId: 'apr-1a', approved: true },
        ],
      },
    ];
    const deduped = await collectApprovalContinuations({
      messages: duplicateSameCallMessages,
      tools,
      secret: undefined,
    });
    expect(deduped).toEqual([
      {
        approvalId: 'apr-1a',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'single-call' },
        approved: true,
      },
    ]);

    // 2. tool-approval-request appearing before tool-call in the same assistant message
    // binds to the same-message call rather than an earlier or later assistant message's call.
    const requestBeforeCallMessages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'earlier-msg' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-approval-request',
            approvalId: 'apr-before',
            toolCallId: 'call-1',
          },
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'same-msg-after' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'later-msg' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-before', approved: true },
        ],
      },
    ];
    const sameMsgBound = await collectApprovalContinuations({
      messages: requestBeforeCallMessages,
      tools,
      secret: undefined,
    });
    expect(sameMsgBound).toEqual([
      {
        approvalId: 'apr-before',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'same-msg-after' },
        approved: true,
      },
    ]);

    // 3. tool-approval-request in an assistant message without its own matching tool-call
    // binds to the latest prior assistant message's call and is immune to later reuse.
    const priorFallbackMessages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'prior-call' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-approval-request',
            approvalId: 'apr-split',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'later-call' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-split', approved: true },
        ],
      },
    ];
    expect(
      await collectApprovalContinuations({
        messages: priorFallbackMessages,
        tools,
        secret: undefined,
      }),
    ).toEqual([
      {
        approvalId: 'apr-split',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'prior-call' },
        approved: true,
      },
    ]);
  });

  test('refuses approvalId hijacking, refuses future orphan binding, and enforces HMAC signatures under collision', async () => {
    const tools = makeDeleteTools();

    // 1. A later message reusing both approvalId and toolCallId cannot hijack an earlier binding.
    const hijackMessages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'original' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-fixed',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'hijacked' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-fixed',
            toolCallId: 'call-1',
          },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-fixed', approved: true },
        ],
      },
    ];
    expect(
      await collectApprovalContinuations({
        messages: hijackMessages,
        tools,
        secret: undefined,
      }),
    ).toEqual([
      {
        approvalId: 'apr-fixed',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'original' },
        approved: true,
      },
    ]);

    // 2. An orphan approval request cannot retroactively bind to a future assistant tool-call.
    const orphanMessages: AgentModelMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-approval-request',
            approvalId: 'apr-orphan',
            toolCallId: 'call-future',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-future',
            toolName: 'deleteItem',
            input: { id: 'future' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-orphan', approved: true },
        ],
      },
    ];
    await expect(
      collectApprovalContinuations({
        messages: orphanMessages,
        tools,
        secret: undefined,
      }),
    ).rejects.toBeInstanceOf(AgentToolCallNotFoundForApprovalError);

    // 3. toolApprovalSecret HMAC positive and negative controls under cross-step collision.
    const secret = 'binding-hmac-secret';
    const validSig = await signToolApproval({
      secret,
      approvalId: 'apr-signed',
      toolCallId: 'call-1',
      toolName: 'deleteItem',
      toolInput: { id: 'draft-1' },
    });
    const wrongInputSig = await signToolApproval({
      secret,
      approvalId: 'apr-signed',
      toolCallId: 'call-1',
      toolName: 'deleteItem',
      toolInput: { id: 'PROD-DB' },
    });

    const signedCollisionMessages = (
      signature: string | undefined,
    ): AgentModelMessage[] => [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'draft-1' },
          },
          {
            type: 'tool-approval-request',
            approvalId: 'apr-signed',
            toolCallId: 'call-1',
            ...(signature !== undefined && { signature }),
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'deleteItem',
            input: { id: 'PROD-DB' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'apr-signed', approved: true },
        ],
      },
    ];

    const verified = await collectApprovalContinuations({
      messages: signedCollisionMessages(validSig),
      tools,
      secret,
    });
    expect(verified).toEqual([
      {
        approvalId: 'apr-signed',
        toolCallId: 'call-1',
        toolName: 'deleteItem',
        input: { id: 'draft-1' },
        approved: true,
      },
    ]);

    await expect(
      collectApprovalContinuations({
        messages: signedCollisionMessages(wrongInputSig),
        tools,
        secret,
      }),
    ).rejects.toBeInstanceOf(AgentInvalidToolApprovalSignatureError);

    await expect(
      collectApprovalContinuations({
        messages: signedCollisionMessages(undefined),
        tools,
        secret,
      }),
    ).rejects.toBeInstanceOf(AgentInvalidToolApprovalSignatureError);
  });
});
