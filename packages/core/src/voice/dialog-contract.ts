/**
 * Domain-free contracts for a live voice conversation: turns, timing thresholds, audio sinks,
 * streaming synthesis sessions, and policy telemetry decisions.
 */

/** One line in a live conversation transcript (`far-end`, `agent`, `note`, or app-defined role). */
export interface VoiceDialogLine {
  readonly role: string;
  readonly text: string;
}

/** Subsystem emitting a live conversation policy decision. */
export type VoiceDialogDecisionSubsystem =
  | 'stt'
  | 'tts'
  | 'silence'
  | 'barge-in'
  | 'echo'
  | 'dialog';

/** Structured policy decision emitted for traces and telemetry. */
export interface VoiceDialogDecision {
  readonly subsystem: VoiceDialogDecisionSubsystem;
  readonly action: string;
  readonly summary: string;
  readonly detail?: Record<string, unknown> | undefined;
}

/** Default and configurable timing thresholds for a live voice conversation. */
export interface VoiceDialogTiming {
  /** Final far-end words over active speech that immediately interrupt; fewer hold/pause first. */
  readonly bargeInMinWords: number;
  /** Hold duration (ms) before resuming speech paused by a lone word or sound. */
  readonly bargeInHoldMs: number;
  /** Hold duration (ms) before resuming speech paused by multi-word interim text awaiting `final`. */
  readonly bargeInInterimHoldMs: number;
  /** Silence duration (ms) before firing the first (`reprompt`) timeout. */
  readonly silenceRepromptMs: number;
  /** Silence duration (ms) before firing the second (`farewell`) timeout. */
  readonly silenceHangupMs: number;
  /** Bounded grace extension (ms) on unconfirmed VAD activity or progressing interim words. */
  readonly silenceSpeechGraceMs: number;
  /** Hard wall-time cap (ms) on interim-driven extensions from the first interim on a silence slot. */
  readonly silenceActiveSpeechMaxMs: number;
  /** Tail window (ms) after the agent stops playing during which returning words may still be echo. */
  readonly echoTailMs: number;
  /** Window (ms) within which two voices are treated as having begun simultaneously. */
  readonly simultaneousStartMs: number;
  /** Maximum duration (ms) the floor-keeper ignores a simultaneous far-end start before giving way. */
  readonly floorKeepMs: number;
  /** Watchdog stall timeout (ms) past an active piece or end-of-text before failing an answer. */
  readonly speechStallMs: number;
  /** Pause length (ms) past which resuming rewinds to the start of the interrupted phrase. */
  readonly phraseRestartPauseMs: number;
  /** Initial audio prebuffer target (ms) for streaming voices before starting playout. */
  readonly playoutStartMs: number;
  /** Maximum startup wait (ms) for the initial streaming packet before flushing what arrived. */
  readonly playoutStartWaitMs: number;
}

/** Proven default timing thresholds for a live voice conversation. */
export const DEFAULT_VOICE_DIALOG_TIMING: VoiceDialogTiming = {
  bargeInMinWords: 2,
  bargeInHoldMs: 1_200,
  bargeInInterimHoldMs: 2_500,
  silenceRepromptMs: 8_000,
  silenceHangupMs: 8_000,
  silenceSpeechGraceMs: 3_000,
  silenceActiveSpeechMaxMs: 25_000,
  echoTailMs: 400,
  simultaneousStartMs: 700,
  floorKeepMs: 500,
  speechStallMs: 8_000,
  phraseRestartPauseMs: 300,
  playoutStartMs: 100,
  playoutStartWaitMs: 40,
};

/** Result returned when an audio sink finishes or stops playing a PCM16 piece. */
export interface VoiceAudioPlayResult {
  readonly started: boolean;
  readonly interrupted: boolean;
}

