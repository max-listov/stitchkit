---
title: "Agent application runtime architecture"
description: Current ownership, native AgentModelDriver execution boundary, three peer-free providers, state transitions, linearization points and resilience boundaries of the optional server-only agent runtime.
type: architecture
status: active
created: 2026-08-22
updated: 2026-11-28
---

# Agent application runtime architecture

`stitchkit/agent-runtime` is one optional, peer-free, server-only execution protocol for a
tool-using language model. It is not a generic job framework. `mountAgentTools` (`stitchkit/tools`,
peer-free) and `mountAgent` (`stitchkit/tools/agent`, thin AI SDK adapter) remain independent
lower-level surfaces.

## Ownership

| Concern | Owner | Source of truth |
|---|---|---|
| Canonical message/run shapes | StitchKit | Zod schemas in `packages/core/src/agent-runtime/schemas.ts` |
| Transition validation, revisions, idempotency and compaction replacement | StitchKit | reducer in `store-reducer.ts` |
| Atomicity and durable rows | application adapter | one `AgentRuntimeStoreDriver.transaction` over head, runs, admissions and history; read access may borrow a coherent snapshot without reserving the writer slot |
| Process-local queue, interrupt, supersede and settlement | StitchKit | `coordinator.ts` |
| Distributed ownership | application adapter | lease plus optional monotonic `fencingToken` persisted with the run |
| Model allowlist/default | application | registry declarations (`AgentModelDriverFactory`) and selection policy |
| Provider wire transport & usage normalization | peer-free provider leaf or `ai-sdk` adapter | `openrouter`, `openai`, `anthropic` over shared `provider-*` transport; optional `agent-runtime/ai-sdk` leaf (`fromAiSdkModel`, `fromAiSdkTools`) |
| Tool projection & definition | StitchKit core (`stitchkit/tools`) | `mountAgentTools` and `defineAgentTool` over neutral `agent-parts/model.ts`; `mountAgent` in `stitchkit/tools/agent` adapts `AgentToolSet` for AI SDK loops |
| Prompt order/budget and whole-turn slicing | StitchKit | `prompt.ts` |
| Domain prompt text and tools | application | typed callbacks |
| Headless resource composition and applied profile evidence | StitchKit facade | `agent-runtime/harness` over the same runtime |
| Resource discovery and containment | StitchKit optional leaf | explicit roots, shared contained walker and bounded lazy reads |
| Resource trust, root IDs and precedence | application/host | declared roots and provenance policy |
| Coding-tool authorization and concrete limits | application/host | `agent-runtime/coding-tools` configuration |
| Native command launch, drain, cancellation and settlement | neutral StitchKit owner | `process/command-owner.ts`; structural host launchers use its internal transport adapter |
| Coding command previews, artifacts and descendant policy | agent-runtime | `coding-shell-process.ts` composes the neutral owner; sandbox admission tracks its shutdown barrier |
| Control protocol, leases and pure view projection | StitchKit optional leaf | harness and browser-safe schemas/reducer |
| Process placement, restart, control transport/authentication and OS isolation | external supervisor | outside StitchKit |
| External effect idempotency | application | stable run/call identity and business transaction |
| Canonical application events | StitchKit | `events.ts` |
| Transport, replay buffer and UI | application | publisher/sink adapter |
| Official terminal host composition | generated Agent starter | OpenTUI view over canonical harness snapshots/events; no second loop |
| Operator telemetry | StitchKit protocol plus application sink | `observability.ts` |

No state mutation has two owners. History adapters expose storage primitives; they cannot perform an
independent run transition around the reducer.

## Durable states and transitions

