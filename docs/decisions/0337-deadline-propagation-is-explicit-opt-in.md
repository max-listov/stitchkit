---
title: "ADR 0337 — HTTP deadline propagation is explicit opt-in"
type: decision
status: accepted
created: 2026-11-29
updated: 2026-11-29
---

# ADR 0337 — HTTP deadline propagation is explicit opt-in

**Relations:** Serves **I1**, **I6**, **I8**, **I9**, **I10**, **I14**.

## Context

`stitchkit` and `stitchkit/http` support hop-by-hop relative HTTP deadline budget propagation via `DEADLINE_BUDGET_HEADER` (`x-stitchkit-timeout-ms`). When enabled, the client attaches the remaining monotonic timeout budget before dispatch and recomputes it on transport retries; on the server, `createHandler` / `createServer` clamps that budget to the endpoint's declared `timeout` and exposes `ctx.remainingTimeoutMs(reserveMs?)`.

Initially, `createHttpClient` and `createClient` treated any per-call `timeout` — and in `createClient`, any contract-declared `endpoint.timeout` — as implicitly enabling `propagateDeadline: true`, even when `propagateDeadline` was omitted or explicitly set to `false` on the client configuration:

- Every cross-origin browser call to an endpoint declaring `timeout` or passing `{ timeout }` silently gained a custom `x-stitchkit-timeout-ms` request header. Because `x-stitchkit-timeout-ms` is not a CORS-safelisted request header, browsers turned previously simple requests into `OPTIONS` preflights and failed outright against third-party origins or custom CORS allowlists (`Access-Control-Allow-Headers`) that did not explicitly permit `x-stitchkit-timeout-ms`.
- Callers that only wanted a local client timeout — including `createHttpClient` talking to non-StitchKit origins, or `createClient` configured with `propagateDeadline: false` — still emitted the custom wire header whenever `timeout` or `endpoint.timeout` was present, breaking the expectation that `propagateDeadline: false` disables propagation unless a call explicitly opts in.
- A contract author adding `timeout` to an endpoint declaration (I1) inadvertently altered the client's outbound wire headers and CORS preflight profile across every browser consumer (I6, I14).

## Decision

1. **Explicit opt-in only (I9).** Outbound `x-stitchkit-timeout-ms` emission is controlled strictly by `propagateDeadline` and defaults to `false`. Setting `config.timeout`, contract-declared `endpoint.timeout`, or per-call `options.timeout` sets only the local client request deadline (I10); none of them implicitly enables header propagation.
2. **One symmetric rule across both client executors (I8).** Both `createHttpClient` (including `createClient` backed by `createHttpExecutor`) and `createClient`'s bare-fetch path (`createFetchExecutor`) resolve deadline propagation with the identical precedence expression:
   ```ts
   const shouldPropagate = options?.propagateDeadline ?? config.propagateDeadline ?? false;
   ```
   - Client-level `propagateDeadline: true` enables propagation for every call on that client using the effective timeout (`options?.timeout ?? endpoint.timeout ?? config.timeout ?? 30_000`), unless a call explicitly passes `{ propagateDeadline: false }`.
   - Client-level `propagateDeadline: false` or omitted emits no `x-stitchkit-timeout-ms` header regardless of `endpoint.timeout` or `options.timeout`, unless a call explicitly passes `{ propagateDeadline: true }`.
   - A caller-supplied `x-stitchkit-timeout-ms` header on the request is still preserved untouched, and transport retries still recompute the remaining budget when propagation is enabled.
3. **Server-side contract unchanged.** `createHandler` / `createServer` continues to honour inbound `x-stitchkit-timeout-ms` headers (clamped to `endpoint.timeout`, failing fast with `408 REQUEST_TIMEOUT` on `'0'` after authorization, ignoring malformed values) and keeps `x-stitchkit-timeout-ms` in `DEFAULT_CORS_ALLOW_HEADERS` so StitchKit servers accept propagated headers from opted-in clients without extra CORS boilerplate.

## Consequences

- Existing callers that set `timeout` or declare `endpoint.timeout` no longer emit `x-stitchkit-timeout-ms` or trigger unexpected CORS preflights against third-party origins or custom CORS allowlists.
- Multi-hop StitchKit callers that want downstream servers to observe their remaining budget must opt in explicitly via `propagateDeadline: true` on `createHttpClient(...)`, `createClient(contract, { ..., propagateDeadline: true })`, or per-call `.withOptions(..., { propagateDeadline: true })`.
- `timeout` and `propagateDeadline` each own one clear, orthogonal responsibility (I9): `timeout` bounds waiting locally; `propagateDeadline` opts into putting the remaining budget on the wire.
- Changing implicit header emission on `timeout` / `endpoint.timeout` is a documented behavioural change for `stitchkit` and `stitchkit/http` (I14), recorded in the changelog and upgrade guide.
