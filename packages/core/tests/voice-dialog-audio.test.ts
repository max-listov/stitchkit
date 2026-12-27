import { describe, expect, test } from 'bun:test';
import { AgentProviderError } from '../src/entrypoints/agent-runtime';
import { AppError } from '../src/entrypoints/contract';
import {
  createDoubleTalkDetector,
  createPhraseDialogVoice,
  createVoiceDialogSpeech,
  DOUBLE_TALK_BLOCK_MS,
  isRetryableVoiceError,
  levelAt,
  pcm16Bytes,
  pcm16Samples,
  rmsOf,
  type VoiceAudioPlayResult,
  type VoiceAudioSink,
  type VoiceDialogVoice,
  type VoiceDialogVoiceHandlers,
  type VoiceDialogVoiceSession,
  withVoiceDialogFailover,
} from '../src/entrypoints/voice';

async function waitUntil(
  predicate: () => boolean,
  label = 'condition',
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function fakeAudioSink(
  options: { readonly manual?: boolean; readonly rate?: number } = {},
) {
  const voiceSampleRate = options.rate ?? 48_000;
  const pieces: Int16Array[] = [];
  const pending: Array<() => void> = [];
  let clears = 0;
  const sink: VoiceAudioSink & {
    readonly pieces: Int16Array[];
    cleared(): number;
    finishPiece(): boolean;
  } = {
    voiceSampleRate,
    pieces,
    cleared: () => clears,
    finishPiece() {
      const next = pending.shift();
      if (!next) return false;
      next();
      return true;
    },
    clearVoiceQueue() {
      clears += 1;
    },
    playPcm16(pcm16, signal): Promise<VoiceAudioPlayResult> {
      pieces.push(pcm16);
      if (!options.manual) {
        return Promise.resolve({ started: true, interrupted: signal.aborted });
      }
      return new Promise((resolve) => {
        let settled = false;
        const done = (interrupted: boolean) => {
          if (settled) return;
          settled = true;
          resolve({ started: true, interrupted });
        };
        const finish = () => done(false);
        signal.addEventListener(
          'abort',
          () => {
            const idx = pending.indexOf(finish);
            if (idx >= 0) pending.splice(idx, 1);
            done(true);
          },
          { once: true },
        );
        pending.push(finish);
      });
    },
  };
  return sink;
}

function fakeStreamingVoice(
  options: {
    readonly samplesPerChar?: number;
    readonly failFrom?: { readonly phrase: number; readonly error: Error };
  } = {},
) {
  const samplesPerChar = options.samplesPerChar ?? 48;
  const said: Array<{ readonly text: string; readonly newTurn: boolean }> = [];
  let openCount = 0;
  let voicedCount = 0;
  const voice: VoiceDialogVoice & {
    readonly said: Array<{ readonly text: string; readonly newTurn: boolean }>;
    opened(): number;
    voiced(): number;
  } = {
    said,
    opened: () => openCount,
    voiced: () => voicedCount,
    async open(handlers, openOptions) {
      openCount += 1;
      let closed = false;
      let next = 1;
      return {
        get closed() {
          return closed;
        },
        language: openOptions?.language,
        say(text, sayOptions) {
          const utterance = next++;
          said.push({ text, newTurn: sayOptions.newTurn });
          const phraseIndex = said.length;
          queueMicrotask(() => {
            if (closed) return;
            if (options.failFrom && phraseIndex >= options.failFrom.phrase) {
              handlers.onError(options.failFrom.error);
              return;
            }
            const total = [...text].length * samplesPerChar;
            const half = Math.floor(total / 2);
            handlers.onAudio(utterance, pcm16Bytes(new Int16Array(half).fill(1)));
            handlers.onAudio(utterance, pcm16Bytes(new Int16Array(total - half).fill(2)));
            voicedCount += 1;
            handlers.onUtteranceEnd(utterance);
          });
          return utterance;
        },
        async close() {
          closed = true;
        },
      };
    },
  };
  return voice;
}

function manualVoice() {
  const { promise: handlers, resolve } =
    Promise.withResolvers<VoiceDialogVoiceHandlers>();
  const voice: VoiceDialogVoice = {
    async open(next) {
      let closed = false;
      let utterance = 0;
      return {
        get closed() {
          return closed;
        },
        say() {
          const id = ++utterance;
          queueMicrotask(() => resolve(next));
          return id;
        },
        async close() {
          closed = true;
        },
      };
    },
  };
  return { voice, handlers };
}

describe('streaming speech playout, pause/resume rewind, spoken-text tracking, and language switching', () => {
  test('short pause within extendVoice resumes at exact sample; cancel during startup reports nothing heard', async () => {
    const source = manualVoice();
    const line = fakeAudioSink({ manual: true });
    const rate = line.voiceSampleRate / 1_000;
    const extensions: Int16Array[] = [];
    const recorded: Int16Array[] = [];
    const air: number[] = [];
    const cuts: number[] = [];
    let clock = 1_000;
    const speech = createVoiceDialogSpeech({
      line: {
        ...line,
        extendVoice(pcm, signal) {
          if (signal.aborted) return false;
          extensions.push(pcm);
          return true;
        },
      },
      voice: source.voice,
      now: () => clock,
      onAgentAir: (_, at) => air.push(at),
      onAgentAirCut: (at) => cuts.push(at),
      onAgentAudio: (pcm) => recorded.push(pcm),
    });
    const answer = speech.begin({ hold: false });
    answer.push('One two three.');
    answer.end();
    const handlers = await source.handlers;
    handlers.onAudio(1, pcm16Bytes(new Int16Array(15 * rate).fill(1)));
    expect(answer.audible).toBe(false);
    expect(speech.onAirAt(1_000, 0)).toBe(false);
    clock += 10;
    handlers.onAudio(1, pcm16Bytes(new Int16Array(90 * rate).fill(2)));
    handlers.onAudio(1, pcm16Bytes(new Int16Array(150 * rate).fill(3)));
    expect(line.pieces.map((p) => p.length)).toEqual([105 * rate]);
    expect(extensions.map((p) => p.length)).toEqual([150 * rate]);
    expect(air).toEqual([1_010, 1_115]);
    clock += 125;
    answer.pause();
    handlers.onAudio(1, pcm16Bytes(new Int16Array(30 * rate).fill(4)));
    handlers.onUtteranceEnd(1);
    clock += 50;
    answer.resume();
    await waitUntil(() => line.pieces.length === 2, 'resumed piece');
    expect(cuts).toEqual([1_135]);
    expect(air).toEqual([1_010, 1_115, 1_185]);
    const tail = line.pieces[1];
    expect(tail?.length).toBe(160 * rate);
    expect(tail?.[130 * rate - 1]).toBe(3);
    expect(tail?.[130 * rate]).toBe(4);
    expect(line.finishPiece()).toBe(true);
    expect(await answer.done).toMatchObject({ spoken: 'One two three.', error: null });
    expect(recorded.map((p) => p.length)).toEqual([125 * rate, 160 * rate]);
    await speech.close();

    // Cancelling during startup never reports buffered audio as heard.
    const s2 = manualVoice();
    const l2 = fakeAudioSink({ manual: true });
    const sp2 = createVoiceDialogSpeech({
      line: { ...l2, extendVoice: () => true },
      voice: s2.voice,
      now: () => 1_000,
    });
    const a2 = sp2.begin({ hold: false });
    a2.push('One two three.');
    a2.end();
    const h2 = await s2.handlers;
    h2.onAudio(1, pcm16Bytes(new Int16Array(15 * rate).fill(1)));
    a2.cancel();
    h2.onAudio(1, pcm16Bytes(new Int16Array(150 * rate).fill(2)));
    h2.onUtteranceEnd(1);
    expect(await a2.done).toMatchObject({ spoken: '', interrupted: true });
    expect(l2.pieces).toEqual([]);
    await sp2.close();
  });

  test('long pause restarts the cut phrase; cancelling while paused reports only what played; line cut truncates spoken text', async () => {
    const first = 'First phrase of answer.';
    const second = 'Second phrase of answer.';
    const perMs = 48;
    const samplesOf = (text: string) => [...text].length * perMs;

    async function setupOnAir() {
      let clock = 1_000;
      const voice = fakeStreamingVoice({ samplesPerChar: perMs });
      const line = fakeAudioSink({ manual: true });
      const speech = createVoiceDialogSpeech({ voice, line, now: () => clock });
      const answer = speech.begin({ hold: true });
      answer.push(`${first} ${second}`);
      answer.end();
      await waitUntil(() => voice.voiced() === 2, 'two phrases voiced');
      answer.release();
      await waitUntil(() => line.pieces.length === 1, 'first piece played');
      let settled = false;
      void answer.done.then(() => {
        settled = true;
      });
      return {
        answer,
        line,
        speech,
        settled: () => settled,
        advance: (ms: number) => {
          clock += ms;
        },
        playOut: async () => {
          await waitUntil(() => {
            line.finishPiece();
            return settled;
          }, 'playout settled');
          return answer.done;
        },
      };
    }

    // Long pause restarts the second phrase from its start.
    const longPause = await setupOnAir();
    longPause.advance(samplesOf(first) / perMs + 5);
    longPause.answer.pause();
    longPause.advance(500);
    longPause.answer.resume();
    await waitUntil(() => longPause.line.pieces.length === 2, 'restarted phrase');
    expect(longPause.line.pieces[1]?.length).toBe(samplesOf(second));
    expect((await longPause.playOut()).spoken).toBe(`${first} ${second}`);
    await longPause.speech.close();

    // Cancelled while paused reports only the first phrase (what was actually heard).
    const cancelled = await setupOnAir();
    cancelled.advance(samplesOf(first) / perMs + 2);
    cancelled.answer.pause();
    await Bun.sleep(25);
    expect(cancelled.settled()).toBe(false);
    cancelled.answer.cancel();
    const done = await cancelled.answer.done;
    expect(done.interrupted).toBe(true);
    expect(done.spoken).toBe(first);
    expect(done.said).toBe(`${first} ${second}`);
    await cancelled.speech.close();

    // Audio sink dropping mid-answer ends it as cut where it dropped.
    const source = manualVoice();
    const losses: Array<() => void> = [];
    const cutAt: number[] = [];
    let clock = 1_000;
    const dropSpeech = createVoiceDialogSpeech({
      line: {
        voiceSampleRate: 48_000,
        clearVoiceQueue() {
          // No queued buffer on this synthetic sink.
        },
        playPcm16() {
          return new Promise((resolve) => {
            losses.push(() => resolve({ started: true, interrupted: true }));
          });
        },
      },
      voice: source.voice,
      now: () => clock,
      onAgentAirCut: (at) => cutAt.push(at),
    });
    const dropAnswer = dropSpeech.begin({ hold: false });
    dropAnswer.push('Yes, the consultation costs thirty dollars total.');
    dropAnswer.end();
    const dropHandlers = await source.handlers;
    dropHandlers.onAudio(1, pcm16Bytes(new Int16Array(400 * perMs).fill(1)));
    await waitUntil(() => losses.length === 1, 'piece started');
    clock += 100;
    losses[0]?.();
    dropHandlers.onUtteranceEnd(1);
    const dropDone = await dropAnswer.done;
    expect(dropDone.interrupted).toBe(true);
    expect(dropDone.spoken.length).toBeLessThan(dropDone.said.length);
    expect(cutAt).toEqual([1_100]);
    await dropSpeech.close();
  });

  test('stall watchdog prevents hanging answers and language switches open a new session cleanly', async () => {
    const muteVoice: VoiceDialogVoice = {
      async open() {
        let next = 0;
        return {
          closed: false,
          say: () => ++next,
          async close() {
            // No underlying connection to close.
          },
        };
      },
    };
    const line = fakeAudioSink();
    const speech = createVoiceDialogSpeech({
      voice: muteVoice,
      line,
      now: Date.now,
      stallMs: 35,
    });
    const answer = speech.begin({ hold: false });
    answer.push('Hello there.');
    answer.end();
    const done = await answer.done;
    expect(done.error?.message).toContain('The voice sent nothing');
    expect(done.voiceFailed).toBe(false);
    await speech.close();

    // Language switch fires onLanguageSwitch and opens a fresh session in the target language.
    const openedLanguages: Array<string | null | undefined> = [];
    const switches: Array<{ from: string | null; to: string | null }> = [];
    const baseVoice = fakeStreamingVoice();
    const multiVoice: VoiceDialogVoice = {
      open(handlers, openOptions) {
        openedLanguages.push(openOptions?.language);
        return baseVoice.open(handlers, openOptions);
      },
    };
    const langSpeech = createVoiceDialogSpeech({
      voice: multiVoice,
      line: fakeAudioSink(),
      now: Date.now,
      initialLanguage: 'en',
      selectLanguage: (text) => (text.includes('Bonjour') ? 'fr' : 'en'),
      onLanguageSwitch: (change) => switches.push(change),
    });
    await langSpeech.warm();
    const firstAns = langSpeech.begin({ hold: false });
    firstAns.push('Bonjour, comment allez-vous?');
    firstAns.end();
    expect((await firstAns.done).error).toBeNull();
    expect(openedLanguages).toEqual(['en', 'fr']);
    expect(switches).toEqual([{ from: 'en', to: 'fr' }]);
    await langSpeech.close();
  });
});

describe('phrase voice retries and primary-to-fallback voice failover', () => {
  const REFUSED = new Error('Primary voice refused (quota_exceeded)');
  const BAD_GATEWAY = new AgentProviderError('Provider returned error', {
    provider: 'openrouter',
    statusCode: 502,
  });

  function listener() {
    const audio: Array<{ utterance: number; bytes: number }> = [];
    const ends: number[] = [];
    const errors: string[] = [];
    const handlers: VoiceDialogVoiceHandlers = {
      onAudio: (utterance, bytes) => audio.push({ utterance, bytes: bytes.byteLength }),
      onUtteranceEnd: (utterance) => ends.push(utterance),
      onError: (error) => errors.push(error.message),
    };
    return { audio, ends, errors, handlers };
  }

  function drivenVoice() {
    const said: string[] = [];
    let handlers: VoiceDialogVoiceHandlers | null = null;
    let closed = false;
    const voice: VoiceDialogVoice = {
      async open(next) {
        handlers = next;
        const session: VoiceDialogVoiceSession = {
          get closed() {
            return closed;
          },
          say(text) {
            said.push(text);
            return said.length;
          },
          async close() {
            closed = true;
          },
        };
        return session;
      },
    };
    return {
      voice,
      said,
      driven: () => {
        if (!handlers) throw new Error('Voice was never opened');
        return handlers;
      },
      isClosed: () => closed,
    };
  }

  test('fails over owed phrases to fallback, ends begun phrase cleanly, and combines errors if fallback fails', async () => {
    const primary = drivenVoice();
    const fallback = fakeStreamingVoice();
    const failovers: string[] = [];
    const voice = withVoiceDialogFailover(primary.voice, fallback, (error) =>
      failovers.push(error.message),
    );
    const heard = listener();
    const session = await voice.open(heard.handlers);
    const first = session.say('First.', { newTurn: true });
    const second = session.say('Second.', { newTurn: false });
    primary.driven().onAudio(1, new Uint8Array(4));
    primary.driven().onError(REFUSED);
    // Late audio from the failed primary is ignored.
    primary.driven().onAudio(2, new Uint8Array(4));
    expect(heard.ends).toEqual([first]);
    await waitUntil(() => heard.ends.length === 2, 'fallback replayed second phrase');
    expect(heard.ends).toEqual([first, second]);
    expect(fallback.said.map((p) => p.text)).toEqual(['Second.']);
    expect(primary.isClosed()).toBe(true);
    // Next session opens fallback directly; failover reported once.
    await voice.open(listener().handlers);
    expect(fallback.opened()).toBe(2);
    expect(failovers).toEqual([REFUSED.message]);

    // Fallback failing too reports both reasons with cause.
    const p2 = drivenVoice();
    const f2 = fakeStreamingVoice({
      failFrom: { phrase: 1, error: new Error('Fallback refused') },
    });
    const h2 = listener();
    const s2 = await withVoiceDialogFailover(p2.voice, f2, () => undefined).open(
      h2.handlers,
    );
    s2.say('First.', { newTurn: true });
    p2.driven().onError(REFUSED);
    await waitUntil(() => h2.errors.length === 1, 'both failed');
    expect(h2.errors).toEqual([
      `${REFUSED.message}; the fallback voice failed too: Fallback refused`,
    ]);
  });

  test('isRetryableVoiceError classifies transient vs terminal failures and createPhraseDialogVoice retries transient ones', async () => {
    expect(isRetryableVoiceError(BAD_GATEWAY)).toBe(true);
    expect(
      isRetryableVoiceError(new AgentProviderError('reset', { provider: 'openrouter' })),
    ).toBe(true);
    expect(isRetryableVoiceError(new DOMException('slow', 'TimeoutError'))).toBe(true);
    expect(isRetryableVoiceError(new TypeError('fetch failed'))).toBe(true);
    expect(
      isRetryableVoiceError(
        new AgentProviderError('rate', { provider: 'openrouter', statusCode: 429 }),
      ),
    ).toBe(false);
    expect(isRetryableVoiceError(new AppError('BAD_REQUEST', { message: 'limit' }))).toBe(
      false,
    );
    expect(isRetryableVoiceError(new Error('decoder failed'))).toBe(false);

    const asked: string[] = [];
    const voice = createPhraseDialogVoice(
      async (text) => {
        asked.push(text);
        const attempts = asked.filter((item) => item === text).length;
        if (text === 'Two.' && attempts <= 2) throw BAD_GATEWAY;
        if (text === 'refused') {
          throw new AgentProviderError('No credits', {
            provider: 'openrouter',
            statusCode: 402,
          });
        }
        return new Uint8Array([...text].length * 2);
      },
      { retryDelaysMs: [10, 15] },
    );
    const heard = listener();
    const session = await voice.open(heard.handlers);
    session.say('One.', { newTurn: true });
    session.say('Two.', { newTurn: false });
    await waitUntil(() => heard.ends.length === 2, 'retried phrase succeeded');
    expect(asked).toEqual(['One.', 'Two.', 'Two.', 'Two.']);

    session.say('refused', { newTurn: false });
    await waitUntil(() => heard.errors.length === 1, 'terminal error');
    expect(session.closed).toBe(true);
    expect(asked.filter((item) => item === 'refused')).toHaveLength(1);
  });
});

describe('acoustic double-talk detection and band-limited RMS levels', () => {
  const RATE = 16_000;
  const PER_BLOCK = (RATE * DOUBLE_TALK_BLOCK_MS) / 1000;

  function toneBlock(level: number, hz = 400, rate = RATE): Int16Array {
    const len = (rate * DOUBLE_TALK_BLOCK_MS) / 1000;
    const block = new Int16Array(len);
    for (let i = 0; i < len; i += 1) {
      block[i] = Math.round(
        Math.SQRT2 * level * 32768 * Math.sin((2 * Math.PI * hz * i) / rate),
      );
    }
    return block;
  }

  function makeFrame(samples: Int16Array, timestampMs: number, sampleRate = RATE) {
    return { timestampMs, sampleRate, pcm16: pcm16Bytes(samples) };
  }

  function syntheticVoice(blocks: number, seedInit = 7): number[] {
    let seed = seedInit;
    const draw = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const levels: number[] = [];
    for (let block = 0; block < blocks; block += 1) {
      levels.push(draw() < 0.8 ? 0.05 + 0.15 * draw() : 0);
    }
    return levels;
  }

  test('learns steady and late-tail echo without false triggers, detects real far-end speech, and relearns after delay shifts', () => {
    // Steady echo at 340 ms + late tail logged pattern + real far speech afterwards.
    const detector = createDoubleTalkDetector({ hearingRate: RATE });
    const lag = 340 / DOUBLE_TALK_BLOCK_MS;
    const learnBlocks = 400;
    const ours = syntheticVoice(learnBlocks, 7);
    const logged = learnBlocks + lag;
    const farLogged = [72, 83, 82, 102, 146, 309, 356, 261, 139, 165].map(
      (level) => level / 10_000,
    );
    const oursBefore = [0.118, 0.118, 0.118, 0.1706, 0.1706, 0.1706, 0.1706];
    ours.push(
      ...oursBefore.slice(1),
      ...Array<number>(20).fill(0.0406),
      ...Array<number>(40).fill(0),
    );
    const voiceAt = logged + 30;
    ours[learnBlocks - 1] = oursBefore[0] ?? 0;
    const onsets: number[] = [];
    for (let block = 0; block < ours.length; block += 1) {
      detector.sent(makeFrame(toneBlock(ours[block] ?? 0), block * DOUBLE_TALK_BLOCK_MS));
      const loggedAt = block - logged;
      const level =
        loggedAt >= 0 && loggedAt < farLogged.length
          ? (farLogged[loggedAt] ?? 0)
          : block >= voiceAt && block < voiceAt + 25
            ? 0.09
            : 0.15 * (ours[block - lag] ?? 0);
      if (
        detector.heard(makeFrame(toneBlock(level), block * DOUBLE_TALK_BLOCK_MS)) !== null
      ) {
        onsets.push(block);
      }
    }
    expect(detector.path()).toMatchObject({ kind: 'echo', delayMs: 340 });
    expect(onsets.filter((b) => b < voiceAt)).toEqual([]);
    expect(onsets.filter((b) => b >= voiceAt)).toHaveLength(1);
    expect((onsets[0] ?? Number.NaN) - voiceAt).toBeLessThanOrEqual(3);
    expect(detector.spokeSince(voiceAt * DOUBLE_TALK_BLOCK_MS)).toBe(true);
    expect(detector.recentLevels()).toHaveLength(10);

    // Delay shift from 480 ms to 320 ms relearns 320 ms cleanly.
    const shifting = createDoubleTalkDetector({ hearingRate: RATE });
    const shiftVoice = syntheticVoice(800, 19);
    const shiftOnsets: number[] = [];
    for (let block = 0; block < shiftVoice.length; block += 1) {
      shifting.sent(
        makeFrame(toneBlock(shiftVoice[block] ?? 0), block * DOUBLE_TALK_BLOCK_MS),
      );
      const currentLag = block < 200 ? 24 : 16; // 480 ms -> 320 ms
      const farLevel = 0.3 * (shiftVoice[block - currentLag] ?? 0);
      if (
        shifting.heard(makeFrame(toneBlock(farLevel), block * DOUBLE_TALK_BLOCK_MS)) !==
        null
      ) {
        shiftOnsets.push(block * DOUBLE_TALK_BLOCK_MS);
      }
    }
    expect(shifting.path()).toMatchObject({ kind: 'echo', delayMs: 320 });
    expect(shiftOnsets.filter((ms) => ms > 10_000)).toEqual([]);
  });

  test('learns no-echo lines, ignores 80 ms echo-canceller leak bursts, and measures 48 kHz voice in 16 kHz band', () => {
    const noEcho = createDoubleTalkDetector({ hearingRate: RATE });
    const ours = syntheticVoice(350, 31);
    const onsets: number[] = [];
    for (let block = 0; block < ours.length; block += 1) {
      noEcho.sent(makeFrame(toneBlock(ours[block] ?? 0), block * DOUBLE_TALK_BLOCK_MS));
      // 80 ms (4 blocks) leak burst every 50 blocks (1 s) must NOT trigger on no-echo line.
      const leaked = block >= 120 && block % 50 < 4 ? 0.04 : 0;
      const farSpeech = block >= 300 && block < 315 ? 0.12 : 0;
      const farLevel = Math.max(leaked, farSpeech);
      if (
        noEcho.heard(makeFrame(toneBlock(farLevel), block * DOUBLE_TALK_BLOCK_MS)) !==
        null
      ) {
        onsets.push(block);
      }
    }
    expect(noEcho.path()).toEqual({ kind: 'none' });
    expect(onsets.filter((b) => b < 300)).toEqual([]);
    expect(onsets.filter((b) => b >= 300)).toHaveLength(1);
    expect(noEcho.spokeSince(0)).toBe(true);

    // Band-limited level measurement: 1 kHz matches across 48 kHz and 16 kHz; 12 kHz is attenuated.
    const tone = (hz: number, rate: number) =>
      Int16Array.from({ length: rate / 10 }, (_, i) =>
        Math.round(16_000 * Math.sin((2 * Math.PI * hz * i) / rate)),
      );
    const at48 = levelAt(tone(1_000, 48_000), 48_000, 16_000);
    const at16 = levelAt(tone(1_000, 16_000), 16_000, 16_000);
    expect(Math.abs(at48 - at16) / at16).toBeLessThan(0.02);
    const full12k = levelAt(tone(12_000, 48_000), 48_000, 48_000);
    expect(levelAt(tone(12_000, 48_000), 48_000, 16_000)).toBeLessThan(full12k * 0.01);

    // Unaligned PCM16 bytes round-trip safely.
    const sample = new Int16Array([1000, -2000, 3000]);
    const padded = new Uint8Array(sample.byteLength + 1);
    padded.set(pcm16Bytes(sample), 1);
    expect([...pcm16Samples(padded.subarray(1))]).toEqual([1000, -2000, 3000]);
    expect(rmsOf(new Int16Array(0))).toBe(0);
    expect(PER_BLOCK).toBe(320);
  });
});
