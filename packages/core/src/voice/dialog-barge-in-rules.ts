import type {
  VoiceDialogActiveReply,
  VoiceDialogDecision,
  VoiceDialogLine,
} from './dialog-contract';
import { afterEcho, dialogWordsOf, type EchoMatchOptions } from './dialog-text';

/** Default closed-class English acknowledgement fillers that never interrupt an answer alone. */
export const DEFAULT_BACKCHANNEL_WORDS: ReadonlySet<string> = new Set([
  'uh-huh',
  'mm-hmm',
  'mhm',
  'hmm',
  'hm',
  'um',
  'uh',
]);

/** Default collapsed hesitation hums treated as non-interrupting backchannels. */
export const DEFAULT_BACKCHANNEL_HUMS: ReadonlySet<string> = new Set([
  'm',
  'hm',
  'mhm',
  'um',
  'uh',
  'er',
  'erm',
]);

/** Default reply kinds that cannot be cut by far-end barge-in. */
export const DEFAULT_NON_CUTTABLE_REPLY_KINDS: ReadonlySet<string> = new Set([
  'greeting',
  'farewell',
]);

/** Resolution returned by {@link VoiceDialogBargeIn.turnEnded}. */
export type VoiceDialogTurnEndAction = 'resumed' | 'interrupt' | 'none';

/** Recognized far-end words event passed to {@link VoiceDialogBargeIn.farWords}. */
export interface VoiceDialogWordsInput {
  readonly text: string;
  readonly final: boolean;
  readonly startAtMs: number;
}

export interface HeldSpeech<TSpeech> {
  readonly speech: TSpeech;
  finalWords: number;
  readonly pausedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  holdUntilMs: number;
  soundOnly: boolean;
}

/** Return the active reply if far-end speech is allowed to cut it, otherwise `null`. */
export function cuttableReply<TSpeech extends { readonly audible: boolean }>(
  active: VoiceDialogActiveReply<TSpeech> | null,
  endRequested: boolean,
  nonCuttableKinds: ReadonlySet<string> = DEFAULT_NON_CUTTABLE_REPLY_KINDS,
): VoiceDialogActiveReply<TSpeech> | null {
  if (!active || endRequested) return null;
  if (nonCuttableKinds.has(active.kind)) return null;
  return active.speech.audible ? active : null;
}