| From | Action and linearization point | To | Side effects allowed after |
|---|---|---|---|
| absent | `acceptInputAndAssignRun` CAS commits input, admission identity and queued run | `queued` | post-commit admission event |
| `queued` | `acquireRun` CAS verifies predecessor order and increments revision/fencing token | `running` | model step and fenced tool admission |
| `running` | `checkpointRunAssistant` CAS verifies owner, token and revision | `running` | checkpoint event |
| `running` | `requestRunInterrupt` CAS | `interrupt_requested` | process signal; never successor admission |
| acquired | execution settles and no managed callback remains owned by the loop | acquired | terminal CAS only |
| acquired | `commitRunTerminal` CAS writes final assistant and terminal reason | terminal | terminal event, lane release, successor start |
| acquired | recovery with explicit stale-owner evidence | `abandoned` | terminal projection |
| acquired | recovery with explicit replay-safe evidence | `queued` | later acquisition; no automatic effect replay |

Terminal states are `completed`, `interrupted`, `superseded`, `failed`, `cancelled`
and `abandoned`. An
`AbortSignal` is only a cooperation request and cannot advance durable state. A hung predecessor
therefore blocks its keyed lane until it settles; `close({ forceTimeoutMs })` may bound caller
waiting but does not pretend the external effect stopped.

Provider completion and durable interrupt may race on the acquired run revision. A losing terminal
CAS reloads the snapshot: an existing terminal winner is canonical, while a still-owned
`interrupt_requested` record is retried as `interrupted`; a still-owned `running` record remains
retriable when unrelated aggregate-head CAS operations move. Any ownership or fencing change fails
closed. The lane releases only after a terminal outcome is observed. A canonical winner settles
the losing ticket, but only the execution that applies the terminal mutation emits terminal
delivery and operator metrics.

## History and context

Canonical history retains provider envelopes, signed approval parts and storage-neutral file references. Projection omits
crash drafts, leading assistant records and incomplete tool chronology by explicit decision.
`selectAgentHistory` removes only whole old provider-valid turns, protects system/summary,
incomplete and configured recent turns, and reports one decision per message. If token provenance is
unavailable it does not invent a count or silently truncate.

Compaction summarizes outside the transaction, then replaces one exact contiguous range through
snapshot CAS. A configured retry reloads, reselects and re-summarizes; a stale summary is never
reapplied. Failure leaves the original history canonical.

Failed terminal evidence remains omitted by default. An explicit `AgentHistoryEvidencePolicy` may
include a marked partial failed assistant; projection, token budgeting and compaction consume the
same policy so no hidden record reserves budget or reappears unmarked through a summary.
An opted-in empty failed assistant still projects a non-success marker. Compaction passes raw
records to the summarizer: the host must preserve failed/uncertain outcomes, and a projection
refusal must stop the replacement. Whole-turn chronology does not settle an external effect;
canonical effect events and retained terminal receipts survive compaction (ADR 0269).

## Models and loop

Registry preflight checks availability, provider presence and required capabilities before durable
admission when wired through `models.preflight`. Discovery is an optional versioned snapshot with
source/observation time and explicit staleness validation. The application still owns which model
is allowed and selected.

The runtime owns the single native step loop behind one model port: `AgentModelDriver.stream(request, signal)`
(ADR 0336). One `stream()` call represents one provider step with no driver-level retries and no
driver-level tool execution. Any throw out of `stream()` or while iterating `parts` is
provider-origin by construction; HTTP and stream failures raise `AgentProviderError` or
`AgentProviderStreamCutError`. Three peer-free native providers (`openrouter`, `openai`,
`anthropic`) sit over a shared Web Fetch-clean `provider-*` transport (strict `redirect: 'error'`,
bounded error/JSON reads, `Retry-After` parsing, secret redaction, O(N) WHATWG SSE decoding with
keepalive `ping`, surrogate sanitization, orphan tool-call repair (a result that settles after its
call was closed as an orphan travels as a user-role `[late tool result]` note), deterministic sorted-key JSON,
cache-breakpoint budgeting ≤ 4, and provenance-honest usage normalization). Applications bridging
an AI SDK (`LanguageModelV4` from `ai@7`) or `ToolSet` use `stitchkit/agent-runtime/ai-sdk` (`fromAiSdkModel`
calling `model.doStream()` directly and `fromAiSdkTools` normalizing external tool outputs); no
module in `packages/core/src/` imports `streamText` or `generateText`.

