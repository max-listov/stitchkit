/**
 * How a Chat Completions stream from an OpenAI-compatible server behind
 * `openRouterProvider({ baseUrl })` has to end. A stream is complete when it says so:
 * `data: [DONE]`, or a usage chunk after `finish_reason`. A server that closes the
 * connection after `finish_reason` with neither is indistinguishable from a cut that lost
 * the usage chunk, so the step fails as a retryable stream cut instead of finishing with
 * unreported usage. The server here is a real HTTP server on loopback, reached through
 * the provider's own transport.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { AgentModelStreamPart } from '../src/agent-runtime/providers/models-driver';
import {
  AgentProviderStreamCutError,
  classifyProviderFailure,
} from '../src/agent-runtime/providers/provider-failure';
import { openRouterProvider } from '../src/entrypoints/agent-runtime/openrouter';

const finishChunk = {
  id: 'cmpl-1',
  model: 'local/model',
  choices: [{ index: 0, delta: { content: 'Answer' }, finish_reason: 'stop' }],
};
const usageChunk = {
  id: 'cmpl-1',
  model: 'local/model',
  choices: [],
  usage: { prompt_tokens: 12, completion_tokens: 3 },
};

/** Each path is one way a compatible server ends its stream. */
const endings: Record<string, readonly unknown[]> = {
  '/finish-only/chat/completions': [finishChunk],
  '/finish-done/chat/completions': [finishChunk, '[DONE]'],
  '/finish-usage/chat/completions': [finishChunk, usageChunk],
};

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request) {
    const frames = endings[new URL(request.url).pathname];
    if (!frames) return new Response('not found', { status: 404 });
    const body = frames
      .map(
        (frame) =>
          `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`,
      )
      .join('');
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  },
});
afterAll(() => server.stop(true));

async function streamFrom(ending: string): Promise<AgentModelStreamPart[]> {
  const driver = openRouterProvider({
    apiKey: 'sk-compatible-server',
    baseUrl: `http://127.0.0.1:${server.port}/${ending}`,
  }).create('local/model');
  const { parts } = await driver.stream(
    {
      instructions: [{ role: 'system', content: 'Answer.' }],
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [],
      settings: {},
      correlation: { conversationId: 'conv-1', attemptId: 'att-1', step: 0 },
    },
    new AbortController().signal,
  );
  const collected: AgentModelStreamPart[] = [];
  for await (const part of parts) collected.push(part);
  return collected;
}

function finishOf(parts: readonly AgentModelStreamPart[]) {
  const finish = parts.find((part) => part.type === 'finish');
  if (finish?.type !== 'finish') throw new Error('the stream yielded no finish part');
  return finish;
}

describe('a compatible server behind openRouterProvider({ baseUrl }) ends its stream', () => {
  test('finish_reason with neither [DONE] nor usage is a retryable stream cut', async () => {
    const failure = await streamFrom('finish-only').then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AgentProviderStreamCutError);
    expect(classifyProviderFailure(failure)).toMatchObject({
      reason: 'stream-cut',
      retryable: true,
    });
  });

  test('[DONE] after finish_reason completes the step without usage', async () => {
    const finish = finishOf(await streamFrom('finish-done'));
    expect(finish.finishReason).toBe('stop');
    expect(finish.usage.inputTokens.provenance).not.toBe('provider-reported');
  });

  test('a usage chunk after finish_reason completes the step without [DONE]', async () => {
    const finish = finishOf(await streamFrom('finish-usage'));
    expect(finish.finishReason).toBe('stop');
    expect(finish.usage.inputTokens).toMatchObject({
      provenance: 'provider-reported',
      value: 12,
    });
  });
});
