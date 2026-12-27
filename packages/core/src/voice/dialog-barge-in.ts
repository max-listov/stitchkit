import {
  buildBackchannelChecker,
  emitBargeInDecision,
  type HeldSpeech,
  handleSoundOverSpeech,
  resolveHeldTurnEnded,
  stripEchoFromWords,
  type VoiceDialogTurnEndAction,
  type VoiceDialogWordsInput,
} from './dialog-barge-in-rules';
import type {
  VoiceDialogAnswerSpeech,
  VoiceDialogDecision,
  VoiceDialogLine,
} from './dialog-contract';
import { createVoiceDialogFloor } from './dialog-floor';
import { dialogWordsOf, type EchoMatchOptions } from './dialog-text';

/**
 * Barge-in, acoustic pause/resume, echo stripping, and backchannel arbitration over active
 * agent speech in a live voice conversation. Word lists and thresholds are parameterized.
 */

/** Timing subset consumed by {@link createVoiceDialogBargeIn}. */
export interface VoiceDialogBargeInTiming {
  readonly bargeInMinWords: number;
  readonly bargeInHoldMs: number;
  readonly bargeInInterimHoldMs: number;
  readonly echoTailMs: number;
  readonly simultaneousStartMs: number;
  readonly floorKeepMs: number;
}

/** Barge-in, echo-stripping, and floor-arbitration controller for a live voice conversation. */
export interface VoiceDialogBargeIn<
  TSpeech extends Pick<
    VoiceDialogAnswerSpeech,
    'pause' | 'resume'
  > = VoiceDialogAnswerSpeech,
> {
  /** Strip returning echo of the active or preceding answer from recognized far-end words. */
  farWords(input: VoiceDialogWordsInput, activeSaid: string): string;
  /** Record finished answer text for tail-echo matching and return any backchannel lines collected. */
  spoke(said: string): VoiceDialogLine[];
  /** Handle acoustic double-talk over `speech`, respecting simultaneous-start floor and disproved-sound suppression. */
  sound(
    speech: TSpeech,
    heard: {
      readonly atMs: number;
      readonly foundAtMs: number;
      readonly going: boolean;
      readonly evidence?: Record<string, unknown> | undefined;
    },
  ): void;
  /** Record words heard over an answer with no far-end acoustic voice under them (kept as echo). */
  voiceless(text: string, final: boolean): void;
  /** Handle far-end words over a cuttable answer: pause, permanently interrupt, or keep floor. */
  over(speech: TSpeech, text: string, final: boolean): 'paused' | 'interrupt' | 'kept';
  /** Resolve a far-end turn ending over an active answer: resume on phantom/backchannel, interrupt on substantive speech, or `none`. */
  turnEnded(active: TSpeech | null, heard: VoiceDialogLine[]): VoiceDialogTurnEndAction;
  /** Clear all held timers, floor state, and disproved-sound markers when an answer stops. */
  release(): void;
}

/** Options for {@link createVoiceDialogBargeIn}. */
export interface CreateVoiceDialogBargeInOptions {
  readonly timing: VoiceDialogBargeInTiming;
  /** True when this side keeps the floor on simultaneous starts (e.g. outbound initiator). */
  readonly keepsFloor: boolean;
  /** Whether the agent's voice was on the line at `atMs` or within `tailMs` before it. */
  readonly onAirAt: (atMs: number, tailMs: number) => boolean;
  readonly monoNow?: (() => number) | undefined;
  readonly onDecision?: ((decision: VoiceDialogDecision) => void) | undefined;
  /** Transcript role representing the remote speaker (default `'far-end'`). */
  readonly farEndRole?: string | undefined;
  /** Override default backchannel word set. */
  readonly backchannelWords?: ReadonlySet<string> | undefined;
  /** Additional lowercase backchannel words merged with the active set. */
  readonly extraBackchannelWords?: Iterable<string> | undefined;
  /** Override default collapsed hesitation hum set. */
  readonly backchannelHums?: ReadonlySet<string> | undefined;
  /** Additional lowercase hesitation hums merged with the active set. */
  readonly extraBackchannelHums?: Iterable<string> | undefined;
  /** Single letters that count as backchannel when drawn out (e.g. `'a'` for `'a-a-a'`). */
  readonly drawnSingleLetterBackchannels?: Iterable<string> | undefined;
  /** Options forwarded to lexical echo matching ({@link afterEcho}). */
  readonly echoOptions?: EchoMatchOptions | undefined;
}

/** Create a barge-in and echo-arbitration controller for a live voice conversation. */
export function createVoiceDialogBargeIn<
  TSpeech extends Pick<
    VoiceDialogAnswerSpeech,
    'pause' | 'resume'
  > = VoiceDialogAnswerSpeech,
