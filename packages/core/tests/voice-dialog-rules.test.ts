import { describe, expect, test } from 'bun:test';
import {
  afterEcho,
  asksQuestion,
  countDialogRoleWords,
  createVoiceDialogBargeIn,
  createVoiceDialogSilence,
  cuttableReply,
  DEFAULT_VOICE_DIALOG_TIMING,
  dialogWordsOf,
  heardReplyLines,
  isEchoOf,
  isGreetingOverlapHello,
  resolveTurnOverActive,
  stripDialogRemarks,
  takeDialogPhrases,
  turnOverAnswer,
  type VoiceDialogAnswerSpeech,
  type VoiceDialogDecision,
  type VoiceDialogLine,
} from '../src/entrypoints/voice';

const ANSWER_AT = 1_000_000;
const NOW = ANSWER_AT + 5_000;

function makeAnswerSpeech(said = 'How much does a standard service cost?') {
  const calls = { pause: 0, resume: 0, cancel: 0 };
  const speech: VoiceDialogAnswerSpeech = {
    said,
    audible: true,
    paused: false,
    marks: {
      firstText: null,
      firstPhrase: null,
      firstAudio: null,
      firstToLine: ANSWER_AT,
      firstPlayed: null,
    },
    done: Promise.resolve({
      spoken: '',
      said: '',
      interrupted: false,
      error: null,
      voiceFailed: false,
    }),
    push: () => undefined,
    end: () => undefined,
    release: () => undefined,
    pause: () => {
      calls.pause += 1;
    },
    resume: () => {
      calls.resume += 1;
    },
    cancel: () => {
      calls.cancel += 1;
    },
  };
  return { speech, calls };
}

const far = (text: string): VoiceDialogLine => ({ role: 'far-end', text });

