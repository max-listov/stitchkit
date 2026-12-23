/**
 * OpenRouter speech-to-text and text-to-speech request and response shapes, checked against the
 * fixtures OpenRouter publishes. Every fixture below is copied from the public documentation named
 * next to it, not written to fit the client:
 *
 * - STT API reference: https://openrouter.ai/docs/api/api-reference/stt/create-transcription
 * - STT guide: https://openrouter.ai/docs/guides/overview/multimodal/stt
 * - TTS API reference: https://openrouter.ai/docs/api/api-reference/tts/create-speech
 * - TTS guide: https://openrouter.ai/docs/guides/overview/multimodal/tts
 */
import { describe, expect, test } from 'bun:test';
import { AgentProviderError } from '../src/entrypoints/agent-runtime';
import {
  type OpenRouterAudioSpeechInput,
  type OpenRouterProviderRouting,
  openRouterAudioSpeech,
  openRouterAudioTranscription,
  openRouterEmbeddings,
  openRouterGenerateImages,
  openRouterRerank,
  openRouterSubmitVideo,
  openRouterSystemOne,
} from '../src/entrypoints/agent-runtime/openrouter';

/** A fetch that records each JSON body it receives and answers with `reply`. */
function recordingFetch(bodies: unknown[], reply: () => Response) {
  return async (_input: unknown, init?: RequestInit): Promise<Response> => {
    bodies.push(JSON.parse(String(init?.body)));
    return reply();
  };
}

describe('openRouterAudioTranscription diarized verbose_json', () => {
  test('parses integer speaker indexes and speaker_label from the OpenRouter STT spec', async () => {
    // Words and segments: the `STTWord` and `STTSegment` component examples of the STT API
    // reference; `speaker_label` takes the example value the same components declare
    // (`speaker_0`); usage is the `STTUsage` example.
    const specResponse = {
      text: 'Hello there.',
      task: 'transcribe',
      language: 'english',
      duration: 9.2,
      segments: [
        {
          avg_logprob: -0.28,
          compression_ratio: 1.13,
          end: 3.2,
          id: 0,
          no_speech_prob: 0.01,
          seek: 0,
          speaker: 0,
          speaker_label: 'speaker_0',
          start: 0,
          temperature: 0,
          text: 'Hello there.',
          tokens: [50364, 2425, 456],
        },
      ],
      words: [
        {
          confidence: 0.98,
          end: 0.4,
          speaker: 0,
          speaker_label: 'speaker_0',
          start: 0,
          type: 'word',
          word: 'Hello',
        },
      ],
      usage: {
        cost: 0.000508,
        input_tokens: 83,
        output_tokens: 30,
        seconds: 9.2,
        total_tokens: 113,
      },
    };
    let sent: unknown;
    const result = await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'openai/whisper-large-v3',
      audio: { kind: 'base64', data: 'UklGRiQA...', format: 'wav' },
      responseFormat: 'verbose_json',
      diarize: true,
      fetch: async (_input, init) => {
        sent = JSON.parse(String(init?.body));
        return Response.json(specResponse);
      },
    });
    expect(sent).toEqual({
      model: 'openai/whisper-large-v3',
      input_audio: { data: 'UklGRiQA...', format: 'wav' },
      response_format: 'verbose_json',
      diarize: true,
    });
    expect(result.segments).toEqual([
      {
        id: 0,
        start: 0,
        end: 3.2,
        text: 'Hello there.',
        speaker: 0,
        speakerLabel: 'speaker_0',
      },
    ]);
    expect(result.words).toEqual([
      {
        word: 'Hello',
        start: 0,
        end: 0.4,
        confidence: 0.98,
        type: 'word',
        speaker: 0,
        speakerLabel: 'speaker_0',
      },
    ]);
    const speaker: number | undefined = result.words?.[0]?.speaker;
    expect(speaker).toBe(0);
    expect(result.raw.segments?.[0]).toMatchObject({ avg_logprob: -0.28, seek: 0 });
  });

  test('parses the abridged Azure diarization response of the OpenRouter STT guide', async () => {
    // "Verbose Transcripts (Timestamps and Speakers)" → "Response (abridged)" of the STT guide,
    // verbatim: speakers arrive as integer indexes without a label.
    const guideResponse = {
      language: 'en',
      duration: 6.4,
      text: 'Hello there. Hi, how are you?',
      segments: [
        { id: 0, start: 0.0, end: 1.2, text: 'Hello there.', speaker: 0 },
        { id: 1, start: 1.5, end: 3.1, text: 'Hi, how are you?', speaker: 1 },
      ],
      words: [
        { word: 'Hello', start: 0.0, end: 0.4, speaker: 0 },
        { word: 'there.', start: 0.4, end: 1.2, speaker: 0 },
      ],
      usage: { seconds: 6.4, cost: 0.000178 },
    };
    const result = await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'microsoft/mai-transcribe-2',
      audio: { kind: 'base64', data: 'UklGRiQA...', format: 'mp3' },
      responseFormat: 'verbose_json',
      timestampGranularities: ['segment', 'word'],
      diarize: true,
      fetch: async () => Response.json(guideResponse),
    });
    expect(result.segments?.map((segment) => segment.speaker)).toEqual([0, 1]);
    expect(result.segments?.[1]).toEqual({
      id: 1,
      start: 1.5,
      end: 3.1,
      text: 'Hi, how are you?',
      speaker: 1,
    });
    expect(result.words?.map((word) => word.speaker)).toEqual([0, 0]);
    expect(result.costUsd).toBe(0.000178);
  });

  test('refuses a speaker label sent where the spec puts the integer index', async () => {
    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'base64', data: 'AA==', format: 'wav' },
        responseFormat: 'verbose_json',
        diarize: true,
        fetch: async () =>
          Response.json({
            text: 'x',
            words: [{ word: 'x', start: 0, end: 1, speaker: 'S1' }],
          }),
      }),
    ).rejects.toThrow(/schema validation/);
  });
});

