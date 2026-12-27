import { spokenTextOf } from './dialog-answer-audio';
import {
  DEFAULT_VOICE_DIALOG_TIMING,
  type VoiceAudioSink,
  type VoiceDialogAnswerSpeech,
  type VoiceDialogAudioEvents,
  type VoiceDialogSpeech,
  type VoiceDialogSpeechMarks,
  type VoiceDialogSpokenAnswer,
  type VoiceDialogVoice,
} from './dialog-contract';
import { createVoiceDialogPlayout } from './dialog-playout';
import {
  stripDialogRemarks,
  takeDialogPhrases,
  type VoiceDialogPhraseOptions,
} from './dialog-text';
import {
  createVoiceDialogLinks,
  type VoiceDialogAnswerInternals,
  type VoiceDialogLink,
  type VoiceDialogLinks,
} from './dialog-voice-links';
import { speakableText } from './speakable';

/**
 * Streaming speech pipeline for a live voice conversation: model text → remark stripping →
 * phrase cutting → synthesis session pool → tape-backed playout with hold, pause/resume,
 * stall watchdog, air-time tracking, and exact spoken-text reporting.
 */

const DEFAULT_AIRTIME_KEPT = 64;

interface OnAir {
  readonly fromMs: number;
  toMs: number | null;
}

interface PhraseState {
  readonly text: string;
  samples: number;
  ended: boolean;
  readonly on: VoiceDialogLink;
  readonly utterance: number;
}

/** Options for {@link createVoiceDialogSpeech}. */
export interface CreateVoiceDialogSpeechOptions extends VoiceDialogAudioEvents {
  readonly voice: VoiceDialogVoice;
  readonly line: VoiceAudioSink;
  readonly now: () => number;
  /** Optional initial language code before the first session reports one. */
  readonly initialLanguage?: string | null | undefined;
  /** Optional per-phrase language selector returning the desired language or `undefined` to keep current. */
  readonly selectLanguage?:
    | ((text: string, currentLanguage: string | null) => string | null | undefined)
    | undefined;
  /** Optional language normalizer forwarded to session management. */
  readonly normalizeLanguage?: ((language: string) => string | null) | undefined;
  /** Optional text sanitizer run before synthesis (defaults to {@link speakableText}). */
  readonly prepareText?: ((raw: string) => string) | undefined;
  /** Optional phrase-cutting threshold overrides. */
  readonly phraseOptions?: Partial<VoiceDialogPhraseOptions> | undefined;
  /** Stall watchdog timeout in milliseconds (default `8_000`). */
  readonly stallMs?: number | undefined;
  /** Playout startup prebuffer target in milliseconds (default `100`). */
  readonly playoutStartMs?: number | undefined;
  /** Playout startup flush wait in milliseconds (default `40`). */
  readonly playoutStartWaitMs?: number | undefined;
  /** Pause length in milliseconds past which resume restarts the cut phrase (default `300`). */
  readonly phraseRestartPauseMs?: number | undefined;
  /** Number of recent air-time intervals retained for `onAirAt` checks (default `64`). */
  readonly airtimeKept?: number | undefined;
  readonly onLanguageSwitch?:
    | ((change: { readonly from: string | null; readonly to: string | null }) => void)
    | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

function createPhraseDispatcher(input: {
  readonly options: CreateVoiceDialogSpeechOptions;
  readonly links: VoiceDialogLinks;
  readonly order: PhraseState[];
  readonly marks: VoiceDialogSpeechMarks;
  readonly isStopped: () => boolean;
  readonly recordVoiceError: (error: Error) => void;
  readonly onPendingDelta: (delta: number) => void;
  readonly onProgress: () => void;
  readonly onAudio: (phrase: PhraseState, pcm: Int16Array) => void;
  readonly onPhraseEnd: (phrase: PhraseState) => void;
}): (raw: string) => void {
  const prepareText = input.options.prepareText ?? speakableText;
  let firstPhrase = true;
  let sayChain: Promise<void> = Promise.resolve();
  return (raw: string): void => {
    const text = prepareText(raw);
    if (!text) return;
    const newTurn = firstPhrase;
    firstPhrase = false;
    input.onPendingDelta(1);
    sayChain = sayChain
      .then(async () => {
        if (input.isStopped()) return;
        const language = input.options.selectLanguage?.(
          text,
          input.links.currentLanguage(),
        );
        const opened = await input.links.open({ language, newTurn });
        if (input.isStopped()) return;
        const utterance = opened.session.say(text, { newTurn });
        input.marks.firstPhrase ??= input.options.now();
        const phrase: PhraseState = {
          text,
          samples: 0,
          ended: false,
          on: opened.link,
          utterance,
        };
        input.order.push(phrase);
        const internals: VoiceDialogAnswerInternals = {
          audio(_utterance, pcm) {
            input.onAudio(phrase, pcm);
          },
          utteranceEnd() {
            input.onPhraseEnd(phrase);
          },
          fail(error) {
            input.recordVoiceError(error);
          },
        };
        opened.link.owners.set(utterance, internals);
      })
      .catch((error: unknown) => {
        input.recordVoiceError(
          error instanceof Error
            ? error
            : new Error('The dialogue voice refused a phrase', { cause: error }),
        );
      })
      .finally(() => {
        input.onPendingDelta(-1);
        input.onProgress();
      });
  };
}

function createStallWatchdog(input: {
  readonly stallMs: number;
  readonly isActive: () => boolean;
  readonly isPlaying: () => boolean;
  readonly isEnded: () => boolean;
  readonly onStall: (error: Error) => void;
}) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    clear,
    arm(pieceMs: number | null = null): void {
      if (!input.isActive()) return;
      if (pieceMs === null && input.isPlaying()) return;
      clear();
      if (!input.isEnded() && !input.isPlaying()) return;
      timer = setTimeout(
        () => {
          timer = null;
          input.onStall(
            new Error(
              input.isPlaying()
                ? `The line did not report the voice played within ${input.stallMs} ms past its length`
                : `The voice sent nothing for ${input.stallMs} ms`,
            ),
          );
        },
        input.stallMs + (pieceMs ?? 0),
      );
    },
  };
}