The native step loop owns tool-call JSON parsing, Zod input validation (`AgentUnknownToolError`,
`AgentInvalidToolInputError`), first-class `repairToolCall`, whole-step batch refusal
(`beforeStepToolCalls`), dependency-ordered and count-bounded tool scheduling (`stepBarriers`,
including `onPredecessorFailure: 'refuse'` fail-cascade), WebCrypto HMAC-SHA256 tool-approval
signing and verification (executed once before retry attempts), bounded terminal continuations
(`protocol.acceptTerminal` returning `continue` capped by `loop.maxContinuations`), and dynamic
step/stop policies (`prepareStep`, `stopPolicies`, `onAttemptDiscarded`, `onToolInputStart`), then
commits exactly one terminal state by CAS. Tool fencing runs before the handler and again before
accepting its result; stale control errors are never model-facing.
Model-request and compaction phases update `AgentRun.lastOperation` through that same store and
publish durable `run-operation` events. Awaited step preparation serializes each request after the
previous structural checkpoint and invokes pre-request admission before `driver.stream()`;
first output is the first non-empty text/reasoning/tool-argument delta or complete tool call. Structural tool,
approval and step boundaries checkpoint independently from the ordinary delta batch, without
claiming persistence before a tool effect; the following provider step waits for the prior
step-finish checkpoint. Owned mutations of one run — assistant checkpoint and operation record
alike — take their turn in a per-run queue and read the current revision inside that turn, so an
asynchronous store cannot make two of them name the same revision; independent runs still proceed
in parallel, and the terminal commit keeps its bounded retry. → ADR 0174.

`wrapModelDriver` and `composeModelDrivers` decorate any `AgentModelDriver` in outer-to-inner
order with guaranteed single-execution `onClose` on finish, throw, early consumer break, or signal
abort. `completeText` and `completeObject` execute single- or multi-step completions over the same
`AgentModelDriver` port and tool execution mechanics without requiring a store, raising typed
`AgentStructuredOutputError` on truncation, empty text, invalid JSON, or Zod schema mismatch.

Each provider attempt has a runtime-owned abort controller composed with the run signal. Leaving
its consumer loop before natural completion aborts that attempt before bounded iterator cleanup
(`owned-provider-stream.ts`), ensuring the underlying provider HTTP stream releases deterministically.
Cleanup failure is retained as a secondary internal cause and cannot replace the storage, runtime
or consumer failure that ended consumption.

`createHeadlessAgentHarness` is a facade over this same loop, store and coordinator. It resolves a
caller-provided model per run, loads bounded typed resources, composes them through the canonical
prompt budget and records an observation-only applied profile containing the actual model
descriptor, resource provenance and direct tool names. It owns no daemon, catalog discovery,
credentials or second recovery state. Signed approval requests end one run before an effect; an
exact durable tool-role response starts a successor, and the existing fence owns execution. Its optional coding tools remain ordinary direct runtime
tools; their path root constrains file resolution but is not an OS sandbox for allowed executables.

## Delivery and observability

Durable event IDs derive from `(runId, event type, snapshotVersion)`, including each
`run-operation` phase. Transient events use
`(runId, runtimeEpoch, sequence)`. `advanceAgentRuntimeEventCursor` reports duplicates and gaps; a
gap is recovered by loading the canonical snapshot, not by assuming infinite process replay.
`createAgentRuntimeEventSink` supplies bounded failure-isolated delivery and a projection/redaction
hook. It is not a transactional outbox.

The multi-session control cursor scopes durable versions per conversation and transient sequences
per run. Control connection close releases only its observer/controller attachment; harness
shutdown is a separate host action.

Operator events use a separate schema and sink lifecycle. Terminal IDs deduplicate naturally;
missing usage/cost stays unavailable, and raw internal causes are excluded unless an operator-only
sink explicitly opts in.

## Recovery and schema evolution