describe('live conversation text cutting, remarks, and lexical echo', () => {
  test('cuts sentences immediately, first clause early, long clauses at commas, and unpunctuated spans at spaces', () => {
    expect(takeDialogPhrases('Good morning! I am calling', true)).toEqual({
      phrases: ['Good morning!'],
      rest: 'I am calling',
    });
    expect(takeDialogPhrases('Are you there? Yes. Great', false)).toEqual({
      phrases: ['Are you there?', 'Yes.'],
      rest: 'Great',
    });
    expect(takeDialogPhrases('The price is 2.5 thousand', false).phrases).toEqual([]);
    expect(takeDialogPhrases('Hello everyone, this is Alex', true).phrases).toEqual([
      'Hello everyone,',
    ]);
    expect(takeDialogPhrases('Hello everyone, this is Alex', false).phrases).toEqual([]);
    const long = `${'word '.repeat(10)}and more, later`;
    expect(takeDialogPhrases(long, false).phrases).toEqual([
      `${'word '.repeat(10)}and more,`,
    ]);
    const unpunctuated = 'longword '.repeat(40);
    const cut = takeDialogPhrases(unpunctuated, false);
    expect(cut.phrases.length).toBeGreaterThan(0);
    expect(cut.phrases.every((phrase) => phrase.length <= 180)).toBe(true);
    expect(`${cut.phrases.join(' ')} ${cut.rest}`.trim()).toBe(unpunctuated.trim());
    // Custom phrase-cutting thresholds are honored.
    expect(
      takeDialogPhrases('Short, rest', true, { firstClauseMinChars: 5 }).phrases,
    ).toEqual(['Short,']);
  });

  test('strips stage remarks, holds unclosed remarks until complete, drops them on final, and keeps emphasis words', () => {
    expect(
      stripDialogRemarks('[The line is silent for a moment.] Yes, speaking.', false),
    ).toEqual({
      speak: ' Yes, speaking.',
      held: '',
    });
    expect(stripDialogRemarks('(no text)', true).speak.trim()).toBe('');
    expect(stripDialogRemarks('Okay. [Pause. Then', false)).toEqual({
      speak: 'Okay. ',
      held: '[Pause. Then',
    });
    expect(stripDialogRemarks('Okay. [Pause. Then', true)).toEqual({
      speak: 'Okay. ',
      held: '',
    });
    expect(stripDialogRemarks('That is **fifteen** dollars.', true).speak).toBe(
      'That is fifteen dollars.',
    );
    expect(asksQuestion('Are you free tomorrow?')).toBe(true);
    expect(asksQuestion('Are you free tomorrow？')).toBe(true);
    expect(asksQuestion('Thank you.')).toBe(false);
  });

  test('distinguishes returning echo from live human speech, supports custom function words, and strips echoed prefixes', () => {
    const agent = 'We have openings on Thursday at five and six in the evening.';
    expect(isEchoOf('openings on Thursday', agent)).toBe(true);
    expect(isEchoOf('openings Thursday', agent)).toBe(true);
    expect(isEchoOf('hold on one second please', agent)).toBe(false);
    expect(isEchoOf('Thursday is too expensive', agent)).toBe(false);
    expect(isEchoOf('anything', '')).toBe(false);
    // Shared function words alone are never echo.
    expect(
      isEchoOf('It will take', 'Great, how long will the repair take roughly?'),
    ).toBe(false);
    expect(isEchoOf('It is in', 'Is it in stock today?')).toBe(false);
    expect(isEchoOf('On the phone', 'Can we do it on the call, or by phone?')).toBe(
      false,
    );
    // Scattered out-of-order matches are not echo.
    expect(isEchoOf('evening openings not in', agent)).toBe(false);
    // Single digits and function words are never echo; long content words are.
    expect(isEchoOf('4PM.', 'We can do 4PM today.')).toBe(false);
    expect(isEchoOf('yes', 'Yes, we can book that.')).toBe(false);
    expect(isEchoOf('Thursday', agent)).toBe(true);

    // Custom extraFunctionWords parameter works for other languages (e.g. German).
    expect(
      isEchoOf('es wird dauern', 'Wie lange wird die Reparatur dauern?', {
        extraFunctionWords: ['es', 'wird', 'die'],
      }),
    ).toBe(false);

    // Hyphenated and apostrophe words count as single tokens.
    expect(dialogWordsOf('Uh-huh, it’s fine!')).toEqual(['uh-huh', 'it’s', 'fine']);
    expect(countDialogRoleWords([far('Uh-huh.'), { role: 'note', text: 'DTMF 1' }])).toBe(
      1,
    );

    // Echoed prefix stripping preserves the speaker's own interruption and punctuation.
    const answer = 'I can offer Thursday afternoon.';
    expect(afterEcho('I-', answer, true)).toBe('');
    expect(afterEcho('I', answer, false)).toBe('I');
    expect(afterEcho('I can wait.', answer, true)).toBe('I can wait.');
    expect(afterEcho('I can offer Thursday afternoon. Stop!', answer, false)).toBe(
      'Stop!',
    );
    expect(afterEcho('Thursday afternoon is fine.', answer, false)).toBe(
      'Thursday afternoon is fine.',
    );
    expect(afterEcho('Thursday afternoon. Hold on!', answer, false)).toBe('Hold on!');
    expect(afterEcho('I can offer Thursday afternoon hold on', answer, true)).toBe(
      'hold on',
    );
    expect(afterEcho('I can offer Thurs-', answer, true)).toBe('');

    // Partial cut-off trailing word matches the agent's word it begins.
    const prompt = 'How much does a classic back massage cost?';
    expect(isEchoOf('How much does a clas-', prompt)).toBe(true);
    expect(isEchoOf('classic ba', prompt)).toBe(true);
    expect(isEchoOf('classic zz', prompt)).toBe(false);
    expect(isEchoOf('ba', prompt)).toBe(false);
  });
});

