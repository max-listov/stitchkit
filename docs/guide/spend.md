---
title: Spend
description: One door to paid model APIs — the attempt recorded before the call and closed on every outcome, a spooled ledger, rank-merged receipts, reconciliation and a coverage guard.
type: guide
status: active
created: 2026-11-24
updated: 2026-12-19
---

# Spend

`stitchkit/spend` is a server-only, peer-free, evolving entrypoint for accounting
every call to a paid model API. A call goes through the gateway; the gateway
records the attempt **before** the network sees a byte and closes it with what it
observed, whatever happens after. `stitchkit/spend/testing` holds the guard that
fails a project's tests when a call goes around the gateway.

## The gateway

```ts
import { completeText, modelInvocationSpendAttribution } from 'stitchkit/agent-runtime';
import { openRouterProvider } from 'stitchkit/agent-runtime/openrouter';
import {
  createSpendGateway,
  openAiCompatibleUsage,
  runWithSpendAttribution,
} from 'stitchkit/spend';

const gateway = createSpendGateway({
  store: ledger, // your SpendLedgerStore, usually spooled (below)
  providers: [
    {
      name: 'openrouter',
      origin: 'https://openrouter.ai',
      headers: () => ({ authorization: `Bearer ${secrets.openrouter()}` }),
      facts: openAiCompatibleUsage,
    },
  ],
  // Fill run, invocation and step from the agent runtime when the call is one of its attempts.
  context: modelInvocationSpendAttribution, // from stitchkit/agent-runtime
});

// The gateway adds the real key; the driver only needs a placeholder to start.
const openrouter = openRouterProvider({
  apiKey: 'set-by-gateway',
  fetch: gateway.fetchFor('openrouter'),
});

await runWithSpendAttribution({ purpose: 'title', scope: spaceId, labels: { env } }, () =>
  completeText({ driver: openrouter.create('openai/gpt-6.1-terra'), prompt }),
);
```

What the gateway guarantees:

- **Recorded first.** `store.begin(attempt)` runs before the request is sent. A
  ledger that refuses it stops the call (`SpendGatewayError` `intent-unrecorded`):
  a call nothing accounts for does not happen.
- **Closed always.** Success, an HTTP error, a broken stream, a cancelled read, a
  transport failure: each ends in exactly one `store.settle(receipt)`. A ledger
  write that fails after the call went out is reported to `onLedgerError` and
  never fails the call.
- **Credentials stay home.** The provider's headers are added only when the URL is
  on its `origin` (`origin-mismatch` otherwise), any credential header the caller
  set is dropped, redirects are refused, and `x-request-id` carries the attempt id.
- **No call without a reason.** A call outside `runWithSpendAttribution` (and with
  no `purpose` from `context`) is refused: `no-attribution`, with the validation
  error as its cause.
- **Admission first.** `admit(attempt)` runs before anything is sent — a budget, a
  payer policy. Throwing refuses the call (`refused`): the attempt is recorded and
  closed as `refused`, and the provider never hears of it.
- **A body nobody reads is never closed.** The attempt closes when the response
  body ends, breaks or is cancelled; a caller that drops a response unread leaves
  it open until `closeOrphanedSpend`.
- **Cost is the provider's word.** `costUsd` is set only when the response reported
  it (`costStatus: 'reported'`). Otherwise it is `pending` for a reconciler, or
  `unknown` for a failed call — never a guessed zero.

The response stream reaches the caller byte for byte; the gateway reads server-sent
events or a JSON body alongside it, bounded by `maxEventLength`, to learn usage.

### Work that is not tokens

Seconds of transcribed audio, characters spoken, images made: the receipt's `workUnit` is a free
label and `workAmount` its number, filled by the provider's own `facts` reader from what the
response reports. The call is an ordinary upload through `fetchFor`, so the attempt is written
before it leaves and `admit` can refuse it first.

```ts
const secondsOfAudio: SpendFactsReader = {
  event: (body) => {
    const parsed = TranscriptionUsageSchema.safeParse(body) // your provider's response shape
    return parsed.success
      ? { providerRequestId: parsed.data.id, workUnit: 'audio-second', workAmount: parsed.data.seconds }
      : {}
  },
}
```

The amount on the receipt is what the response said. A quantity known only to the application
before the call — the length of the file it is about to send — is not part of the attempt; `admit`
decides from the attribution and the application's own state.

## The ledger

`SpendLedgerStore` is yours: `begin(attempt)` and `settle(receipt)`, both idempotent
on `attemptId`. Merge receipts with `mergeSpendReceipt` — or the same rule in SQL,
under a row lock — so a late receipt never erases what an earlier, better-informed
one learned. Ranks: 1 the gateway's transport view, 2 the response's reported
usage, 3 a reconciler's answer.

