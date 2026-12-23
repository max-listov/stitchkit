import { describe, expect, spyOn, test } from 'bun:test';
import { openRouterSpendProvider } from '../src/entrypoints/agent-runtime/openrouter';
import {
  createSpendGateway,
  openAiCompatibleUsage,
  runWithSpendAttribution,
  type SpendFactsReader,
  SpendFactsSchema,
  type SpendGatewayConfig,
} from '../src/entrypoints/spend';
import { observeBody } from '../src/spend/gateway-stream';
import { memorySpendLedger } from './support/spend-ledger';

const ORIGIN = 'https://models.example';
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
const ATTRIBUTION = { purpose: 'voice-tts', scope: 'space-1' };

function makeGateway(
  ledger: ReturnType<typeof memorySpendLedger>,
  respond: (request: Request) => Response | Promise<Response>,
  options: { facts?: SpendFactsReader; maxEventLength?: number } = {},
) {
  let seq = 0;
  const config: SpendGatewayConfig = {
    store: ledger.store,
    providers: [
      {
        name: 'models',
        origin: ORIGIN,
        headers: () => ({ authorization: 'Bearer provider-secret-key' }),
        facts: options.facts ?? openAiCompatibleUsage,
      },
    ],
    newAttemptId: () => `attempt-${++seq}`,
    ...(options.maxEventLength !== undefined && {
      maxEventLength: options.maxEventLength,
    }),
    fetch: (request) => Promise.resolve(respond(request)),
  };
  return createSpendGateway(config).fetchFor('models');
}

function chunkedStream(
  chunks: readonly Uint8Array[],
  options: { failAfter?: number } = {},
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.failAfter !== undefined && index === options.failAfter) {
        controller.error(new Error('upstream reset'));
        return;
      }
      const next = chunks[index];
      index += 1;
      if (next === undefined) controller.close();
      else controller.enqueue(next);
    },
  });
}

