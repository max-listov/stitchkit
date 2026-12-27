import { describe, expect, test } from 'bun:test';
import {
  calculateSpendRunway,
  createDeepgramSpendReconciler,
  createSpendGateway,
  mergeSpendReceipt,
  PRE_EXECUTION_CREDIT_REFUSAL_CODE,
  planSpendReconcileFailure,
  qualifyPreExecutionCreditRefusal,
  reconcilePendingSpend,
  runWithSpendAttribution,
  type SpendAttempt,
  SpendGatewayError,
  type SpendLedgerStore,
  type SpendReceipt,
  type SpendRecord,
} from '../src/entrypoints/spend';

function createMemorySpendStore(): SpendLedgerStore & {
  records: Map<string, SpendRecord>;
  settleCalls: number;
} {
  const records = new Map<string, SpendRecord>();
  let settleCalls = 0;
  return {
    records,
    get settleCalls() {
      return settleCalls;
    },
    async begin(attempt) {
      if (!records.has(attempt.attemptId)) {
        records.set(attempt.attemptId, { attempt });
      }
    },
    async settle(receipt) {
      settleCalls += 1;
      const existing = records.get(receipt.attemptId);
      if (!existing) throw new Error(`Missing attempt ${receipt.attemptId}`);
      records.set(receipt.attemptId, {
        attempt: existing.attempt,
        receipt: mergeSpendReceipt(existing.receipt, receipt),
      });
    },
    async pendingCosts({ limit }) {
      return [...records.values()]
        .filter((record) => record.receipt?.facts.costStatus === 'pending')
        .slice(0, limit);
    },
  };
}

function makeRecord(
  overrides: {
    gateway?: string;
    outcome?: SpendReceipt['outcome'];
    httpStatus?: number;
    costStatus?: SpendReceipt['facts']['costStatus'];
    costUsd?: number;
    inputTokens?: number;
    workAmount?: number;
    providerRequestId?: string;
    rank?: SpendReceipt['rank'];
  } = {},
): SpendRecord {
  const attempt: SpendAttempt = {
    attemptId: 'att-1',
    gateway: overrides.gateway ?? 'openrouter',
    startedAt: '2026-12-26T12:00:00.000Z',
    attribution: { purpose: 'chat' },
    request: {
      method: 'POST',
      origin: 'https://openrouter.ai',
      path: '/api/v1/chat/completions',
    },
  };
  const receipt: SpendReceipt = {
    attemptId: 'att-1',
    rank: overrides.rank ?? 2,
    at: '2026-12-26T12:00:01.000Z',
    outcome: overrides.outcome ?? 'failed',
    facts: {
      provider: overrides.gateway ?? 'openrouter',
      ...(overrides.httpStatus !== undefined && { httpStatus: overrides.httpStatus }),
      ...(overrides.providerRequestId !== undefined && {
        providerRequestId: overrides.providerRequestId,
      }),
      ...(overrides.inputTokens !== undefined && { inputTokens: overrides.inputTokens }),
      ...(overrides.workAmount !== undefined && { workAmount: overrides.workAmount }),
      ...(overrides.costUsd !== undefined && { costUsd: overrides.costUsd }),
      costStatus: overrides.costStatus ?? 'unknown',
    },
  };
  return { attempt, receipt };
}

