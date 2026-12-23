/**
 * What audio `POST /audio/speech` actually returned, read from the response itself: the
 * `content-type` parameters (`audio/pcm;rate=24000;channels=1`) and, for mp3 and wav, the first
 * bytes of the stream (the first MPEG frame header, the WAV `fmt ` chunk). A provider may ignore a
 * requested sample rate or bit rate without an error, so the request is checked against this.
 */

import { z } from 'zod';

export const SpeechFormatSchema = z.enum(['mp3', 'pcm', 'wav']);

/** Audio encoding OpenRouter's `POST /audio/speech` accepts as `response_format` (it defaults to `pcm`). */
export type OpenRouterSpeechFormat = z.infer<typeof SpeechFormatSchema>;

/** What a speech response carries, read from its `content-type` and its first bytes; a field the response does not show is absent. */
export interface OpenRouterSpeechAudioFormat {
  readonly codec?: OpenRouterSpeechFormat;
  /** Samples per second. */
  readonly sampleRate?: number;
  readonly channels?: number;
  /** Bits per second of the first mp3 frame (constant-bit-rate streams keep it throughout). */
  readonly bitRate?: number;
}

/** Speech audio that does not match the `sampleRate` / `bitRate` the request asked for; the stream is cancelled. */
export class OpenRouterSpeechFormatError extends Error {
  /**
   * `'mismatch'` — the audio has another sample rate or bit rate than requested (the route ignored
   * the request); `'unverifiable'` — the response does not show it.
   */
  readonly reason: 'mismatch' | 'unverifiable';
  /** What the request asked for with `sampleRate` / `bitRate`. */
  readonly requested: Pick<OpenRouterSpeechAudioFormat, 'sampleRate' | 'bitRate'>;
  readonly received: OpenRouterSpeechAudioFormat;
  readonly generationId?: string;

  constructor(details: {
    readonly reason: OpenRouterSpeechFormatError['reason'];
    readonly requested: OpenRouterSpeechFormatError['requested'];
    readonly received: OpenRouterSpeechAudioFormat;
    readonly generationId?: string;
  }) {
    super(
      `openRouterAudioSpeech: requested ${describe(details.requested)}, the response ${
        details.reason === 'mismatch'
          ? `carries ${describe(details.received)}`
          : `does not show it (${describe(details.received)})`
      }`,
    );
    this.name = 'OpenRouterSpeechFormatError';
    this.reason = details.reason;
    this.requested = details.requested;
    this.received = details.received;
    if (details.generationId !== undefined) this.generationId = details.generationId;
  }
}

/** The output a speech request asked for with `sampleRate` / `bitRate`. */
export type OpenRouterSpeechRequestedFormat = OpenRouterSpeechFormatError['requested'];

function describe(format: OpenRouterSpeechAudioFormat): string {
  const parts = [
    format.codec,
    format.sampleRate !== undefined && `${format.sampleRate} Hz`,
    format.channels !== undefined && `${format.channels} ch`,
    format.bitRate !== undefined && `${format.bitRate} bit/s`,
  ].filter((part) => typeof part === 'string');
  return parts.length > 0 ? parts.join(', ') : 'no format';
}

/** The first bytes an mp3 frame header or a WAV `fmt ` chunk is looked for in; an ID3 tag larger than this hides the header. */
const MAX_PEEK_BYTES = 64 * 1024;

function codecOf(mediaType: string): OpenRouterSpeechFormat | undefined {
  if (mediaType === 'audio/mpeg' || mediaType === 'audio/mp3') return 'mp3';
  if (mediaType === 'audio/pcm' || mediaType === 'audio/l16') return 'pcm';
  if (
    mediaType === 'audio/wav' ||
    mediaType === 'audio/x-wav' ||
    mediaType === 'audio/wave'
  )
    return 'wav';
  return undefined;
}

function positiveIntParam(
  params: ReadonlyMap<string, string>,
  name: string,
): number | undefined {
  const raw = params.get(name);
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return value > 0 ? value : undefined;
}

function parseContentType(contentType: string): OpenRouterSpeechAudioFormat {
  const [type = '', ...rest] = contentType.split(';');
  const params = new Map<string, string>();
  for (const param of rest) {
    const at = param.indexOf('=');
    if (at > 0)
      params.set(param.slice(0, at).trim().toLowerCase(), param.slice(at + 1).trim());
  }
  const codec = codecOf(type.trim().toLowerCase());
  const sampleRate = positiveIntParam(params, 'rate');
  const channels = positiveIntParam(params, 'channels');
  return {
    ...(codec !== undefined && { codec }),
    ...(sampleRate !== undefined && { sampleRate }),
    ...(channels !== undefined && { channels }),
  };
}

