/**
 * Where a developer finds why a run failed.
 *
 * A run whose composition throws ends `runtime_failure`; the result says which reason, never the
 * cause, because the result and its message reach clients. The guide sends the developer to the
 * operator channel — `observe: createAgentObservability({ includeInternalCause: true, write })` —
 * and this file holds that path: the cause arrives there, it does not arrive without the opt-in,
 * and a composition missing a required member is refused when it is made instead of failing its
 * first run with nothing to read.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AgentRunEvent,
  type AgentRuntimeConfig,
  composeAgentPrompt,
  createAgentObservability,
  createAgentRuntime,
  createMemoryAgentRuntimeStore,
  defineAgentProtocol,
  defineModelRegistry,
} from '../src/entrypoints/agent-runtime';
import { createScriptedModelDriver } from '../src/entrypoints/agent-runtime/testing';
import {
  compileSnippets,
  guideSection,
  snippetContaining,
  TYPECHECK_TIMEOUT_MS,
} from './support/guide-snippets';

const unmeasured = { provenance: 'unavailable' } as const;

function composition(
  tools: AgentRuntimeConfig<object>['tools'],
): AgentRuntimeConfig<object> {
  const models = defineModelRegistry({
    providers: { scripted: { create: () => createScriptedModelDriver({ steps: [] }) } },
    models: {
      fast: {
        provider: 'scripted',
        modelId: 'scripted',
        contextWindow: 8_000,
        capabilities: [],
      },
    },
  });
  return {
    protocol: defineAgentProtocol({ context: z.object({}), inputMetadata: z.object({}) }),
    store: createMemoryAgentRuntimeStore(),
    models: { resolve: () => models.resolve('fast') },
    prompt: ({ context, signal }) =>
      composeAgentPrompt([])({
        context,
        signal,
        budget: {
          contextWindow: 8_000,
          reservedOutput: 1_000,
          toolSchemas: unmeasured,
          attachments: unmeasured,
          providerOverhead: unmeasured,
        },
      }),
    tools,
  };
}

const failingTools = () => {
  throw new Error('tool registry is not loaded');
};

async function runOnce(config: AgentRuntimeConfig<object>) {
  const runtime = createAgentRuntime(config);
  const ticket = runtime.submit({
    conversationId: 'conversation-1',
    idempotencyKey: 'request-1',
    context: {},
    parts: [{ type: 'text', text: 'Hello' }],
    recordIds: {
      inputMessageId: 'input-1',
      runId: 'run-1',
      assistantMessageId: 'assistant-1',
    },
  });
  const terminal = await ticket.result;
  await runtime.close();
  return terminal;
}

function terminalEvents(events: readonly AgentRunEvent[]) {
  return events.filter((event) => event.type === 'run-terminal');
}

describe('the cause of a runtime_failure', () => {
  test('reaches an operator sink that opts into internal causes', async () => {
    const events: AgentRunEvent[] = [];
    const observe = createAgentObservability({
      includeInternalCause: true,
      write: (event) => {
        events.push(event);
      },
    });
    const terminal = await runOnce({ ...composition(failingTools), observe });
    await observe.flush();

    expect(terminal.reason).toBe('runtime_failure');
    expect(JSON.stringify(terminal)).not.toContain('tool registry is not loaded');
    const [ended] = terminalEvents(events);
    expect(ended?.terminalReason).toBe('runtime_failure');
    expect(ended?.internalCause).toBeInstanceOf(Error);
    expect(String(ended?.internalCause)).toContain('tool registry is not loaded');
  });

  test('stays out of a sink that did not opt in (negative control)', async () => {
    const events: AgentRunEvent[] = [];
    const observe = createAgentObservability({
      write: (event) => {
        events.push(event);
      },
    });
    const terminal = await runOnce({ ...composition(failingTools), observe });
    await observe.flush();

    expect(terminal.reason).toBe('runtime_failure');
    const [ended] = terminalEvents(events);
    expect(ended?.terminalReason).toBe('runtime_failure');
    expect(ended && 'internalCause' in ended).toBeFalse();
  });

  test('a composition without a required member is refused when it is made', () => {
    const { tools: _tools, prompt: _prompt, ...partial } = composition(failingTools);
    // Boundary cast: this stands in for a composition written in JavaScript, which no type check reaches.
    // @ts-expect-error not what the type asks for: the test hands over exactly this
    const untyped: AgentRuntimeConfig<object> = partial;
    expect(() => createAgentRuntime(untyped)).toThrow(
      new TypeError('createAgentRuntime: missing prompt, tools'),
    );
  });

  test(
    'the guide example of the operator sink compiles',
    () => {
      const example = snippetContaining(
        guideSection(
          'docs/guide/agent-runtime.md',
          '### When a run ends `runtime_failure`',
        ),
        'includeInternalCause: true',
      );
      const prelude = [
        "import type { AgentRuntime, AgentRuntimeConfig } from 'stitchkit/agent-runtime'",
        'declare const composition: AgentRuntimeConfig<{ userId: string }>',
        "declare const input: Parameters<AgentRuntime<{ userId: string }>['submit']>[0]",
        '',
      ].join('\n');
      expect(compileSnippets([prelude + example.text], 'failure_cause')).toEqual([[]]);
    },
    TYPECHECK_TIMEOUT_MS,
  );
});
