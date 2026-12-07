---
title: Native structured user input (`respond-input` / `waiting-input`) in createHeadlessAgentHarness
description: Support durable tool-input-request and tool-input-response exchanges inside the native agent step loop, headless harness, realtime control server, browser projection, and Postgres/SQLite stores without encoding answers into approval.reason.
type: decision
status: accepted
created: 2026-12-06 22:43 +04:00
updated: 2026-12-06 23:58 +04:00
---

# 0351 — Native structured user input (`respond-input` / `waiting-input`) in `createHeadlessAgentHarness`

## Context

`stitchkit/agent-runtime/browser` already defines the interactive `waiting-input` activity state and the `respond-input` browser control command for remote-host runtimes, while `createHeadlessAgentHarness` previously returned `UNSUPPORTED_OPERATION` on `respond-input`. As a result, a consuming project implementing an interactive cloud question tool had to overload `needsApproval: true`, repurpose `tool-approval-response.reason` to carry serialized JSON answers, and special-case that tool name across backend and UI code.

A native cloud `waiting-input` / `respond-input` flow must preserve every guarantee of the durable agent runtime:

- peer-free, browser-safe schemas with a single owner (I3, I8);
- fail-closed defaults on user cancellation, secret collection, malformed answers, and standalone stateless completions (I9, I12);
- full durability across restarts in Memory, SQLite, and `createPostgresAgentRuntimeStore` without an incompatible SQL schema migration (I10);
- cryptographic tamper protection and response-time responder authorization before any durable write (I12);
- honest browser activity derivation without mutating native-only `AgentConversationView` fields (I13);
- strict wire compatibility on `ExecutorMessagePartSchema` (ADR 0334, ADR 0342).

## Decision

### 1. Single peer-free input vocabulary (`agent-parts/input.ts`)

`AgentInputOptionSchema`, `AgentInputQuestionSchema`, `AgentInputAnswerSchema`, `AgentToolInputPromptSchema`, and `validateAgentInputAnswer` live once in `packages/core/src/agent-parts/input.ts` (importing only `zod`).

- `stitchkit/agent-runtime/browser` exports the option, question, and answer schemas/types directly from `agent-parts/input.ts`.
- `stitchkit/tools` exports `AgentToolInputPromptSchema`, `AgentToolInputPrompt`, `AgentInputQuestion`, `AgentInputOption`, and `AgentInputAnswer` for tool authors.
- `AgentToolInputPromptSchema` refuses blank prompts, duplicate `question.id` or `option.id` values, empty `options: []` without `allowFreeText: true`, and `secret: true` (fail-closed: cloud `tool-input-response` parts persist as durable JSON in snapshots and archives, so credentials must never be collected through durable tool-input messages).
- `validateAgentInputAnswer` validates every declared question (single-select membership, `multiSelect` non-empty unique arrays, `allowFreeText` allowance, no bare `{ text }` bypass when `questions` are declared, and no unknown question IDs) without echoing raw submitted values in error messages.

### 2. Durable message parts and wire boundaries

- `AgentMessagePartSchema` gains `AgentToolInputRequestPartSchema` (`type: 'tool-input-request'`, `inputId`, `callId`, `prompt`, `questions?`, `signature?`) and `AgentToolInputResponsePartSchema` (`type: 'tool-input-response'`, `inputId`, `answer`). Because both serialize inside existing JSON `AgentMessage.parts`, Memory, SQLite, and `createPostgresAgentRuntimeStore` persist and recover them across process restarts with zero DDL changes.
- `AgentModelAssistantContentPartSchema` and `AgentModelToolContentPartSchema` mirror those parts for runtime continuation replay; both `normalizeProviderHistory` and `toAiSdkModelMessages` strip them before any model provider wire serialization.
- `ExecutorMessagePartSchema` (`agent-executor/vocabulary.ts`) stays unchanged (ADR 0334 / ADR 0342): `tool-input-*` parts are cloud runtime durability parts and never cross the executor wire.

### 3. Tool contract and step loop continuation

