import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentProviderError } from '../src/entrypoints/agent-runtime';
import * as openRouterEntrypoint from '../src/entrypoints/agent-runtime/openrouter';
import {
  createOpenRouterSpendReconciler,
  loadOpenRouterCatalogSnapshot,
  loadOpenRouterSpeechCatalogSnapshot,
  type OpenRouterFetch,
  openRouterModelCatalog,
  openRouterProvider,
  openRouterRequestJson,
  openRouterRequestStream,
} from '../src/entrypoints/agent-runtime/openrouter';

// Chat, catalog, spend and every non-chat endpoint reach OpenRouter through one transport
// (`sendOpenRouterRequest`): one fetch call site, one redirect rule, one error class.

const PROVIDERS = join(import.meta.dir, '../src/agent-runtime/providers');
const NETWORK_CALL = /\b(?:fetch|fetcher)\s*\(|\bpostProviderStream\s*\(/gu;

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
}

function networkCallSites(): string[] {
  const sites: string[] = [];
  for (const file of readdirSync(PROVIDERS)) {
    if (!file.startsWith('openrouter') || !file.endsWith('.ts')) continue;
    const source = withoutComments(readFileSync(join(PROVIDERS, file), 'utf8'));
    for (const match of source.matchAll(NETWORK_CALL)) sites.push(`${file}: ${match[0]}`);
  }
  return sites;
}

const generationRecord = {
  attempt: {
    attemptId: 'a',
    gateway: 'openrouter',
    startedAt: '2026-11-24T00:00:00.000Z',
    attribution: { purpose: 'p' },
    request: { method: 'POST', origin: 'https://openrouter.ai', path: '/' },
  },
  receipt: {
    attemptId: 'a',
    rank: 1,
    at: '2026-11-24T00:00:01.000Z',
    outcome: 'succeeded',
    facts: { costStatus: 'pending', providerRequestId: 'gen-1' },
  },
} satisfies Parameters<ReturnType<typeof createOpenRouterSpendReconciler>>[0];

const LEAK = 'sk-or-v1-abcdefghijklmnop';

function failing(status: number): {
  readonly calls: () => number;
  readonly fetch: OpenRouterFetch;
} {
  let calls = 0;
  return {
    calls: () => calls,
    fetch: async () => {
      calls += 1;
      return Response.json(
        { error: { message: `upstream rejected Bearer ${LEAK}` } },
        { status },
      );
    },
  };
}

async function failureOf(run: () => Promise<unknown>): Promise<AgentProviderError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof AgentProviderError) return error;
    throw error;
  }
  throw new Error('expected an AgentProviderError');
}

describe('OpenRouter: one transport for chat, catalog, spend and non-chat', () => {
  test('exactly one network call site among the OpenRouter provider modules', () => {
    const sites = networkCallSites();
    expect(sites.length).toBeGreaterThan(0);
    expect(sites).toEqual(['openrouter-request.ts: fetch(']);
  });

  test('the ratchet sees a second call site (negative control)', () => {
    const planted = withoutComments('const r = await fetch(url);\n// fetch(ignored)\n');
    expect([...planted.matchAll(NETWORK_CALL)].map((m) => m[0])).toEqual(['fetch(']);
  });

  test('every path answers a non-2xx status with one error class, statusCode and a redacted body', async () => {
    const paths: readonly (readonly [
      string,
      (fetch: OpenRouterFetch) => Promise<unknown>,
    ])[] = [
      [
        'chat',
        async (fetch) => {
          const stream = await openRouterProvider({ apiKey: 'sk-or-test', fetch })
            .create('openai/gpt-5')
            .stream(
              {
                instructions: [],
                messages: [{ role: 'user', content: 'hi' }],
                tools: [],
                settings: {},
                correlation: { conversationId: 'c', attemptId: 'a', step: 0 },
              },
              new AbortController().signal,
            );
          for await (const _ of stream.parts) {
            // drain
          }
        },
      ],
      ['catalog', (fetch) => openRouterModelCatalog({ fetch: fetch }).load()],
      ['snapshot', (fetch) => loadOpenRouterCatalogSnapshot({ fetch: fetch })],
      [
        'speech-snapshot',
        (fetch) => loadOpenRouterSpeechCatalogSnapshot({ fetch: fetch }),
      ],
      [
        'spend',
        (fetch) =>
          createOpenRouterSpendReconciler({ apiKey: 'sk-or-test', fetch: fetch })(
            generationRecord,
          ),
      ],
      [
        'json',
        (fetch) => openRouterRequestJson({ apiKey: 'sk-or-test', fetch, path: '/key' }),
      ],
      [
        'stream',
        (fetch) =>
          openRouterRequestStream({
            apiKey: 'sk-or-test',
            fetch,
            path: '/videos/v1/content',
          }),
      ],
    ];
    for (const [name, run] of paths) {
      const transport = failing(503);
      const error = await failureOf(() => run(transport.fetch));
      expect({ name, provider: error.provider, statusCode: error.statusCode }).toEqual({
        name,
        provider: 'openrouter',
        statusCode: 503,
      });
      expect(`${error.message} ${error.responseBody ?? ''}`).not.toContain(LEAK);
      expect(transport.calls()).toBeGreaterThan(0);
    }
  });

  test('a 404 generation stays pending for the spend reconciler', async () => {
    const reconcile = createOpenRouterSpendReconciler({
      apiKey: 'sk-or-test',
      fetch: failing(404).fetch,
    });
    expect(await reconcile(generationRecord)).toBeUndefined();
  });

  test('catalog and spend reads time out once, by the transport deadline that names the path', async () => {
    const stalled: OpenRouterFetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
          once: true,
        });
      });
    await expect(
      openRouterEntrypoint.fetchOpenRouterModelEndpoints('openai/gpt-5', {
        timeoutMs: 30,
        fetch: stalled,
      }),
    ).rejects.toThrow(
      /OpenRouter request \/models\/openai\/gpt-5\/endpoints timed out after 30 ms/,
    );
    const reconcile = createOpenRouterSpendReconciler({
      apiKey: 'sk-or-test',
      timeoutMs: 30,
      fetch: stalled,
    });
    await expect(reconcile(generationRecord)).rejects.toThrow(
      /OpenRouter request \/generation timed out after 30 ms/,
    );
  });

  test('the second error class is gone from the public entrypoint', () => {
    expect('OpenRouterHttpError' in openRouterEntrypoint).toBe(false);
    expect('OpenRouterCatalogFetch' in openRouterEntrypoint).toBe(false);
  });
});
