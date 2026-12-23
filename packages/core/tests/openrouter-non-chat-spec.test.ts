import { describe, expect, test } from 'bun:test';
import {
  type OpenRouterFetch,
  openRouterDownloadVideo,
  openRouterRerank,
  openRouterSystemOne,
} from '../src/entrypoints/agent-runtime/openrouter';

// Rerank documents, video download and System One `state` follow OpenRouter's API reference:
// https://openrouter.ai/docs/openapi/openapi.yaml (`createRerank`, `listVideosContent`, `DecisionsRequest`).

interface Seen {
  readonly url: URL;
  readonly body: unknown;
}

function recording(respond: () => Response): {
  readonly seen: Seen[];
  readonly fetch: OpenRouterFetch;
} {
  const seen: Seen[] = [];
  return {
    seen,
    fetch: async (url, init) => {
      seen.push({
        url,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return respond();
    },
  };
}

describe('openRouterRerank: string and multimodal documents', () => {
  test('sends object documents as given and parses a result that echoes only an image', async () => {
    const { seen, fetch } = recording(() =>
      Response.json({
        model: 'cohere/rerank-v3.5',
        results: [
          {
            index: 1,
            relevance_score: 0.91,
            document: { image: 'https://img.example/cat.png' },
          },
          { index: 0, relevance_score: 0.42, document: { text: 'a dog' } },
        ],
      }),
    );
    const documents = [
      'a dog',
      { image: 'https://img.example/cat.png' },
      { text: 'a cat', image: 'data:image/png;base64,iVBORw0KGgo=' },
    ];
    const result = await openRouterRerank({
      apiKey: 'sk-or-test',
      fetch,
      model: 'cohere/rerank-v3.5',
      query: 'cat',
      documents,
    });
    expect(seen[0]?.body).toEqual(expect.objectContaining({ query: 'cat', documents }));
    expect(result.results).toEqual([
      {
        index: 1,
        relevanceScore: 0.91,
        document: { image: 'https://img.example/cat.png' },
      },
      { index: 0, relevanceScore: 0.42, document: { text: 'a dog' } },
    ]);
  });

  test('refuses an empty list, an empty object and a non-URL image before any request', async () => {
    const { seen, fetch } = recording(() => Response.json({ results: [] }));
    for (const documents of [[], [{}], [{ image: 'file:///etc/passwd' }]]) {
      await expect(
        openRouterRerank({
          apiKey: 'sk-or-test',
          fetch,
          model: 'cohere/rerank-v3.5',
          query: 'cat',
          documents,
        }),
      ).rejects.toThrow(/openRouterRerank: invalid request: documents/u);
    }
    expect(seen).toEqual([]);
  });
});

describe('openRouterDownloadVideo: index', () => {
  const video = () =>
    new Response(new Uint8Array([0, 0, 0, 24]), {
      headers: { 'content-type': 'video/mp4' },
    });

  test('sends index as a query parameter, and none when omitted', async () => {
    const { seen, fetch } = recording(video);
    await openRouterDownloadVideo({
      apiKey: 'sk-or-test',
      fetch,
      jobId: 'job-1',
      index: 2,
    });
    await openRouterDownloadVideo({
      apiKey: 'sk-or-test',
      fetch,
      jobId: 'job-1',
      index: 0,
    });
    await openRouterDownloadVideo({ apiKey: 'sk-or-test', fetch, jobId: 'job-1' });
    expect(seen.map((call) => call.url.href)).toEqual([
      'https://openrouter.ai/api/v1/videos/job-1/content?index=2',
      'https://openrouter.ai/api/v1/videos/job-1/content?index=0',
      'https://openrouter.ai/api/v1/videos/job-1/content',
    ]);
  });

  test('refuses a negative or fractional index before any request', async () => {
    const { seen, fetch } = recording(video);
    for (const index of [-1, 1.5, Number.NaN]) {
      await expect(
        openRouterDownloadVideo({ apiKey: 'sk-or-test', fetch, jobId: 'job-1', index }),
      ).rejects.toThrow(RangeError);
    }
    expect(seen).toEqual([]);
  });
});

describe('openRouterSystemOne: state', () => {
  const answer = () =>
    Response.json({
      model: 'typesafe/jev-1.13',
      answers: { urgent: { type: 'noul', noul: 0.8 } },
      usage: { input_tokens: 10, output_tokens: 1 },
    });
  const questions = { urgent: { type: 'noul' as const, instructions: 'Is it urgent?' } };

  test('sends a string, a JSON object or a JSON array as given', async () => {
    const { seen, fetch } = recording(answer);
    const states = [
      'ticket: printer on fire',
      { ticket: 'open' },
      [{ turn: 1 }, 'follow-up'],
    ];
    for (const state of states) {
      await openRouterSystemOne({
        apiKey: 'sk-or-test',
        fetch,
        model: 'typesafe/jev-1.13',
        state,
        questions,
      });
    }
    expect(seen.map((call) => call.body)).toEqual(
      states.map((state) => expect.objectContaining({ state })),
    );
  });

  test('refuses a state that is not a string, an object or an array before any request', async () => {
    const { seen, fetch } = recording(answer);
    for (const state of [42, null, true]) {
      await expect(
        openRouterSystemOne({
          apiKey: 'sk-or-test',
          fetch,
          model: 'typesafe/jev-1.13',
          state: JSON.parse(JSON.stringify(state)),
          questions,
        }),
      ).rejects.toThrow('state must be a string, a JSON object, or a JSON array');
    }
    expect(seen).toEqual([]);
  });
});