- `AgentTool` and `DefineAgentToolConfig` gain optional `needsInput(input, call)` returning an `AgentToolInputPrompt | undefined | void` (sync or async), and `AgentToolCall` gains optional `userInput?: AgentInputAnswer`.
- When `needsInput` returns a prompt (either directly during a step or after a `needsApproval` tool is approved), the runtime validates it against `AgentToolInputPromptSchema`, signs it when `loop.toolInputSecret ?? loop.toolApprovalSecret` is configured (WebCrypto HMAC-SHA256 with domain separator `'stitchkit-tool-input-v1'` over normalized JSON of both `toolInput` and `{ prompt, questions }`), emits `tool-input-request`, records an entity barrier for dependent calls, and pauses the run cleanly (`provider_stop`, bypassing `protocol.acceptTerminal`).
- `runtime.submit` forces `policy: 'queue'` and bypasses `coalescePending` for all `role: 'tool'` submissions so `inputPolicy: 'inject' | 'supersede'` and coalescing cannot swallow or abort approval or input replies.
- On continuation (`executeInputContinuations`), HMAC verification runs **before** branching on `answer.cancelled`. When `answer.cancelled === true`, `tool.execute` is **never called**; instead, `tool-output-denied` records the cancellation reason (`answer.text?.trim() || 'User cancelled input request'`) in durable `tool-result` history so the model can continue the turn safely. When valid answers are supplied, `tool.execute` receives `{ ...call, userInput: answer }`.
- When an assistant step emitted multiple parallel pending approval/input calls and only a subset has been answered, `hasUnsettledAssistantInteraction` pauses cleanly (`provider_stop`) without prematurely calling the model or tripping `acceptTerminal` until all calls in that assistant message settle.
- Stateless `completeText` / `completeObject` / `streamComplete` preflight `needsInput` alongside `needsApproval` and fail closed with `AgentToolInputError(..., { reason: 'input-unsupported' })` before running any sibling tools in that step.

### 4. Harness, authorization, realtime control, browser projection, and branching

- `HeadlessAgentHarness` exposes `pendingInputs(conversationId)` (resolving `tool-call` cumulatively across prior assistant messages for combined `needsApproval` + `needsInput` tools and ignoring `failed`/`superseded` messages) and `respondToInput(decision)` with canonical idempotency key `tool-input:${inputId}` and durable conflict checks.
- `HeadlessAgentHarnessConfig.authorizeInputResponse` runs **before** prompt-question validation (I12). Rejecting a responder appends a durable `'input/response-rejected'` event, throws `AgentHarnessInputRejectedError`, and leaves the pending request open for an authorized responder.
- `createAgentHarnessControlServer` (and therefore `bindAgentHarnessRealtime`) handles `operation: 'respond-input'` through `harness.respondToInput(...)`; `set-permission-mode` remains `UNSUPPORTED_OPERATION` on cloud harnesses.
- `stitchkit/agent-runtime/browser` exports `deriveAgentPendingInputs(conversation)` and wires `deriveAgentConversationActivity` / `deriveAgentConversationState` to surface `'waiting-input'` from durable cloud snapshots while keeping `AgentConversationView.pendingInputs` untouched (`undefined`) on cloud snapshots.
- `branchConversation` rekeys `inputId` across `tool-input-request`, `tool-input-response`, and `'input/response-rejected'` observations, strips HMAC `signature` on branched requests, and preserves structured `answer` payloads verbatim without opaque-key rekeying.

## Consequences

- Consuming applications can build structured interactive tools (`needsInput` + `call.userInput` + `controller.respondInput`) directly on `createHeadlessAgentHarness`, `bindAgentHarnessRealtime`, and `createPostgresAgentRuntimeStore` without overloading `needsApproval` or encoding JSON into `approval.reason`.
- Exhaustive switches over `AgentMessagePart`, `AgentModelAssistantContentPart`, `AgentModelToolContentPart`, `AgentStepContentPart`, or `AgentStoreEventKind`, as well as custom test doubles implementing `HeadlessAgentHarness`, must add the new `tool-input-*` / `'input/response-rejected'` / `pendingInputs` / `respondToInput` members.
