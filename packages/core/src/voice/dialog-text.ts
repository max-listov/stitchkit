import type { VoiceDialogLine } from './dialog-contract';

/**
 * Phrase cutting, model remark stripping, word tokenization, and lexical echo removal for live
 * voice conversations. Words and thresholds are parameterized with tested defaults.
 */

const SENTENCE_END = /[.!?…]+["»”')\]]*(?=\s|$)/u;
const CLAUSE_END = /[,;:—–](?=\s)/u;
const REMARK = /\[[^\]]*\]|\([^)]*\)/gu;
const REMARK_OPEN = /[[(]/u;
const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
const LAST_WORDS_ASK = /[?？؟][\s"'»”’)]*$/u;

/** Thresholds controlling live phrase cutting in {@link takeDialogPhrases}. */
export interface VoiceDialogPhraseOptions {
  /** Minimum characters before cutting the first phrase at a clause boundary. */
  readonly firstClauseMinChars: number;
  /** Minimum characters before cutting subsequent phrases at a clause boundary. */
  readonly clauseMinChars: number;
  /** Maximum characters without punctuation before cutting at whitespace. */
  readonly maxChars: number;
}

/** Default live phrase-cutting thresholds. */
export const DEFAULT_VOICE_DIALOG_PHRASE_OPTIONS: VoiceDialogPhraseOptions = {
  firstClauseMinChars: 12,
  clauseMinChars: 48,
  maxChars: 180,
};

function phraseCut(
  text: string,
  first: boolean,
  options: VoiceDialogPhraseOptions,
): number | null {
  const sentence = SENTENCE_END.exec(text);
  if (sentence) return sentence.index + sentence[0].length;
  const clause = CLAUSE_END.exec(text);
  const clauseMin = first ? options.firstClauseMinChars : options.clauseMinChars;
  if (clause && clause.index + 1 >= clauseMin) return clause.index + 1;
  if (text.length < options.maxChars) return null;
  const space = text.lastIndexOf(' ', options.maxChars);
  return space > 0 ? space : options.maxChars;
}

/**
 * Cut complete live-speech phrases off the head of `buffer`, returning the phrases ready to speak
 * and the trailing fragment still waiting for more text.
 */
export function takeDialogPhrases(
  buffer: string,
  first: boolean,
  options?: Partial<VoiceDialogPhraseOptions>,
): { readonly phrases: readonly string[]; readonly rest: string } {
  const cfg: VoiceDialogPhraseOptions = {
    ...DEFAULT_VOICE_DIALOG_PHRASE_OPTIONS,
    ...options,
  };
  const phrases: string[] = [];
  let rest = buffer;
  let isFirst = first;
  for (;;) {
    const cut = phraseCut(rest, isFirst, cfg);
    if (cut === null) break;
    const phrase = rest.slice(0, cut).trim();
    rest = rest.slice(cut);
    if (phrase.length === 0) continue;
    phrases.push(phrase);
    isFirst = false;
  }
  return { phrases, rest: rest.replace(/^\s+/u, '') };
}

/**
 * Remove bracketed or parenthesized stage remarks (`[...]`, `(...)`) and emphasis markers from
 * streaming model output, holding back an unclosed remark until it closes or `final` is `true`.
 */
export function stripDialogRemarks(
  text: string,
  final: boolean,
): { readonly speak: string; readonly held: string } {
  const clean = text
    .replace(REMARK, ' ')
    .replace(/[*_]+/gu, '')
    .replace(/[^\S\n]{2,}/gu, ' ');
  const open = REMARK_OPEN.exec(clean);
  if (!open) return { speak: clean, held: '' };
  return {
    speak: clean.slice(0, open.index),
    held: final ? '' : clean.slice(open.index),
  };
}

/**
 * Lowercase word tokens keeping internal hyphens and apostrophes intact so expressions like
 * `"uh-huh"` or `"it's"` count as one word.
 */
export function dialogWordsOf(text: string): readonly string[] {
  return text.toLowerCase().match(WORD) ?? [];
}

/** Count words spoken by `role` (defaults to `'far-end'`) across conversation lines. */
export function countDialogRoleWords(
  lines: readonly VoiceDialogLine[],
  role = 'far-end',
): number {
  return dialogWordsOf(
    lines.flatMap((line) => (line.role === role ? [line.text] : [])).join(' '),
  ).length;
}

/** Default English function words excluded from counting as echo content words on their own. */
export const DEFAULT_ECHO_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'to',
  'of',
  'in',
  'on',
  'at',
  'for',
  'is',
  'am',
  'are',
  'was',
  'were',
  'be',
  'it',
  'i',
  'you',
  'we',
  'he',
  'she',
  'they',
  'my',
  'your',
  'his',
  'her',
  'this',
  'that',
  'and',
  'or',
  'but',
  'so',
  'if',
  'do',
  'does',
  'did',
  'can',
  'will',
  'would',
  'could',
  'should',
  'have',
  'has',
  'not',
  'yes',
  'no',
  'ok',
  'okay',
]);

/** Options customizing lexical echo detection in {@link isEchoOf} and {@link afterEcho}. */
export interface EchoMatchOptions {
  /** Complete set of lowercase function words; overrides {@link DEFAULT_ECHO_FUNCTION_WORDS}. */
  readonly functionWords?: ReadonlySet<string>;
  /** Additional lowercase function words merged with the active function-word set (e.g. another language). */
  readonly extraFunctionWords?: Iterable<string>;
  /** Minimum fraction of heard words present in agent text to treat as echo (default `0.6`). */
  readonly echoShare?: number;
  /** Minimum character length for a lone content word to count as echo (default `4`). */
  readonly minSingleWordLength?: number;
}

function resolveFunctionWords(options?: EchoMatchOptions): ReadonlySet<string> {
  const base = options?.functionWords ?? DEFAULT_ECHO_FUNCTION_WORDS;
  if (!options?.extraFunctionWords) return base;
  const merged = new Set(base);
  for (const word of options.extraFunctionWords) merged.add(word.toLowerCase());
  return merged;
}

function isEchoContentWord(word: string, functionWords: ReadonlySet<string>): boolean {
  return !functionWords.has(word) && !/^\d/u.test(word);
}

function hasContiguousBigram(
  words: readonly string[],
  agentWords: readonly string[],
  functionWords: ReadonlySet<string>,
): boolean {
  for (let i = 0; i + 1 < words.length; i += 1) {
    const first = words[i];
    const second = words[i + 1];
    if (
      first === undefined ||
      second === undefined ||
      (!isEchoContentWord(first, functionWords) &&
        !isEchoContentWord(second, functionWords))
    ) {
      continue;
    }
    for (let j = 0; j + 1 < agentWords.length; j += 1) {
      if (agentWords[j] === first && agentWords[j + 1] === second) return true;
    }
  }
  return false;
}

function matchesOrderedWindow(
  words: readonly string[],
  agentWords: readonly string[],
  maxSpan: number,
): boolean {
  for (let start = 0; start < agentWords.length; start += 1) {
    if (agentWords[start] !== words[0]) continue;
    let cursor = start;
    let matchedAll = true;
    for (let k = 1; k < words.length; k += 1) {
      const target = words[k];
      let found = -1;
      const limit = Math.min(agentWords.length - 1, start + maxSpan - 1);
      for (let pos = cursor + 1; pos <= limit; pos += 1) {
        if (agentWords[pos] === target) {
          found = pos;
          break;
        }
      }
      if (found === -1) {
        matchedAll = false;
        break;
      }
      cursor = found;
    }
    if (matchedAll) return true;
  }
  return false;
}

function withLastCompleted(
  words: readonly string[],
  agentWords: readonly string[],
): readonly string[] {
  const last = words.at(-1);
  if (last === undefined || last.length < 2 || agentWords.includes(last)) return words;
  const before = words.at(-2);
  const next = agentWords.findIndex(
    (word, index) =>
      index > 0 && agentWords[index - 1] === before && word.startsWith(last),
  );
  const said =
    next >= 0
      ? agentWords[next]
      : last.length >= 3
        ? agentWords.find((word) => word.startsWith(last))
        : undefined;
  return said === undefined ? words : [...words.slice(0, -1), said];
}

/**
 * Determine whether `heard` matches returning lexical echo of `agentText`, requiring content-word
 * support and local word order rather than coincidental shared function words.
 */
export function isEchoOf(
  heard: string,
  agentText: string,
  options?: EchoMatchOptions,
): boolean {
  const agentWords = dialogWordsOf(agentText);
  if (agentWords.length === 0) return false;
  const words = withLastCompleted(dialogWordsOf(heard), agentWords);
  if (words.length === 0) return false;
  const functionWords = resolveFunctionWords(options);
  const echoShare = options?.echoShare ?? 0.6;
  const minSingleWordLength = options?.minSingleWordLength ?? 4;
  const said = new Set(agentWords);

  if (words.length === 1) {
    const lone = words[0] ?? '';
    return (
      lone.length >= minSingleWordLength &&
      isEchoContentWord(lone, functionWords) &&
      said.has(lone)
    );
  }

  const matched = words.filter((word) => said.has(word));
  if (matched.length / words.length < echoShare) return false;
  if (!matched.some((word) => isEchoContentWord(word, functionWords))) return false;

  if (words.length <= 3) {
    return (
      hasContiguousBigram(words, agentWords, functionWords) ||
      matchesOrderedWindow(words, agentWords, words.length + 1)
    );
  }
  return (
    hasContiguousBigram(words, agentWords, functionWords) ||
    matchesOrderedWindow(matched, agentWords, Math.max(matched.length + 2, words.length))
  );
}

/**
 * Strip an ordered, contiguous echoed prefix of `said` from `text`, preserving the speaker's
 * trailing words and punctuation when recognition joins echo and a real interruption together.
 */
export function afterEcho(
  text: string,
  said: string,
  interim: boolean,
  options?: EchoMatchOptions,
): string {
  const agent = dialogWordsOf(said);
  if (agent.length === 0) return text;
  const words = withLastCompleted(dialogWordsOf(text), agent);
  if (words.length === 0) return text;
  if (interim && words.length === 1 && words[0] === agent[0]) return '';
  const functionWords = resolveFunctionWords(options);
  let longest = 0;
  for (let start = 0; start < agent.length; start += 1) {
    let n = 0;
    while (n < words.length && words[n] === agent[start + n]) n += 1;
    longest = Math.max(longest, n);
  }
  if (
    longest >= 2 &&
    longest < words.length &&
    words.slice(0, longest).some((word) => isEchoContentWord(word, functionWords))
  ) {
    const tokens = [...text.matchAll(WORD)];
    const before = tokens[longest - 1];
    const next = tokens[longest];
    if (before && next) {
      const gap = text.slice(before.index + before[0].length, next.index);
      if (longest >= 3 || /[.?!…—–-]/u.test(gap)) return text.slice(next.index);
      return text;
    }
  }
  return isEchoOf(text, said, options) ? '' : text;
}

/** True when `said` ends with a question mark (Latin, full-width, or Arabic). */
export function asksQuestion(said: string): boolean {
  return LAST_WORDS_ASK.test(said.trim());
}
