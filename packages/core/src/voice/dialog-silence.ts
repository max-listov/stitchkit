import type { VoiceDialogDecision } from './dialog-contract';
import { dialogWordsOf } from './dialog-text';

/**
 * Two-strike silence timer for a live voice conversation (`reprompt` then `farewell`), with
 * bounded VAD grace extension and capped progressing-interim extension on a monotonic clock.
 */

/** Timeout stage fired by {@link VoiceDialogSilence}. */
export type VoiceDialogSilenceTimeout = 'reprompt' | 'farewell';

const DEFAULT_MAX_SEEN_INTERIMS = 128;

/** Timing subset consumed by {@link createVoiceDialogSilence}. */
export interface VoiceDialogSilenceTiming {
  readonly silenceRepromptMs: number;
  readonly silenceHangupMs: number;
  readonly silenceSpeechGraceMs: number;
  readonly silenceActiveSpeechMaxMs: number;
}

interface ArmedSilence {
  timer: ReturnType<typeof setTimeout> | null;
  readonly armedAtMs: number;
  readonly waitMs: number;
  dueAtMs: number;
  extendedByVad: boolean;
  interimExtensions: number;
  lastInterimKey: string | null;
  lastInterimWords: number;
  activeSpeechStartedAtMs: number | null;
  readonly seenInterims: Set<string>;
  ceilingLogged: boolean;
}

/** Silence watchdog for a live voice conversation. */
export interface VoiceDialogSilence {
  readonly armed: boolean;
  /** Arm the timer for the current strike (`reprompt` on strike 0, `farewell` on strike >= 1). */
  arm(): void;
  /** Grant at most one bounded grace extension when local VAD detects unconfirmed activity. */
  noteActivity(): void;
  /** Extend the deadline while new non-echo interim word sequences progress, capped by `silenceActiveSpeechMaxMs`. */
  noteInterim(text: string): void;
  /** Disarm the current timer without clearing the strike counter. */
  clear(): void;
  /** Disarm the current timer and reset strikes back to `0` on confirmed non-echo speech. */
  reset(): void;
}

/** Options for {@link createVoiceDialogSilence}. */
export interface CreateVoiceDialogSilenceOptions {
  readonly timing: VoiceDialogSilenceTiming;
  readonly monoNow?: (() => number) | undefined;
  readonly maxSeenInterims?: number | undefined;
  readonly canFire: () => boolean;
  readonly onTimeout: (kind: VoiceDialogSilenceTimeout) => void;
  readonly onDecision?: ((decision: VoiceDialogDecision) => void) | undefined;
}

