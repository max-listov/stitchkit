import { describe, expect, test } from 'bun:test';
import {
  LIVE_VOICE_PHASES,
  type LiveVoicePhase,
  SentenceCutter,
  SpeechQueue,
  speakableText,
} from '../src/entrypoints/voice';

/*
 * The mechanics of a live voice reply: the text is cut into sentences while it streams, each
 * sentence is stripped to what can be said, and a queue speaks them in order with the next one
 * synthesised while the current one plays.
 */

/** Feed `text` to a cutter in chunks of `size`, as a streaming model would. */
function stream(text: string, size: number): string[] {
  const cutter = new SentenceCutter();
  const sentences: string[] = [];
  for (let end = size; end < text.length; end += size) {
    sentences.push(...cutter.next(text.slice(0, end), false));
  }
  sentences.push(...cutter.next(text, true));
  return sentences;
}

describe('SentenceCutter', () => {
  test('cuts at a sentence end followed by a capital, and only once', () => {
    const cutter = new SentenceCutter();
    expect(cutter.next('Hallo. Wie geht es', false)).toEqual(['Hallo.']);
    expect(cutter.next('Hallo. Wie geht es? Übrigens', false)).toEqual(['Wie geht es?']);
    expect(cutter.next('Hallo. Wie geht es? Übrigens', true)).toEqual(['Übrigens']);
  });

  test('the end of the text is not yet the end of a sentence until the turn is final', () => {
    const cutter = new SentenceCutter();
    expect(cutter.next('Fertig.', false)).toEqual([]);
    expect(cutter.next('Fertig. ', false)).toEqual([]);
    expect(cutter.next('Fertig.', true)).toEqual(['Fertig.']);
  });

  test('does not cut numbers, abbreviations or an ellipsis before lowercase', () => {
    expect(stream('Version 3.5 erschien. D. h. so ist es… und weiter. Ärger', 3)).toEqual(
      ['Version 3.5 erschien.', 'D. h. so ist es… und weiter.', 'Ärger'],
    );
    expect(stream('Das ist d. h. ein Beispiel, ca. in Köln. Ende', 4)).toEqual([
      'Das ist d. h. ein Beispiel, ca. in Köln.',
      'Ende',
    ]);
  });

  test('an ellipsis before a capital ends a sentence, and so do closing quotes', () => {
    expect(stream('Na... Gut. Er sagte «Geh.» Dann ging er', 2)).toEqual([
      'Na...',
      'Gut.',
      'Er sagte «Geh.»',
      'Dann ging er',
    ]);
  });

  test('a paragraph break is a boundary without punctuation', () => {
    expect(stream('Erster Absatz\n\nZweiter Absatz', 5)).toEqual([
      'Erster Absatz',
      'Zweiter Absatz',
    ]);
  });

  test('never cuts inside a fenced code block, closed or still streaming', () => {
    const text = 'Schau:\n\n```ts\nconst a = 1. B = 2;\n\nfoo()\n```\nFertig. Weiter';
    expect(stream(text, 4)).toEqual([
      'Schau:',
      '```ts\nconst a = 1. B = 2;\n\nfoo()\n```\nFertig.',
      'Weiter',
    ]);
    const cutter = new SentenceCutter();
    expect(cutter.next('Code:\n\n```\nx. Y\n\nz', false)).toEqual(['Code:']);
  });

  test('streaming in any chunk size gives the same sentences as the whole text', () => {
    const text = 'Eins. Zwei! Drei? «Vier». (Fünf.) 6 — sechs.\n\nSieben';
    const whole = stream(text, text.length);
    for (const size of [1, 2, 3, 7, 11]) expect(stream(text, size)).toEqual(whole);
    expect(whole).toEqual([
      'Eins.',
      'Zwei!',
      'Drei?',
      '«Vier».',
      '(Fünf.)',
      '6 — sechs.',
      'Sieben',
    ]);
  });

  test('reset starts a new turn', () => {
    const cutter = new SentenceCutter();
    expect(cutter.next('Eins. Zwei', true)).toEqual(['Eins.', 'Zwei']);
    cutter.reset();
    expect(cutter.next('Drei. Vier', false)).toEqual(['Drei.']);
  });
});