function beginVoiceAnswer(
  options: CreateVoiceDialogSpeechOptions,
  links: VoiceDialogLinks,
  onAir: (fromMs: number) => OnAir,
  hold: boolean,
): VoiceDialogAnswerSpeech {
  const stallMs = options.stallMs ?? DEFAULT_VOICE_DIALOG_TIMING.speechStallMs;
  const prepareText = options.prepareText ?? speakableText;
  let released = !hold;
  let ended = false;
  let cancelled = false;
  let failure: Error | null = null;
  let voiceFailed = false;
  let buffer = '';
  let said = '';
  const order: PhraseState[] = [];
  let saysPending = 0;
  const marks: VoiceDialogSpeechMarks = {
    firstText: null,
    firstPhrase: null,
    firstAudio: null,
    firstToLine: null,
    firstPlayed: null,
  };
  const { promise: done, resolve: resolveDone } =
    Promise.withResolvers<VoiceDialogSpokenAnswer>();
  let settled = false;

  const settle = (): void => {
    if (settled) return;
    settled = true;
    playout.stopWaiting();
    watchdog.clear();
    for (const phrase of order) phrase.on.owners.delete(phrase.utterance);
    resolveDone({
      spoken: spokenTextOf(order, playout.played),
      said: said.trim(),
      interrupted: cancelled,
      error: failure,
      voiceFailed: voiceFailed && failure !== null,
    });
  };

  const allVoiced = () =>
    ended && saysPending === 0 && order.every((phrase) => phrase.ended);

  const checkDone = (): void => {
    if (settled) return;
    if (cancelled || failure) {
      if (voiceFailed && !cancelled && released) playout.finishVoiced();
      if (!playout.playing) settle();
      return;
    }
    if (allVoiced()) {
      playout.pump();
      if (!playout.pending && !playout.playing) settle();
    }
  };

  const watchdog = createStallWatchdog({
    stallMs,
    isActive: () => !settled && !cancelled && released && !playout.paused,
    isPlaying: () => playout.playing,
    isEnded: () => ended,
    onStall(error) {
      if (settled) return;
      failure ??= error;
      playout.stop(failure);
      settle();
    },
  });
  const guard = (pieceMs: number | null = null): void => watchdog.arm(pieceMs);

  const playout = createVoiceDialogPlayout({
    line: options.line,
    now: options.now,
    events: options,
    order,
    marks,
    canPlay: () => !settled && released && !cancelled && !failure,
    allVoiced,
    onAir,
    guard,
    checkDone,
    onFailure(error) {
      failure ??= error;
      settle();
    },
    onLineCut() {
      if (cancelled || settled) return;
      cancelled = true;
      for (const phrase of order) if (!phrase.ended) links.discard(phrase.on);
    },
    startMs: options.playoutStartMs,
    startWaitMs: options.playoutStartWaitMs,
    phraseRestartPauseMs: options.phraseRestartPauseMs,
  });

  const dispatchPhrase = createPhraseDispatcher({
    options,
    links,
    order,
    marks,
    isStopped: () => cancelled || failure !== null,
    recordVoiceError(error) {
      voiceFailed ||= failure === null;
      failure ??= error;
      checkDone();
    },
    onPendingDelta(delta) {
      saysPending += delta;
    },
    onProgress() {
      guard();
      checkDone();
    },
    onAudio(phrase, pcm) {
      if (cancelled || failure || pcm.length === 0) return;
      phrase.samples += pcm.length;
      marks.firstAudio ??= options.now();
      guard();
      playout.push(pcm);
    },
    onPhraseEnd(phrase) {
      phrase.ended = true;
      guard();
      checkDone();
    },
  });

  const sayPhrase = (raw: string): void => {
    const text = prepareText(raw);
    if (!text) return;
    said = `${said} ${text}`;
    dispatchPhrase(raw);
  };

  return {
    push(text) {
      if (ended || cancelled || text.length === 0) return;
      marks.firstText ??= options.now();
      const clean = stripDialogRemarks(buffer + text, false);
      const cut = takeDialogPhrases(
        clean.speak,
        said.length === 0,
        options.phraseOptions,
      );
      buffer = cut.rest + clean.held;
      for (const phrase of cut.phrases) sayPhrase(phrase);
    },
    end() {
      if (ended) return;
      ended = true;
      const rest = stripDialogRemarks(buffer, true).speak.trim();
      buffer = '';
      if (rest && !cancelled) sayPhrase(rest);
      guard();
      checkDone();
    },
    release() {
      released = true;
      guard();
      playout.pump();
    },
    pause() {
      if (playout.paused || cancelled || settled) return;
      watchdog.clear();
      playout.pause();
    },
    resume() {
      if (!playout.paused || cancelled || settled) return;
      playout.resume();
      guard();
      checkDone();
    },
    cancel() {
      if (cancelled || settled) return;
      cancelled = true;
      playout.stop(new Error('The listener interrupted the answer'));
      for (const phrase of order) if (!phrase.ended) links.discard(phrase.on);
      checkDone();
    },
    get audible() {
      return marks.firstToLine !== null;
    },
    get paused() {
      return playout.paused;
    },
    get said() {
      return said.trim();
    },
    marks,
    done,
  };
}

/** Create a streaming speech coordinator with pause/resume, hold, and exact spoken-text tracking. */
export function createVoiceDialogSpeech(
  options: CreateVoiceDialogSpeechOptions,
): VoiceDialogSpeech {
  const airtimeKept = options.airtimeKept ?? DEFAULT_AIRTIME_KEPT;
  const links = createVoiceDialogLinks({
    voice: options.voice,
    initialLanguage: options.initialLanguage,
    normalizeLanguage: options.normalizeLanguage,
    onLanguageSwitch: options.onLanguageSwitch,
    onError: options.onError,
  });
  const airtime: OnAir[] = [];
  const onAir = (fromMs: number): OnAir => {
    const air: OnAir = { fromMs, toMs: null };
    airtime.push(air);
    if (airtime.length > airtimeKept) airtime.shift();
    return air;
  };

  return {
    async warm() {
      await links.open();
    },
    onAirAt(atMs, tailMs) {
      return airtime.some(
        (air) => atMs >= air.fromMs && atMs <= (air.toMs ?? options.now()) + tailMs,
      );
    },
    begin({ hold }) {
      return beginVoiceAnswer(options, links, onAir, hold);
    },
    close: () => links.close(),
  };
}
