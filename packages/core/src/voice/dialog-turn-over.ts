import type {
  VoiceDialogActiveReply,
  VoiceDialogAnswerSpeech,
  VoiceDialogDecision,
  VoiceDialogLine,
  VoiceDialogSpokenAnswer,
} from './dialog-contract';
import { countDialogRoleWords, dialogWordsOf } from './dialog-text';

/**
 * Turn-over arbitration and spoken-history projection for a live voice conversation: absorbs
 * short opening greetings, supersedes unheard in-flight replies, queues early words, and records
 * only what was actually played out into conversation history.
 */

/** Default single-word English greetings absorbed over an active opening greeting. */
export const DEFAULT_GREETING_OVERLAP_SINGLE_WORDS: ReadonlySet<string> = new Set([
  'hello',
  'hi',
  'hey',
  'yes',
  'yeah',
  'yep',
  'yup',
  'speaking',
  'hallo',
  'alo',
]);

/** Default two-word English greeting phrases absorbed over an active opening greeting. */
export const DEFAULT_GREETING_OVERLAP_TWO_WORD_PHRASES: ReadonlySet<string> = new Set([
  'good morning',
  'good afternoon',
  'good evening',
  'good day',
  'yes hello',
  'hello yes',
  'yes speaking',
  'hi there',
  'hello there',
]);

/** Options customizing greeting-overlap detection in {@link isGreetingOverlapHello}. */
export interface GreetingOverlapOptions {
  /** Transcript role representing the remote speaker (default `'far-end'`). */
  readonly farEndRole?: string | undefined;
  /** Override default single-word greeting set. */
  readonly singleWords?: ReadonlySet<string> | undefined;
  /** Additional lowercase single-word greetings merged with the active set. */
  readonly extraSingleWords?: Iterable<string> | undefined;
  /** Override default two-word greeting phrase set. */
  readonly twoWordPhrases?: ReadonlySet<string> | undefined;
  /** Additional lowercase two-word greeting phrases merged with the active set. */
  readonly extraTwoWordPhrases?: Iterable<string> | undefined;
}

/**
 * True when `lines` contain only remote-speaker speech of at most two words forming a short
 * opening greeting or acknowledgement (never questions, non-speech notes, or 3+ word turns).
 */
export function isGreetingOverlapHello(
  lines: readonly VoiceDialogLine[],
  options?: GreetingOverlapOptions,
): boolean {
  if (lines.length === 0) return false;
  const farEndRole = options?.farEndRole ?? 'far-end';
  if (lines.some((line) => line.role !== farEndRole)) return false;
  const tokens = lines.flatMap((line) => dialogWordsOf(line.text));
  if (tokens.length === 0 || tokens.length > 2) return false;
  const first = tokens[0];
  if (first === undefined) return false;

  const singleWords = new Set(
    options?.singleWords ?? DEFAULT_GREETING_OVERLAP_SINGLE_WORDS,
  );
  if (options?.extraSingleWords) {
    for (const word of options.extraSingleWords) singleWords.add(word.toLowerCase());
  }
  if (tokens.length === 1) return singleWords.has(first);

  const second = tokens[1];
  if (second === undefined) return false;
  const twoWordPhrases = new Set(
    options?.twoWordPhrases ?? DEFAULT_GREETING_OVERLAP_TWO_WORD_PHRASES,
  );
  if (options?.extraTwoWordPhrases) {
    for (const phrase of options.extraTwoWordPhrases) {
      twoWordPhrases.add(phrase.toLowerCase());
    }
  }
  return (
    twoWordPhrases.has(`${first} ${second}`) ||
    (singleWords.has(first) && singleWords.has(second))
  );
}

/**
 * Classify a far-end turn ending while an agent reply is in progress:
 * - `'replaces'`: unheard non-greeting reply superseded by `words >= minWords`;
 * - `'before'`: unheard reply keeps going and the early words stand before it in history;
 * - `'after'`: answer is already audible or superseded, so the turn is answered next.
 */
export function turnOverAnswer(
  answer: {
    readonly kind: string;
    readonly speech: { readonly audible: boolean };
    readonly superseded: boolean;
  },
  words: number,
  minWords: number,
  options?: { readonly nonReplaceableKinds?: ReadonlySet<string> | undefined },
): 'replaces' | 'before' | 'after' {
  if (answer.speech.audible || answer.superseded) return 'after';
  const nonReplaceable = options?.nonReplaceableKinds;
  if (nonReplaceable ? nonReplaceable.has(answer.kind) : answer.kind === 'greeting') {
    return 'before';
  }
  return words >= minWords ? 'replaces' : 'before';
}

/** Input to {@link resolveTurnOverActive}. */
export interface ResolveTurnOverActiveInput<
  TSpeech extends Pick<
    VoiceDialogAnswerSpeech,
    'audible' | 'cancel'
  > = VoiceDialogAnswerSpeech,