describe('spend WebSocket stream accounting (gateway.beginStream)', () => {
  test('admits and records a stream attempt fail-closed before opening and settles idempotently', async () => {
    const store = createMemorySpendStore();
    let clock = Date.parse('2026-12-26T12:00:00.000Z');
    const gateway = createSpendGateway({
      store,
      now: () => new Date(clock),
      newAttemptId: () => 'ws-attempt-1',
      providers: [
        {
          name: 'deepgram',
          origin: 'https://api.deepgram.com',
          headers: () => ({ authorization: 'Token dg-secret' }),
        },
      ],
    });

    const handle = await runWithSpendAttribution(
      { scope: 'space-1', purpose: 'live-voice-stt' },
      () => gateway.beginStream('deepgram', { path: '/v1/listen' }),
    );

    expect(handle.attemptId).toBe('ws-attempt-1');
    expect(handle.origin).toBe('https://api.deepgram.com');
    expect(handle.webSocketOrigin).toBe('wss://api.deepgram.com');
    expect(await handle.headers()).toEqual({ authorization: 'Token dg-secret' });
    expect(store.records.get('ws-attempt-1')?.attempt.request).toEqual({
      method: 'WS',
      origin: 'https://api.deepgram.com',
      path: '/v1/listen',
    });
    expect(store.records.get('ws-attempt-1')?.receipt).toBeUndefined();

    clock += 3_500;
    await handle.settle({
      outcome: 'succeeded',
      facts: {
        providerRequestId: 'dg-req-1',
        workUnit: 'seconds',
        workAmount: 12.5,
        costStatus: 'pending',
      },
    });
    // Second settle is an idempotent no-op.
    await handle.settle({
      outcome: 'failed',
      facts: { costStatus: 'unknown', failureCode: 'late-close' },
    });

    const settled = store.records.get('ws-attempt-1')?.receipt;
    expect(store.settleCalls).toBe(1);
    expect(settled?.outcome).toBe('succeeded');
    expect(settled?.facts.costStatus).toBe('pending');
    expect(settled?.facts.costUsd).toBeUndefined();
    expect(settled?.facts.workUnit).toBe('seconds');
    expect(settled?.facts.workAmount).toBe(12.5);
    expect(settled?.facts.durationMs).toBe(3_500);
    expect(settled?.facts.providerRequestId).toBe('dg-req-1');
  });

  test('refuses stream when admit rejects or ledger begin fails, and maps http origin to ws', async () => {
    const store = createMemorySpendStore();
    const ledgerErrors: string[] = [];
    const gateway = createSpendGateway({
      store,
      admit: () => {
        throw new Error('monthly ceiling reached');
      },
      onLedgerError: ({ attemptId }) => {
        ledgerErrors.push(attemptId);
      },
      providers: [
        {
          name: 'local-voice',
          origin: 'http://127.0.0.1:9000',
          headers: () => ({}),
        },
      ],
    });

    await expect(
      runWithSpendAttribution({ purpose: 'voice' }, () =>
        gateway.beginStream('local-voice', { path: '/ws' }),
      ),
    ).rejects.toMatchObject({ name: 'SpendGatewayError', code: 'refused' });

    const refused = [...store.records.values()][0]?.receipt;
    expect(refused?.outcome).toBe('refused');
    expect(refused?.facts.costStatus).toBe('free');
    expect(refused?.facts.costUsd).toBe(0);

    const brokenStore: SpendLedgerStore = {
      async begin() {
        throw new Error('database offline');
      },
      async settle() {
        return;
      },
    };
    const brokenGateway = createSpendGateway({
      store: brokenStore,
      providers: [
        { name: 'local-voice', origin: 'http://127.0.0.1:9000', headers: () => ({}) },
      ],
    });
    await expect(
      runWithSpendAttribution({ purpose: 'voice' }, () =>
        brokenGateway.beginStream('local-voice', { path: '/ws' }),
      ),
    ).rejects.toMatchObject({ name: 'SpendGatewayError', code: 'intent-unrecorded' });

    const okGateway = createSpendGateway({
      store,
      providers: [
        { name: 'local-voice', origin: 'http://127.0.0.1:9000', headers: () => ({}) },
      ],
    });
    const stream = await runWithSpendAttribution({ purpose: 'voice' }, () =>
      okGateway.beginStream('local-voice', { path: '/ws', method: 'WS' }),
    );
    expect(stream.webSocketOrigin).toBe('ws://127.0.0.1:9000');
    expect(ledgerErrors).toEqual([]);
  });

  test('stream settle never coerces unknown cost to zero and routes ledger errors to onLedgerError', async () => {
    const errors: string[] = [];
    const flakyStore: SpendLedgerStore = {
      async begin() {
        return;
      },
      async settle() {
        throw new Error('spool full');
      },
    };
    const gateway = createSpendGateway({
      store: flakyStore,
      newAttemptId: () => 'ws-flaky',
      onLedgerError: ({ attemptId }) => {
        errors.push(attemptId);
      },
      providers: [
        { name: 'elevenlabs', origin: 'https://api.elevenlabs.io', headers: () => ({}) },
      ],
    });
    const handle = await runWithSpendAttribution({ purpose: 'tts' }, () =>
      gateway.beginStream('elevenlabs', { path: '/v1/text-to-dialogue/stream-input' }),
    );
    await handle.settle({ outcome: 'failed', facts: { costUsd: 0.05 } });
    expect(errors).toEqual(['ws-flaky']);

    const cleanStore = createMemorySpendStore();
    const cleanGateway = createSpendGateway({
      store: cleanStore,
      newAttemptId: () => 'ws-unknown',
      providers: [
        { name: 'elevenlabs', origin: 'https://api.elevenlabs.io', headers: () => ({}) },
      ],
    });
    const clean = await runWithSpendAttribution({ purpose: 'tts' }, () =>
      cleanGateway.beginStream('elevenlabs', {
        path: '/v1/text-to-dialogue/stream-input',
      }),
    );
    await clean.settle({ outcome: 'aborted' });
    const receipt = cleanStore.records.get('ws-unknown')?.receipt;
    expect(receipt?.facts.costStatus).toBe('unknown');
    expect(receipt?.facts.costUsd).toBeUndefined();
  });

  test('beginStream rejects unknown provider and missing attribution', async () => {
    const store = createMemorySpendStore();
    const gateway = createSpendGateway({
      store,
      providers: [
        { name: 'deepgram', origin: 'https://api.deepgram.com', headers: () => ({}) },
      ],
    });
    await expect(
      runWithSpendAttribution({ purpose: 'stt' }, () =>
        gateway.beginStream('missing', { path: '/v1/listen' }),
      ),
    ).rejects.toBeInstanceOf(SpendGatewayError);
    await expect(
      gateway.beginStream('deepgram', { path: '/v1/listen' }),
    ).rejects.toMatchObject({ code: 'no-attribution' });
  });
});