// MPEG audio frame header tables (ISO/IEC 11172-3, 13818-3): version 1, 2 and 2.5, layer III.
const MPEG_SAMPLE_RATES: Readonly<Record<number, readonly number[]>> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};
const LAYER3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const LAYER3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function id3Length(bytes: Uint8Array): number {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33)
    return 0;
  const size =
    ((bytes[6] ?? 0) << 21) |
    ((bytes[7] ?? 0) << 14) |
    ((bytes[8] ?? 0) << 7) |
    (bytes[9] ?? 0);
  const footer = ((bytes[5] ?? 0) & 0x10) !== 0 ? 10 : 0;
  return 10 + size + footer;
}

/** The first MPEG layer III frame header after an optional ID3v2 tag; `undefined` while more bytes may show it. */
function parseMp3(bytes: Uint8Array): OpenRouterSpeechAudioFormat | undefined {
  for (let at = id3Length(bytes); at + 4 <= bytes.length; at += 1) {
    const b1 = bytes[at + 1] ?? 0;
    if (bytes[at] !== 0xff || (b1 & 0xe0) !== 0xe0) continue;
    const version = (b1 >> 3) & 0x03;
    const layer = (b1 >> 1) & 0x03;
    const b2 = bytes[at + 2] ?? 0;
    const rates = MPEG_SAMPLE_RATES[version];
    const sampleRate = rates?.[(b2 >> 2) & 0x03];
    const kbps = (version === 3 ? LAYER3_KBPS_V1 : LAYER3_KBPS_V2)[(b2 >> 4) & 0x0f];
    if (layer !== 1 || sampleRate === undefined || kbps === undefined || kbps === 0)
      continue;
    const channels = (bytes[at + 3] ?? 0) >> 6 === 3 ? 1 : 2;
    return { codec: 'mp3', sampleRate, channels, bitRate: kbps * 1000 };
  }
  return undefined;
}

/** The WAV `fmt ` chunk; `undefined` while more bytes may show it. */
function parseWav(bytes: Uint8Array): OpenRouterSpeechAudioFormat | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return undefined;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === 'fmt ') {
      if (at + 16 > bytes.length) return undefined;
      return {
        codec: 'wav',
        channels: view.getUint16(at + 10, true),
        sampleRate: view.getUint32(at + 12, true),
      };
    }
    at += 8 + size + (size % 2);
  }
  return undefined;
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The audio format a speech response shows, and the same audio stream with any peeked bytes replayed first. */
export async function readSpeechAudioFormat(
  contentType: string,
  body: ReadableStream<Uint8Array>,
): Promise<{
  readonly format: OpenRouterSpeechAudioFormat;
  readonly audio: ReadableStream<Uint8Array>;
}> {
  const declared = parseContentType(contentType);
  const parse =
    declared.codec === 'mp3' ? parseMp3 : declared.codec === 'wav' ? parseWav : undefined;
  if (parse === undefined) return { format: declared, audio: body };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  let found: OpenRouterSpeechAudioFormat | undefined;
  while (found === undefined && !done && total < MAX_PEEK_BYTES) {
    const next = await reader.read();
    if (next.done) done = true;
    else {
      chunks.push(next.value);
      total += next.value.byteLength;
      found = parse(concat(chunks, total));
    }
  }
  const audio = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (done) controller.close();
    },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { format: { ...declared, ...found }, audio };
}

/** The refusal a returned format earns against the requested one, or `undefined` when it matches. */
export function speechFormatRefusal(
  requested: OpenRouterSpeechRequestedFormat,
  received: OpenRouterSpeechAudioFormat,
): OpenRouterSpeechFormatError['reason'] | undefined {
  const checks: Array<[number | undefined, number | undefined]> = [
    [requested.sampleRate, received.sampleRate],
    [requested.bitRate, received.bitRate],
  ];
  const asked = checks.filter(([want]) => want !== undefined);
  if (asked.some(([want, got]) => got !== undefined && got !== want)) return 'mismatch';
  return asked.some(([, got]) => got === undefined) ? 'unverifiable' : undefined;
}
