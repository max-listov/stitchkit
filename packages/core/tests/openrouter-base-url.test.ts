import { describe, expect, test } from 'bun:test';
import {
  createOpenRouterSpendReconciler,
  loadOpenRouterCatalogSnapshot,
  type OpenRouterFetch,
  openRouterProvider,
  openRouterRequestJson,
  openRouterSpendProvider,
  openRouterSystemOne,
} from '../src/entrypoints/agent-runtime/openrouter';

// One baseUrl rule for every OpenRouter path: https, plain http only to a loopback host,
// and never credentials, a query string or a fragment that would ride along on each request.

const REFUSED: readonly (readonly [string, RegExp])[] = [
  ['http://evil.example/api/v1', /must use https: unless it names a loopback host/u],
  [
    'http://localhost.evil.example/api/v1',
    /must use https: unless it names a loopback host/u,
  ],
  ['http://128.0.0.1/api/v1', /must use https: unless it names a loopback host/u],
  [
    'https://user:pass@gateway.example.test/api/v1',
    /must not contain embedded credentials/u,
  ],
  ['https://gateway.example.test/api/v1/?x=1', /must not contain a query string/u],
  ['https://gateway.example.test/api/v1?', /must not contain a query string/u],
  ['https://gateway.example.test/api/v1#x', /must not contain a URL fragment/u],
  ['https://gateway.example.test/api/v1#', /must not contain a URL fragment/u],
  ['ftp://gateway.example.test/api/v1', /must use https:/u],
  // The API root, not the chat endpoint: every path appends its own endpoint to `baseUrl`.
  ['https://openrouter.ai/api/v1/chat/completions', /must be the API root/u],
  ['https://gateway.example.test/api/v1/Chat/Completions/', /must be the API root/u],
];

const ALLOWED: readonly (readonly [string, string])[] = [
  ['http://127.0.0.1:8080/api/v1', 'http://127.0.0.1:8080/api/v1/chat/completions'],
  // URLs for validation only, no socket: `localhost` without a port keeps the fixed-port gate quiet.
  ['http://localhost/api/v1/', 'http://localhost/api/v1/chat/completions'],
  ['http://[::1]:8080/api/v1', 'http://[::1]:8080/api/v1/chat/completions'],
  [
    'https://gateway.example.test/api/v1',
    'https://gateway.example.test/api/v1/chat/completions',
  ],
];

function recordingFetch(respond: () => Response): {
  readonly urls: string[];
  readonly fetch: OpenRouterFetch;
} {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (input) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return respond();
    },
  };
}

const chatJson = () =>
  Response.json({
    id: 'gen-1',
    choices: [
      { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
    ],
  });

describe('OpenRouter baseUrl: one rule for chat and non-chat paths', () => {
  for (const [baseUrl, reason] of REFUSED) {
    test(`refuses ${baseUrl} on chat, generic, endpoint, catalog and spend paths before any request`, async () => {
      const { urls, fetch } = recordingFetch(() => Response.json({}));
      expect(() => openRouterProvider({ apiKey: 'sk-or-test', baseUrl, fetch })).toThrow(
        reason,
      );
      await expect(
        openRouterRequestJson({ apiKey: 'sk-or-test', baseUrl, fetch, path: '/key' }),
      ).rejects.toThrow(reason);
      await expect(
        openRouterSystemOne({
          apiKey: 'sk-or-test',
          baseUrl,
          fetch,
          model: 'typesafe/jev-1.13',
          state: { ticket: 'open' },
          questions: { urgent: { type: 'noul', instructions: 'Is it urgent?' } },
        }),
      ).rejects.toThrow(reason);
      await expect(
        loadOpenRouterCatalogSnapshot({ baseUrl, fetch: async (url) => fetch(url) }),
      ).rejects.toThrow(reason);
      expect(() =>
        openRouterSpendProvider({ apiKey: () => 'sk-or-test', baseUrl }),
      ).toThrow(reason);
      expect(() =>
        createOpenRouterSpendReconciler({ apiKey: 'sk-or-test', baseUrl }),
      ).toThrow(reason);
      expect(urls).toEqual([]);
    });
  }

  for (const [baseUrl, chatUrl] of ALLOWED) {
    test(`accepts ${baseUrl} and sends chat and non-chat requests under it`, async () => {
      const chat = recordingFetch(chatJson);
      const driver = openRouterProvider({
        apiKey: 'sk-or-test',
        baseUrl,
        fetch: chat.fetch,
      }).create('openai/gpt-5');
      const stream = await driver.stream(
        {
          instructions: [],
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          settings: {},
          correlation: { conversationId: 'conv-1', attemptId: 'att-1', step: 0 },
        },
        new AbortController().signal,
      );
      for await (const _part of stream.parts) {
        // drain
      }
      expect(chat.urls).toEqual([chatUrl]);

      const generic = recordingFetch(() => Response.json({ data: {} }));
      await openRouterRequestJson({
        apiKey: 'sk-or-test',
        baseUrl,
        fetch: generic.fetch,
        path: '/key',
      });
      expect(generic.urls).toEqual([chatUrl.replace('/chat/completions', '/key')]);
    });
  }
});
