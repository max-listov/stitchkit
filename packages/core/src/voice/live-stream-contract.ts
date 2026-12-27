/**
 * Provider-agnostic live speech-to-text (STT) and text-to-speech (TTS) stream event and handle
 * contracts shared across all live voice providers (`stitchkit/voice/deepgram`,
 * `stitchkit/voice/elevenlabs`, and application adapters).
 */

/** One word with stream-relative timestamps returned by a live STT provider. */
export interface LiveSpeechWord {
  readonly text: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly type?: string | undefined;
  readonly logprob?: number | undefined;
}

/** Unified transcript event emitted by any live STT stream provider. */
export interface LiveSpeechTranscriptEvent {
  readonly kind: 'transcript';
  readonly provider: string;
  readonly text: string;
  readonly isFinal: boolean;
  readonly speechFinal: boolean;
  readonly fromFinalize: boolean;
  readonly startSec: number | null;
  readonly durationSec: number | null;
  readonly words: readonly LiveSpeechWord[];
  readonly confidence: number | null;
  readonly language: string | null;
}

/** Unified end-of-utterance boundary event emitted by a live STT provider. */
export interface LiveSpeechUtteranceEndEvent {
  readonly kind: 'utterance-end';
  readonly provider: string;
}

/** Non-fatal provider notice emitted during a live STT stream (e.g. throttling or silence). */
export interface LiveSpeechNoticeEvent {
  readonly kind: 'notice';
  readonly provider: string;
  readonly code: string;
  readonly detail: string;
}

/** Error event emitted by a live STT stream, naming the reason and preserving words heard before failure. */
export interface LiveSpeechErrorEvent {
  readonly kind: 'error';
  readonly provider: string;
  readonly error: Error;
  readonly reason: string;
  readonly preservedText: string;
}

/** Close event emitted once a live STT stream settles, carrying billed duration, reason, and preserved text. */
export interface LiveSpeechCloseEvent {
  readonly kind: 'close';
  readonly provider: string;
  readonly durationSec: number;
  readonly providerRequestId: string | null;
  readonly reason: string | null;
  readonly preservedText: string;
}

/** Discriminated union of all unified live STT stream events. */
export type LiveSpeechSttEvent =
  | LiveSpeechTranscriptEvent
  | LiveSpeechUtteranceEndEvent
  | LiveSpeechNoticeEvent
  | LiveSpeechErrorEvent
  | LiveSpeechCloseEvent;

/** Provider-agnostic live STT stream handle with disconnect text preservation. */
export interface LiveSpeechSttStream {
  readonly attemptId: string;
  readonly closed: boolean;
  /** Words confirmed before close or disconnect (plus any unfinalized partial on abrupt disconnect). */
  readonly preservedText: string;
  sendPcm16(pcm16: Uint8Array): void;
  finalize(): void;
  close(): Promise<void>;
}

/** Audio chunk emitted by a live streaming TTS provider. */
export interface LiveSpeechTtsAudioEvent {
  readonly kind: 'audio';
  readonly provider: string;
  readonly utterance: number;
  readonly bytes: Uint8Array;
}

/** Utterance completion event emitted by a live streaming TTS provider. */
export interface LiveSpeechTtsUtteranceEndEvent {
  readonly kind: 'utterance-end';
  readonly provider: string;
  readonly utterance: number;
}

/** Error event emitted by a live streaming TTS provider. */
export interface LiveSpeechTtsErrorEvent {
  readonly kind: 'error';
  readonly provider: string;
  readonly error: Error;
  readonly reason: string;
}

/** Close event emitted once a live streaming TTS stream settles. */
export interface LiveSpeechTtsCloseEvent {
  readonly kind: 'close';
  readonly provider: string;
  readonly characters: number;
  readonly reason: string | null;
}

/** Discriminated union of all unified live TTS stream events. */
export type LiveSpeechTtsEvent =
  | LiveSpeechTtsAudioEvent
  | LiveSpeechTtsUtteranceEndEvent
  | LiveSpeechTtsErrorEvent
  | LiveSpeechTtsCloseEvent;

/** Provider-agnostic live streaming TTS handle. */
export interface LiveSpeechTtsStream {
  readonly attemptId: string;
  readonly closed: boolean;
  say(text: string, options?: { readonly newTurn?: boolean | undefined }): number;
  close(): Promise<void>;
}

/** Minimal WebSocket surface required by accounted live voice stream clients. */
export interface LiveStreamWebSocket {
  readonly readyState: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: 'error', listener: (event: Event) => void): void;
  addEventListener(type: 'close', listener: (event: CloseEvent) => void): void;
}
