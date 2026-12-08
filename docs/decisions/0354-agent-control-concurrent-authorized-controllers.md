---
title: "ADR 0354: Agent control permits concurrent authorized controllers"
description: "Remove the single-controller lease from createAgentHarnessControlServer and retire LEASE_CONFLICT; conversation access and write authorization belong to the application authorize hook while observe connections remain read-only."
type: decision
status: accepted
amends: ["0131"]
created: 2026-12-08
updated: 2026-12-08
---

# ADR 0354 — Agent control permits concurrent authorized controllers

**Relations:** Amends [ADR 0131](./0131-harness-leaves-preserve-canonical-agent-identity.md) by replacing its exclusive single-controller lease per conversation with concurrent authorized `access: 'control'` attachments; every other clause of ADR 0131 and single-process local terminal attachment in [ADR 0133](./0133-agent-tui-is-an-optional-package-over-one-controller.md) stay in force.

## Context

ADR 0131 originally restricted `createAgentHarnessControlServer` to one exclusive `access: 'control'` connection per conversation, refusing any second controller with `LEASE_CONFLICT`.

In multi-window desktop hosts and shared multi-participant conversations, three ordinary cases break under a single controller lease:

1. A second authorized participant opening a shared conversation.
2. A second browser tab of the same user.
3. A second desktop window of the same user.

Meanwhile, `HeadlessAgentHarness` already serializes concurrent `submit` calls per conversation with durable `idempotencyKey` deduplication, guards `respondToApproval` and `respondToInput` with per-request canonical keys and response-time authorization hooks (`authorizeApprovalResponse`, `authorizeInputResponse`), handles concurrent `interrupt` calls with optimistic revision checks, and `bindAgentHarnessRealtime` runs the application's `authorize` hook on every request (`attach`, `submit`, `respond-approval`, `respond-input`, `interrupt`, `snapshot`) and supports per-socket `revoke(conversationId, matches)`.

The single-controller lease therefore added no security boundary while blocking legitimate multi-screen and multi-user collaboration.

## Decision

1. **Concurrent `access: 'control'` attachments:** `createAgentHarnessControlServer` allows any number of connections to attach with `access: 'control'` to the same conversation simultaneously. Each connection independently tracks its own `attached` mode (`'observe' | 'control'`), pending attachments, and overflow lifecycle.
2. **Read-only `observe` stays enforced:** mutating operations (`submit`, `respond-approval`, `respond-input`, `interrupt`, `set-permission-mode`) require the calling connection to be attached with `access: 'control'`, returning `LEASE_REQUIRED` for an `'observe'` attachment and `NOT_ATTACHED` when unattached.
3. **Authorization and optional exclusivity belong to `authorize`:** `bindAgentHarnessRealtime` continues to authorize every request with the caller's verified identity and conversation policy. Applications that want single-writer or owner-only `interrupt` semantics enforce that policy in `authorize` (and `authorizeApprovalResponse` / `authorizeInputResponse`), rather than inheriting an unconditional server lock.
4. **Retire `LEASE_CONFLICT` cleanly (I8, ADR 0238):** remove the unemittable `'LEASE_CONFLICT'` code from `AgentControlErrorCodeSchema` (`stitchkit/agent-runtime/browser`) as part of the pre-1.0 minor break instead of keeping a permanent dead enum member.

## Consequences

- Shared conversations, multi-tab browsers, and multi-window desktop clients can attach with `access: 'control'`, submit turns, answer approvals/inputs, and interrupt runs concurrently without fighting over a lease.
- Each connection's `attach`, `detach`, downgrade (`control → observe`), and `bindAgentHarnessRealtime.revoke(conversationId, matches)` remain isolated from other controllers on the same conversation.
- Applications that previously relied on `createAgentHarnessControlServer` automatically rejecting a second `control` client must enforce any desired single-writer rule in `authorize`, and consumers switching exhaustively over `AgentControlErrorCode` remove `'LEASE_CONFLICT'` (documented in `docs/guide/upgrading.md` with server-first rollout guidance).
- Local single-process terminal controllers (`stitchkit-tui`, ADR 0133) attach directly to `HeadlessAgentHarness` and are unaffected.
