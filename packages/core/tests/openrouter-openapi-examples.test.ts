/**
 * Every OpenRouter non-chat client replayed against the request and response examples OpenRouter
 * publishes in its OpenAPI document (`tests/fixtures/openrouter-openapi-examples.json`, written by
 * `scripts/openrouter-openapi-examples.ts` with its source and capture time). The client must send
 * exactly the documented request and read the documented response; a fixture is refreshed from the
 * document, never edited to fit the code.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createOpenRouterClient,
  type OpenRouterClient,
} from '../src/entrypoints/agent-runtime/openrouter';

const FixtureSchema = z.strictObject({
  source: z.url(),
  apiVersion: z.string(),
  capturedAt: z.iso.datetime(),
  operations: z.record(
    z.string(),
    z.strictObject({
      status: z.int(),
      request: z.unknown().optional(),
      response: z.unknown().optional(),
    }),
  ),
  components: z.record(z.string(), z.unknown()),
});
type Fixture = z.infer<typeof FixtureSchema>;

const FIXTURE = FixtureSchema.parse(
  JSON.parse(
    readFileSync(
      join(import.meta.dir, 'fixtures/openrouter-openapi-examples.json'),
      'utf8',
    ),
  ),
);

/** A deep copy of the fixture, so a negative control can change one field. */
function copyFixture(): Fixture {
  return FixtureSchema.parse(structuredClone(FIXTURE));
}

interface Replay {
  readonly sent: unknown[];
  readonly client: OpenRouterClient;
}

/** A client whose transport records each JSON body and answers with the operation's example. */
function replay(fixture: Fixture, operation: string): Replay {
  const example = fixture.operations[operation];
  if (example === undefined) throw new Error(`fixture lacks ${operation}`);
  const sent: unknown[] = [];
  const client = createOpenRouterClient({
    apiKey: 'sk-or-fixture',
    fetch: async (_input, init) => {
      if (typeof init?.body === 'string') sent.push(JSON.parse(init.body));
      return example.response === undefined
        ? new Response(new Uint8Array([0, 1]), {
            status: example.status,
            headers: { 'content-type': 'audio/pcm' },
          })
        : Response.json(example.response, { status: example.status });
    },
  });
  return { sent, client };
}

function requestOf<S extends z.ZodType>(
  fixture: Fixture,
  operation: string,
  schema: S,
): z.output<S> {
  return schema.parse(fixture.operations[operation]?.request);
}

const TranscriptionRequest = z.strictObject({
  model: z.string(),
  language: z.string(),
  input_audio: z.strictObject({ data: z.string(), format: z.string() }),
});
const SpeechRequest = z.strictObject({
  model: z.string(),
  input: z.string(),
  voice: z.string(),
  response_format: z.enum(['mp3', 'pcm', 'wav']),
  speed: z.number(),
});
const ImagesRequest = z.strictObject({
  model: z.string(),
  prompt: z.string(),
  response_format: z.enum(['b64_json', 'url']),
});
const VideoRequest = z.strictObject({
  model: z.string(),
  prompt: z.string(),
  duration: z.number(),
  aspect_ratio: z.string(),
  resolution: z.string(),
});
const EmbeddingsRequest = z.strictObject({
  model: z.string(),
  input: z.string(),
  dimensions: z.int(),
});
const RerankRequest = z.strictObject({
  model: z.string(),
  query: z.string(),
  documents: z.array(z.string()),
  top_n: z.int(),
});
const SystemOneQuestion = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('noul'),
    instructions: z.string(),
    criteria: z.strictObject({ true: z.string(), false: z.string() }),
  }),
  z.strictObject({
    type: z.literal('choice'),
    instructions: z.string(),
    criteria: z.record(z.string(), z.string()),
  }),
  z.strictObject({
    type: z.literal('score'),
    instructions: z.string(),
    criteria: z.array(z.string()),
  }),
]);
const SystemOneRequest = z.strictObject({
  model: z.string(),
  state: z.record(z.string(), z.unknown()),
  questions: z.record(z.string(), SystemOneQuestion),
});