describe('pre-execution credit refusal and spend runway', () => {
  test('qualifies pre-execution HTTP 402 refusal only when zero execution facts exist', () => {
    const qualified = qualifyPreExecutionCreditRefusal(
      makeRecord({ httpStatus: 402, outcome: 'failed', costStatus: 'unknown' }),
    );
    expect(qualified).toEqual({
      code: PRE_EXECUTION_CREDIT_REFUSAL_CODE,
      gateway: 'openrouter',
      stage: 'before-model-execution',
      billable: false,
      httpStatus: 402,
      observedAt: '2026-12-26T12:00:01.000Z',
    });

    // Any observed usage fact (even measured zero) defeats pre-execution qualification.
    expect(
      qualifyPreExecutionCreditRefusal(
        makeRecord({
          httpStatus: 402,
          outcome: 'failed',
          costStatus: 'unknown',
          inputTokens: 0,
        }),
      ),
    ).toBeUndefined();
    expect(
      qualifyPreExecutionCreditRefusal(
        makeRecord({
          httpStatus: 402,
          outcome: 'failed',
          costStatus: 'reported',
          costUsd: 0,
        }),
      ),
    ).toBeUndefined();
    expect(
      qualifyPreExecutionCreditRefusal(
        makeRecord({ httpStatus: 200, outcome: 'failed', costStatus: 'unknown' }),
      ),
    ).toBeUndefined();
    expect(
      qualifyPreExecutionCreditRefusal(
        makeRecord({ httpStatus: 402, outcome: 'succeeded', costStatus: 'pending' }),
      ),
    ).toBeUndefined();
  });

  test('reconcilePendingSpend settles qualified pre-execution 402 without billing lookup or zero cost', async () => {
    const store = createMemorySpendStore();
    const record = makeRecord({
      httpStatus: 402,
      outcome: 'failed',
      costStatus: 'pending',
    });
    await store.begin(record.attempt);
    if (record.receipt) await store.settle(record.receipt);

    let reconcilerCalls = 0;
    const summary = await reconcilePendingSpend({
      store,
      reconcilers: {
        openrouter: async () => {
          reconcilerCalls += 1;
          return { costStatus: 'reported', costUsd: 0 };
        },
      },
      now: () => new Date('2026-12-26T12:05:00.000Z'),
    });

    expect(reconcilerCalls).toBe(0);
    expect(summary).toEqual({ checked: 1, reconciled: 1, stillPending: 0, failed: 0 });
    const settled = store.records.get('att-1')?.receipt;
    expect(settled?.facts.costStatus).toBe('unknown');
    expect(settled?.facts.costUsd).toBeUndefined();
    expect(settled?.facts.failureCode).toBe(PRE_EXECUTION_CREDIT_REFUSAL_CODE);
  });

  test('calculateSpendRunway computes daily spend, runway days, and null runway on zero spend', () => {
    const low = calculateSpendRunway({
      balanceUsd: 10,
      windowSpendUsd: 35,
      windowDays: 7,
      warnBelowDays: 3,
    });
    expect(low).toEqual({
      balanceUsd: 10,
      dailySpendUsd: 5,
      runwayDays: 2,
      low: true,
    });

    const idle = calculateSpendRunway({
      balanceUsd: 50,
      windowSpendUsd: 0,
      windowDays: 7,
      warnBelowDays: 3,
    });
    expect(idle).toEqual({
      balanceUsd: 50,
      dailySpendUsd: 0,
      runwayDays: null,
      low: false,
    });

    expect(() =>
      calculateSpendRunway({ balanceUsd: -1, windowSpendUsd: 10, windowDays: 7 }),
    ).toThrow();
    expect(() =>
      calculateSpendRunway({ balanceUsd: 10, windowSpendUsd: 10, windowDays: 0 }),
    ).toThrow();
  });
});