>(options: CreateVoiceDialogBargeInOptions): VoiceDialogBargeIn<TSpeech> {
  const { bargeInMinWords, bargeInHoldMs, bargeInInterimHoldMs, echoTailMs } =
    options.timing;
  const monoNow = options.monoNow ?? (() => performance.now());
  const farEndRole = options.farEndRole ?? 'far-end';
  const isBackchannel = buildBackchannelChecker(options);
  const floor = createVoiceDialogFloor<TSpeech>({
    keeps: options.keepsFloor,
    simultaneousStartMs: options.timing.simultaneousStartMs,
    floorKeepMs: options.timing.floorKeepMs,
    onAirAt: options.onAirAt,
  });
  let lastSaid = '';
  let backchannel: VoiceDialogLine[] = [];
  let held: HeldSpeech<TSpeech> | null = null;
  let soundDisproved: TSpeech | null = null;
  let soundIgnoredTold = false;

  const emit = (
    action: string,
    summary: string,
    detail?: Record<string, unknown>,
  ): void => emitBargeInDecision(options.onDecision, action, summary, detail);
  const releaseHeld = (): void => {
    if (held?.timer) clearTimeout(held.timer);
    held = null;
  };
  const release = (): void => {
    releaseHeld();
    soundDisproved = null;
    soundIgnoredTold = false;
    floor.release();
  };
  const goOn = (fromTimer: boolean): void => {
    if (!held?.timer) return;
    clearTimeout(held.timer);
    held.timer = null;
    if (held.soundOnly) {
      soundDisproved = held.speech;
      soundIgnoredTold = false;
    }
    held.speech.resume();
    if (!fromTimer) return;
    const heldMs = Math.round(monoNow() - held.pausedAtMs);
    emit(
      'resume',
      held.soundOnly
        ? `Resumed paused speech after ${heldMs} ms: no word followed the sound`
        : `Resumed paused speech after ${heldMs} ms hold timeout`,
      {
        reason: 'hold-timeout',
        heldMs,
        finalWords: held.finalWords,
        ...(held.soundOnly ? { soundOnly: true } : {}),
      },
    );
  };
  const armHold = (
    speech: TSpeech,
    holdMs: number,
    finalWords: number,
    pausedAtMs: number,
    soundOnly: boolean,
  ): void => {
    held = {
      speech,
      finalWords,
      pausedAtMs,
      timer: setTimeout(() => goOn(true), holdMs),
      holdUntilMs: monoNow() + holdMs,
      soundOnly,
    };
  };

  return {
    farWords: (input, activeSaid) =>
      stripEchoFromWords(input, activeSaid, lastSaid, echoTailMs, options),
    sound: (speech, heard) =>
      handleSoundOverSpeech(speech, heard, {
        held,
        floor,
        soundDisproved,
        soundIgnoredTold,
        markSoundIgnoredTold: () => {
          soundIgnoredTold = true;
        },
        bargeInHoldMs,
        monoNow,
        goOn,
        releaseHeld,
        armHold,
        onDecision: options.onDecision,
      }),
    voiceless(text, final) {
      options.onDecision?.({
        subsystem: 'echo',
        action: 'no-voice',
        summary: `Kept the answer on words with no far voice under them: "${text.slice(0, 60)}"`,
        detail: { final, words: dialogWordsOf(text).length },
      });
    },
    spoke(said) {
      release();
      lastSaid = said;
      const over = backchannel;
      backchannel = [];
      return over;
    },
    over(speech, text, final) {
      if (held && held.speech !== speech) releaseHeld();
      if (!held && floor.keeps(speech)) return 'kept';
      const totalWords = dialogWordsOf(text).length + (held?.finalWords ?? 0);
      if (final && totalWords >= bargeInMinWords) {
        const heldMs = held ? Math.round(monoNow() - held.pausedAtMs) : 0;
        release();
        emit('over-interrupt', `Interrupted speech on ${totalWords} final words`, {
          event: 'over-interrupt',
          action: 'interrupt',
          reason: 'multi-word-final',
          words: totalWords,
          heldMs,
        });
        return 'interrupt';
      }
      if (
        held?.speech === speech &&
        held.timer === null &&
        totalWords < bargeInMinWords
      ) {
        if (final) held.finalWords = totalWords;
        return 'paused';
      }
      const alreadyPaused = held !== null && held.timer !== null;
      const pausedAtMs = held?.pausedAtMs ?? monoNow();
      if (held?.timer) clearTimeout(held.timer);
      else speech.pause();
      const holdMs =
        !final && totalWords >= bargeInMinWords ? bargeInInterimHoldMs : bargeInHoldMs;
      armHold(
        speech,
        holdMs,
        final ? totalWords : (held?.finalWords ?? 0),
        pausedAtMs,
        false,
      );
      if (!alreadyPaused) {
        emit(
          'pause',
          `Paused speech on ${final ? 'final' : 'interim'} (${totalWords} words, hold ${holdMs} ms)`,
          { final, words: totalWords, holdMs },
        );
      }
      return 'paused';
    },
    turnEnded(active, heard) {
      if (!held && floor.keeps(active)) {
        const words = heard.filter((line) => line.role === farEndRole);
        heard.splice(
          0,
          heard.length,
          ...heard.filter((line) => line.role !== farEndRole),
        );
        backchannel.push(...words);
        emit(
          'turn-ended',
          `Kept the floor over the start that gave way (${words.length} lines)`,
          { reason: 'floor-kept', lines: words.length },
        );
        return 'resumed';
      }
      if (!held) return 'none';
      return resolveHeldTurnEnded(held, active, heard, {
        farEndRole,
        backchannel,
        monoNow,
        isBackchannel,
        goOn,
        clearHeld: () => {
          held = null;
        },
        onDecision: options.onDecision,
      });
    },
    release,
  };
}