/** Output line where synthesized mono PCM16 audio plays. */
export interface VoiceAudioSink {
  /** Sample rate in Hz accepted by `playPcm16` and `extendVoice`. */
  readonly voiceSampleRate: number;
  /** Play a mono PCM16 piece on the line until completion or `signal` abort. */
  playPcm16(pcm16: Int16Array, signal: AbortSignal): Promise<VoiceAudioPlayResult>;
  /**
   * Append contiguous audio to the currently playing piece without a gap. Return `false` if the
   * piece has already ended or cannot be extended so the caller schedules a new piece.
   */
  extendVoice?(pcm16: Int16Array, signal: AbortSignal): boolean;
  /** Flush any queued audio immediately on pause or interruption. */
  clearVoiceQueue(): void;
}

/** Audio observation hooks for recording and echo detection. */
export interface VoiceDialogAudioEvents {
  /** Called with the exact PCM16 samples played out on the line before any cut. */
  readonly onAgentAudio?: ((pcm16: Int16Array, atMs: number) => void) | undefined;
  /** Called as audio goes on the air so an echo detector knows what was sent. */
  readonly onAgentAir?: ((pcm16: Int16Array, atMs: number) => void) | undefined;
  /** Called with the timestamp where an in-flight piece was cut short. */
  readonly onAgentAirCut?: ((atMs: number) => void) | undefined;
}

/** Optional per-session parameters when opening a streaming synthesis voice. */
export interface VoiceDialogVoiceOpenOptions {
  readonly language?: string | null | undefined;
}

/** Callbacks delivered by an open {@link VoiceDialogVoiceSession}. */
export interface VoiceDialogVoiceHandlers {
  readonly onAudio: (utterance: number, bytes: Uint8Array) => void;
  readonly onUtteranceEnd: (utterance: number) => void;
  readonly onError: (error: Error) => void;
}

/** One open streaming voice synthesis session: phrases in, mono PCM16 LE bytes out. */
export interface VoiceDialogVoiceSession {
  readonly closed: boolean;
  readonly language?: string | null | undefined;
  say(text: string, options: { readonly newTurn: boolean }): number;
  close(): Promise<void>;
}

/** Factory for streaming synthesis sessions. */
export interface VoiceDialogVoice {
  open(
    handlers: VoiceDialogVoiceHandlers,
    options?: VoiceDialogVoiceOpenOptions,
  ): Promise<VoiceDialogVoiceSession>;
}

/** Stage latency timestamps (epoch ms) recorded once per spoken answer. */
export interface VoiceDialogSpeechMarks {
  firstText: number | null;
  firstPhrase: number | null;
  firstAudio: number | null;
  firstToLine: number | null;
  firstPlayed: number | null;
}

/** Settlement record of one spoken answer: distinguishes what actually played from what was written. */
export interface VoiceDialogSpokenAnswer {
  /** Text of phrases actually played out to the listener (cut at word boundary if interrupted). */
  readonly spoken: string;
  /** Full text handed to the voice synthesizer. */
  readonly said: string;
  readonly interrupted: boolean;
  readonly error: Error | null;
  /** True when the failure originated from the voice synthesizer rather than stall or audio sink. */
  readonly voiceFailed: boolean;
}

/** Handle to one active spoken answer supporting hold, pause/resume, and cancellation. */
export interface VoiceDialogAnswerSpeech {
  push(text: string): void;
  end(): void;
  release(): void;
  pause(): void;
  resume(): void;
  cancel(): void;
  readonly paused: boolean;
  readonly audible: boolean;
  readonly said: string;
  readonly marks: VoiceDialogSpeechMarks;
  readonly done: Promise<VoiceDialogSpokenAnswer>;
}

/** Streaming speech coordinator across answers in a live voice conversation. */
export interface VoiceDialogSpeech {
  warm(): Promise<void>;
  onAirAt(atMs: number, tailMs: number): boolean;
  begin(options: { readonly hold: boolean }): VoiceDialogAnswerSpeech;
  close(): Promise<void>;
}

/** Active reply state inspected by turn-over and cuttability rules. */
export interface VoiceDialogActiveReply<TSpeech = VoiceDialogAnswerSpeech> {
  readonly kind: string;
  readonly speech: TSpeech;
  readonly abort: AbortController;
  superseded: boolean;
  readonly early: VoiceDialogLine[];
}