/** Create a two-strike silence timer with bounded VAD and progressing-interim extensions. */
export function createVoiceDialogSilence(
  options: CreateVoiceDialogSilenceOptions,
): VoiceDialogSilence {
  const monoNow = options.monoNow ?? (() => performance.now());
  const maxSeenInterims = options.maxSeenInterims ?? DEFAULT_MAX_SEEN_INTERIMS;
  let strikes = 0;
  let slot: ArmedSilence | null = null;

  function clearTimer(): void {
    if (slot?.timer) clearTimeout(slot.timer);
    slot = null;
  }

  function makeTimer(
    current: ArmedSilence,
    delayMs: number,
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (slot !== current) return;
      slot = null;
      if (!options.canFire()) return;
      strikes += 1;
      const kind: VoiceDialogSilenceTimeout = strikes === 1 ? 'reprompt' : 'farewell';
      const now = monoNow();
      const detail = {
        event: 'fire',
        kind,
        strikes,
        elapsedMs: Math.round(now - current.armedAtMs),
        extendedByVad: current.extendedByVad,
        interimExtensions: current.interimExtensions,
        lastInterimWords: current.lastInterimWords,
        activeSpeechMs:
          current.activeSpeechStartedAtMs !== null
            ? Math.round(now - current.activeSpeechStartedAtMs)
            : null,
      };
      options.onDecision?.({
        subsystem: 'silence',
        action: 'fire',
        summary: `Silence timeout fired (${kind}, strike ${strikes}, ${detail.elapsedMs} ms)`,
        detail,
      });
      options.onTimeout(kind);
    }, delayMs);
  }

  function reschedule(current: ArmedSilence, now: number, nextDueAtMs: number): void {
    if (current.timer) clearTimeout(current.timer);
    current.dueAtMs = nextDueAtMs;
    current.timer = makeTimer(current, Math.max(0, nextDueAtMs - now));
  }

  function activeCeiling(current: ArmedSilence): number | null {
    if (current.activeSpeechStartedAtMs === null) return null;
    return (
      current.activeSpeechStartedAtMs +
      Math.max(0, options.timing.silenceActiveSpeechMaxMs)
    );
  }

  return {
    get armed() {
      return slot !== null;
    },
    arm(): void {
      clearTimer();
      const waitMs =
        strikes === 0 ? options.timing.silenceRepromptMs : options.timing.silenceHangupMs;
      const now = monoNow();
      const current: ArmedSilence = {
        timer: null,
        armedAtMs: now,
        waitMs,
        dueAtMs: now + waitMs,
        extendedByVad: false,
        interimExtensions: 0,
        lastInterimKey: null,
        lastInterimWords: 0,
        activeSpeechStartedAtMs: null,
        seenInterims: new Set(),
        ceilingLogged: false,
      };
      slot = current;
      current.timer = makeTimer(current, waitMs);
    },
    noteActivity(): void {
      const current = slot;
      if (current === null || current.extendedByVad) return;
      const extension = Math.min(current.waitMs, options.timing.silenceSpeechGraceMs);
      if (extension <= 0) return;
      const now = monoNow();
      const ceilingAtMs = activeCeiling(current);
      const wantedDueAtMs = now + extension;
      const nextDueAtMs =
        ceilingAtMs !== null ? Math.min(ceilingAtMs, wantedDueAtMs) : wantedDueAtMs;
      if (nextDueAtMs <= current.dueAtMs) return;
      current.extendedByVad = true;
      reschedule(current, now, nextDueAtMs);
      const detail = {
        event: 'extend-vad',
        strikes,
        elapsedMs: Math.round(now - current.armedAtMs),
        dueInMs: Math.round(nextDueAtMs - now),
      };
      options.onDecision?.({
        subsystem: 'silence',
        action: 'extend-vad',
        summary: `Extended silence deadline on VAD (${detail.dueInMs} ms remaining)`,
        detail,
      });
    },
    noteInterim(text: string): void {
      const current = slot;
      if (current === null) return;
      const words = dialogWordsOf(text);
      if (words.length === 0) return;
      const key = words.join(' ');
      if (key === current.lastInterimKey || current.seenInterims.has(key)) return;
      const now = monoNow();
      if (current.activeSpeechStartedAtMs === null) {
        current.activeSpeechStartedAtMs = now;
      }
      current.lastInterimKey = key;
      current.lastInterimWords = words.length;
      if (current.seenInterims.size < maxSeenInterims) current.seenInterims.add(key);

      const extension = Math.min(current.waitMs, options.timing.silenceSpeechGraceMs);
      if (extension <= 0) return;
      const maxActiveMs = Math.max(0, options.timing.silenceActiveSpeechMaxMs);
      const activeSpeechStartedAtMs = current.activeSpeechStartedAtMs;
      const ceilingAtMs = activeSpeechStartedAtMs + maxActiveMs;
      const prevDueAtMs = current.dueAtMs;
      const wantedDueAtMs = now + extension;
      const nextDueAtMs = Math.min(ceilingAtMs, wantedDueAtMs);
      if (nextDueAtMs > prevDueAtMs) {
        current.interimExtensions += 1;
        reschedule(current, now, nextDueAtMs);
        const detail = {
          event: 'extend-interim',
          strikes,
          words: words.length,
          interimExtensions: current.interimExtensions,
          elapsedMs: Math.round(now - current.armedAtMs),
          activeSpeechMs: Math.round(now - activeSpeechStartedAtMs),
          dueInMs: Math.round(nextDueAtMs - now),
        };
        options.onDecision?.({
          subsystem: 'silence',
          action: 'extend-interim',
          summary: `Extended silence deadline on interim #${current.interimExtensions} (${words.length} words, ${detail.dueInMs} ms remaining)`,
          detail,
        });
      }
      if (
        wantedDueAtMs > ceilingAtMs &&
        wantedDueAtMs > prevDueAtMs &&
        !current.ceilingLogged
      ) {
        current.ceilingLogged = true;
        const detail = {
          event: 'ceiling-reached',
          strikes,
          words: words.length,
          interimExtensions: current.interimExtensions,
          elapsedMs: Math.round(now - current.armedAtMs),
          activeSpeechMs: Math.round(now - activeSpeechStartedAtMs),
          maxActiveSpeechMs: maxActiveMs,
          dueInMs: Math.max(0, Math.round(current.dueAtMs - now)),
        };
        options.onDecision?.({
          subsystem: 'silence',
          action: 'cap-reached',
          summary: `Active-speech silence cap reached (${maxActiveMs} ms)`,
          detail,
        });
      }
    },
    clear: clearTimer,
    reset(): void {
      clearTimer();
      strikes = 0;
    },
  };
}