describe('openRouterAudioTranscription URL source', () => {
  test('sends a URL as input_audio.url like the STTUrlInputAudio example, never source_url', async () => {
    // `STTUrlInputAudio` component example of the STT API reference:
    // { format: 'mp3', url: 'https://example.com/meeting.mp3' }.
    const bodies: Record<string, unknown>[] = [];
    const fetch = async (_input: unknown, init?: RequestInit): Promise<Response> => {
      const body: unknown = JSON.parse(String(init?.body));
      if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
        bodies.push(Object.fromEntries(Object.entries(body)));
      }
      return Response.json({ text: 'hello' });
    };
    await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'openai/whisper-large-v3',
      audio: { kind: 'url', url: 'https://example.com/meeting.mp3', format: 'mp3' },
      language: 'en',
      fetch,
    });
    await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'openai/whisper-large-v3',
      audio: { kind: 'url', url: 'https://example.com/meeting.mp3' },
      fetch,
    });
    expect(bodies).toEqual([
      {
        model: 'openai/whisper-large-v3',
        input_audio: { url: 'https://example.com/meeting.mp3', format: 'mp3' },
        language: 'en',
      },
      {
        model: 'openai/whisper-large-v3',
        input_audio: { url: 'https://example.com/meeting.mp3' },
      },
    ]);
    for (const body of bodies) expect(Object.keys(body)).not.toContain('source_url');
  });

  test("surfaces OpenRouter's refusal of a URL for a model that cannot fetch one", async () => {
    // Body and status OpenRouter returned on 2026-11-30 for `deepgram/nova-3` with `input_audio.url`.
    const refusal = {
      error: {
        message:
          'The selected model does not support audio from a URL. Send the audio inline instead.',
        code: 400,
      },
    };
    const failure = await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'deepgram/nova-3',
      audio: { kind: 'url', url: 'https://example.com/meeting.mp3' },
      fetch: async () => Response.json(refusal, { status: 400 }),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentProviderError);
    if (failure instanceof AgentProviderError) {
      expect(failure.statusCode).toBe(400);
      expect(failure.message).toContain('does not support audio from a URL');
    }
  });

  test('refuses an empty URL format and keeps source_url out of extraBody', async () => {
    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'url', url: 'https://example.com/meeting.mp3', format: ' ' },
        fetch: async () => Response.json({ text: '' }),
      }),
    ).rejects.toThrow(/format/);
    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'url', url: 'https://example.com/meeting.mp3' },
        extraBody: { source_url: 'https://example.com/other.mp3' },
        fetch: async () => Response.json({ text: '' }),
      }),
    ).rejects.toThrow(/extraBody/);
  });
});