The durable head contains only conversation identity and a monotonic version. Normalized run rows
own revision, state, ownership and an optional retained terminal assistant; normalized admission
receipts own the idempotency key, canonical input and assigned identities. Product history may
physically delete compacted rows. A duplicate terminal submission is reconstructed from its receipt
and run record, not from active history.

`runtime.recover()` scans indexed active states in the normalized run store. Queued work resumes only when no acquired
predecessor blocks it. Acquired work defaults to skip; requeue and abandon require explicit evidence.
Each run returns its own outcome so one corrupt record does not hide the rest of the pass.
For one known orphan, `runtime.abandon()` is the same canonical transition behind an operator-facing
revision check; consumers never update an indexed state column or serialized run body themselves.
The harness adds no replay rule: completed tool evidence reopens from the canonical store, while
requeueing an acquired run still requires the runtime's explicit replay-safe evidence. External
effects remain idempotent only when the application uses stable run/call identity at its own
transaction boundary.

Current records write `schemaVersion: 1`. Adapters migrate older rows at read time, validate the
current exported schema, and write only the current version. Unknown future versions fail closed.

## Proof surfaces

- Source regression tests cover protocol/store, loop, fencing, coordination, compaction, delivery,
  observability and hostile history.
- `runAgentStoreConformance` executes the same atomicity/race contract against memory and external
  transactional adapters, including duplicate terminal recovery after physical compaction and
  agreement between an abandoned canonical record and the recoverable index.
- The installed `agent-conversation-branch` proof requires the branch capability before running
  shared conformance against memory and SQLite on Bun and Node; old package bytes fail rather than
  skipping the optional extension. Its declaration companion checks the public schemas and inferred types.
- Public bounded barriers/traces from `stitchkit/testing` run from packed Bun and Node consumers.
- The official PostgreSQL/Prisma fixture proves duplicate/coalesced admission, stale checkpoint,
  terminal race, compaction conflict, constant-size heads, normalized recovery and rollback on real transactions.

## Schedule delivery

The SQLite schedule service owns occurrence identity, retry eligibility and unique attempt
leases in one row. The partial eligibility index drives batches of 32 and the nearest-due
timer. Typed retry/terminal outcomes, 1–60 second durable backoff, a 30-second dispatch
deadline and a 60-second lease bound failure amplification. Settlement is fenced before
writing state or events. Consumer admission is at-least-once and requires durable key
deduplication. [ADR 0202](../decisions/0202-schedule-retries-preserve-occurrence-identity.md)
defines the transition/event policy and SQLite v4 migration.


## Shared completion invocation receipts

`createModelInvocationLedger` uses the canonical event store for both direct text
completions and audited agent calls. A completion has an operation and invocation
but no artificial agent run; an agent retains its real run ID and loop. The host
verifies caller identity through `authorize`; execution process identity is local.
The runtime `invocations` option binds the same store and a trace callback.

The atomic admission point is `store.appendEventOnce`: a driver transaction checks
for the keyed start by its identity (`events.find`, one index probe in SQLite) and
appends it once. Repeating a completion returns its existing
invocation; changed request/caller/trace conflicts. This fences duplicate execution
across processes without claiming exactly-once upstream execution after a crash.
Provider attempts are independent records with requested, sent and effective model
facts and provenance-aware usage. A provider finish is counted once, even when a
failed stream is drained for its billed usage.

`invocation-attempt.ts` decorates `AgentModelDriver` (preserving `currentModelInvocationAttempt()`
across `stream()` and streamed reads); `invocation-schema.ts` owns the
receipt shapes, `invocations.ts` owns admission/authentication and completion (collecting text directly
over `driver.stream()` with `ownedProviderStream` cleanup),
`invocation-read.ts` owns paginated reads, and `invocation-payload.ts` encrypts and
verifies payload artifacts. No second database or loop is introduced. The optional
agent integration suppresses the legacy provider writer for that invocation.
`currentModelInvocationAttempt` supplies transport correlation; metadata cannot
claim HTTP wire bytes or gateway retries the adapter did not expose.

