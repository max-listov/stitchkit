import { z } from 'zod';
import { withSignalDeadline } from '../internal/deadline';
import type { SpendGateway } from '../spend/gateway';
import { ElevenLabsProviderError } from './stream-helpers';

/**
 * Accounted ElevenLabs Scribe v2 batch HTTP STT (`POST /v1/speech-to-text`) through
 * `SpendGateway.fetchFor`, with keyterm sanitization and automatic single retry without keyterms
 * on HTTP 400/422.
 */

/** Default ElevenLabs Scribe batch HTTP transcription model identifier. */
export const DEFAULT_ELEVENLABS_SCRIBE_HTTP_MODEL = 'scribe_v2';
const DEFAULT_ELEVENLABS_API_ROOT = 'https://api.elevenlabs.io';
const ELEVENLABS_SCRIBE_MAX_KEYTERMS = 100;
const DEFAULT_TIMEOUT_MS = 10_000;
const SCRIBE_HTTP_PATH = '/v1/speech-to-text';

const ElevenLabsScribeWordSchema = z.looseObject({
  text: z.string().default(''),
  start: z.number().nonnegative().nullable().optional(),
  end: z.number().nonnegative().nullable().optional(),
  type: z.string().optional(),
});

const ElevenLabsScribeResponseSchema = z.looseObject({
  text: z.string().default(''),
  language_code: z.string().nullable().optional(),
  words: z.array(ElevenLabsScribeWordSchema).optional(),
});

/** Word timestamp entry returned by {@link transcribeWithElevenLabsScribe}. */
export interface ElevenLabsScribeHttpWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}

/** Input options for {@link transcribeWithElevenLabsScribe}. */
export interface ElevenLabsScribeHttpInput {
  readonly gateway: SpendGateway;
  /** Provider name registered on `gateway` (default `'elevenlabs'`). */
  readonly provider?: string | undefined;
  /** Pinned HTTP origin for ElevenLabs (default `'https://api.elevenlabs.io'`). */
  readonly apiRoot?: string | undefined;
  readonly wavBytes: Uint8Array;
  readonly model?: string | undefined;
  readonly keyterms?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Optional text scrubber applied to provider error bodies before throwing. */
  readonly scrubText?: ((text: string, maxLength: number) => string) | undefined;
}

/** Result returned by {@link transcribeWithElevenLabsScribe}. */
export interface ElevenLabsScribeHttpResult {
  readonly text: string;
  readonly languageCode: string | null;
  readonly words: readonly ElevenLabsScribeHttpWord[];
  readonly model: string;
  readonly requestId: string | null;
}

/**
 * Sanitize dynamic keyterms for ElevenLabs Scribe v2 HTTP: strips control characters, collapses
 * whitespace, enforces 2..50 chars and <= 5 words, deduplicates case-insensitively, and caps at 100.
 */
export function sanitizeElevenLabsKeyterms(
  terms: readonly string[] | undefined,
): string[] {
  if (!terms || terms.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const cleaned = raw
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    if (cleaned.length < 2 || cleaned.length > 50) continue;
    if (cleaned.split(' ').length > 5) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= ELEVENLABS_SCRIBE_MAX_KEYTERMS) break;
  }
  return out;
}

function buildScribeForm(
  wavBytes: Uint8Array,
  model: string,
  keyterms: readonly string[],
): FormData {
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(wavBytes)], { type: 'audio/wav' }),
    'audio.wav',
  );
  form.append('model_id', model);
  form.append('timestamps_granularity', 'word');
  form.append('tag_audio_events', 'false');
  for (const term of keyterms) form.append('keyterms', term);
  return form;
}

function mapScribeHttpWords(
  rawWords: z.output<typeof ElevenLabsScribeResponseSchema>['words'],
): ElevenLabsScribeHttpWord[] {
  if (!rawWords) return [];
  const out: ElevenLabsScribeHttpWord[] = [];
  for (const word of rawWords) {
    if (word.type !== undefined && word.type !== 'word') continue;
    const text = word.text.trim();
    if (text.length === 0) continue;
    if (word.start == null || !Number.isFinite(word.start)) continue;
    const startMs = Math.max(0, Math.round(word.start * 1000));
    const endMs =
      word.end != null && Number.isFinite(word.end)
        ? Math.max(startMs, Math.round(word.end * 1000))
        : startMs;
    out.push({ text, startMs, endMs });
  }
  return out;
}

/** Transcribe WAV audio via ElevenLabs Scribe HTTP API through `SpendGateway.fetchFor`. */
export async function transcribeWithElevenLabsScribe(
  input: ElevenLabsScribeHttpInput,
): Promise<ElevenLabsScribeHttpResult> {
  input.signal?.throwIfAborted();
  const provider = input.provider ?? 'elevenlabs';
  const apiRoot = (input.apiRoot ?? DEFAULT_ELEVENLABS_API_ROOT).replace(/\/+$/, '');
  const model = input.model?.trim() || DEFAULT_ELEVENLABS_SCRIBE_HTTP_MODEL;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sanitizedKeyterms = sanitizeElevenLabsKeyterms(input.keyterms);
  const fetchProvider = input.gateway.fetchFor(provider);

  const sendOnce = async (keyterms: readonly string[]) => {
    const response = await withSignalDeadline(
      timeoutMs,
      input.signal,
      () => new DOMException('The operation timed out.', 'TimeoutError'),
      (signal) =>
        fetchProvider(`${apiRoot}${SCRIBE_HTTP_PATH}`, {
          method: 'POST',
          body: buildScribeForm(input.wavBytes, model, keyterms),
          signal,
        }),
    );
    const requestId =
      (
        response.headers.get('request-id') ?? response.headers.get('x-request-id')
      )?.trim() || null;
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      return { ok: false as const, status: response.status, bodyText, requestId };
    }
    const json: unknown = await response.json();
    const parsed = ElevenLabsScribeResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new ElevenLabsProviderError('ELEVENLABS_SCRIBE_INVALID_RESPONSE', {
        status: 502,
        message: 'ElevenLabs Scribe returned an unexpected JSON response',
        details: { status: response.status, ...(requestId !== null && { requestId }) },
        cause: parsed.error,
      });
    }
    return { ok: true as const, data: parsed.data, requestId };
  };

  let outcome = await sendOnce(sanitizedKeyterms);
  if (
    !outcome.ok &&
    (outcome.status === 400 || outcome.status === 422) &&
    sanitizedKeyterms.length > 0
  ) {
    input.signal?.throwIfAborted();
    outcome = await sendOnce([]);
  }
  if (!outcome.ok) {
    const safeBody =
      outcome.bodyText.length > 0
        ? (input.scrubText?.(outcome.bodyText, 500) ?? outcome.bodyText.slice(0, 500))
        : '';
    throw new ElevenLabsProviderError('ELEVENLABS_SCRIBE_HTTP_ERROR', {
      status: outcome.status >= 400 && outcome.status < 600 ? outcome.status : 502,
      message: `ElevenLabs Scribe returned HTTP ${outcome.status}`,
      details: {
        status: outcome.status,
        ...(outcome.requestId !== null && { requestId: outcome.requestId }),
        ...(safeBody.length > 0 && { responseBody: safeBody }),
      },
    });
  }
  return {
    text: outcome.data.text.trim(),
    languageCode: outcome.data.language_code?.trim() || null,
    words: mapScribeHttpWords(outcome.data.words),
    model,
    requestId: outcome.requestId,
  };
}