describe('openRouterAudioSpeech request matches the OpenRouter TTS spec', () => {
  const pcm = () =>
    new Response(new Uint8Array([1, 2]), {
      headers: { 'content-type': 'audio/pcm', 'x-generation-id': 'gen-tts-1' },
    });

  test('types response_format as mp3 | pcm | wav only', () => {
    const input: OpenRouterAudioSpeechInput = {
      model: 'mistralai/voxtral-mini-tts-2603',
      input: 'Hello world',
      // @ts-expect-error `flac` is not a format OpenRouter's /audio/speech accepts
      responseFormat: 'flac',
    };
    const formats: NonNullable<OpenRouterAudioSpeechInput['responseFormat']>[] = [
      'mp3',
      'pcm',
      'wav',
    ];
    expect(formats).toHaveLength(3);
    expect(input.model).toBe('mistralai/voxtral-mini-tts-2603');
  });

  test('refuses a format OpenRouter does not accept before any request', async () => {
    let calls = 0;
    const loose: { responseFormat: string } = { responseFormat: 'flac' };
    await expect(
      Reflect.apply(openRouterAudioSpeech, undefined, [
        {
          apiKey: 'sk-or-1',
          model: 'mistralai/voxtral-mini-tts-2603',
          input: 'Hello world',
          ...loose,
          fetch: async () => {
            calls += 1;
            return pcm();
          },
        },
      ]),
    ).rejects.toThrow(/invalid request: responseFormat: .*"mp3"\|"pcm"\|"wav"/);
    expect(calls).toBe(0);
  });

  test('sends the SpeechRequest example, and the same request without the optional voice', async () => {
    // `SpeechRequest` example of the TTS API reference; `voice` is outside its `required: [model, input]`.
    const bodies: unknown[] = [];
    const withVoice = await openRouterAudioSpeech({
      apiKey: 'sk-or-1',
      model: 'mistralai/voxtral-mini-tts-2603',
      input: 'Hello world',
      voice: 'en_paul_neutral',
      responseFormat: 'pcm',
      speed: 1,
      fetch: recordingFetch(bodies, pcm),
    });
    await openRouterAudioSpeech({
      apiKey: 'sk-or-1',
      model: 'mistralai/voxtral-mini-tts-2603',
      input: 'Hello world',
      responseFormat: 'pcm',
      speed: 1,
      fetch: recordingFetch(bodies, pcm),
    });
    expect(bodies).toEqual([
      {
        input: 'Hello world',
        model: 'mistralai/voxtral-mini-tts-2603',
        response_format: 'pcm',
        speed: 1,
        voice: 'en_paul_neutral',
      },
      {
        input: 'Hello world',
        model: 'mistralai/voxtral-mini-tts-2603',
        response_format: 'pcm',
        speed: 1,
      },
    ]);
    expect(withVoice.delivery).toBe('stream');
    expect(Array.from(await new Response(withVoice.audio).bytes())).toEqual([1, 2]);
  });

  test('sends multi-speaker turns like the TTS guide example', async () => {
    // "Multi-Speaker Input" request of the TTS guide, verbatim.
    const bodies: unknown[] = [];
    await openRouterAudioSpeech({
      apiKey: 'sk-or-1',
      model: 'google/gemini-3.8-flash-lite-tts',
      input: [
        { text: "How's it going today, Jane?", voice: 'Kore' },
        {
          text: 'Not too bad, how about you?',
          voice: 'Puck',
          instructions: 'tired, yawning',
        },
      ],
      instructions: 'cheerful',
      responseFormat: 'pcm',
      fetch: recordingFetch(bodies, pcm),
    });
    expect(bodies).toEqual([
      {
        model: 'google/gemini-3.8-flash-lite-tts',
        input: [
          { text: "How's it going today, Jane?", voice: 'Kore' },
          {
            text: 'Not too bad, how about you?',
            voice: 'Puck',
            instructions: 'tired, yawning',
          },
        ],
        instructions: 'cheerful',
        response_format: 'pcm',
      },
    ]);
    await expect(
      openRouterAudioSpeech({
        apiKey: 'sk-or-1',
        model: 'google/gemini-3.8-flash-lite-tts',
        input: [],
        fetch: recordingFetch(bodies, pcm),
      }),
    ).rejects.toThrow(/invalid request: input/);
    expect(bodies).toHaveLength(1);
  });

  test('outputDelivery url sends output_delivery and returns the signed URL of the TTS guide', async () => {
    // "Signed URL Output" request and response of the TTS guide, verbatim.
    const bodies: unknown[] = [];
    const result = await openRouterAudioSpeech({
      apiKey: 'sk-or-1',
      model: 'mistralai/voxtral-mini-tts-2603',
      input: 'Hello! This is a text-to-speech test.',
      voice: 'en_paul_neutral',
      responseFormat: 'mp3',
      outputDelivery: 'url',
      fetch: recordingFetch(bodies, () =>
        Response.json(
          {
            url: 'https://openrouter.ai/api/v1/audio/speech/media/...',
            expires_at: 1748458800,
            media_type: 'audio/mpeg',
          },
          { headers: { 'x-generation-id': 'gen-tts-url' } },
        ),
      ),
    });
    expect(bodies).toEqual([
      {
        model: 'mistralai/voxtral-mini-tts-2603',
        input: 'Hello! This is a text-to-speech test.',
        voice: 'en_paul_neutral',
        response_format: 'mp3',
        output_delivery: 'url',
      },
    ]);
    expect(result).toMatchObject({
      delivery: 'url',
      url: 'https://openrouter.ai/api/v1/audio/speech/media/...',
      expiresAt: 1748458800,
      mediaType: 'audio/mpeg',
      generationId: 'gen-tts-url',
    });
  });

  test('outputDelivery url bounds reading the signed-URL JSON by timeoutMs', async () => {
    let cancelled = false;
    const stalledJson = async (): Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    const started = Date.now();
    const outcome = await Promise.race([
      openRouterAudioSpeech({
        apiKey: 'sk-or-1',
        model: 'mistralai/voxtral-mini-tts-2603',
        input: 'hi',
        voice: 'en_paul_neutral',
        outputDelivery: 'url',
        timeoutMs: 50,
        fetch: stalledJson,
      }).then(
        () => 'resolved',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('hung past timeoutMs'), 1_000),
      ),
    ]);
    expect(outcome).toMatch(/OpenRouter stream \/audio\/speech timed out after 50 ms/);
    expect(Date.now() - started).toBeLessThan(900);
    expect(cancelled).toBe(true);
  });

  test('refuses a blank turn voice before any request, as it refuses a blank request voice', async () => {
    let calls = 0;
    const counting = async (): Promise<Response> => {
      calls += 1;
      return pcm();
    };
    await expect(
      openRouterAudioSpeech({
        apiKey: 'sk-or-1',
        model: 'google/gemini-2.5-flash-preview-tts',
        input: [{ text: 'Hi Jane.', voice: '   ' }],
        fetch: counting,
      }),
    ).rejects.toThrow(/invalid request: input/);
    await expect(
      openRouterAudioSpeech({
        apiKey: 'sk-or-1',
        model: 'google/gemini-2.5-flash-preview-tts',
        input: 'Hi Jane.',
        voice: '   ',
        fetch: counting,
      }),
    ).rejects.toThrow(/voice must be a non-empty string/);
    expect(calls).toBe(0);
  });

  test('outputDelivery url falls back to streamed bytes when OpenRouter streams under zero-data-retention', async () => {
    const result = await openRouterAudioSpeech({
      apiKey: 'sk-or-1',
      model: 'mistralai/voxtral-mini-tts-2603',
      input: 'Hello world',
      voice: 'en_paul_neutral',
      outputDelivery: 'url',
      provider: { zdr: true },
      fetch: async () => pcm(),
    });
    expect(result.delivery).toBe('stream');
    if (result.delivery === 'stream') {
      expect(Array.from(await new Response(result.audio).bytes())).toEqual([1, 2]);
    }
    await expect(
      openRouterAudioSpeech({
        apiKey: 'sk-or-1',
        model: 'mistralai/voxtral-mini-tts-2603',
        input: 'Hello world',
        outputDelivery: 'url',
        fetch: async () =>
          Response.json({ url: 'not a url', expires_at: 1, media_type: 'audio/mpeg' }),
      }),
    ).rejects.toThrow(/speech URL response failed schema validation/);
  });
});