describe('speakableText', () => {
  test('keeps visible text and drops Markdown delimiters, links and images', () => {
    expect(
      speakableText(
        '## Übersicht\n\n**Fertig**: siehe [Bericht](https://x.test/a) und ![Grafik](g.png).\n- Punkt *eins*\n> Zitat `Code`',
      ),
    ).toBe('Übersicht Fertig: siehe Bericht und. Punkt eins Zitat Code');
  });

  test('drops fenced code blocks and tables whole', () => {
    const text = [
      'Vor.',
      '```ts',
      'const secret = 1;',
      '```',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      'Nach.',
      '~~~',
      'unclosed',
    ].join('\n');
    expect(speakableText(text)).toBe('Vor. Nach.');
  });

  test('drops bare and angle-bracket addresses and keeps snake_case intact', () => {
    expect(
      speakableText(
        'Link https://example.test/path?q=1 und <https://x.test> Datei snake_case_name',
      ),
    ).toBe('Link und Datei snake_case_name');
  });

  test('a sentence that is only code has nothing to say', () => {
    expect(speakableText('```\nrm -rf /\n```')).toBe('');
  });

  test('an address may stand in angle brackets with a parenthesis in it, and may be left open', () => {
    expect(speakableText('Siehe [Bericht](<a (1).pdf> "Titel") jetzt')).toBe(
      'Siehe Bericht jetzt',
    );
    expect(speakableText('![Bild](<b).png>)Ende')).toBe('Ende');
    expect(speakableText('Siehe [Bericht](https')).toBe('Siehe [Bericht](https');
  });

  /*
   * The text comes from a model, so from anyone it reads. One expression with two ways to match a
   * character took 8 seconds for 64 of them; one that searches again from every sign takes a second
   * for a long reply. Every pair of signs, 20 000 characters each, in the time of an ordinary text.
   */
  test('no text takes long, whatever signs it repeats', () => {
    const signs =
      '![]( <> [a]( <]> [ ![ ]( < > ) <a <https: ` * ** _ __ ~~ - | # \n . " ``` a [x]:';
    const parts = [...signs.split(' '), ' ', '\n\n', '. a'];
    const slowAt = (length: number) => {
      const slow: string[] = [];
      for (const first of parts) {
        for (const second of parts) {
          const unit = first + second;
          const open = `![](${unit.repeat(Math.ceil(length / unit.length))}`;
          const started = performance.now();
          // Left open, and with one closed image after it that goes before the links are searched.
          for (const text of [open, `${open}![](x)`]) {
            for (const sentence of new SentenceCutter().next(text, true))
              speakableText(sentence);
            speakableText(text);
          }
          if (performance.now() - started > 250) slow.push(unit);
        }
      }
      return slow;
    };
    // The short ones first: what doubles with every sign fails here and does not hang below.
    expect(slowAt(50)).toEqual([]);
    expect(slowAt(20_000)).toEqual([]);
  }, 60_000);
});

describe('LIVE_VOICE_PHASES', () => {
  test('is the one vocabulary of phases', () => {
    const phase: LiveVoicePhase = 'speaking';
    expect(LIVE_VOICE_PHASES).toEqual([
      'opening',
      'idle',
      'hearing',
      'thinking',
      'speaking',
    ]);
    expect(LIVE_VOICE_PHASES).toContain(phase);
  });
});

/** A promise and its resolver, for steps a test finishes by hand. */
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A synthesiser and player whose every step the test resolves itself. */
function harness(lookahead?: number) {
  const log: string[] = [];
  const syntheses = new Map<string, Deferred<string>>();
  const plays = new Map<string, Deferred<void>>();
  const signals = new Map<string, AbortSignal>();
  const errors: string[] = [];
  const discarded: string[] = [];
  const queue = new SpeechQueue<string>({
    prepare(text, signal) {
      log.push(`prepare ${text}`);
      signals.set(`prepare ${text}`, signal);
      const step = deferred<string>();
      syntheses.set(text, step);
      return step.promise;
    },
    play(clip, signal) {
      log.push(`play ${clip}`);
      signals.set(`play ${clip}`, signal);
      const step = deferred<void>();
      plays.set(clip, step);
      return step.promise;
    },
    ...(lookahead !== undefined && { lookahead }),
    onError: (error, text) => void errors.push(`${text}: ${String(error)}`),
    discard: (clip) => void discarded.push(clip),
  });
  return { queue, log, syntheses, plays, signals, errors, discarded };
}