> {
  readonly active: VoiceDialogActiveReply<TSpeech>;
  readonly started: boolean;
  readonly replyWanted: boolean;
  readonly minWords: number;
  readonly heard: VoiceDialogLine[];
  readonly history: VoiceDialogLine[];
  readonly greetingKind?: string | undefined;
  readonly greetingOptions?: GreetingOverlapOptions | undefined;
  readonly nonReplaceableKinds?: ReadonlySet<string> | undefined;
  readonly onDecision?: ((decision: VoiceDialogDecision) => void) | undefined;
}

/**
 * Resolve a far-end turn ending while an agent reply is active: absorbs short opening hellos into
 * `history`, supersedes unheard in-flight replies, queues early words, or returns `true` when a
 * follow-up reply should be scheduled once the active reply settles.
 */
export function resolveTurnOverActive<
  TSpeech extends Pick<
    VoiceDialogAnswerSpeech,
    'audible' | 'cancel'
  > = VoiceDialogAnswerSpeech,
>(input: ResolveTurnOverActiveInput<TSpeech>): boolean {
  const greetingKind = input.greetingKind ?? 'greeting';
  const farEndRole = input.greetingOptions?.farEndRole ?? 'far-end';
  if (
    input.active.kind === greetingKind &&
    input.started &&
    !input.replyWanted &&
    input.active.early.length === 0 &&
    isGreetingOverlapHello(input.heard, input.greetingOptions)
  ) {
    const absorbed = input.heard.splice(0, input.heard.length);
    input.history.push(...absorbed);
    const text = absorbed.map((line) => line.text).join(' ');
    input.onDecision?.({
      subsystem: 'dialog',
      action: 'greeting-hello-absorbed',
      summary: `Absorbed greeting-overlap hello: "${text}"`,
      detail: { text, words: countDialogRoleWords(absorbed, farEndRole) },
    });
    return false;
  }
  const words = countDialogRoleWords(input.heard, farEndRole);
  const over = turnOverAnswer(input.active, words, input.minWords, {
    nonReplaceableKinds: input.nonReplaceableKinds,
  });
  if (over === 'replaces') {
    input.active.superseded = true;
    input.active.abort.abort(new Error('More was said before the answer was heard'));
    input.active.speech.cancel();
    input.onDecision?.({
      subsystem: 'dialog',
      action: 'turn-superseded',
      summary: `Superseded in-flight ${input.active.kind} before audio reached the line`,
      detail: { reply: input.active.kind, words },
    });
    return true;
  }
  if (over === 'before') {
    input.active.early.push(...input.heard.splice(0, input.heard.length));
    return false;
  }
  return true;
}

/** Options for {@link heardReplyLines}. */
export interface HeardReplyLinesOptions {
  /** Role assigned to the agent's spoken line (default `'agent'`). */
  readonly agentRole?: string | undefined;
  /** Suffix appended when the answer was cut short (default `' —'`). */
  readonly cutSuffix?: string | undefined;
  /** Reply kind that leaves no history entry if nothing was spoken (default `'reprompt'`). */
  readonly silentSkipKind?: string | undefined;
  /** Optional transform over `asked` lines (e.g. replacing a transient menu instruction note). */
  readonly transformAsked?:
    | ((asked: readonly VoiceDialogLine[], kind: string) => readonly VoiceDialogLine[])
    | undefined;
}

/**
 * Project a settled answer into conversation history lines: when interrupted or failed, only the
 * portion actually played out (`answer.spoken`) is kept (marked with `cutSuffix`), ensuring the
 * model never assumes the listener heard unplayed text.
 */
export function heardReplyLines(
  kind: string,
  asked: readonly VoiceDialogLine[],
  early: readonly VoiceDialogLine[],
  answer: VoiceDialogSpokenAnswer,
  options?: HeardReplyLinesOptions,
): {
  readonly lines: readonly VoiceDialogLine[];
  readonly text: string;
  readonly cut: boolean;
  readonly silentReprompt: boolean;
} {
  const agentRole = options?.agentRole ?? 'agent';
  const cutSuffix = options?.cutSuffix ?? ' —';
  const silentSkipKind = options?.silentSkipKind ?? 'reprompt';
  const cut = answer.interrupted || answer.error !== null;
  const text = cut ? answer.spoken : answer.said;
  if (kind === silentSkipKind && !text) {
    return { lines: [], text: '', cut, silentReprompt: true };
  }
  const own: VoiceDialogLine[] = text
    ? [{ role: agentRole, text: cut ? `${text}${cutSuffix}` : text }]
    : [];
  const kept = options?.transformAsked ? options.transformAsked(asked, kind) : asked;
  return { lines: [...kept, ...early, ...own], text, cut, silentReprompt: false };
}
