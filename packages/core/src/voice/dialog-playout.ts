import {
  createVoiceDialogAnswerAudio,
  phraseStartOf,
  type VoiceAnswerPiece,
} from './dialog-answer-audio';
import {
  DEFAULT_VOICE_DIALOG_TIMING,
  type VoiceAudioSink,
  type VoiceDialogAudioEvents,
  type VoiceDialogSpeechMarks,
} from './dialog-contract';

/**
 * Tape-driven audio playout engine for one spoken answer: prebuffers a bounded startup packet,
 * extends in-flight pieces without gaps when supported, rewinds accurately on pause/resume
 * (restarting the cut phrase after `phraseRestartPauseMs`), and tracks exact played samples.
 */

/** Options for {@link createVoiceDialogPlayout}. */
export interface CreateVoiceDialogPlayoutOptions {
  readonly line: VoiceAudioSink;
  readonly now: () => number;
  readonly events: VoiceDialogAudioEvents;
  readonly order: readonly { readonly samples: number; readonly ended: boolean }[];
  readonly marks: VoiceDialogSpeechMarks;
  readonly canPlay: () => boolean;
  readonly allVoiced: () => boolean;
  readonly onAir: (at: number) => { toMs: number | null };
  readonly guard: (lengthMs?: number) => void;
  readonly checkDone: () => void;
  readonly onFailure: (error: Error) => void;
  readonly onLineCut: () => void;
  /** Initial audio prebuffer target in milliseconds (default `100`). */
  readonly startMs?: number | undefined;
  /** Maximum startup wait in milliseconds before flushing partial audio (default `40`). */
  readonly startWaitMs?: number | undefined;
  /** Pause duration in milliseconds past which resume rewinds to the start of the phrase (default `300`). */
  readonly phraseRestartPauseMs?: number | undefined;
}

/** Playout controller for a single spoken answer. */
export interface VoiceDialogPlayout {
  pump(flush?: boolean): void;
  finishVoiced(): void;
  push(pcm: Int16Array): void;
  readonly playing: boolean;
  readonly pending: boolean;
  readonly played: number;
  readonly paused: boolean;
  pause(): void;
  resume(): void;
  stop(reason: Error): void;
  stopWaiting(): void;
}

/** Create a tape-backed playout engine for one spoken answer. */
export function createVoiceDialogPlayout(
  options: CreateVoiceDialogPlayoutOptions,
): VoiceDialogPlayout {
  const { line, now, events, marks } = options;
  const startMs = options.startMs ?? DEFAULT_VOICE_DIALOG_TIMING.playoutStartMs;
  const startWaitMs =
    options.startWaitMs ?? DEFAULT_VOICE_DIALOG_TIMING.playoutStartWaitMs;
  const phraseRestartPauseMs =
    options.phraseRestartPauseMs ?? DEFAULT_VOICE_DIALOG_TIMING.phraseRestartPauseMs;
  const samplesPerMs = line.voiceSampleRate / 1_000;
  const tape = createVoiceDialogAnswerAudio();
  let flight: VoiceAnswerPiece | null = null;
  let played = 0;
  let pausedAt: number | null = null;
  let startup: ReturnType<typeof setTimeout> | null = null;

  function stopWaiting(): void {
    if (startup !== null) clearTimeout(startup);
    startup = null;
  }

  function heard(sent: VoiceAnswerPiece): number {
    return Math.min(
      sent.length,
      Math.max(0, Math.round((now() - sent.at) * samplesPerMs)),
    );
  }

  function extend(sent: VoiceAnswerPiece): void {
    if (sent.heard !== null || !line.extendVoice) return;
    const more = tape.slice(tape.handed, tape.total);
    if (!line.extendVoice(more, sent.abort.signal)) return;
    const at = sent.at + sent.length / samplesPerMs;
    tape.handed = tape.total;
    sent.length += more.length;
    options.guard(Math.max(0, at - now()) + more.length / samplesPerMs);
    events.onAgentAir?.(more, at);
  }

  function start(to: number): void {
    const from = tape.handed;
    const piece = tape.slice(from, to);
    tape.handed = to;
    const at = now();
    const sent: VoiceAnswerPiece = {
      from,
      at,
      length: piece.length,
      abort: new AbortController(),
      heard: null,
    };
    flight = sent;
    options.guard(piece.length / samplesPerMs);
    marks.firstToLine ??= at;
    const air = options.onAir(at);
    events.onAgentAir?.(piece, at);
    line.playPcm16(piece, sent.abort.signal).then(
      (result) => {
        flight = null;
        const whole = result.started && !result.interrupted;
        const samples = result.started
          ? (sent.heard ?? (whole ? sent.length : heard(sent)))
          : 0;
        if (sent.heard === null && result.started) played = from + samples;
        if (sent.heard === null && whole) marks.firstPlayed ??= now();
        air.toMs = at + samples / samplesPerMs;
        if (samples > 0) events.onAgentAudio?.(tape.slice(from, from + samples), at);
        if (samples < sent.length) events.onAgentAirCut?.(air.toMs);
        if (!whole && !sent.abort.signal.aborted) {
          tape.handed = tape.total;
          options.onLineCut();
        } else {
          pump();
        }
        options.guard();
        options.checkDone();
      },
      (error: unknown) => {
        flight = null;
        air.toMs = at;
        events.onAgentAirCut?.(at);
        options.onFailure(
          error instanceof Error
            ? error
            : new Error('The audio sink refused the voice', { cause: error }),
        );
      },
    );
  }

  function pump(flush = false): void {
    if (!options.canPlay() || pausedAt !== null || tape.handed >= tape.total) return;
    if (flight) {
      extend(flight);
      return;
    }
    const from = tape.handed;
    if (
      !flush &&
      line.extendVoice &&
      !options.allVoiced() &&
      tape.total - from < startMs * samplesPerMs
    ) {
      startup ??= setTimeout(() => pump(true), startWaitMs);
      return;
    }
    stopWaiting();
    start(tape.total);
  }

  return {
    pump,
    finishVoiced() {
      stopWaiting();
      if (flight || pausedAt !== null) return;
      let end = 0;
      for (const phrase of options.order) {
        if (!phrase.ended) break;
        end += phrase.samples;
      }
      if (end > tape.handed) start(end);
    },
    push(pcm: Int16Array) {
      tape.push(pcm);
      pump();
    },
    get playing() {
      return flight !== null;
    },
    get pending() {
      return tape.handed < tape.total;
    },
    get played() {
      return played;
    },
    get paused() {
      return pausedAt !== null;
    },
    pause() {
      stopWaiting();
      pausedAt = now();
      if (!flight) return;
      flight.heard = heard(flight);
      played = flight.from + flight.heard;
      tape.handed = played;
      flight.abort.abort(new Error('The listener may be interrupting'));
      line.clearVoiceQueue();
    },
    resume() {
      if (pausedAt === null) return;
      if (now() - pausedAt > phraseRestartPauseMs) {
        played = phraseStartOf(options.order, played);
        tape.handed = played;
      }
      pausedAt = null;
      pump();
    },
    stop(reason: Error) {
      stopWaiting();
      tape.handed = tape.total;
      if (flight && flight.heard === null) {
        flight.heard = heard(flight);
        played = flight.from + flight.heard;
        flight.abort.abort(reason);
      }
      line.clearVoiceQueue();
    },
    stopWaiting,
  };
}