describe('spend gateway failureMessage on non-JSON and error responses', () => {
  test('captures redacted HTML, plain-text, uppercase, and missing content-type 5xx bodies with secret-redaction negative control', async () => {
    const html502 =
      '<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center><hr><center>cloudflare</center></body></html>';
    const ledger = memorySpendLedger();
    let step = 0;
    const call = makeGateway(ledger, () => {
      step += 1;
      if (step === 1) {
        return new Response(html502, {
          status: 502,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (step === 2) {
        return new Response('Upstream error: Bearer sk-live-secret999888777 rejected', {
          status: 503,
          headers: { 'CONTENT-TYPE': 'TEXT/PLAIN; CHARSET=UTF-8' },
        });
      }
      // No content-type header at all
      return new Response('plain gateway timeout without header', { status: 504 });
    });

    for (let i = 0; i < 3; i++) {
      const response = await runWithSpendAttribution(ATTRIBUTION, () =>
        call(`${ORIGIN}/v1/audio`),
      );
      await response.text();
    }

    const r1 = await ledger.settled('attempt-1');
    expect(r1.outcome).toBe('failed');
    expect(r1.facts.failureCode).toBe('http-502');
    expect(r1.facts.failureMessage).toBe(html502);

    const r2 = await ledger.settled('attempt-2');
    expect(r2.outcome).toBe('failed');
    expect(r2.facts.failureCode).toBe('http-503');
    expect(r2.facts.failureMessage).toContain('Upstream error:');
    expect(r2.facts.failureMessage).toContain('[REDACTED]');
    expect(r2.facts.failureMessage).not.toContain('sk-live-secret999888777');

    // Negative control: clean text without secrets stays verbatim (redaction did not blank valid text).
    const r3 = await ledger.settled('attempt-3');
    expect(r3.facts.failureCode).toBe('http-504');
    expect(r3.facts.failureMessage).toBe('plain gateway timeout without header');
  });

  test('redacts secrets straddling the 512-char boundary, handles >512 leading whitespace, and preserves multi-byte UTF-8 across chunks within <=512 chars', async () => {
    const jwtSecret =
      'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJlMTIzNDU2';
    // JWT begins at index 499 and ends at 562 — straddling the 512-char output ceiling.
    const straddlingBody = `${'a'.repeat(492)} token=${jwtSecret} tail`;
    const paddedHtml = `${' '.repeat(700)}<html><body>502 Bad Gateway after whitespace</body></html>`;
    const emojiBytes = new TextEncoder().encode(
      `${'Ž'.repeat(300)}${'😀'.repeat(200)}end`,
    );
    const splitAt = 11; // splits a multi-byte UTF-8 sequence across chunks

    const ledger = memorySpendLedger();
    let step = 0;
    const call = makeGateway(ledger, () => {
      step += 1;
      if (step === 1) {
        return new Response(straddlingBody, {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        });
      }
      if (step === 2) {
        return new Response(paddedHtml, {
          status: 502,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response(
        chunkedStream([emojiBytes.slice(0, splitAt), emojiBytes.slice(splitAt)]),
        {
          status: 500,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        },
      );
    });

    for (let i = 0; i < 3; i++) {
      const res = await runWithSpendAttribution(ATTRIBUTION, () =>
        call(`${ORIGIN}/v1/audio`),
      );
      await res.text();
    }

    const r1 = await ledger.settled('attempt-1');
    expect(r1.facts.failureMessage).toBeDefined();
    expect(r1.facts.failureMessage?.length).toBeLessThanOrEqual(512);
    expect(r1.facts.failureMessage).not.toContain('eyJhbGciOiJSUzI1NiJ9');
    expect(r1.facts.failureMessage).not.toContain('c2lnbmF0dXJlMTIzNDU2');
    expect(r1.facts.failureMessage).toContain('[REDACTED]');

    const r2 = await ledger.settled('attempt-2');
    expect(r2.facts.failureMessage).toBe(
      '<html><body>502 Bad Gateway after whitespace</body></html>',
    );

    const r3 = await ledger.settled('attempt-3');
    const msg3 = r3.facts.failureMessage ?? '';
    expect(msg3.length).toBeLessThanOrEqual(512);
    expect(msg3.startsWith('ŽŽŽ')).toBe(true);
    expect(msg3.endsWith('…')).toBe(true);
    // No lone UTF-16 high surrogate before the trailing ellipsis.
    const beforeEllipsis = msg3.charCodeAt(msg3.length - 2);
    expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true);
    expect(SpendFactsSchema.safeParse(r3.facts).success).toBe(true);

    // 16,350+ leading whitespace/control bytes before a bare JWT cannot push the JWT onto the 16 KiB cap edge.
    const wsLedger = memorySpendLedger();
    const wsCall = makeGateway(
      wsLedger,
      () =>
        new Response(`${' \n\t\u0000'.repeat(4100)}error ${jwtSecret} done`, {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        }),
    );
    await (
      await runWithSpendAttribution(ATTRIBUTION, () => wsCall(`${ORIGIN}/v1/ws`))
    ).text();
    const wsReceipt = await wsLedger.settled('attempt-1');
    expect(wsReceipt.facts.failureMessage).toBe('error [REDACTED] done');
    expect(wsReceipt.facts.failureMessage).not.toContain('eyJhbGciOiJSUzI1NiJ9');

    // Direct negative control for the raw-prefix byte ceiling in observeBody (I10).
    let observedPrefix: string | undefined;
    const boundedStream = observeBody(
      chunkedStream([
        new TextEncoder().encode('   12345678901234567890'),
        new TextEncoder().encode('ABCDEFGHIJKLMNOP_BEYOND_CAP'),
      ]),
      {
        contentType: 'text/plain',
        maxEventLength: 1024,
        maxFailurePrefixBytes: 24,
        onFirstChunk: () => undefined,
        onEvent: () => undefined,
        onEnd: (_end, prefix) => {
          observedPrefix = prefix;
        },
      },
    );
    expect(await new Response(boundedStream).text()).toBe(
      '   12345678901234567890ABCDEFGHIJKLMNOP_BEYOND_CAP',
    );
    expect(observedPrefix).toBe('12345678901234567890ABCD');
  });

  test('preserves failureMessage on cancelled >64 KiB 502 body, mid-body network error, and ignores null/empty/whitespace/control-only error bodies', async () => {
    const encoder = new TextEncoder();
    const bigHead = encoder.encode(
      `<html><title>502 Huge Proxy Error</title>${'x'.repeat(20_000)}`,
    );
    const bigTail = encoder.encode('y'.repeat(100_000));

    const ledger = memorySpendLedger();
    let step = 0;
    const call = makeGateway(ledger, () => {
      step += 1;
      if (step === 1) {
        return new Response(chunkedStream([bigHead, bigTail]), {
          status: 502,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (step === 2) {
        return new Response(
          chunkedStream([encoder.encode('502 partial before reset')], { failAfter: 1 }),
          { status: 502, headers: { 'content-type': 'text/plain' } },
        );
      }
      if (step === 3) {
        return new Response(null, { status: 502 });
      }
      if (step === 4) {
        return new Response('   \n\t  ', {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        });
      }
      return new Response('\u0000\u0001\u0007\u001f', {
        status: 502,
        headers: { 'content-type': 'application/octet-stream' },
      });
    });

    // 1) Caller reads first chunk and cancels (mirrors buildProviderHttpError's 64 KiB cap)
    const res1 = await runWithSpendAttribution(ATTRIBUTION, () => call(`${ORIGIN}/v1/a`));
    const reader1 = res1.body?.getReader();
    await reader1?.read();
    await reader1?.cancel('maxErrorBytes reached');

    // 2) Upstream resets mid-502 body
    const res2 = await runWithSpendAttribution(ATTRIBUTION, () => call(`${ORIGIN}/v1/b`));
    await expect(res2.text()).rejects.toThrow('upstream reset');

    // 3..5) null, whitespace-only, control-char-only
    for (let i = 0; i < 3; i++) {
      const res = await runWithSpendAttribution(ATTRIBUTION, () =>
        call(`${ORIGIN}/v1/c`),
      );
      await res.text();
    }

    const r1 = await ledger.settled('attempt-1');
    expect(r1.outcome).toBe('aborted');
    expect(r1.facts.failureCode).toBe('http-502');
    expect(
      r1.facts.failureMessage?.startsWith('<html><title>502 Huge Proxy Error</title>'),
    ).toBe(true);
    expect(r1.facts.failureMessage?.length).toBeLessThanOrEqual(512);

    const r2 = await ledger.settled('attempt-2');
    expect(r2.outcome).toBe('failed');
    expect(r2.facts.failureCode).toBe('http-502');
    expect(r2.facts.failureMessage).toBe('502 partial before reset');

    for (const id of ['attempt-3', 'attempt-4', 'attempt-5']) {
      const receipt = await ledger.settled(id);
      expect(receipt.facts.failureCode).toBe('http-502');
      expect(receipt.facts.failureMessage).toBeUndefined();
    }
  });

  test('provider facts reader failureMessage always wins over raw body, while malformed/oversized JSON and 5xx SSE fall back to raw prefix', async () => {
    const customFacts: SpendFactsReader = {
      headers(headers) {
        if (headers.get('x-throw-headers') === '1')
          throw new Error('header reader failed');
        const edge = headers.get('x-edge-reason');
        return edge ? { failureMessage: edge } : {};
      },
      event(value) {
        if (
          typeof value === 'object' &&
          value !== null &&
          'reason' in value &&
          typeof value.reason === 'string'
        ) {
          return {
            failureMessage: value.reason.length > 0 ? `parsed:${value.reason}` : '',
          };
        }
        return {};
      },
    };

    const ledger = memorySpendLedger();
    let step = 0;
    const call = makeGateway(
      ledger,
      () => {
        step += 1;
        if (step === 1) {
          return new Response(
            JSON.stringify({ reason: 'quota_exceeded', rawNoise: 'ignored' }),
            {
              status: 429,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        if (step === 2) {
          return new Response('<html>502 from proxy</html>', {
            status: 502,
            headers: {
              'content-type': 'text/html',
              'x-edge-reason': 'header-reason-wins',
            },
          });
        }
        if (step === 3) {
          // Malformed JSON under application/json
          return new Response('<html>502 mislabeled as json</html>', {
            status: 502,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (step === 4) {
          // Oversized JSON exceeding maxEventLength (64 chars)
          return new Response(JSON.stringify({ reason: 'x'.repeat(200) }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (step === 5) {
          // 502 with text/event-stream containing plain HTML
          return new Response('<html>502 sse proxy</html>', {
            status: 502,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        if (step === 6) {
          // Custom facts returning blank failureMessage "" must not block raw fallback.
          return new Response(
            JSON.stringify({ reason: '', detail: 'blank reader fallback' }),
            {
              status: 502,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        // Throwing facts.headers on 502 must still allow raw fallback.
        return new Response('502 after throwing header reader', {
          status: 502,
          headers: { 'content-type': 'text/plain', 'x-throw-headers': '1' },
        });
      },
      { facts: customFacts, maxEventLength: 64 },
    );

    for (let i = 0; i < 7; i++) {
      const res = await runWithSpendAttribution(ATTRIBUTION, () =>
        call(`${ORIGIN}/v1/chat`),
      );
      await res.text();
    }

    expect((await ledger.settled('attempt-1')).facts.failureMessage).toBe(
      'parsed:quota_exceeded',
    );
    expect((await ledger.settled('attempt-2')).facts.failureMessage).toBe(
      'header-reason-wins',
    );
    expect((await ledger.settled('attempt-3')).facts.failureMessage).toBe(
      '<html>502 mislabeled as json</html>',
    );
    expect((await ledger.settled('attempt-4')).facts.failureMessage).toContain(
      '"reason":"xxx',
    );
    expect((await ledger.settled('attempt-5')).facts.failureMessage).toBe(
      '<html>502 sse proxy</html>',
    );
    expect((await ledger.settled('attempt-6')).facts.failureMessage).toContain(
      'blank reader fallback',
    );
    expect((await ledger.settled('attempt-7')).facts.failureMessage).toBe(
      '502 after throwing header reader',
    );
  });

  test('successful non-JSON audio response is neither decoded nor buffered and carries no failureMessage', async () => {
    const audioPayload = new Uint8Array(64 * 1024);
    for (let i = 0; i < audioPayload.length; i++) audioPayload[i] = i & 0xff;

    const ledger = memorySpendLedger();
    const call = makeGateway(
      ledger,
      () =>
        new Response(
          chunkedStream([audioPayload.slice(0, 32_768), audioPayload.slice(32_768)]),
          {
            status: 200,
            headers: { 'content-type': 'audio/mpeg' },
          },
        ),
    );

    const decodeSpy = spyOn(TextDecoder.prototype, 'decode');
    try {
      const response = await runWithSpendAttribution(ATTRIBUTION, () =>
        call(`${ORIGIN}/v1/audio/speech`),
      );
      const received = new Uint8Array(await response.arrayBuffer());
      expect(received).toEqual(audioPayload);
      expect(decodeSpy).toHaveBeenCalledTimes(0);
    } finally {
      decodeSpy.mockRestore();
    }

    const receipt = await ledger.settled('attempt-1');
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.facts.failureCode).toBeUndefined();
    expect(receipt.facts.failureMessage).toBeUndefined();
  });
});

describe('openRouterSpendProvider error facts extraction', () => {
  test('extracts redacted failureMessage from OpenRouter JSON errors, nested metadata.raw, string errors, over-1024 errors, and mid-stream SSE errors without false positives on 2xx', async () => {
    const ledger = memorySpendLedger();
    let seq = 0;
    let step = 0;
    const gateway = createSpendGateway({
      store: ledger.store,
      providers: [
        openRouterSpendProvider({ apiKey: () => 'sk-or-test', baseUrl: OPENROUTER_BASE }),
      ],
      newAttemptId: () => `or-${++seq}`,
      fetch: async () => {
        step += 1;
        if (step === 1) {
          // Nested OpenRouter error with generic outer message, provider_name, and JSON metadata.raw
          return Response.json(
            {
              error: {
                message: 'Provider returned error',
                code: 502,
                metadata: {
                  provider_name: 'xAI',
                  raw: JSON.stringify({
                    error: {
                      message:
                        'voice backend overloaded for api_key=sk-secret-abc1234567',
                    },
                  }),
                },
              },
            },
            { status: 502 },
          );
        }
        if (step === 2) {
          // Over-1024-char OpenRouter error must fit SpendFactsSchema (<=512) and never be dropped
          return Response.json(
            {
              error: {
                message: `Too long: ${'E'.repeat(1500)}`,
                code: 400,
                metadata: { provider_name: 'OpenAI' },
              },
            },
            { status: 400 },
          );
        }
        if (step === 3) {
          // Plain string error field
          return Response.json({ error: 'upstream circuit open' }, { status: 503 });
        }
        if (step === 4) {
          // Mid-stream SSE error event
          return new Response(
            'data: {"id":"gen-sse-1","choices":[{"delta":{"content":"hi"}}]}\n\n' +
              'data: {"error":{"message":"Provider returned error","metadata":{"provider_name":"Anthropic","raw":"overloaded"}}}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (step === 5) {
          // Negative control: 200 OK Responses API shape with error: null and top-level message
          return Response.json({
            id: 'gen-ok-1',
            error: null,
            message: 'completed ok',
            usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0.001 },
          });
        }
        if (step === 6) {
          // Negative control: 200 OK with empty error object
          return Response.json({ id: 'gen-ok-2', error: {}, usage: { cost: 0.001 } });
        }
        if (step === 7) {
          // Negative control: 200 OK with whitespace-only error message and provider_name
          return Response.json({
            id: 'gen-ok-3',
            error: { message: '   ', metadata: { provider_name: 'xAI' } },
            usage: { cost: 0.001 },
          });
        }
        if (step === 8) {
          // Control-char-only metadata.raw must not erase real outer error.message.
          return Response.json(
            {
              error: {
                message: 'Real upstream failure',
                metadata: { provider_name: 'xAI', raw: '\u0000\u0001\u0007' },
              },
            },
            { status: 502 },
          );
        }
        if (step === 9) {
          // Control-char-only error.message + provider_name must never emit a bare "[xAI]" tag.
          return Response.json({
            id: 'gen-ok-4',
            error: { message: '\u0000\u0007\u001f', metadata: { provider_name: 'xAI' } },
            usage: { cost: 0.001 },
          });
        }
        if (step === 10) {
          // Control-char-only error.message with HTML metadata.raw keeps the HTML snippet.
          return Response.json(
            {
              error: {
                message: '\u0000',
                metadata: { provider_name: 'xAI', raw: '<html>502 Bad Gateway</html>' },
              },
            },
            { status: 502 },
          );
        }
        // Negative controls: code-only error without message.
        return Response.json({
          id: 'gen-ok-5',
          error: { code: 502 },
          usage: { cost: 0.001 },
        });
      },
    });

    const orFetch = gateway.fetchFor('openrouter');
    for (let i = 0; i < 11; i++) {
      const res = await runWithSpendAttribution(ATTRIBUTION, () =>
        orFetch(`${OPENROUTER_BASE}/chat/completions`, { method: 'POST', body: '{}' }),
      );
      await res.text();
    }

    const r1 = await ledger.settled('or-1');
    expect(r1.outcome).toBe('failed');
    expect(r1.facts.failureCode).toBe('http-502');
    expect(r1.facts.failureMessage).toContain('[xAI] voice backend overloaded');
    expect(r1.facts.failureMessage).toContain('[REDACTED]');
    expect(r1.facts.failureMessage).not.toContain('sk-secret-abc1234567');

    const r2 = await ledger.settled('or-2');
    expect(r2.facts.failureMessage).toBeDefined();
    expect(r2.facts.failureMessage?.startsWith('[OpenAI] Too long: EEE')).toBe(true);
    expect(r2.facts.failureMessage?.length).toBeLessThanOrEqual(512);
    expect(SpendFactsSchema.safeParse(r2.facts).success).toBe(true);

    const r3 = await ledger.settled('or-3');
    expect(r3.facts.failureMessage).toBe('upstream circuit open');

    const r4 = await ledger.settled('or-4');
    expect(r4.facts.providerRequestId).toBe('gen-sse-1');
    expect(r4.facts.failureMessage).toBe('[Anthropic] overloaded');

    for (const id of ['or-5', 'or-6', 'or-7', 'or-9', 'or-11']) {
      const okReceipt = await ledger.settled(id);
      expect(okReceipt.outcome).toBe('succeeded');
      expect(okReceipt.facts.failureMessage).toBeUndefined();
    }

    expect((await ledger.settled('or-8')).facts.failureMessage).toBe(
      '[xAI] Real upstream failure',
    );
    expect((await ledger.settled('or-10')).facts.failureMessage).toBe(
      '[xAI] <html>502 Bad Gateway</html>',
    );
  });
});
