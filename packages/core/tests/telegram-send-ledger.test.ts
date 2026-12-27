import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  createTelegramSendLedger,
  memoryTelegramSendLedgerStore,
  sqliteTelegramSendLedgerStore,
  TELEGRAM_SEND_LEDGER_STATES,
  TelegramBotApiError,
  TelegramNotDispatchedError,
  TelegramSendLedgerError,
  type TelegramSendLedgerStore,
  telegramSendFingerprint,
} from '../src/entrypoints/telegram';
import { instanceOf } from './support/narrow';

function runLedgerSuite(
  label: string,
  makeStore: () => { store: TelegramSendLedgerStore; close: () => void },
): void {
  describe(`createTelegramSendLedger (${label})`, () => {
    test('executes prepared -> sending -> completed and replays cached receipt for identical requestId and fingerprint', async () => {
      const { store, close } = makeStore();
      try {
        let clock = 1_700_000_000_000;
        const ledger = createTelegramSendLedger({ store, now: () => (clock += 10) });
        const fingerprint = telegramSendFingerprint({
          chatId: 42,
          threadId: 5,
          text: 'Hello',
        });

        let sends = 0;
        const first = await ledger.execute({
          requestId: 'req-1',
          fingerprint,
          send: async () => {
            sends += 1;
            return { messageIds: [101, 102] };
          },
          serializeReceipt: (v) => JSON.stringify(v),
          parseReceipt: (raw) => JSON.parse(raw),
        });
        expect(first.replayed).toBe(false);
        expect(first.receipt).toEqual({ messageIds: [101, 102] });
        expect(first.record.state).toBe('completed');
        expect(sends).toBe(1);

        const replay = await ledger.execute({
          requestId: 'req-1',
          fingerprint,
          send: async () => {
            sends += 1;
            return { messageIds: [999] };
          },
          serializeReceipt: (v) => JSON.stringify(v),
          parseReceipt: (raw) => JSON.parse(raw),
        });
        expect(replay.replayed).toBe(true);
        expect(replay.receipt).toEqual({ messageIds: [101, 102] });
        expect(sends).toBe(1);
      } finally {
        close();
      }
    });

    test('rejects requestId reuse with a different fingerprint in every state', async () => {
      const { store, close } = makeStore();
      try {
        const ledger = createTelegramSendLedger({ store });
        const fpA = telegramSendFingerprint({ chatId: 1, text: 'A' });
        const fpB = telegramSendFingerprint({ chatId: 1, text: 'B' });

        // While sending
        await ledger.begin('req-conflict', fpA);
        let caught: unknown;
        try {
          await ledger.begin('req-conflict', fpB);
        } catch (error) {
          caught = error;
        }
        const err = instanceOf(caught, TelegramSendLedgerError);
        expect(err.reason).toBe('request-reused');
        expect(err.requestId).toBe('req-conflict');
        expect(err.state).toBe('sending');

        // After completed
        await ledger.complete('req-conflict', '{"id":1}');
        let caughtDone: unknown;
        try {
          await ledger.begin('req-conflict', fpB);
        } catch (error) {
          caughtDone = error;
        }
        expect(instanceOf(caughtDone, TelegramSendLedgerError).reason).toBe(
          'request-reused',
        );
      } finally {
        close();
      }
    });

    test('allows retry after definite failure and refuses blind retry from sending or unknown', async () => {
      const { store, close } = makeStore();
      try {
        const ledger = createTelegramSendLedger({ store });
        const fp = telegramSendFingerprint({ chatId: 9, text: 'Retryable' });

        // Definite failure (not-dispatched) moves sending -> failed, allowing a retry.
        await expect(
          ledger.execute({
            requestId: 'req-retry',
            fingerprint: fp,
            send: async () => {
              throw new TelegramNotDispatchedError('connect', 'ECONNREFUSED');
            },
            serializeReceipt: String,
            parseReceipt: Number,
          }),
        ).rejects.toThrow(TelegramNotDispatchedError);
        expect((await ledger.get('req-retry'))?.state).toBe('failed');

        // Retry with same fingerprint succeeds.
        const second = await ledger.execute({
          requestId: 'req-retry',
          fingerprint: fp,
          send: async () => 777,
          serializeReceipt: String,
          parseReceipt: Number,
        });
        expect(second.replayed).toBe(false);
        expect(second.receipt).toBe(777);

        // Ambiguous failure moves sending -> unknown and blocks blind retry.
        const fpAmb = telegramSendFingerprint({ chatId: 9, text: 'Ambiguous' });
        await expect(
          ledger.execute({
            requestId: 'req-ambiguous',
            fingerprint: fpAmb,
            send: async () => {
              throw new Error('socket closed mid-response');
            },
            serializeReceipt: String,
            parseReceipt: Number,
          }),
        ).rejects.toThrow('socket closed mid-response');
        expect((await ledger.get('req-ambiguous'))?.state).toBe('unknown');

        let caughtUnknown: unknown;
        try {
          await ledger.begin('req-ambiguous', fpAmb);
        } catch (error) {
          caughtUnknown = error;
        }
        expect(instanceOf(caughtUnknown, TelegramSendLedgerError).reason).toBe(
          'outcome-unknown',
        );

        // Custom isDefiniteFailure hook controls failed vs unknown classification.
        const fpCustom = telegramSendFingerprint({ chatId: 9, text: 'Custom' });
        await expect(
          ledger.execute({
            requestId: 'req-custom',
            fingerprint: fpCustom,
            isDefiniteFailure: () => false,
            send: async () => {
              throw new TelegramBotApiError('sendMessage', {
                error_code: 400,
                description: 'Bad Request: message is too long',
              });
            },
            serializeReceipt: String,
            parseReceipt: Number,
          }),
        ).rejects.toThrow(TelegramBotApiError);
        expect((await ledger.get('req-custom'))?.state).toBe('unknown');
      } finally {
        close();
      }
    });

    test('refuses concurrent in-flight begin and transitions crash-orphaned sending rows to unknown on recover()', async () => {
      const { store, close } = makeStore();
      try {
        const ledger = createTelegramSendLedger({ store });
        const fp = telegramSendFingerprint({ chatId: 7, text: 'In flight' });

        const claim = await ledger.begin('req-crash', fp);
        expect(claim.status).toBe('send');

        // Concurrent caller while in sending gets in-flight refusal.
        let caughtInFlight: unknown;
        try {
          await ledger.begin('req-crash', fp);
        } catch (error) {
          caughtInFlight = error;
        }
        expect(instanceOf(caughtInFlight, TelegramSendLedgerError).reason).toBe(
          'in-flight',
        );

        // Simulated restart calls recover(): sending -> unknown, blind retry refused.
        const recovered = await ledger.recover();
        expect(recovered).toBe(1);
        expect((await ledger.get('req-crash'))?.state).toBe('unknown');

        let caughtAfterCrash: unknown;
        try {
          await ledger.begin('req-crash', fp);
        } catch (error) {
          caughtAfterCrash = error;
        }
        expect(instanceOf(caughtAfterCrash, TelegramSendLedgerError).reason).toBe(
          'outcome-unknown',
        );
      } finally {
        close();
      }
    });
  });
}

