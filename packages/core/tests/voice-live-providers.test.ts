import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createSpendGateway,
  mergeSpendReceipt,
  runWithSpendAttribution,
  SpendGatewayError,
  type SpendLedgerStore,
  type SpendRecord,
} from '../src/entrypoints/spend';
import {
  createVoiceDialogSpeech,
  type LiveSpeechSttEvent,
  type LiveSpeechTtsEvent,
  type VoiceAudioSink,
} from '../src/entrypoints/voice';
import { createDeepgramStreamOpener } from '../src/entrypoints/voice/deepgram';
import {
  createElevenLabsDialogueOpener,
  createElevenLabsDialogVoice,
  createElevenLabsScribeOpener,
  liveScribeKeyterms,
  normalizeScribeQueryLanguage,
  sanitizeElevenLabsKeyterms,
  transcribeWithElevenLabsScribe,
} from '../src/entrypoints/voice/elevenlabs';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: Array<string | Uint8Array> = [];
  private readonly openListeners: Array<() => void> = [];
  private readonly messageListeners: Array<(event: MessageEvent) => void> = [];
  private readonly errorListeners: Array<(event: Event) => void> = [];
  private readonly closeListeners: Array<(event: CloseEvent) => void> = [];

  addEventListener(
    ...args:
      | [type: 'open', listener: () => void]
      | [type: 'message', listener: (event: MessageEvent) => void]
      | [type: 'error', listener: (event: Event) => void]
      | [type: 'close', listener: (event: CloseEvent) => void]
  ): void {
    switch (args[0]) {
      case 'open':
        this.openListeners.push(args[1]);
        break;
      case 'message':
        this.messageListeners.push(args[1]);
        break;
      case 'error':
        this.errorListeners.push(args[1]);
        break;
      case 'close':
        this.closeListeners.push(args[1]);
        break;
    }
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    const event = new CloseEvent('close', { code, reason });
    for (const listener of [...this.closeListeners]) listener(event);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    for (const listener of [...this.openListeners]) listener();
  }

  receiveJson(payload: unknown): void {
    const event = new MessageEvent('message', { data: JSON.stringify(payload) });
    for (const listener of [...this.messageListeners]) listener(event);
  }

  emitClose(code: number, reason: string): void {
    this.readyState = FakeWebSocket.CLOSED;
    const event = new CloseEvent('close', { code, reason });
    for (const listener of [...this.closeListeners]) listener(event);
  }
}

function createMemorySpendLedger(): SpendLedgerStore & {
  readonly records: Map<string, SpendRecord>;
} {
  const records = new Map<string, SpendRecord>();
  return {
    records,
    async begin(attempt) {
      records.set(attempt.attemptId, { attempt });
    },
    async settle(receipt) {
      const existing = records.get(receipt.attemptId);
      if (!existing) return;
      records.set(receipt.attemptId, {
        ...existing,
        receipt: mergeSpendReceipt(existing.receipt, receipt),
      });
    },
  };
}

const TEST_ATTRIBUTION = {
  purpose: 'voice-live-test',
};