describe('simultaneous floor arbitration and barge-in rules', () => {
  function side(keepsFloor: boolean, overrides?: { holdMs?: number }) {
    const decisions: VoiceDialogDecision[] = [];
    const bargeIn = createVoiceDialogBargeIn({
      timing: {
        ...DEFAULT_VOICE_DIALOG_TIMING,
        ...(overrides?.holdMs !== undefined && { bargeInHoldMs: overrides.holdMs }),
      },
      keepsFloor,
      onAirAt: (atMs, tailMs) => atMs >= ANSWER_AT && atMs <= NOW + tailMs,
      onDecision: (decision) => decisions.push(decision),
      extraBackchannelWords: ['jawohl'],
      drawnSingleLetterBackchannels: ['a'],
    });
    const { speech, calls } = makeAnswerSpeech();
    const voice = (beganMs: number, foundMs: number, going = false) =>
      bargeIn.sound(speech, {
        atMs: ANSWER_AT + beganMs,
        foundAtMs: ANSWER_AT + beganMs + foundMs,
        going,
      });
    return { bargeIn, speech, calls, decisions, voice };
  }

  test('simultaneous start keeps floor for initiator up to floorKeepMs and yields for receiver', () => {
    const caller = side(true);
    const callee = side(false);
    caller.voice(150, 40);
    callee.voice(150, 40);
    expect(caller.calls.pause).toBe(0);
    expect(caller.decisions.map((d) => d.action)).toEqual(['floor-kept']);
    expect(callee.calls.pause).toBe(1);
    caller.voice(150, DEFAULT_VOICE_DIALOG_TIMING.floorKeepMs - 50, true);
    expect(caller.calls.pause).toBe(0);
    caller.voice(150, DEFAULT_VOICE_DIALOG_TIMING.floorKeepMs + 50, true);
    expect(caller.calls.pause).toBe(1);
    expect(caller.decisions.at(-1)).toMatchObject({
      action: 'pause',
      detail: { floor: 'given-way' },
    });
    caller.bargeIn.release();
    callee.bargeIn.release();
  });

  test('words of a yielding simultaneous start stay kept and follow after spoke()', () => {
    const caller = side(true);
    caller.voice(150, 40);
    expect(caller.bargeIn.over(caller.speech, 'Hel-', false)).toBe('kept');
    expect(caller.bargeIn.over(caller.speech, 'Hello there', true)).toBe('kept');
    const heard = [far('Hello there')];
    expect(caller.bargeIn.turnEnded(caller.speech, heard)).toBe('resumed');
    expect(heard).toEqual([]);
    expect(caller.calls.pause).toBe(0);
    expect(caller.bargeIn.spoke(caller.speech.said)).toEqual([far('Hello there')]);
  });

  test('late interruption cuts caller, disproved sound does not re-pause, and backchannels/phantom interims resume', async () => {
    // Late voice cuts even the initiator.
    const caller = side(true);
    caller.voice(DEFAULT_VOICE_DIALOG_TIMING.simultaneousStartMs + 300, 40);
    expect(caller.calls.pause).toBe(1);
    expect(caller.bargeIn.over(caller.speech, 'Wait please', true)).toBe('interrupt');

    // Sound that paused with no word after it does not re-pause the same answer.
    const callee = side(false, { holdMs: 20 });
    callee.voice(1_000, 40);
    await Bun.sleep(45);
    expect(callee.calls).toEqual({ pause: 1, resume: 1, cancel: 0 });
    callee.voice(1_200, 40, true);
    expect(callee.calls).toEqual({ pause: 1, resume: 1, cancel: 0 });

    // Drawn hum, custom backchannel, and phantom interim resume while preserving non-far-end notes.
    const bc = side(false);
    expect(bc.bargeIn.over(bc.speech, 'm-m-m', false)).toBe('paused');
    const heardBc = [far('m-m-m'), { role: 'note', text: 'DTMF 1' }];
    expect(bc.bargeIn.turnEnded(bc.speech, heardBc)).toBe('resumed');
    expect(heardBc).toEqual([{ role: 'note', text: 'DTMF 1' }]);

    expect(bc.bargeIn.over(bc.speech, 'a-a-a', false)).toBe('paused');
    const heardDrawn = [far('a-a-a')];
    expect(bc.bargeIn.turnEnded(bc.speech, heardDrawn)).toBe('resumed');
    expect(heardDrawn).toEqual([]);

    expect(bc.bargeIn.over(bc.speech, 'jawohl', false)).toBe('paused');
    const heardCustom = [far('jawohl')];
    expect(bc.bargeIn.turnEnded(bc.speech, heardCustom)).toBe('resumed');

    // Substantive single-word reply interrupts even after hold timeout resumed speech.
    const sub = side(false, { holdMs: 20 });
    expect(sub.bargeIn.over(sub.speech, '4PM.', true)).toBe('paused');
    await Bun.sleep(45);
    expect(sub.calls.resume).toBe(1);
    expect(sub.bargeIn.turnEnded(sub.speech, [far('4PM.')])).toBe('interrupt');

    // Echo stripping respects echoTailMs and voiceless() emits telemetry without pausing.
    expect(
      bc.bargeIn.farWords(
        {
          text: 'How much does a standard service cost? Stop!',
          final: true,
          startAtMs: NOW + 100,
        },
        bc.speech.said,
      ),
    ).toBe('Stop!');
    bc.bargeIn.voiceless('standard service', false);
    expect(bc.decisions.at(-1)).toMatchObject({ subsystem: 'echo', action: 'no-voice' });
    bc.bargeIn.release();
    callee.bargeIn.release();
    sub.bargeIn.release();
  });

  test('cuttableReply excludes greetings, farewells, inaudible answers, and ending conversations', () => {
    const { speech } = makeAnswerSpeech();
    const active = {
      kind: 'answer',
      speech,
      abort: new AbortController(),
      superseded: false,
      early: [],
    };
    expect(cuttableReply(active, false)).toBe(active);
    expect(cuttableReply(active, true)).toBeNull();
    expect(cuttableReply({ ...active, kind: 'greeting' }, false)).toBeNull();
    expect(cuttableReply({ ...active, kind: 'farewell' }, false)).toBeNull();
    expect(
      cuttableReply({ ...active, speech: { ...speech, audible: false } }, false),
    ).toBeNull();
  });
});