`createSpooledSpendStore({ store, path })` puts every attempt and receipt on disk
before the database is offered it. With the database down, calls go on; when the
database accepts a later write in the same process, a single-flight background pass
redelivers pending records in group order (an attempt always before its receipts,
in the live path too: a receipt whose attempt the database has not taken waits on
disk with it). Call `await store.flush()` to explicitly redeliver in-process alongside
live writes, and `await store.recover()` once at startup for what a previous process
left on disk. Only a record that could be neither spooled nor stored refuses the call.

## Afterwards

- **`gateway.beginStream(provider, { path, method? })`** admits and records paid
  non-HTTP streams (such as live voice WebSockets) through the exact same
  attribution, `admit` refusal and fail-closed `store.begin` door as HTTP calls.
  The returned `SpendStreamHandle` exposes `attemptId`, `attempt`, `origin`,
  `webSocketOrigin` (`https:` → `wss:`, `http:` → `ws:`), `headers()`, and an
  idempotent `settle({ outcome, facts, rank })` that preserves unknown cost as
  `unknown`/`pending` (never `0`) and routes ledger failures to `onLedgerError`.
- **`reconcilePendingSpend({ store, reconcilers, maxPendingAgeMs })`** asks each provider for
  the cost of attempts still `pending` (OpenRouter via `createOpenRouterSpendReconciler`,
  Deepgram via `createDeepgramSpendReconciler`) and settles rank-3 receipts.
  Qualified pre-execution HTTP 402 credit refusals (`qualifyPreExecutionCreditRefusal`:
  failed HTTP 402 with zero observed usage/cost/work facts) settle immediately as
  `costStatus: 'unknown'` with `failureCode: 'pre-execution-credit-refusal'` without
  calling the provider billing API and without fabricating a zero cost.
  Use `planSpendReconcileFailure` for bounded exponential backoff and structured failure
  classification across delayed receipts, access errors and missing request IDs, and
  `calculateSpendRunway` to compute remaining provider credit runway in days (`null`
  when trailing spend is zero).
  Pass `maxPendingAgeMs` so an attempt whose reconciler still
  returns `undefined` (for example a 404 or missing `total_cost`) after that age — measured
  from `record.receipt.at`, or `record.attempt.startedAt` when no receipt exists — settles
  as `costStatus: 'unknown'` with `failureCode: 'price-never-reported'` instead of staying
  `pending` forever and filling `pendingCosts`; before `maxPendingAgeMs`, or when omitted,
  `undefined` keeps the row `pending`, and reconciler failures stay `pending` for the next
  pass. The store needs `pendingCosts`.
- `closeOrphanedSpend({ store, olderThanMs })` closes attempts whose process never
  came back to them as `orphaned`, cost `unknown`. The store needs `openAttempts`, which
  returns attempts with no closing receipt (no receipt yet or a receipt whose `outcome` is
  still `pending`, such as after `reconcilePendingSpend`).
- `markSpendDiscarded({ store, runId, attemptIds, limit })` marks `succeeded` paid calls
  whose output was later discarded by the application (for example, a superseded run or
  unpublished action) as `outcome: 'discarded'` without erasing observed tokens, `costUsd`,
  or `costStatus: 'pending'`. Non-`succeeded` attempts (`aborted`, `failed`, `refused`,
  `pending`, `orphaned`, or already `discarded`) are left untouched so repeated calls are
  idempotent, and late rank-3 reconciliation updates the price without rolling `discarded`
  back to `succeeded`. The store needs `findRecords` (forwarded by `createSpooledSpendStore`).

## The coverage guard

```ts
import { test } from 'bun:test';
import { assertSpendCoverage } from 'stitchkit/spend/testing';

test('every model call goes through the spend gateway', async () => {
  await assertSpendCoverage({
    root: 'src',
    policy: {
      modules: [
        {
          module: 'stitchkit/agent-runtime/openrouter',
          symbols: [
            'openRouterProvider',
            'createOpenRouterClient',
            'openRouterRequestJson',
            'openRouterRequestStream',
            'openRouterSystemOne',
            'openRouterAudioTranscription',
            'openRouterAudioSpeech',
            'openRouterGenerateImages',
            'openRouterSubmitVideo',
            'openRouterGetVideo',
            'openRouterDownloadVideo',
            'openRouterEmbeddings',
            'openRouterRerank',
          ],
        },
        { module: 'stitchkit/agent-runtime/openai', symbols: ['openAiProvider'] },
        { module: 'stitchkit/agent-runtime/anthropic', symbols: ['anthropicProvider'] },
      ],
      envKeys: ['OPENROUTER_API_KEY'],
      hosts: ['openrouter.ai'],
      allowedFiles: [{ path: 'spend/gateway.ts', reason: 'the one door' }],
    },
  });
});
```

It is red on a value import of a listed module or one of its subpaths (static,
dynamic, `require`, a re-export; `@scope/*` lists a whole scope), on a listed key name anywhere in code (`process.env`, `Bun.env`,
`import.meta.env`, destructuring, an interpolation), on a listed host in a string,
on an allowance whose file no longer touches anything listed, and on a scan that
saw no file. `import type` is ignored. It reads tokens, not types: a key or host
assembled from pieces at run time is not seen.