describe('Deepgram spend reconciler and reconcile failure policy', () => {
  test('createDeepgramSpendReconciler searches projects, skips 404 and HTTP 200 null, and parses both response shapes', async () => {
    const seenUrls: string[] = [];
    const reconciler = createDeepgramSpendReconciler({
      apiKey: () => 'dg-key',
      baseUrl: 'https://api.deepgram.test',
      timeoutMs: 5_000,
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        seenUrls.push(url);
        if (url.endsWith('/v1/projects')) {
          return Response.json({
            projects: [{ project_id: 'proj-a' }, { project_id: 'proj-b' }],
          });
        }
        if (url.includes('/proj-a/requests/req-1')) {
          // Deepgram returns HTTP 200 null when a request belongs to another project.
          return Response.json(null);
        }
        if (url.includes('/proj-b/requests/req-1')) {
          return Response.json({
            request: {
              request_id: 'req-1',
              response: { details: { usd: 0.0142, total_audio: 42.5 } },
            },
          });
        }
        if (url.includes('/proj-a/requests/req-2')) {
          return new Response('not found', { status: 404 });
        }
        if (url.includes('/proj-b/requests/req-2')) {
          return Response.json({
            request_id: 'req-2',
            response: { details: { usd: null, total_audio: 10 } },
          });
        }
        if (url.includes('/proj-a/requests/req-mismatch')) {
          return Response.json({
            request_id: 'other-id',
            response: { details: { usd: 0.5 } },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const priced = await reconciler(
      makeRecord({
        gateway: 'deepgram',
        providerRequestId: 'req-1',
        costStatus: 'pending',
      }),
    );
    expect(priced).toEqual({
      costStatus: 'reported',
      costUsd: 0.0142,
      provider: 'deepgram',
      workUnit: 'seconds',
      workAmount: 42.5,
    });
    expect(seenUrls).toEqual([
      'https://api.deepgram.test/v1/projects',
      'https://api.deepgram.test/v1/projects/proj-a/requests/req-1',
      'https://api.deepgram.test/v1/projects/proj-b/requests/req-1',
    ]);

    // Missing usd stays undefined ("not yet reported") rather than fabricating 0.
    const notReady = await reconciler(
      makeRecord({
        gateway: 'deepgram',
        providerRequestId: 'req-2',
        costStatus: 'pending',
      }),
    );
    expect(notReady).toBeUndefined();

    // Missing providerRequestId stops lookup cleanly as unknown.
    const missingId = await reconciler(
      makeRecord({ gateway: 'deepgram', costStatus: 'pending' }),
    );
    expect(missingId).toEqual({
      costStatus: 'unknown',
      failureCode: 'no-provider-request-id',
    });

    // Request ID mismatch fails loudly.
    await expect(
      reconciler(
        makeRecord({
          gateway: 'deepgram',
          providerRequestId: 'req-mismatch',
          costStatus: 'pending',
        }),
      ),
    ).rejects.toThrow(/mismatch/i);
  });

  test('createDeepgramSpendReconciler skips /v1/projects when projectId is configured', async () => {
    const urls: string[] = [];
    const reconciler = createDeepgramSpendReconciler({
      apiKey: 'dg-key',
      projectId: 'known-proj',
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        urls.push(url);
        return Response.json({
          request_id: 'req-direct',
          response: { details: { usd: 0.003 } },
        });
      },
    });

    const facts = await reconciler(
      makeRecord({
        gateway: 'deepgram',
        providerRequestId: 'req-direct',
        costStatus: 'pending',
      }),
    );
    expect(facts).toEqual({
      costStatus: 'reported',
      costUsd: 0.003,
      provider: 'deepgram',
    });
    expect(urls).toEqual([
      'https://api.deepgram.com/v1/projects/known-proj/requests/req-direct',
    ]);
  });

  test('planSpendReconcileFailure classifies delayed, unavailable, access-denied, missing-id, and transient failures', () => {
    const now = new Date('2026-12-26T12:00:00.000Z');

    const delayed = planSpendReconcileFailure({
      reason: 'BILLING_HTTP_404',
      attempts: 1,
      outcome: 'succeeded',
      now,
    });
    expect(delayed).toEqual({
      reason: 'BILLING_RECEIPT_DELAYED',
      classification: 'provider-receipt-delayed',
      disposition: 'retrying',
      nextRetryAt: '2026-12-26T12:01:00.000Z',
      maxAttempts: 7,
    });

    const gaveUp = planSpendReconcileFailure({
      reason: 'BILLING_HTTP_404',
      attempts: 7,
      previousReason: 'BILLING_RECEIPT_DELAYED',
      outcome: 'succeeded',
      now,
    });
    expect(gaveUp).toEqual({
      reason: 'BILLING_HTTP_404',
      classification: 'receipt-unavailable',
      disposition: 'stopped',
      nextRetryAt: null,
      maxAttempts: 7,
    });

    const gone = planSpendReconcileFailure({
      reason: 'BILLING_HTTP_410',
      attempts: 1,
      outcome: 'succeeded',
      now,
    });
    expect(gone.classification).toBe('receipt-unavailable');
    expect(gone.disposition).toBe('stopped');

    const accessDenied = planSpendReconcileFailure({
      reason: 'BILLING_HTTP_403',
      attempts: 2,
      outcome: 'succeeded',
      now,
    });
    expect(accessDenied.classification).toBe('billing-access-denied');
    expect(accessDenied.disposition).toBe('retrying');
    expect(accessDenied.maxAttempts).toBeNull();
    expect(accessDenied.nextRetryAt).toBe('2026-12-26T12:02:00.000Z');

    const unsupported = planSpendReconcileFailure({
      reason: 'BILLING_LOOKUP_UNSUPPORTED',
      attempts: 1,
      outcome: 'succeeded',
      now,
    });
    expect(unsupported.classification).toBe('billing-lookup-unsupported');
    expect(unsupported.disposition).toBe('stopped');

    const missingIdStopped = planSpendReconcileFailure({
      reason: 'PROVIDER_REQUEST_ID_UNAVAILABLE',
      attempts: 3,
      outcome: 'succeeded',
      now,
    });
    expect(missingIdStopped.classification).toBe('request-id-missing');
    expect(missingIdStopped.disposition).toBe('stopped');

    const transientExhausted = planSpendReconcileFailure({
      reason: 'BILLING_HTTP_503',
      attempts: 12,
      outcome: 'succeeded',
      now,
    });
    expect(transientExhausted.classification).toBe('billing-lookup-failed');
    expect(transientExhausted.disposition).toBe('stopped');
  });

  test('replayed receipts never double-charge or overwrite reported cost with unknown', async () => {
    const store = createMemorySpendStore();
    const record = makeRecord({ costStatus: 'pending', outcome: 'succeeded' });
    await store.begin(record.attempt);
    const pricedReceipt: SpendReceipt = {
      attemptId: 'att-1',
      rank: 3,
      at: '2026-12-26T12:01:00.000Z',
      outcome: 'succeeded',
      facts: { costStatus: 'reported', costUsd: 0.042 },
    };
    await store.settle(pricedReceipt);
    await store.settle(pricedReceipt);
    await store.settle({
      attemptId: 'att-1',
      rank: 3,
      at: '2026-12-26T12:02:00.000Z',
      outcome: 'succeeded',
      facts: { costStatus: 'unknown', failureCode: 'late-timeout' },
    });

    const final = store.records.get('att-1')?.receipt;
    expect(final?.facts.costStatus).toBe('reported');
    expect(final?.facts.costUsd).toBe(0.042);
    expect(final?.facts.failureCode).toBeUndefined();
  });
});