describe('accounted Deepgram live STT stream (stitchkit/voice/deepgram)', () => {
  test('preserves confirmed and partial words on abrupt disconnect, names reason, and settles spend', async () => {
    const ledger = createMemorySpendLedger();
    const gateway = createSpendGateway({
      store: ledger,
      providers: [
        {
          name: 'deepgram',
          origin: 'https://api.deepgram.com',
          headers: () => ({ Authorization: 'Token dg-secret-token-xyz' }),
        },
      ],
    });

    const opened: Array<{
      url: string;
      protocols: readonly string[];
      ws: FakeWebSocket;
    }> = [];
    const openDeepgram = createDeepgramStreamOpener({
      gateway,
      openWebSocket(url, protocols) {
        const ws = new FakeWebSocket();
        opened.push({ url, protocols, ws });
        queueMicrotask(() => ws.open());
        return ws;
      },
    });

    const events: LiveSpeechSttEvent[] = [];
    const errors: Error[] = [];
    const closeInfos: Array<{
      durationSec: number;
      requestId: string | null;
      reason: string | null;
      preservedText: string;
    }> = [];

    const socket = await runWithSpendAttribution(TEST_ATTRIBUTION, () =>
      openDeepgram({
        params: new URLSearchParams({ model: 'nova-3', encoding: 'linear16' }),
        onEvent: (event) => events.push(event),
        onError: (error) => errors.push(error),
        onClose: (info) => {
          closeInfos.push(info);
        },
      }),
    );

    expect(opened).toHaveLength(1);
    expect(opened[0]?.url).toStartWith('wss://api.deepgram.com/v1/listen?');
    expect(opened[0]?.protocols).toEqual(['token', 'dg-secret-token-xyz']);
    expect(opened[0]?.url).not.toContain('dg-secret-token-xyz');

    const ws = opened[0]?.ws;
    if (!ws) throw new Error('expected fake socket');

    socket.sendPcm16(new Uint8Array(640));
    ws.receiveJson({
      type: 'Results',
      start: 0,
      duration: 1.5,
      is_final: true,
      speech_final: true,
      channel: {
        detected_language: 'en',
        alternatives: [
          {
            transcript: 'Hello I need to book',
            confidence: 0.96,
            words: [
              { word: 'hello', punctuated_word: 'Hello', start: 0.1, end: 0.4 },
              { word: 'book', punctuated_word: 'book', start: 1.1, end: 1.4 },
            ],
          },
        ],
      },
      metadata: { request_id: 'dg-req-1' },
    });
    ws.receiveJson({
      type: 'Results',
      start: 1.5,
      duration: 0.7,
      is_final: false,
      speech_final: false,
      channel: {
        alternatives: [{ transcript: 'for tomorrow morning' }],
      },
    });

    // Abrupt network drop with secret echoed in close reason — secret must be scrubbed.
    ws.emitClose(1006, 'upstream reset dg-secret-token-xyz');
    await socket.close();

    expect(socket.closed).toBe(true);
    expect(socket.preservedText).toBe('Hello I need to book for tomorrow morning');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('code 1006');
    expect(errors[0]?.message).not.toContain('dg-secret-token-xyz');
    expect(errors[0]?.message).toContain('[REDACTED]');

    const closeInfo = closeInfos[0];
    expect(closeInfo).toMatchObject({
      durationSec: 2.2,
      requestId: 'dg-req-1',
      preservedText: 'Hello I need to book for tomorrow morning',
    });
    expect(closeInfo?.reason).toContain('code 1006');

    const errorEvent = events.find((e) => e.kind === 'error');
    const closeEvent = events.find((e) => e.kind === 'close');
    expect(errorEvent).toMatchObject({
      kind: 'error',
      provider: 'deepgram',
      preservedText: 'Hello I need to book for tomorrow morning',
    });
    expect(closeEvent).toMatchObject({
      kind: 'close',
      provider: 'deepgram',
      durationSec: 2.2,
      providerRequestId: 'dg-req-1',
      preservedText: 'Hello I need to book for tomorrow morning',
    });

    // Spend ledger recorded and settled the failed stream with observed duration and request id.
    const row = ledger.records.get(socket.attemptId);
    expect(row?.receipt?.outcome).toBe('failed');
    expect(row?.receipt?.facts.provider).toBe('deepgram');
    expect(row?.receipt?.facts.providerRequestId).toBe('dg-req-1');
    expect(row?.receipt?.facts.workUnit).toBe('seconds');
    expect(row?.receipt?.facts.workAmount).toBe(2.2);
    expect(row?.receipt?.facts.costStatus).toBe('unknown');
    expect(row?.receipt?.facts.failureMessage).not.toContain('dg-secret-token-xyz');
  });

  test('enforces SpendGateway admit before opening any WebSocket and records refusal', async () => {
    const ledger = createMemorySpendLedger();
    const gateway = createSpendGateway({
      store: ledger,
      admit: () => {
        throw new Error('monthly ceiling reached');
      },
      providers: [
        {
          name: 'deepgram',
          origin: 'https://api.deepgram.com',
          headers: () => ({ Authorization: 'Token dg-secret' }),
        },
      ],
    });
    let socketOpened = false;
    const openDeepgram = createDeepgramStreamOpener({
      gateway,
      openWebSocket() {
        socketOpened = true;
        return new FakeWebSocket();
      },
    });

    await expect(
      runWithSpendAttribution(TEST_ATTRIBUTION, () =>
        openDeepgram({ params: new URLSearchParams() }),
      ),
    ).rejects.toThrow(SpendGatewayError);
    expect(socketOpened).toBe(false);
    expect([...ledger.records.values()].map((r) => r.receipt?.outcome)).toEqual([
      'refused',
    ]);
  });
});