describe('telegramSendFingerprint and ledger constants', () => {
  test('exposes the five canonical states and computes order-independent SHA-256 fingerprints', () => {
    expect(TELEGRAM_SEND_LEDGER_STATES).toEqual([
      'prepared',
      'sending',
      'completed',
      'failed',
      'unknown',
    ]);
    const a = telegramSendFingerprint({ b: 2, a: 1, nested: { y: 'y', x: 'x' } });
    const b = telegramSendFingerprint({ nested: { x: 'x', y: 'y' }, a: 1, b: 2 });
    const c = telegramSendFingerprint({ a: 1, b: 3, nested: { x: 'x', y: 'y' } });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

runLedgerSuite('memory', () => ({
  store: memoryTelegramSendLedgerStore(),
  close: () => undefined,
}));

runLedgerSuite('sqlite', () => {
  const database = new Database(':memory:');
  return {
    store: sqliteTelegramSendLedgerStore({
      database,
      table: 'custom_telegram_send_ledger',
    }),
    close: () => database.close(),
  };
});

describe('sqliteTelegramSendLedgerStore options and pruning', () => {
  test('sqliteTelegramSendLedgerStore accepts a custom table name, prunes old rows, and refuses invalid table names', async () => {
    const database = new Database(':memory:');
    try {
      expect(() =>
        sqliteTelegramSendLedgerStore({
          database,
          table: 'bad; DROP TABLE users',
        }),
      ).toThrow(TypeError);

      const clock = 1000;
      const store = sqliteTelegramSendLedgerStore({
        database,
        table: 'outbox_send_ledger',
      });
      const ledger = createTelegramSendLedger({ store, now: () => clock });
      const fp = telegramSendFingerprint({ chatId: 1, text: 'prune me' });
      await ledger.begin('req-prune', fp);
      await ledger.complete('req-prune', 'receipt-1');
      expect(await store.prune?.(500)).toBe(0);
      expect(await store.prune?.(2000)).toBe(1);
      expect(await ledger.get('req-prune')).toBeUndefined();
    } finally {
      database.close();
    }
  });
});