describe('SpeechQueue', () => {
  test('prepares the second sentence while the first one plays', async () => {
    const { queue, log, syntheses, plays } = harness();
    queue.push('one');
    queue.push('two');
    await tick();
    syntheses.get('one')?.resolve('clip-one');
    await tick();
    expect(queue.isSpeaking).toBe(true);
    expect(log).toEqual(['prepare one', 'prepare two', 'play clip-one']);
    syntheses.get('two')?.resolve('clip-two');
    plays.get('clip-one')?.resolve();
    await tick();
    expect(log.at(-1)).toBe('play clip-two');
    queue.close();
    plays.get('clip-two')?.resolve();
    await queue.done;
    expect(queue.isSpeaking).toBe(false);
  });

  test('holds at most lookahead sentences beyond the one playing', async () => {
    const { queue, log, syntheses, plays } = harness(1);
    for (const text of ['a', 'b', 'c', 'd']) queue.push(text);
    await tick();
    syntheses.get('a')?.resolve('A');
    await tick();
    expect(log).toEqual(['prepare a', 'prepare b', 'play A']);
    syntheses.get('b')?.resolve('B');
    plays.get('A')?.resolve();
    await tick();
    expect(log).toEqual(['prepare a', 'prepare b', 'play A', 'prepare c', 'play B']);
  });

  test('lookahead 0 prepares a sentence only after the previous one played', async () => {
    const { queue, log, syntheses, plays } = harness(0);
    queue.push('a');
    queue.push('b');
    await tick();
    syntheses.get('a')?.resolve('A');
    await tick();
    expect(log).toEqual(['prepare a', 'play A']);
    plays.get('A')?.resolve();
    await tick();
    expect(log).toEqual(['prepare a', 'play A', 'prepare b']);
  });

  test('cancel in the middle of playing aborts it and every synthesis and plays nothing more', async () => {
    const { queue, log, syntheses, signals, discarded } = harness();
    queue.push('one');
    queue.push('two');
    queue.push('three');
    await tick();
    syntheses.get('one')?.resolve('clip-one');
    await tick();
    queue.cancel();
    expect(queue.isCancelled).toBe(true);
    expect(signals.get('play clip-one')?.aborted).toBe(true);
    expect(signals.get('prepare two')?.aborted).toBe(true);
    await queue.done;
    syntheses.get('two')?.resolve('clip-two');
    await tick();
    queue.push('four');
    await tick();
    expect(log).toEqual(['prepare one', 'prepare two', 'play clip-one']);
    expect(discarded).toEqual(['clip-two']);
  });

  test('done settles on cancel even when play ignores its signal', async () => {
    const { queue, syntheses } = harness();
    queue.push('one');
    await tick();
    syntheses.get('one')?.resolve('clip-one');
    await tick();
    queue.cancel();
    await queue.done;
    expect(queue.isSpeaking).toBe(false);
  });

  test('a sentence that fails to prepare or play is skipped and reported', async () => {
    const { queue, log, syntheses, plays, errors } = harness();
    queue.push('bad');
    queue.push('worse');
    queue.push('good');
    queue.close();
    await tick();
    syntheses.get('bad')?.reject(new Error('503'));
    await tick();
    syntheses.get('worse')?.resolve('clip-worse');
    await tick();
    plays.get('clip-worse')?.reject(new Error('device lost'));
    await tick();
    syntheses.get('good')?.resolve('clip-good');
    await tick();
    plays.get('clip-good')?.resolve();
    await queue.done;
    expect(errors).toEqual(['bad: Error: 503', 'worse: Error: device lost']);
    expect(log.filter((line) => line.startsWith('play'))).toEqual([
      'play clip-worse',
      'play clip-good',
    ]);
  });

  test('close finishes what is queued; blank text and pushes after close are ignored', async () => {
    const { queue, log, syntheses, plays } = harness();
    queue.push('   ');
    queue.push('last');
    queue.close();
    queue.push('late');
    await tick();
    syntheses.get('last')?.resolve('clip-last');
    await tick();
    plays.get('clip-last')?.resolve();
    await queue.done;
    expect(log).toEqual(['prepare last', 'play clip-last']);
  });

  test('an empty closed queue is done at once, and lookahead must be a non-negative integer', async () => {
    const queue = new SpeechQueue<string>({
      prepare: async (text) => text,
      play: async () => undefined,
    });
    queue.close();
    await queue.done;
    expect(
      () =>
        new SpeechQueue({
          prepare: async () => 1,
          play: async () => undefined,
          lookahead: -1,
        }),
    ).toThrow(RangeError);
  });
});
