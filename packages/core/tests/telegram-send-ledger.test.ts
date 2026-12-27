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

    test('reconciles unknown -> completed idempotently with matching fingerprint and confirmed receipt without allowing begin() from unknown', async () => {
      const { store, close } = makeStore();
      try {
        let clock = 1_700_000_000_000;
        const ledger = createTelegramSendLedger({ store, now: () => (clock += 100) });
        const fp = telegramSendFingerprint({
          chatId: 42,
          file: 'video.mp4',
          size: 2_000_000_000,
        });
        const wrongFp = telegramSendFingerprint({ chatId: 42, file: 'other.mp4' });
        const receipt = JSON.stringify({ message_id: 8081 });
        const otherReceipt = JSON.stringify({ message_id: 9999 });

        // Move prepared -> sending -> unknown via crash recovery.
        await ledger.begin('req-reconcile', fp);
        expect(await ledger.recover()).toBe(1);
        expect((await ledger.get('req-reconcile'))?.state).toBe('unknown');

        // Blind retry via begin() from unknown remains strictly refused.
        let caughtBegin: unknown;
        try {
          await ledger.begin('req-reconcile', fp);
        } catch (error) {
          caughtBegin = error;
        }
        expect(instanceOf(caughtBegin, TelegramSendLedgerError).reason).toBe(
          'outcome-unknown',
        );

        // Mismatched fingerprint is rejected and leaves the record unknown.
        let caughtWrongFp: unknown;
        try {
          await ledger.reconcileCompleted('req-reconcile', wrongFp, receipt);
        } catch (error) {
          caughtWrongFp = error;
        }
        const wrongFpErr = instanceOf(caughtWrongFp, TelegramSendLedgerError);
        expect(wrongFpErr.reason).toBe('request-reused');
        expect(wrongFpErr.state).toBe('unknown');
        expect((await ledger.get('req-reconcile'))?.state).toBe('unknown');

        // Reconcile unknown -> completed stores receipt and clears error.
        const reconciled = await ledger.reconcileCompleted('req-reconcile', fp, receipt);
        expect(reconciled.state).toBe('completed');
        expect(reconciled.receipt).toBe(receipt);
        expect(reconciled.error).toBeUndefined();

        // Idempotent repeat with same fingerprint and receipt returns the stored record unchanged.
        const repeated = await ledger.reconcileCompleted('req-reconcile', fp, receipt);
        expect(repeated).toEqual(reconciled);

        // Conflicting receipt on an already-completed record is refused without overwriting.
        let caughtConflictReceipt: unknown;
        try {
          await ledger.reconcileCompleted('req-reconcile', fp, otherReceipt);
        } catch (error) {
          caughtConflictReceipt = error;
        }
        expect(instanceOf(caughtConflictReceipt, TelegramSendLedgerError)).toMatchObject({
          reason: 'invalid-transition',
          state: 'completed',
        });
        expect((await ledger.get('req-reconcile'))?.receipt).toBe(receipt);

        // Mismatched fingerprint on completed record is refused as request-reused.
        let caughtCompletedWrongFp: unknown;
        try {
          await ledger.reconcileCompleted('req-reconcile', wrongFp, receipt);
        } catch (error) {
          caughtCompletedWrongFp = error;
        }
        expect(instanceOf(caughtCompletedWrongFp, TelegramSendLedgerError)).toMatchObject(
          {
            reason: 'request-reused',
            state: 'completed',
          },
        );

        // After reconciliation, execute() and begin() replay the stored receipt without resending.
        let sends = 0;
        const replayed = await ledger.execute({
          requestId: 'req-reconcile',
          fingerprint: fp,
          send: async () => {
            sends += 1;
            return { message_id: 1 };
          },
          serializeReceipt: (v) => JSON.stringify(v),
          parseReceipt: (raw) => JSON.parse(raw),
        });
        expect(replayed.replayed).toBe(true);
        expect(replayed.receipt).toEqual({ message_id: 8081 });
        expect(sends).toBe(0);

        // Concurrent identical reconciliations both succeed cleanly.
        const fpRace = telegramSendFingerprint({ chatId: 42, file: 'race.mp4' });
        await ledger.begin('req-race', fpRace);
        await ledger.markUnknown('req-race', 'anchor restarted');
        const [r1, r2] = await Promise.all([
          ledger.reconcileCompleted('req-race', fpRace, receipt),
          ledger.reconcileCompleted('req-race', fpRace, receipt),
        ]);
        expect(r1.state).toBe('completed');
        expect(r2.state).toBe('completed');
        expect(r1.receipt).toBe(receipt);
        expect(r2.receipt).toBe(receipt);

        // Refuses non-unknown states (sending, failed) and missing records.
        const fpSending = telegramSendFingerprint({ chatId: 42, file: 'sending.mp4' });
        await ledger.begin('req-sending', fpSending);
        let caughtSending: unknown;
        try {
          await ledger.reconcileCompleted('req-sending', fpSending, receipt);
        } catch (error) {
          caughtSending = error;
        }
        expect(instanceOf(caughtSending, TelegramSendLedgerError)).toMatchObject({
          reason: 'invalid-transition',
          state: 'sending',
        });

        await ledger.fail('req-sending', '400 bad request');
        let caughtFailed: unknown;
        try {
          await ledger.reconcileCompleted('req-sending', fpSending, receipt);
        } catch (error) {
          caughtFailed = error;
        }
        expect(instanceOf(caughtFailed, TelegramSendLedgerError)).toMatchObject({
          reason: 'invalid-transition',
          state: 'failed',
        });

        let caughtMissing: unknown;
        try {
          await ledger.reconcileCompleted('req-does-not-exist', fp, receipt);
        } catch (error) {
          caughtMissing = error;
        }
        expect(instanceOf(caughtMissing, TelegramSendLedgerError).reason).toBe(
          'invalid-transition',
        );

        // Rejects empty arguments with TypeError.
        await expect(ledger.reconcileCompleted('', fp, receipt)).rejects.toThrow(
          TypeError,
        );
        await expect(
          ledger.reconcileCompleted('req-reconcile', '', receipt),
        ).rejects.toThrow(TypeError);
        await expect(
          ledger.reconcileCompleted('req-reconcile', fp, '   '),
        ).rejects.toThrow(TypeError);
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
