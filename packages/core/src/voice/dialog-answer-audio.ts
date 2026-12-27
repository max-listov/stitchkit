/**
 * Tape-backed audio buffer and spoken-text cursor for one spoken answer: tracks exact samples
 * synthesized, handed to the line, and played out so pause/resume rewinds accurately and
 * interruptions report only the words the listener actually heard.
 */

/** Append-only PCM16 tape for one spoken answer with a rewindable `handed` cursor. */
export interface VoiceDialogAnswerAudio {
  /** Total synthesized samples appended so far. */
  readonly total: number;
  /** Cursor of samples already handed to the audio sink. */
  handed: number;
  push(pcm: Int16Array): void;
  /** Extract samples `[from, to)` into a contiguous `Int16Array`. */
  slice(from: number, to: number): Int16Array;
}

/** In-flight audio piece handed to the audio sink. */
export interface VoiceAnswerPiece {
  readonly from: number;
  readonly at: number;
  length: number;
  readonly abort: AbortController;
  heard: number | null;
}

/** Create an append-only PCM16 tape for one spoken answer. */
export function createVoiceDialogAnswerAudio(): VoiceDialogAnswerAudio {
  const chunks: Int16Array[] = [];
  let total = 0;
  return {
    get total() {
      return total;
    },
    handed: 0,
    push(pcm) {
      chunks.push(pcm);
      total += pcm.length;
    },
    slice(from, to) {
      const out = new Int16Array(Math.max(0, to - from));
      let at = 0;
      for (const chunk of chunks) {
        const start = Math.max(from - at, 0);
        const end = Math.min(to - at, chunk.length);
        if (start < end) out.set(chunk.subarray(start, end), at + start - from);
        at += chunk.length;
        if (at >= to) break;
      }
      return out;
    },
  };
}

/** Return the tape sample offset where the phrase containing `position` starts. */
export function phraseStartOf(
  phrases: readonly { readonly samples: number }[],
  position: number,
): number {
  let start = 0;
  for (const phrase of phrases) {
    if (position < start + phrase.samples) return start;
    start += phrase.samples;
  }
  return Math.min(start, position);
}

/**
 * Compute the text actually heard from `phrases` given `playedSamples`: all completed phrases
 * plus the word-boundary prefix of the currently playing phrase proportional to its played share.
 */
export function spokenTextOf(
  phrases: readonly {
    readonly text: string;
    readonly samples: number;
    readonly ended: boolean;
  }[],
  playedSamples: number,
): string {
  const out: string[] = [];
  let samples = 0;
  for (const phrase of phrases) {
    if (phrase.samples === 0) break;
    if (phrase.ended && samples + phrase.samples <= playedSamples) {
      samples += phrase.samples;
      out.push(phrase.text);
      continue;
    }
    const share = Math.max(0, playedSamples - samples) / phrase.samples;
    const cut = phrase.text.slice(0, Math.floor(phrase.text.length * share));
    const words = cut.slice(0, Math.max(0, cut.lastIndexOf(' '))).trim();
    if (words) out.push(words);
    break;
  }
  return out.join(' ');
}