describe('accounted ElevenLabs Scribe realtime/HTTP STT and Dialogue live TTS (stitchkit/voice/elevenlabs)', () => {
  test('Scribe realtime authenticates via upgrade headers, preserves text on provider close, and settles audio seconds', async () => {
    const ledger = createMemorySpendLedger();
    const gateway = createSpendGateway({
      store: ledger,
      providers: [
        {
          name: 'elevenlabs',
          origin: 'https://api.elevenlabs.io',
          headers: () => ({ 'xi-api-key': 'el-secret-key-999' }),
        },
      ],
    });

    const opened: Array<{
      url: string;
      headers: Readonly<Record<string, string>>;
      ws: FakeWebSocket;
    }> = [];
    const openScribe = createElevenLabsScribeOpener({
      gateway,
      openWebSocket(url, headers) {
        const ws = new FakeWebSocket();
        opened.push({ url, headers, ws });
        queueMicrotask(() => ws.open());
        return ws;
      },
    });

    const events: LiveSpeechSttEvent[] = [];
    const socket = await runWithSpendAttribution(TEST_ATTRIBUTION, () =>
      openScribe({
        languageCode: 'en-US',
        secondaryLanguages: ['fr-FR', 'en'],
        keyterms: ['StitchKit', 'stitchkit', 'a', 'Voice'],
        onEvent: (event) => events.push(event),
      }),
    );

    expect(opened).toHaveLength(1);
    expect(opened[0]?.headers['xi-api-key']).toBe('el-secret-key-999');
    expect(opened[0]?.url).not.toContain('el-secret-key-999');
    expect(opened[0]?.url).toContain('language_code=en');
    expect(opened[0]?.url).toContain('secondary_languages=fr');
    expect(opened[0]?.url).toContain('keyterms=StitchKit');

    const ws = opened[0]?.ws;
    if (!ws) throw new Error('expected fake socket');

    // Send 1.5 seconds of 16 kHz mono PCM16 (48,000 bytes).
    socket.sendPcm16(new Uint8Array(48_000));
    socket.commit();
    ws.receiveJson({ message_type: 'session_started', session_id: 'el-sess-7' });
    ws.receiveJson({
      message_type: 'committed_transcript_with_timestamps',
      text: 'Book a table',
      language_code: 'en',
      words: [{ text: 'Book', start: 0.1, end: 0.4, type: 'word' }],
    });
    ws.receiveJson({ message_type: 'partial_transcript', text: 'for two people' });
    ws.receiveJson({
      message_type: 'commit_throttled',
      message: 'too frequent',
    });
    // Provider ends stream with 1000 after notice — reader must learn reason and keep words.
    ws.emitClose(1000, 'closing session');
    await socket.close();

    expect(socket.preservedText).toBe('Book a table for two people');
    const errorEvent = events.find((e) => e.kind === 'error');
    expect(errorEvent).toMatchObject({
      kind: 'error',
      provider: 'elevenlabs',
      preservedText: 'Book a table for two people',
    });
    if (errorEvent?.kind === 'error') {
      expect(errorEvent.reason).toContain('commit_throttled');
    }

    const row = ledger.records.get(socket.attemptId);
    expect(row?.receipt?.outcome).toBe('failed');
    expect(row?.receipt?.facts.providerRequestId).toBe('el-sess-7');
    expect(row?.receipt?.facts.workUnit).toBe('seconds');
    expect(row?.receipt?.facts.workAmount).toBe(1.5);
    expect(row?.receipt?.facts.costStatus).toBe('unknown');

    expect(normalizeScribeQueryLanguage('multi')).toBeUndefined();
    expect(normalizeScribeQueryLanguage('de-DE')).toBe('de');
    expect(liveScribeKeyterms(['Alpha', 'alpha', 'x', 'Beta\tTerm'])).toEqual([
      'Alpha',
      'Beta Term',
    ]);
  });

  test('Scribe HTTP retries once without keyterms on HTTP 422 and records spend through SpendGateway.fetchFor', async () => {
    const ledger = createMemorySpendLedger();
    let calls = 0;
    const gateway = createSpendGateway({
      store: ledger,
      providers: [
        {
          name: 'elevenlabs',
          origin: 'https://api.elevenlabs.io',
          headers: () => ({ 'xi-api-key': 'el-http-secret' }),
        },
      ],
      fetch: async (request) => {
        calls += 1;
        expect(request.headers.get('xi-api-key')).toBe('el-http-secret');
        if (calls === 1) {
          return new Response('bad keyterms', { status: 422 });
        }
        return new Response(
          JSON.stringify({
            text: 'Confirm appointment',
            language_code: 'en',
            words: [
              { text: 'Confirm', start: 0.1, end: 0.45, type: 'word' },
              { text: ' ', start: 0.45, end: 0.5, type: 'spacing' },
              { text: 'appointment', start: 0.5, end: 1.1, type: 'word' },
            ],
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'request-id': 'el-http-req-2',
            },
          },
        );
      },
    });

    expect(
      sanitizeElevenLabsKeyterms(['ok', 'ok', 'a', 'one two three four five six']),
    ).toEqual(['ok']);

    const result = await runWithSpendAttribution(TEST_ATTRIBUTION, () =>
      transcribeWithElevenLabsScribe({
        gateway,
        wavBytes: new Uint8Array([1, 2, 3, 4]),
        keyterms: ['Appointment'],
      }),
    );

    expect(calls).toBe(2);
    expect(result).toEqual({
      text: 'Confirm appointment',
      languageCode: 'en',
      words: [
        { text: 'Confirm', startMs: 100, endMs: 450 },
        { text: 'appointment', startMs: 500, endMs: 1100 },
      ],
      model: 'scribe_v2',
      requestId: 'el-http-req-2',
    });
    expect(ledger.records.size).toBe(2);
  });

  test('ElevenLabs Dialogue sends key in opening frame, refunds refused characters, settles spend, and plugs into VoiceDialogVoice', async () => {
    const ledger = createMemorySpendLedger();
    const gateway = createSpendGateway({
      store: ledger,
      providers: [
        {
          name: 'elevenlabs',
          origin: 'https://api.elevenlabs.io',
          headers: () => ({ 'xi-api-key': 'el-tts-secret-555' }),
        },
      ],
    });

    const opened: Array<{ url: string; ws: FakeWebSocket }> = [];
    const openDialogue = createElevenLabsDialogueOpener({
      gateway,
      openWebSocket(url) {
        const ws = new FakeWebSocket();
        opened.push({ url, ws });
        queueMicrotask(() => ws.open());
        return ws;
      },
    });

    const ttsEvents: LiveSpeechTtsEvent[] = [];
    const socket = await runWithSpendAttribution(TEST_ATTRIBUTION, () =>
      openDialogue({
        model: 'eleven_v4_turbo',
        voiceId: 'voice-1',
        outputFormat: 'pcm_16000',
        languageCode: 'en',
        onEvent: (event) => ttsEvents.push(event),
      }),
    );

    expect(opened[0]?.url).not.toContain('el-tts-secret-555');
    const ws = opened[0]?.ws;
    if (!ws) throw new Error('expected fake socket');
    expect(JSON.parse(String(ws.sent[0]))).toEqual({
      voices: ['voice-1'],
      xi_api_key: 'el-tts-secret-555',
    });

    const u1 = socket.say('Hello', { newTurn: true });
    const u2 = socket.say('Refused phrase', { newTurn: false });
    expect([u1, u2]).toEqual([1, 2]);
    ws.receiveJson({
      audio: Buffer.from(new Uint8Array([1, 0, 2, 0])).toString('base64'),
    });
    ws.receiveJson({ is_final_audio_for_turn: true });
    // Refuse second utterance — its 14 characters must be refunded from spend.
    ws.receiveJson({ error: 'quota_exceeded', message: 'out of credits' });
    ws.emitClose(1008, 'quota');
    await socket.close();

    expect(ttsEvents.map((e) => e.kind)).toEqual([
      'audio',
      'utterance-end',
      'error',
      'close',
    ]);
    const row = ledger.records.get(socket.attemptId);
    expect(row?.receipt?.outcome).toBe('failed');
    expect(row?.receipt?.facts.workUnit).toBe('characters');
    expect(row?.receipt?.facts.workAmount).toBe(5);
    expect(row?.receipt?.facts.failureCode).toBe('ELEVENLABS_STREAM_REFUSED');

    // Adapter plugs directly into createVoiceDialogSpeech from stitchkit/voice.
    const voice = createElevenLabsDialogVoice({
      openDialogue: (opts) =>
        runWithSpendAttribution(TEST_ATTRIBUTION, () => openDialogue(opts)),
      model: 'eleven_v4_turbo',
      voiceId: 'voice-1',
      outputFormat: 'pcm_16000',
    });
    const playedPieces: Int16Array[] = [];
    const sink: VoiceAudioSink = {
      voiceSampleRate: 16_000,
      clearVoiceQueue() {
        // Synthetic sink has no queue.
      },
      async playPcm16(pcm16) {
        playedPieces.push(pcm16);
        return { started: true, interrupted: false };
      },
    };
    const speech = createVoiceDialogSpeech({ voice, line: sink, now: Date.now });
    const answer = speech.begin({ hold: false });
    answer.push('Ready now.');
    answer.end();
    // Wait for second socket to open and drive one audio chunk + turn end.
    while (opened.length < 2) await Bun.sleep(5);
    const ws2 = opened[1]?.ws;
    if (!ws2) throw new Error('expected second socket');
    while (ws2.sent.length < 3) await Bun.sleep(5);
    ws2.receiveJson({ audio: Buffer.from(new Uint8Array(64)).toString('base64') });
    ws2.receiveJson({ is_final_audio_for_turn: true });
    const done = await answer.done;
    expect(done).toMatchObject({ spoken: 'Ready now.', error: null });
    expect(playedPieces).toHaveLength(1);
    await speech.close();
  });
});