async function transcribeVerbose(fixture: Fixture): Promise<unknown> {
  const response = {
    text: 'Hello there.',
    segments: [fixture.components.STTSegment],
    words: [fixture.components.STTWord],
    usage: fixture.components.STTUsage,
  };
  const client = createOpenRouterClient({
    apiKey: 'sk-or-fixture',
    fetch: async () => Response.json(response),
  });
  return client.audioTranscription({
    model: 'openai/whisper-large-v3',
    audio: { kind: 'base64', data: 'UklGRiQA...', format: 'wav' },
    responseFormat: 'verbose_json',
    diarize: true,
  });
}

describe('OpenRouter non-chat clients against the OpenAPI examples', () => {
  test('the fixture names its source and capture time', () => {
    expect(FIXTURE.source).toBe('https://openrouter.ai/docs/openapi/openapi.yaml');
    expect(Date.parse(FIXTURE.capturedAt)).toBeGreaterThan(
      Date.parse('2026-11-01T00:00:00Z'),
    );
    expect(Object.keys(FIXTURE.operations).sort()).toEqual([
      'GET /videos/{jobId}',
      'POST /audio/speech',
      'POST /audio/transcriptions',
      'POST /embeddings',
      'POST /images',
      'POST /rerank',
      'POST /systemone',
      'POST /videos',
    ]);
  });

  test('speech-to-text: base64 request, usage and the diarized component examples', async () => {
    const op = 'POST /audio/transcriptions';
    const request = requestOf(FIXTURE, op, TranscriptionRequest);
    const { sent, client } = replay(FIXTURE, op);
    const result = await client.audioTranscription({
      model: request.model,
      language: request.language,
      audio: { kind: 'base64', ...request.input_audio },
    });
    expect(sent).toEqual([FIXTURE.operations[op]?.request]);
    const documented: unknown = FIXTURE.operations[op]?.response;
    expect(documented).toEqual(result.raw);
    expect(result.usage?.seconds).toBe(9.2);
    expect(result.costUsd).toBe(0.000508);

    const url = z
      .strictObject({ url: z.string(), format: z.string() })
      .parse(FIXTURE.components.STTUrlInputAudio);
    const byUrl = replay(FIXTURE, op);
    await byUrl.client.audioTranscription({
      model: request.model,
      audio: { kind: 'url', ...url },
    });
    expect(byUrl.sent).toEqual([
      { model: request.model, input_audio: FIXTURE.components.STTUrlInputAudio },
    ]);

    const verbose = await transcribeVerbose(FIXTURE);
    expect(verbose).toMatchObject({
      segments: [{ id: 0, start: 0, end: 3.2, text: 'Hello there.', speaker: 0 }],
      words: [{ word: 'Hello', start: 0, end: 0.4, confidence: 0.98, speaker: 0 }],
    });
  });

  test('text-to-speech: the SpeechRequest example', async () => {
    const op = 'POST /audio/speech';
    const request = requestOf(FIXTURE, op, SpeechRequest);
    const { sent, client } = replay(FIXTURE, op);
    const result = await client.audioSpeech({
      model: request.model,
      input: request.input,
      voice: request.voice,
      responseFormat: request.response_format,
      speed: request.speed,
    });
    expect(sent).toEqual([FIXTURE.operations[op]?.request]);
    expect(result.delivery).toBe('stream');
  });

  test('images: request and response examples', async () => {
    const op = 'POST /images';
    const request = requestOf(FIXTURE, op, ImagesRequest);
    const { sent, client } = replay(FIXTURE, op);
    const result = await client.generateImages({
      model: request.model,
      prompt: request.prompt,
      responseFormat: request.response_format,
    });
    expect(sent).toEqual([FIXTURE.operations[op]?.request]);
    expect(result).toMatchObject({
      created: 1748372400,
      expiresAt: 1748458800,
      images: [{ media_type: 'image/png' }],
      costUsd: 0.04,
    });
  });

  test('videos: submit and status examples', async () => {
    const submit = 'POST /videos';
    const request = requestOf(FIXTURE, submit, VideoRequest);
    const { sent, client } = replay(FIXTURE, submit);
    const job = await client.submitVideo({
      model: request.model,
      prompt: request.prompt,
      duration: request.duration,
      aspectRatio: request.aspect_ratio,
      resolution: request.resolution,
    });
    expect(sent).toEqual([FIXTURE.operations[submit]?.request]);
    expect(job).toMatchObject({
      id: 'job-abc123',
      jobStatus: 'pending',
      pollingUrl: '/api/v1/videos/job-abc123',
      status: 202,
    });

    const status = await replay(FIXTURE, 'GET /videos/{jobId}').client.getVideo({
      jobId: job.id,
    });
    expect(status).toMatchObject({
      id: 'job-abc123',
      jobStatus: 'completed',
      unsignedUrls: ['https://storage.example.com/video.mp4'],
      costUsd: 0.5,
    });
  });

  test('embeddings: request and response examples', async () => {
    const op = 'POST /embeddings';
    const request = requestOf(FIXTURE, op, EmbeddingsRequest);
    const { sent, client } = replay(FIXTURE, op);
    const result = await client.embeddings({
      model: request.model,
      input: request.input,
      dimensions: request.dimensions,
    });
    expect(sent).toEqual([FIXTURE.operations[op]?.request]);
    expect(result).toMatchObject({
      model: 'openai/text-embedding-3-small',
      data: [{ index: 0, embedding: [0.0023064255, -0.009327292, 0.015797347] }],
      usage: { prompt_tokens: 8, total_tokens: 8 },
    });
  });

  test('rerank: request and response examples', async () => {
    const op = 'POST /rerank';
    const request = requestOf(FIXTURE, op, RerankRequest);
    const { sent, client } = replay(FIXTURE, op);
    const result = await client.rerank({
      model: request.model,
      query: request.query,
      documents: request.documents,
      topN: request.top_n,
    });
    expect(sent).toEqual([FIXTURE.operations[op]?.request]);
    expect(result.results).toEqual([
      {
        index: 0,
        relevanceScore: 0.98,
        document: { text: 'Paris is the capital of France.' },
      },
    ]);
  });

  test('System One: request and response examples', async () => {
    const op = 'POST /systemone';
    const request = requestOf(FIXTURE, op, SystemOneRequest);
    const { sent, client } = replay(FIXTURE, op);
    const result = await client.systemOne({
      model: request.model,
      state: request.state,
      questions: request.questions,
    });
    expect(sent).toEqual([FIXTURE.operations[op]?.request]);
    expect(result).toMatchObject({
      model: 'typesafe/jev-1.13-20260917',
      answers: {
        is_bug: { type: 'noul', noul: 0.96 },
        team: { type: 'choice', choice: 'payments' },
        urgency: { type: 'score', score: 1.99 },
      },
      costUsd: 0.000019992,
    });
  });

  test('a fixture field set to an old mock value fails the replay (negative control)', async () => {
    // The string speaker label an earlier hand-written mock used where OpenRouter sends an index.
    const speakerAsLabel = copyFixture();
    speakerAsLabel.components.STTWord = {
      ...z.looseObject({}).parse(speakerAsLabel.components.STTWord),
      speaker: 'S1',
    };
    await expect(transcribeVerbose(speakerAsLabel)).rejects.toThrow(/schema validation/);

    // The multipart-only `source_url` an earlier mock expected in the JSON body.
    const sourceUrl = copyFixture();
    const op = 'POST /audio/transcriptions';
    const example = sourceUrl.operations[op];
    if (example === undefined) throw new Error(`fixture lacks ${op}`);
    sourceUrl.operations[op] = {
      ...example,
      request: {
        model: 'openai/whisper-large-v3',
        source_url: 'https://example.com/meeting.mp3',
      },
    };
    const { sent, client } = replay(sourceUrl, op);
    await client.audioTranscription({
      model: 'openai/whisper-large-v3',
      audio: { kind: 'url', url: 'https://example.com/meeting.mp3' },
    });
    expect(sent).not.toEqual([sourceUrl.operations[op]?.request]);
  });
});