describe('turn-over arbitration and spoken-only history projection', () => {
  test('absorbs greeting-overlap hellos, supersedes unheard replies, queues early words, and records only spoken text', () => {
    expect(isGreetingOverlapHello([far('Hello?')])).toBe(true);
    expect(isGreetingOverlapHello([far('Good afternoon')])).toBe(true);
    expect(isGreetingOverlapHello([far('What do you need?')])).toBe(false);
    expect(
      isGreetingOverlapHello([far('Guten Tag')], {
        extraTwoWordPhrases: ['guten tag'],
      }),
    ).toBe(true);

    const { speech, calls } = makeAnswerSpeech();
    const history: VoiceDialogLine[] = [];
    const greetingEarly: VoiceDialogLine[] = [];
    const greetingActive = {
      kind: 'greeting',
      speech,
      abort: new AbortController(),
      superseded: false,
      early: greetingEarly,
    };
    const heardHello = [far('Hello')];
    expect(
      resolveTurnOverActive({
        active: greetingActive,
        started: true,
        replyWanted: false,
        minWords: 2,
        heard: heardHello,
        history,
      }),
    ).toBe(false);
    expect(history).toEqual([far('Hello')]);
    expect(heardHello).toEqual([]);

    // Unheard non-greeting reply superseded on >= minWords.
    const unheardEarly: VoiceDialogLine[] = [];
    const unheard = {
      kind: 'answer',
      speech: { ...speech, audible: false },
      abort: new AbortController(),
      superseded: false,
      early: unheardEarly,
    };
    expect(turnOverAnswer(unheard, 2, 2)).toBe('replaces');
    expect(turnOverAnswer(unheard, 1, 2)).toBe('before');
    expect(
      resolveTurnOverActive({
        active: unheard,
        started: true,
        replyWanted: false,
        minWords: 2,
        heard: [far('Actually cancel that')],
        history,
      }),
    ).toBe(true);
    expect(unheard.superseded).toBe(true);
    expect(unheard.abort.signal.aborted).toBe(true);
    expect(calls.cancel).toBe(1);

    // heardReplyLines projects ONLY spoken text when interrupted, never the unheard tail.
    const cutProjection = heardReplyLines('answer', [far('Price?')], [], {
      spoken: 'The consultation costs',
      said: 'The consultation costs thirty dollars and includes a follow-up.',
      interrupted: true,
      error: null,
      voiceFailed: false,
    });
    expect(cutProjection).toEqual({
      lines: [far('Price?'), { role: 'agent', text: 'The consultation costs —' }],
      text: 'The consultation costs',
      cut: true,
      silentReprompt: false,
    });

    const silentReprompt = heardReplyLines('reprompt', [], [], {
      spoken: '',
      said: '',
      interrupted: false,
      error: null,
      voiceFailed: false,
    });
    expect(silentReprompt).toEqual({
      lines: [],
      text: '',
      cut: false,
      silentReprompt: true,
    });
  });
});

describe('two-strike silence timer with bounded VAD and progressing-interim extensions', () => {
  test('fires reprompt then farewell, extends once on VAD, and caps progressing interims', async () => {
    const timeouts: string[] = [];
    const decisions: VoiceDialogDecision[] = [];
    let now = 1_000;
    const silence = createVoiceDialogSilence({
      timing: {
        silenceRepromptMs: 30,
        silenceHangupMs: 30,
        silenceSpeechGraceMs: 25,
        silenceActiveSpeechMaxMs: 45,
      },
      monoNow: () => now,
      canFire: () => true,
      onTimeout: (kind) => timeouts.push(kind),
      onDecision: (decision) => decisions.push(decision),
    });

    silence.arm();
    expect(silence.armed).toBe(true);
    now += 20;
    silence.noteActivity();
    // Second VAD does not extend again.
    now += 10;
    silence.noteActivity();
    expect(decisions.filter((d) => d.action === 'extend-vad')).toHaveLength(1);

    // Progressing interims extend up to silenceActiveSpeechMaxMs, stagnant ones do not.
    now += 10;
    silence.noteInterim('hello');
    silence.noteInterim('hello');
    now += 20;
    silence.noteInterim('hello I would like');
    now += 30;
    silence.noteInterim('hello I would like to book tomorrow');
    expect(decisions.some((d) => d.action === 'cap-reached')).toBe(true);

    await Bun.sleep(60);
    expect(timeouts).toEqual(['reprompt']);

    // Strike 2 fires farewell.
    silence.arm();
    await Bun.sleep(50);
    expect(timeouts).toEqual(['reprompt', 'farewell']);

    // Reset restores strike 1.
    silence.reset();
    silence.arm();
    await Bun.sleep(50);
    expect(timeouts).toEqual(['reprompt', 'farewell', 'reprompt']);
    silence.clear();
  });
});