export function buildBackchannelChecker(options: {
  readonly backchannelWords?: ReadonlySet<string> | undefined;
  readonly extraBackchannelWords?: Iterable<string> | undefined;
  readonly backchannelHums?: ReadonlySet<string> | undefined;
  readonly extraBackchannelHums?: Iterable<string> | undefined;
  readonly drawnSingleLetterBackchannels?: Iterable<string> | undefined;
}): (word: string) => boolean {
  const words = new Set(options.backchannelWords ?? DEFAULT_BACKCHANNEL_WORDS);
  if (options.extraBackchannelWords) {
    for (const word of options.extraBackchannelWords) words.add(word.toLowerCase());
  }
  const hums = new Set(options.backchannelHums ?? DEFAULT_BACKCHANNEL_HUMS);
  if (options.extraBackchannelHums) {
    for (const hum of options.extraBackchannelHums) hums.add(hum.toLowerCase());
  }
  const drawnSingles = new Set<string>();
  if (options.drawnSingleLetterBackchannels) {
    for (const letter of options.drawnSingleLetterBackchannels) {
      drawnSingles.add(letter.toLowerCase());
    }
  }
  return (word: string): boolean => {
    if (words.has(word)) return true;
    const drawn = word.replaceAll(/['’-]/gu, '').replaceAll(/(\p{L})\1+/gu, '$1');
    return hums.has(drawn) || (word.length > 1 && drawnSingles.has(drawn));
  };
}

function classifyNonInterruptTurn(
  lines: readonly VoiceDialogLine[],
  tokens: readonly string[],
  isBackchannel: (word: string) => boolean,
): 'phantom' | 'backchannel' | null {
  if (lines.some((line) => line.text.includes('?'))) return null;
  if (tokens.length === 0) return 'phantom';
  return tokens.every(isBackchannel) ? 'backchannel' : null;
}

export function stripEchoFromWords(
  input: VoiceDialogWordsInput,
  activeSaid: string,
  lastSaid: string,
  echoTailMs: number,
  options: {
    readonly onAirAt: (atMs: number, tailMs: number) => boolean;
    readonly echoOptions?: EchoMatchOptions | undefined;
    readonly onDecision?: ((decision: VoiceDialogDecision) => void) | undefined;
  },
): string {
  const text = input.text.trim();
  if (!text || !options.onAirAt(input.startAtMs, echoTailMs)) return text;
  const active = afterEcho(text, activeSaid, !input.final, options.echoOptions);
  const tail = afterEcho(text, lastSaid, false, options.echoOptions);
  const matchedActive = active.length <= tail.length;
  const kept = matchedActive ? active : tail;
  if (kept === text) return text;
  const dropped = text.slice(0, text.length - kept.length).trim();
  options.onDecision?.({
    subsystem: 'echo',
    action: 'drop',
    summary: `Dropped echo (${matchedActive ? 'active' : 'tail'}): "${dropped.slice(0, 60)}"`,
    detail: {
      source: matchedActive ? 'active' : 'last',
      words: dialogWordsOf(dropped).length,
      startAtMs: input.startAtMs,
    },
  });
  return kept;
}

export function emitBargeInDecision(
  onDecision: ((decision: VoiceDialogDecision) => void) | undefined,
  action: string,
  summary: string,
  detail?: Record<string, unknown>,
): void {
  onDecision?.({ subsystem: 'barge-in', action, summary, detail });
}

export function handleSoundOverSpeech<TSpeech extends { pause(): void }>(
  speech: TSpeech,
  heard: {
    readonly atMs: number;
    readonly foundAtMs: number;
    readonly going: boolean;
    readonly evidence?: Record<string, unknown> | undefined;
  },
  ctx: {
    readonly held: HeldSpeech<TSpeech> | null;
    readonly floor: {
      keeps(speech: TSpeech | null): boolean;
      heard(
        speech: TSpeech,
        voice: { readonly atMs: number; readonly foundAtMs: number },
      ): 'keep' | 'give-way';
    };
    readonly soundDisproved: TSpeech | null;
    readonly soundIgnoredTold: boolean;
    readonly markSoundIgnoredTold: () => void;
    readonly bargeInHoldMs: number;
    readonly monoNow: () => number;
    readonly goOn: (fromTimer: boolean) => void;
    readonly releaseHeld: () => void;
    readonly armHold: (
      speech: TSpeech,
      holdMs: number,
      finalWords: number,
      pausedAtMs: number,
      soundOnly: boolean,
    ) => void;
    readonly onDecision?: ((decision: VoiceDialogDecision) => void) | undefined;
  },
): void {
  const { atMs, foundAtMs, going, evidence } = heard;
  if (ctx.held?.speech === speech && (going || ctx.held.timer !== null)) {
    if (going && ctx.held.timer !== null) {
      const until = ctx.monoNow() + ctx.bargeInHoldMs;
      if (until > ctx.held.holdUntilMs) {
        clearTimeout(ctx.held.timer);
        ctx.held.timer = setTimeout(() => ctx.goOn(true), ctx.bargeInHoldMs);
        ctx.held.holdUntilMs = until;
      }
    }
    return;
  }
  const kept = ctx.floor.keeps(speech);
  if (ctx.floor.heard(speech, { atMs, foundAtMs }) === 'keep') {
    if (!kept) {
      emitBargeInDecision(
        ctx.onDecision,
        'floor-kept',
        `Kept the floor: the far end's voice began with the answer, ${Math.round(foundAtMs - atMs)} ms ago`,
        { by: 'sound', going },
      );
    }
    return;
  }
  if (ctx.soundDisproved === speech) {
    if (!ctx.soundIgnoredTold) {
      ctx.markSoundIgnoredTold();
      emitBargeInDecision(
        ctx.onDecision,
        'sound-ignored',
        'Kept the answer on a sound: the sound that paused it before had no word after it',
        { by: 'sound', foundMs: Math.round(foundAtMs - atMs), ...evidence },
      );
    }
    return;
  }
  ctx.releaseHeld();
  speech.pause();
  ctx.armHold(speech, ctx.bargeInHoldMs, 0, ctx.monoNow(), true);
  const foundMs = Math.round(foundAtMs - atMs);
  emitBargeInDecision(
    ctx.onDecision,
    'pause',
    `Paused speech on the far end's voice, ${foundMs} ms after it began`,
    {
      by: 'sound',
      foundMs,
      holdMs: ctx.bargeInHoldMs,
      ...(going ? { going } : {}),
      ...(kept ? { floor: 'given-way' } : {}),
      ...evidence,
    },
  );
}

export function resolveHeldTurnEnded<TSpeech>(
  held: HeldSpeech<TSpeech>,
  active: TSpeech | null,
  heard: VoiceDialogLine[],
  ctx: {
    readonly farEndRole: string;
    readonly backchannel: VoiceDialogLine[];
    readonly monoNow: () => number;
    readonly isBackchannel: (word: string) => boolean;
    readonly goOn: (fromTimer: boolean) => void;
    readonly clearHeld: () => void;
    readonly onDecision?: ((decision: VoiceDialogDecision) => void) | undefined;
  },
): VoiceDialogTurnEndAction {
  const over = held.speech === active;
  const heldMs = Math.round(ctx.monoNow() - held.pausedAtMs);
  const farEnd = heard.filter((line) => line.role === ctx.farEndRole);
  const tokens = farEnd.flatMap((line) => dialogWordsOf(line.text));
  const nonInterrupt = classifyNonInterruptTurn(farEnd, tokens, ctx.isBackchannel);
  if (nonInterrupt !== null) {
    ctx.goOn(false);
    ctx.clearHeld();
    if (!over) return 'none';
    if (farEnd.length > 0) {
      heard.splice(
        0,
        heard.length,
        ...heard.filter((line) => line.role !== ctx.farEndRole),
      );
      ctx.backchannel.push(...farEnd);
    }
    ctx.onDecision?.({
      subsystem: 'barge-in',
      action: 'turn-ended',
      summary: `Resumed speech after ${nonInterrupt} (${tokens.length} words)`,
      detail: {
        event: 'turn-ended',
        action: 'resumed',
        reason: nonInterrupt,
        words: tokens.length,
        heldMs,
      },
    });
    return 'resumed';
  }
  if (held.timer) clearTimeout(held.timer);
  ctx.clearHeld();
  if (!over) return 'none';
  const reason = farEnd.some((line) => line.text.includes('?'))
    ? 'question'
    : 'substantive';
  ctx.onDecision?.({
    subsystem: 'barge-in',
    action: 'turn-ended',
    summary: `Interrupted speech on ${reason} (${tokens.length} words)`,
    detail: {
      event: 'turn-ended',
      action: 'interrupt',
      reason,
      words: tokens.length,
      heldMs,
    },
  });
  return 'interrupt';
}
