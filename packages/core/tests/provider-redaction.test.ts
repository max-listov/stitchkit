import { describe, expect, test } from 'bun:test';
import { buildProviderHttpError } from '../src/agent-runtime/providers/provider-http';
import { AgentProviderError } from '../src/entrypoints/agent-runtime';
import {
  type OpenRouterFetch,
  openRouterProvider,
  openRouterRequestJson,
} from '../src/entrypoints/agent-runtime/openrouter';
import {
  redactProviderFailureText,
  truncateSurrogateSafe,
} from '../src/internal/provider-redaction';

// A provider error body is stored and shown (`message`, `responseBody`): a credential in it —
// plain, JSON-quoted, or a bare provider key — never survives redaction.

const SECRETS = [
  [
    'JSON api_key',
    '{"error":{"message":"bad","api_key":"plain-json-secret-1"}}',
    'plain-json-secret-1',
  ],
  [
    'JSON access_token',
    '{"access_token": "ya29.a0AfH6SMBsecretvalue"}',
    'ya29.a0AfH6SMBsecretvalue',
  ],
  ['JSON authorization scheme', '{"authorization":"Token abcdefghijkl"}', 'abcdefghijkl'],
  ['JSON client_secret', '{"client_secret":"cs-live-0987"}', 'cs-live-0987'],
  ['header form', 'x-api-key: abcdef12345', 'abcdef12345'],
  [
    'OpenRouter key without sk-',
    'Incorrect API key provided: or-v1-abcd1234',
    'or-v1-abcd1234',
  ],
  [
    'Google key',
    'key AIzaSyD-XXXXXXXXXXXXXXXXXXXXXXXXXXXX rejected',
    'AIzaSyD-XXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  ],
  [
    'masked sk- tail',
    'Incorrect API key provided: sk-proj-abcdEFGH1234****5678',
    '****5678',
  ],
  [
    'JSON Web Token',
    'invalid id token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
    'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
  ],
  [
    'bot token in a URL path',
    'GET https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getMe failed',
    'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
  ],
  [
    'database password',
    'connect postgres://app:db-pass-0123@db.internal/app',
    'db-pass-0123',
  ],
  ['passphrase assignment', 'passphrase=correct-horse-9', 'correct-horse-9'],
  [
    'JSON-escaped body in metadata.raw',
    '{"error":{"metadata":{"raw":"{\\"api_key\\":\\"super-secret-value-123\\",\\"code\\":401}"}}}',
    'super-secret-value-123',
  ],
  [
    'JSON-escaped access_token in metadata.raw',
    '{"error":{"metadata":{"raw":"{\\"access_token\\":\\"tok-999\\"}"}}}',
    'tok-999',
  ],
  [
    'x-provider-api-keys',
    '{"headers":{"x-provider-api-keys":"{\\"openai\\":\\"my-raw-key-xyz\\"}"}}',
    'my-raw-key-xyz',
  ],
  ['masked or-v1- tail', 'Incorrect API key provided: or-v1-****1234', '1234'],
] as const;

const PLAIN = [
  'Unexpected token < in JSON at position 0',
  'Rate limit exceeded: 20 requests per minute. Retry after 3 s.',
  '{"error":{"message":"Model not found","code":404}}',
  'max_tokens: 4096 exceeds the context limit',
  '{"usage":{"total_tokens": 12, "max_tokens": 4096}}',
  'Missing Authorization header',
  '{"error":{"metadata":{"raw":"{\\"message\\":\\"model overloaded\\",\\"code\\":529}"}}}',
] as const;

function errorResponse(body: string): Response {
  return new Response(body, {
    status: 400,
    headers: { 'content-type': 'application/json' },
  });
}

const echo = (_payload: unknown, rawText: string) => ({ message: rawText });

describe('provider error redaction', () => {
  for (const [name, body, secret] of SECRETS) {
    test(`buildProviderHttpError drops the ${name} value from message and responseBody`, async () => {
      const error = await buildProviderHttpError({
        provider: 'test',
        response: errorResponse(body),
        signal: new AbortController().signal,
        parseError: echo,
      });
      expect(error.message).not.toContain(secret);
      expect(error.responseBody ?? '').not.toContain(secret);
      expect(error.message).toContain('REDACTED');
    });
  }

  test('the JSON shape and the field name survive redaction', () => {
    expect(redactProviderFailureText('{"error":{"api_key":"k-123456"}}')).toBe(
      '{"error":{"api_key": "[REDACTED]"}}',
    );
    expect(
      redactProviderFailureText(
        '{"raw":"{\\"api_key\\":\\"k-123456\\",\\"code\\":401}"}',
      ),
    ).toBe('{"raw":"{\\"api_key\\": \\"[REDACTED]\\",\\"code\\":401}"}');
  });

  test('truncateSurrogateSafe never exceeds maxChars and never splits a surrogate pair', () => {
    expect(truncateSurrogateSafe('abcdef', 0)).toBe('');
    expect(truncateSurrogateSafe('abcdef', -5)).toBe('');
    expect(truncateSurrogateSafe('abcdef', Number.NaN)).toBe('');
    expect(truncateSurrogateSafe('abcdef', Number.POSITIVE_INFINITY)).toBe('abcdef');
    expect(truncateSurrogateSafe('abcdef', 1)).toBe('…');
    expect(truncateSurrogateSafe('abc', 3)).toBe('abc');
    expect(truncateSurrogateSafe('abcd', 3)).toBe('ab…');
    expect(truncateSurrogateSafe('abcd', 3).length).toBeLessThanOrEqual(3);
    expect(truncateSurrogateSafe('x'.repeat(2000), 1024).length).toBe(1024);
    expect(truncateSurrogateSafe('x'.repeat(2000), 512).length).toBe(512);
    // Surrogate pair '😀' occupies code units 1..2; maxChars=3 keeps 'a…' without lone high surrogate.
    const emoji = truncateSurrogateSafe('a😀b', 3);
    expect(emoji).toBe('a…');
    expect(emoji.length).toBeLessThanOrEqual(3);
    expect(truncateSurrogateSafe('😀b', 2)).toBe('…');
    // Consecutive lone high surrogates are all stepped back past cleanly when truncating.
    expect(truncateSurrogateSafe('a\uD800\uD800bc', 4)).toBe('a…');
  });

  test('error text without a secret is unchanged (negative control)', async () => {
    for (const text of PLAIN) {
      expect(redactProviderFailureText(text)).toBe(text);
      const error = await buildProviderHttpError({
        provider: 'test',
        response: errorResponse(text),
        signal: new AbortController().signal,
        parseError: echo,
      });
      expect(error.message).toBe(text);
    }
  });

  test('the OpenRouter transport (non-chat and chat) stores only redacted bodies', async () => {
    for (const [name, body, secret] of SECRETS) {
      const fetch: OpenRouterFetch = async () => errorResponse(body);
      const failures: unknown[] = [];
      await openRouterRequestJson({ apiKey: 'k', fetch, path: '/key' }).catch(
        (error: unknown) => failures.push(error),
      );
      await openRouterProvider({ apiKey: 'k', fetch })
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
        )
        .catch((error: unknown) => failures.push(error));
      expect(failures).toHaveLength(2);
      for (const failure of failures) {
        expect(failure).toBeInstanceOf(AgentProviderError);
        if (!(failure instanceof AgentProviderError)) continue;
        expect(`${name}: ${failure.message} ${failure.responseBody ?? ''}`).not.toContain(
          secret,
        );
      }
    }
  });
});
