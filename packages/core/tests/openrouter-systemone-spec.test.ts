/**
 * System One shapes OpenRouter documents without an example — a one-criterion `score`, a `box`
 * question and answer, a `refusal`, image `assets`, `session_id` and `user` — proved against the
 * JSON Schema of the operation itself (`tests/fixtures/openrouter-openapi-schemas.json`, written by
 * `scripts/openrouter-openapi-examples.ts` from the same OpenAPI document as the examples). Every
 * hand-built request and response here is first accepted by that schema, so it is never written to
 * fit the client; the client then has to send and read it.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createOpenRouterClient,
  type OpenRouterFetch,
  openRouterSystemOne,
} from '../src/entrypoints/agent-runtime/openrouter';

const SNAPSHOT = z
  .strictObject({
    source: z.url(),
    apiVersion: z.string(),
    capturedAt: z.iso.datetime(),
    openReferences: z.array(z.string()),
    schemas: z.strictObject({
      DecisionsRequest: z.record(z.string(), z.unknown()),
      DecisionsResponse: z.record(z.string(), z.unknown()),
    }),
  })
  .parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dir, 'fixtures/openrouter-openapi-schemas.json'),
        'utf8',
      ),
    ),
  );

const SpecRequest = z.fromJSONSchema(SNAPSHOT.schemas.DecisionsRequest);
const SpecResponse = z.fromJSONSchema(SNAPSHOT.schemas.DecisionsResponse);

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==';

/** A request the spec accepts that the client used to refuse or could not express. */
const SPEC_REQUEST = {
  model: 'typesafe/jev-1.13',
  state: ['receipt-photo', 'Customer says the total is wrong.'],
  questions: {
    severity: { type: 'score', criteria: ['Wrong total on the receipt'] },
    total: { type: 'box', instructions: 'The printed total line in receipt-photo' },
    refund: { type: 'noul' },
  },
  assets: { 'receipt-photo': { type: 'image', format: 'png', data_base64: PNG } },
  session_id: 'support-4711',
  user: 'customer-42',
};

/** A response the spec accepts with a box answer and a refusal beside an ordinary answer. */
const SPEC_RESPONSE = {
  id: 'gen-dec-1',
  model: 'typesafe/jev-1.13-20260917',
  provider: 'TypeSafe',
  answers: {
    severity: {
      type: 'score',
      score: 0.4,
      legend: { '0': 'Wrong total on the receipt' },
    },
    total: {
      type: 'box',
      box: { top: 0.71, bottom: 0.78, left: 0.12, right: 0.88 },
      confidence: 0.93,
    },
    refund: { type: 'refusal' },
  },
  usage: { input_tokens: 812, output_tokens: 31, cost: 0.00004 },
};

function recording(response: unknown): {
  readonly sent: unknown[];
  readonly fetch: OpenRouterFetch;
} {
  const sent: unknown[] = [];
  return {
    sent,
    fetch: async (_url, init) => {
      if (typeof init?.body === 'string') sent.push(JSON.parse(init.body));
      return Response.json(response);
    },
  };
}

describe('System One against the OpenAPI schema of POST /systemone', () => {
  test('the snapshot names its source, and the hand-built fixtures satisfy the spec', () => {
    expect(SNAPSHOT.source).toBe('https://openrouter.ai/docs/openapi/openapi.yaml');
    expect(SpecRequest.safeParse(SPEC_REQUEST).success).toBe(true);
    expect(SpecResponse.safeParse(SPEC_RESPONSE).success).toBe(true);
  });

  test('the spec schema refuses what the spec refuses (negative control)', () => {
    const noCriteria = {
      ...SPEC_REQUEST,
      questions: { severity: { type: 'score', criteria: [] } },
    };
    const boxWithoutTarget = { ...SPEC_REQUEST, questions: { total: { type: 'box' } } };
    const gifAsset = {
      ...SPEC_REQUEST,
      assets: { 'receipt-photo': { format: 'gif', data_base64: PNG } },
    };
    for (const request of [noCriteria, boxWithoutTarget, gifAsset]) {
      expect(SpecRequest.safeParse(request).success).toBe(false);
    }
    expect(
      SpecResponse.safeParse({ ...SPEC_RESPONSE, answers: { total: { type: 'box' } } })
        .success,
    ).toBe(false);
  });

  test('sends a one-criterion score, a box question, assets, session_id and user as the spec writes them', async () => {
    const { sent, fetch } = recording(SPEC_RESPONSE);
    await openRouterSystemOne({
      apiKey: 'sk-or-test',
      fetch,
      model: 'typesafe/jev-1.13',
      state: ['receipt-photo', 'Customer says the total is wrong.'],
      questions: {
        severity: { type: 'score', criteria: ['Wrong total on the receipt'] },
        total: { type: 'box', instructions: 'The printed total line in receipt-photo' },
        refund: { type: 'noul' },
      },
      assets: { 'receipt-photo': { format: 'png', dataBase64: PNG } },
      sessionId: 'support-4711',
      user: 'customer-42',
    });
    expect(sent).toEqual([SPEC_REQUEST]);
    expect(SpecRequest.safeParse(sent[0]).success).toBe(true);
  });

  test('reads a box answer and a refusal beside an ordinary answer', async () => {
    const { fetch } = recording(SPEC_RESPONSE);
    const result = await createOpenRouterClient({
      apiKey: 'sk-or-test',
      fetch,
    }).systemOne({
      model: 'typesafe/jev-1.13',
      state: 'receipt-photo',
      questions: { total: { type: 'box', instructions: 'The total line' } },
      assets: { 'receipt-photo': { format: 'png', dataBase64: PNG } },
    });
    expect<unknown>(result.answers).toEqual(SPEC_RESPONSE.answers);
    expect(result.costUsd).toBe(0.00004);
  });

  test('the client refuses what the spec refuses, before any request', async () => {
    const { sent, fetch } = recording(SPEC_RESPONSE);
    const base = { apiKey: 'sk-or-test', fetch, model: 'typesafe/jev-1.13', state: 'x' };
    const refused = [
      openRouterSystemOne({ ...base, questions: { s: { type: 'score', criteria: [] } } }),
      openRouterSystemOne({
        ...base,
        questions: { t: { type: 'box', instructions: 'total' } },
        assets: { img: { format: JSON.parse('"gif"'), dataBase64: PNG } },
      }),
      openRouterSystemOne({
        ...base,
        questions: { t: { type: 'box', instructions: 'total' } },
        assets: { img: { format: 'png', dataBase64: `data:image/png;base64,${PNG}` } },
      }),
      openRouterSystemOne({
        ...base,
        questions: { t: { type: 'box', instructions: 'total' } },
        sessionId: 's'.repeat(257),
      }),
    ];
    for (const call of refused) {
      await expect(call).rejects.toThrow(/openRouterSystemOne: invalid request/u);
    }
    expect(sent).toEqual([]);
  });
});