describe('provider bundle isolation (apps without voice never pull provider code)', () => {
  test('non-voice bundle excludes Deepgram and ElevenLabs, and each provider entrypoint excludes the other', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sk-voice-bundle-proof-'));
    try {
      const entryRoot = path.resolve(import.meta.dir, '../src/entrypoints');
      const noVoiceEntry = path.join(dir, 'no-voice.ts');
      const deepgramEntry = path.join(dir, 'deepgram.ts');
      const elevenlabsEntry = path.join(dir, 'elevenlabs.ts');
      await writeFile(
        noVoiceEntry,
        `export { defineContract } from ${JSON.stringify(path.join(entryRoot, 'contract.ts'))};\n`,
      );
      await writeFile(
        deepgramEntry,
        `export { createDeepgramStreamOpener } from ${JSON.stringify(path.join(entryRoot, 'voice/deepgram.ts'))};\n`,
      );
      await writeFile(
        elevenlabsEntry,
        `export { createElevenLabsScribeOpener, createElevenLabsDialogueOpener } from ${JSON.stringify(path.join(entryRoot, 'voice/elevenlabs.ts'))};\n`,
      );

      const bundleOf = async (entrypoint: string) => {
        const result = await Bun.build({
          entrypoints: [entrypoint],
          target: 'bun',
          external: ['zod', 'ky'],
        });
        expect(result.success).toBe(true);
        const output = result.outputs[0];
        if (!output) throw new Error('missing bundle output');
        const text = await output.text();
        return { bytes: text.length, text };
      };

      const noVoice = await bundleOf(noVoiceEntry);
      const deepgram = await bundleOf(deepgramEntry);
      const elevenlabs = await bundleOf(elevenlabsEntry);

      expect(noVoice.text).not.toContain('/v1/listen');
      expect(noVoice.text).not.toContain('/v1/speech-to-text/realtime');
      expect(noVoice.text).not.toContain('/v1/text-to-dialogue/stream-input');
      expect(noVoice.text).not.toContain('createDeepgramStreamOpener');
      expect(noVoice.text).not.toContain('createElevenLabsScribeOpener');

      expect(deepgram.text).toContain('/v1/listen');
      expect(deepgram.text).not.toContain('/v1/speech-to-text/realtime');
      expect(deepgram.text).not.toContain('/v1/text-to-dialogue/stream-input');

      expect(elevenlabs.text).toContain('/v1/speech-to-text/realtime');
      expect(elevenlabs.text).toContain('/v1/text-to-dialogue/stream-input');
      expect(elevenlabs.text).not.toContain('/v1/listen');
      expect(deepgram.bytes).toBeGreaterThan(0);
      expect(elevenlabs.bytes).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