The host retains the AES-256-GCM payload key separately from its database/archive
and authorizes plaintext artifact reads independently from metadata queries.
Ordinary agent conversation history retains its existing access policy. See
[ADR 0206](../decisions/0206-model-invocations-share-provider-evidence.md) and the
[consumer example](../guide/agent-runtime.md#plain-completions-and-shared-invocation-receipts).

## Independent conversation branches

`branchConversation` is an optional aggregate capability supplied by the built-in memory/SQLite
adapters and `createAgentRuntimeStore`. `store-branch.ts` reads source events and archive companions,
validates the complete source, selects a settled boundary, rekeys typed references and writes the
clone plus `runtime/branched` receipt inside one driver write transaction. The receipt is the
lineage journal; there is no second branch database. The `(destinationConversationId, requestKey)`
pair scopes idempotency. A changed fingerprint or an occupied destination refuses.

`branch-replay.ts` reconstructs active history through the existing reducer. Full terminal
messages settle hash-only checkpoints; their source hashes remain named `sourceSha256` rather than
claiming to hash a rekeyed draft. Compaction mutations retain the full event evidence and restore
SQLite inactive rows. Migrated baselines use optional `history.restore` for their inactive layout.
Run update times reconstructed from transitions use the event's recorded `occurredAt`. Abandon
transitions retain the exact terminal assistant in that same event; legacy missing content refuses.

`branch-identities.ts` separates definitions from references. Runs, messages, operations, tool
calls, approvals, spills and events use destination-derived identities; unresolved references
refuse. Provider-message hashes and their request references are recomputed together.
Application JSON is never recursively rewritten by guessing ID-like strings.

`provider-journal.ts` owns the strict persisted message/request/response schemas used by
`run-provider-ledger.ts` and `branch-provider.ts`. The model invocation ledger writes
`provider/request` and `provider/response` in its own shape; `isModelInvocationRecord` in
`invocation-schema.ts` tells the two apart for the ledger reader and the branch. Provider options on messages and supported
content parts, and canonical reasoning/tool-call provider envelopes, remain provider data.
Their JSON cannot contain undocumented runtime reference keys. Provider-assigned signatures
remain data; runtime approval signatures are removed. Message hashes are checked before rekey,
then request message hashes and body digests are recomputed together.

State, schedule, child, approval-rejection, retry, sandbox, durability and model invocation
facts become `runtime/branch-observation` records, one rule per event kind in
`branch-observations.ts`, checked against the event vocabulary by the compiler. Invocation receipts
keep naming the conversation and run that made the call and lose the encrypted payload body. Operational readers cannot consume these as live commands.
Normalized terminal runs carry no owner or fencing token, approval signatures are removed, and
no schedule, child, projection or effect claim is instantiated. Spills require explicit fresh
`artifactAuthorization`; source authorization is discarded. The destination owner still authorizes
every artifact read. Unknown event/payload versions and opaque provider envelopes refuse.
`branch-runtime-tools.ts` carries what the runtime's own tools wrote into messages by type: coding
tool spill references follow the spills, a deferred tool selection receipt follows its run, and event
search calls and answers cross as the model read them, without invocation payload bodies. `archive-projection.ts` owns ordinary
companion cache envelopes, shared by SQLite import and branch validation. Branch checks unique
names and checkpoints within the full journal, then discards the caches: application-defined values
are never interpreted as transfer codecs. Destination folds rebuild from the rekeyed ledger.

`AgentStoreTransitionRecordSchema` owns the persisted transition vocabulary, including hash-only
checkpoints; the writer and branch replay use the same checkpoint schema. Executable mutations
remain described by `AgentStoreTransitionSchema`. `store-replay.ts` persists baseline/history,
run, seed and admission effects for both archive import and branching; the latter additionally
removes terminal owners and fences. Archive import retains the snapshot's exact live assistant
draft while replay reconstructs inactive compacted history omitted from that snapshot.

See [ADR 0258](../decisions/0258-conversation-branches-have-new-identity-and-no-inherited-authority.md)
and the [public branch contract](../guide/agent-runtime.md#branch-or-restore-with-a-new-identity).
