/**
 * `openRouterAudioSpeech` output sample rate and bit rate: what the request sends, what the result
 * reports, and when it refuses. The mp3 heads below are the first bytes of real `POST /audio/speech`
 * responses recorded through OpenRouter (`x-ai/grok-voice-tts-1.0` default and with
 * `output_format`, an ElevenLabs stream that opens with an ID3 tag); ffprobe read the same files as
 * the rates named next to them.
 */
import { describe, expect, test } from 'bun:test';
import {
  OpenRouterSpeechFormatError,
  openRouterAudioSpeech,
} from '../src/entrypoints/agent-runtime/openrouter';

const hex = (text: string) =>
  Uint8Array.from(text.match(/../g) ?? [], (byte) => parseInt(byte, 16));
/** xAI default: mp3, 24000 Hz, mono, 128000 bit/s. */
const XAI_DEFAULT_MP3 = hex('fff3c4c4004c8c39e002de191049b693');
/** xAI with `output_format: { sample_rate: 48000, bit_rate: 192000 }`: mp3, 48000 Hz, mono, 192000 bit/s. */
const XAI_48K_MP3 = hex('fffbb4c400039c8518e02e69ef8beb23');

function wavHead(sampleRate: number, channels: number): Uint8Array {
  const head = new Uint8Array(44);
  const view = new DataView(head.buffer);
  head.set(new TextEncoder().encode('RIFF'), 0);
  view.setUint32(4, 36, true);
  head.set(new TextEncoder().encode('WAVEfmt '), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  head.set(new TextEncoder().encode('data'), 36);
  return head;
}

/** A fetch answering with `chunks` as the audio body; records each JSON body and whether the body was cancelled. */
function speechFetch(contentType: string, chunks: readonly Uint8Array[]) {
  const seen: { bodies: unknown[]; cancelled: boolean } = {
    bodies: [],
    cancelled: false,
  };
  const fetch = async (_input: unknown, init?: RequestInit): Promise<Response> => {
    seen.bodies.push(JSON.parse(String(init?.body)));
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[at++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    return new Response(body, {
      headers: { 'content-type': contentType, 'x-generation-id': 'gen-tts-format' },
    });
  };
  return { seen, fetch };
}

const base = {
  apiKey: 'sk-or-1',
  model: 'x-ai/grok-voice-tts-1.0',
  input: 'Hello from the probe.',
  voice: 'eve',
} as const;

describe('openRouterAudioSpeech sampleRate and bitRate', () => {
  test('sends sampleRate and bitRate as the xai output_format and returns the audio that matches', async () => {
    const tail = new Uint8Array([9, 9, 9]);
    const { seen, fetch } = speechFetch('audio/mpeg', [XAI_48K_MP3, tail]);
    const result = await openRouterAudioSpeech({
      ...base,
      responseFormat: 'mp3',
      sampleRate: 48000,
      bitRate: 192000,
      fetch,
    });
    expect(seen.bodies).toEqual([
      {
        model: 'x-ai/grok-voice-tts-1.0',
        input: 'Hello from the probe.',
        voice: 'eve',
        response_format: 'mp3',
        provider: {
          options: { xai: { output_format: { sample_rate: 48000, bit_rate: 192000 } } },
        },
      },
    ]);
    expect(result.format).toEqual({
      codec: 'mp3',
      sampleRate: 48000,
      channels: 1,
      bitRate: 192000,
    });
    expect(Array.from(await new Response(result.audio).bytes())).toEqual([
      ...XAI_48K_MP3,
      ...tail,
    ]);
  });

  test('keeps the request’s own routing and provider options beside the output format', async () => {
    const { seen, fetch } = speechFetch('audio/mpeg', [XAI_48K_MP3]);
    await openRouterAudioSpeech({
      ...base,
      responseFormat: 'mp3',
      sampleRate: 48000,
      provider: {
        only: ['xai'],
        options: { xai: { language: 'en' }, azure: { style: 'calm' } },
      },
      fetch,
    });
    expect(seen.bodies[0]).toMatchObject({
      provider: {
        only: ['xai'],
        options: {
          xai: { language: 'en', output_format: { sample_rate: 48000 } },
          azure: { style: 'calm' },
        },
      },
    });
  });

  test('without sampleRate sends no output format and reports what the audio is', async () => {
    const { seen, fetch } = speechFetch('audio/mpeg', [XAI_DEFAULT_MP3]);
    const result = await openRouterAudioSpeech({ ...base, responseFormat: 'mp3', fetch });
    expect(seen.bodies[0]).not.toHaveProperty('provider');
    expect(result.format).toEqual({
      codec: 'mp3',
      sampleRate: 24000,
      channels: 1,
      bitRate: 128000,
    });
  });

  test('refuses audio at another rate with reason mismatch and cancels the stream', async () => {
    const { seen, fetch } = speechFetch('audio/mpeg', [
      XAI_DEFAULT_MP3,
      new Uint8Array(8),
    ]);
    const refusal = await openRouterAudioSpeech({
      ...base,
      responseFormat: 'mp3',
      sampleRate: 48000,
      fetch,
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(OpenRouterSpeechFormatError);
    if (!(refusal instanceof OpenRouterSpeechFormatError)) return;
    expect(refusal.reason).toBe('mismatch');
    expect(refusal.requested).toEqual({ sampleRate: 48000 });
    expect(refusal.received).toEqual({
      codec: 'mp3',
      sampleRate: 24000,
      channels: 1,
      bitRate: 128000,
    });
    expect(refusal.generationId).toBe('gen-tts-format');
    expect(refusal.message).toMatch(
      /requested 48000 Hz, the response carries mp3, 24000 Hz/,
    );
    expect(seen.cancelled).toBe(true);
  });

  test('refuses a bit rate the stream does not carry', async () => {
    const { fetch } = speechFetch('audio/mpeg', [XAI_48K_MP3]);
    const refusal = await openRouterAudioSpeech({
      ...base,
      responseFormat: 'mp3',
      sampleRate: 48000,
      bitRate: 128000,
      fetch,
    }).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      reason: 'mismatch',
      requested: { sampleRate: 48000, bitRate: 128000 },
    });
  });

  test('reads pcm from the content-type rate: xai pcm stays 24 kHz, so 48000 is refused', async () => {
    const pcm = 'audio/pcm;rate=24000;channels=1';
    const ok = await openRouterAudioSpeech({
      ...base,
      responseFormat: 'pcm',
      sampleRate: 24000,
      fetch: speechFetch(pcm, [new Uint8Array([1, 2])]).fetch,
    });
    expect(ok.format).toEqual({ codec: 'pcm', sampleRate: 24000, channels: 1 });
    expect(Array.from(await new Response(ok.audio).bytes())).toEqual([1, 2]);
    await expect(
      openRouterAudioSpeech({
        ...base,
        responseFormat: 'pcm',
        sampleRate: 48000,
        fetch: speechFetch(pcm, [new Uint8Array([1, 2])]).fetch,
      }),
    ).rejects.toMatchObject({ reason: 'mismatch', received: { sampleRate: 24000 } });
  });

  test('refuses audio that does not show its rate with reason unverifiable', async () => {
    await expect(
      openRouterAudioSpeech({
        ...base,
        responseFormat: 'pcm',
        sampleRate: 24000,
        fetch: speechFetch('audio/pcm', [new Uint8Array([1, 2])]).fetch,
      }),
    ).rejects.toMatchObject({
      name: 'OpenRouterSpeechFormatError',
      reason: 'unverifiable',
    });
  });

  test('reads a wav fmt chunk split across chunks', async () => {
    const head = wavHead(48000, 1);
    const result = await openRouterAudioSpeech({
      ...base,
      model: 'google/gemini-2.5-flash-tts',
      voice: 'Kore',
      responseFormat: 'wav',
      sampleRate: 48000,
      fetch: speechFetch('audio/wav', [head.subarray(0, 20), head.subarray(20)]).fetch,
    });
    expect(result.format).toEqual({ codec: 'wav', sampleRate: 48000, channels: 1 });
    expect((await new Response(result.audio).bytes()).byteLength).toBe(44);
  });

  test('finds the mp3 frame after an ID3 tag', async () => {
    const id3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0]);
    const result = await openRouterAudioSpeech({
      ...base,
      responseFormat: 'mp3',
      sampleRate: 24000,
      fetch: speechFetch('audio/mpeg', [id3, XAI_DEFAULT_MP3]).fetch,
    });
    expect(result.format.sampleRate).toBe(24000);
  });

  test('refuses before any request: bitRate without mp3, url delivery, a clashing provider option, a non-integer rate', async () => {
    let calls = 0;
    const counting = async (): Promise<Response> => {
      calls += 1;
      return new Response(XAI_48K_MP3, { headers: { 'content-type': 'audio/mpeg' } });
    };
    await expect(
      openRouterAudioSpeech({
        ...base,
        responseFormat: 'pcm',
        bitRate: 128000,
        fetch: counting,
      }),
    ).rejects.toThrow(/bitRate needs responseFormat: 'mp3'/);
    await expect(
      openRouterAudioSpeech({
        ...base,
        responseFormat: 'mp3',
        sampleRate: 48000,
        outputDelivery: 'url',
        fetch: counting,
      }),
    ).rejects.toThrow(/need outputDelivery: 'stream'/);
    await expect(
      openRouterAudioSpeech({
        ...base,
        responseFormat: 'mp3',
        sampleRate: 48000,
        provider: { options: { xai: { output_format: { sample_rate: 24000 } } } },
        fetch: counting,
      }),
    ).rejects.toThrow(
      /provider.options.xai.output_format and sampleRate\/bitRate both set/,
    );
    await expect(
      openRouterAudioSpeech({ ...base, sampleRate: 44100.5, fetch: counting }),
    ).rejects.toThrow(/invalid request: sampleRate/);
    expect(calls).toBe(0);
  });
});