describe('provider.options reaches every non-chat client', () => {
  test('sends the Azure diarization options of the OpenRouter STT guide, as JSON and as multipart', async () => {
    // "Verbose Transcripts (Timestamps and Speakers)" cURL request of the STT guide.
    const azure: OpenRouterProviderRouting = {
      options: { azure: { diarization: { enabled: true } } },
    };
    const bodies: unknown[] = [];
    await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'microsoft/mai-transcribe-2',
      audio: { kind: 'base64', data: 'UklGRiQA...', format: 'mp3' },
      responseFormat: 'verbose_json',
      timestampGranularities: ['segment', 'word'],
      provider: azure,
      fetch: recordingFetch(bodies, () => Response.json({ text: '' })),
    });
    expect(bodies).toEqual([
      {
        model: 'microsoft/mai-transcribe-2',
        input_audio: { data: 'UklGRiQA...', format: 'mp3' },
        response_format: 'verbose_json',
        timestamp_granularities: ['segment', 'word'],
        provider: { options: { azure: { diarization: { enabled: true } } } },
      },
    ]);

    let form: FormData | undefined;
    await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'microsoft/mai-transcribe-2',
      audio: { kind: 'file', data: new Uint8Array([1]), filename: 'audio.mp3' },
      provider: azure,
      fetch: async (_input, init) => {
        form = init?.body instanceof FormData ? init.body : undefined;
        return Response.json({ text: '' });
      },
    });
    expect(form?.get('provider')).toBe(
      '{"options":{"azure":{"diarization":{"enabled":true}}}}',
    );
  });

  test('sends the Groq prompt options of the STT guide and the Google options of the TTS guide', async () => {
    // "Provider-Specific Options" of the STT guide and "Google (Gemini TTS)" of the TTS guide.
    const bodies: unknown[] = [];
    await openRouterAudioTranscription({
      apiKey: 'sk-or-1',
      model: 'openai/whisper-large-v3',
      audio: { kind: 'base64', data: 'UklGRiQA...', format: 'wav' },
      provider: {
        options: {
          groq: { prompt: 'Expected vocabulary: OpenRouter, API, transcription' },
        },
      },
      fetch: recordingFetch(bodies, () => Response.json({ text: '' })),
    });
    await openRouterAudioSpeech({
      apiKey: 'sk-or-1',
      model: 'google/gemini-3.8-flash-lite-tts',
      input: 'Have a wonderful day!',
      voice: 'Kore',
      instructions: 'warm and friendly',
      responseFormat: 'pcm',
      provider: { options: { 'google-ai-studio': { temperature: 0.7 } } },
      fetch: recordingFetch(bodies, () => new Response(new Uint8Array([0]))),
    });
    expect(bodies).toEqual([
      {
        model: 'openai/whisper-large-v3',
        input_audio: { data: 'UklGRiQA...', format: 'wav' },
        provider: {
          options: {
            groq: { prompt: 'Expected vocabulary: OpenRouter, API, transcription' },
          },
        },
      },
      {
        model: 'google/gemini-3.8-flash-lite-tts',
        input: 'Have a wonderful day!',
        voice: 'Kore',
        instructions: 'warm and friendly',
        response_format: 'pcm',
        provider: { options: { 'google-ai-studio': { temperature: 0.7 } } },
      },
    ]);
  });

  test('images, videos, embeddings, rerank and systemone send provider.options next to routing', async () => {
    const provider: OpenRouterProviderRouting = {
      zdr: true,
      options: { openai: { max_tokens: 1000 } },
    };
    const wire = { zdr: true, options: { openai: { max_tokens: 1000 } } };
    const providers: unknown[] = [];
    const fetch = async (_input: unknown, init?: RequestInit): Promise<Response> => {
      const body: unknown = JSON.parse(String(init?.body));
      providers.push(
        typeof body === 'object' && body !== null
          ? Reflect.get(body, 'provider')
          : undefined,
      );
      return Response.json(
        { error: { message: 'stop after the request' } },
        { status: 400 },
      );
    };
    const base = { apiKey: 'sk-or-1', provider, fetch };
    const calls: (() => Promise<unknown>)[] = [
      () =>
        openRouterGenerateImages({ ...base, model: 'google/imagen-4', prompt: 'lamp' }),
      () => openRouterSubmitVideo({ ...base, model: 'google/veo-3', prompt: 'lamp' }),
      () =>
        openRouterEmbeddings({
          ...base,
          model: 'openai/text-embedding-3-small',
          input: 'lamp',
        }),
      () =>
        openRouterRerank({
          ...base,
          model: 'cohere/rerank-v3.5',
          query: 'q',
          documents: ['d'],
        }),
      () =>
        openRouterSystemOne({
          ...base,
          model: 'typesafe/jev-1.13',
          state: 'hello',
          questions: { q: { type: 'noul', instructions: 'yes?' } },
        }),
    ];
    for (const call of calls)
      await expect(call()).rejects.toThrow(/stop after the request/);
    expect(providers).toEqual([wire, wire, wire, wire, wire]);
  });

  test('refuses options that are not a record of records before any request', async () => {
    let calls = 0;
    const options: unknown = { azure: 'diarize' };
    await expect(
      openRouterAudioTranscription({
        apiKey: 'sk-or-1',
        model: 'openai/whisper-large-v3',
        audio: { kind: 'base64', data: 'AA==', format: 'wav' },
        provider: Object.fromEntries([['options', options]]),
        fetch: async () => {
          calls += 1;
          return Response.json({ text: '' });
        },
      }),
    ).rejects.toThrow();
    expect(calls).toBe(0);
  });
});
