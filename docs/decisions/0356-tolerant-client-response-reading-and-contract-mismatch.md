---
title: Tolerant client response reading and RESPONSE_CONTRACT_MISMATCH
description: Strip unknown object keys recursively when contract clients and stream readers validate 2xx answers while keeping servers strict, and classify remaining response or body-presence mismatches as RESPONSE_CONTRACT_MISMATCH.
type: decision
status: accepted
amendedBy: ["0404"]
created: 2026-12-08
updated: 2026-12-08
---

# 0356 — Tolerant client response reading and RESPONSE_CONTRACT_MISMATCH

**Relations:** Extends [ADR 0005](./0005-typed-client.md), [ADR 0117](./0117-contract-streams-own-validation-and-wire-termination.md), [ADR 0232](./0232-http-remote-retains-error-policy-and-caller-signal.md), [ADR 0288](./0288-an-unrouted-call-is-an-unknown-operation-and-a-contract-has-a-fingerprint.md), and [ADR 0330](./0330-a-contract-operation-declares-its-refusals.md); complements [ADR 0148](./0148-a-refusal-that-never-left-the-process-is-a-validation-error.md) and [ADR 0340](./0340-the-http-input-boundary-trusts-nothing-by-default.md).

## Context

Consuming projects frequently declare shared contract DTOs with `z.strictObject()` so servers cannot accidentally leak undeclared fields in JSON responses. Because `createClient` and contract stream readers previously parsed 2xx responses directly against the author's original `endpoint.output` and `stream.item` schemas, rolling deployments broke every older client (CLI, web app, or remote proxy via `implementRemote`) the moment a newer server added a single backward-compatible field to a response object.

Worse, a client-side validation failure escaped `createClient` as a raw `ZodError` (or a bare `Error` when a void endpoint returned body bytes). When called through `implementRemote`, that raw `ZodError` hit `normalizeError` (ADR 0340) and was reported to the caller as `500 INTERNAL_SERVER_ERROR` with `"Internal server error"` — blaming the server for an operation that had already returned 2xx and discarding the mismatch paths. On the browser side, `apiErrorRetry` (`stitchkit/react`) did not inspect `error.retryable === false` or exclude contract-mismatch codes, risking automatic retries against a deterministic schema mismatch after a server-side mutation had succeeded.

## Decision

1. **Asymmetric tolerance: strict producer, tolerant reader (I1, I3).** Server-side validation (`validateHandlerOutput` and `checkContractStreamItem`) continues to parse against the author's original schemas unchanged, so a server with `z.strictObject()` still rejects any handler or producer that emits undeclared fields. Client-side validation in `createClient` (both `HttpClient`/Ky and bare `fetch`), `implementRemote`, and `parseContractStream` parses 2xx payloads through a cached, non-mutating relaxed view (`forgivingResponseSchema` in `packages/core/src/browser/response-contract.ts`) that replaces strict `z.ZodObject` catchall (`z.ZodNever`) with default stripping recursively across every Zod v4 composite type (`ZodArray`, `ZodTuple`, `ZodRecord`, `ZodMap`, `ZodSet`, `ZodUnion`, `ZodDiscriminatedUnion`, `ZodXor`, `ZodIntersection`, `ZodOptional`, `ZodExactOptional`, `ZodNullable`, `ZodNonOptional`, `ZodDefault`, `ZodPrefault`, `ZodCatch`, `ZodReadonly`, `ZodSuccess`, `ZodPipe`, `ZodCodec`, `ZodPreprocess`, `ZodLazy`, and direct or mutual getter-recursive objects). (amended by ADR 0404: the view lives in `packages/core/src/internal/forgiving-schema.ts`, a client on a socket reads through it too, and a union tries the author's branches first)
2. **Preserve intentional openness and all semantic rules (I3, I10).** Relaxation never mutates the original schema, caches results per schema identity in a `WeakMap`, preserves `.loose()` / `.looseObject()` (unknown keys kept), recursively relaxes explicit `.catchall(S)` value schemas without removing catchall validation, and keeps every declared field type, required property, enum, `.refine()`, `.transform()`, and codec check strict. `ZodObject` clones install lazy getters on the cloned shape and register the clone in the cache before recursion so pre-frozen getter-recursive schemas never overflow the stack; `ZodLazy` clones clear `_cachedInner` so previously parsed lazy schemas do not bypass relaxation.
3. **One registered failure code: `RESPONSE_CONTRACT_MISMATCH` (I2, I8, I13).** Register `RESPONSE_CONTRACT_MISMATCH: 502` in `STITCH_ERROR_STATUS` (and exit code `1` in `DEFAULT_EXIT_CODES`). Any remaining client-side schema mismatch (output or stream item), a `204` / `Content-Length: 0` reply for an endpoint declaring `output`, or a non-empty body for a void endpoint becomes `ApiError('RESPONSE_CONTRACT_MISMATCH', { status: 0, retryable: false, details: { message, operation, responseReceived: true, issues }, traceId?, cause? })` with `issues` capped at 20 `{ path, code, message }` entries.
   - `implementRemote` (`projectRemoteError`) maps `status: 0` to `502` via `STITCH_ERROR_STATUS` while preserving `retryable: false`, `details`, `traceId`, and in-process `cause` (which is never serialized to HTTP wire responses).
   - Remote `502 RESPONSE_CONTRACT_MISMATCH` envelopes forwarded from a downstream proxy keep their `status: 502` and upstream `details.operation` intact.
   - Because `RESPONSE_CONTRACT_MISMATCH` is in `STITCH_ERROR_STATUS`, it works uniformly with `isStitchErrorCode`, `createErrorHook`, `ErrorCodeMapping`, `withDeclaredRefusals`, and `client.<op>.refusal(err)`.
   - Server-side stream producer rejections remain `STREAM_ITEM_INVALID` (`500`); only client-side stream item decode mismatches switch to `RESPONSE_CONTRACT_MISMATCH`.
4. **Transport boundary stays explicit.** Syntactically malformed non-JSON response bodies and chunked empty `200` responses without `Content-Length: 0` remain transport `UNKNOWN_ERROR` failures on both `HttpClient` and bare `fetch`.
5. **Never auto-retry deterministic contract mismatches (I2).** `apiErrorRetry` in `stitchkit/react` adds `'RESPONSE_CONTRACT_MISMATCH'` to `DEFAULT_NEVER_RETRY` and stops retrying whenever `ApiError.is(error) && error.retryable === false`, covering both direct client errors (`status: 0`) and proxied `502` errors even when a caller supplies a custom `never` list.

## Consequences

- Adding optional or extra fields to a server's `z.strictObject()` response no longer breaks older web bundles, CLIs, or remote proxies during rolling deployments; unknown keys are stripped cleanly before reaching caller code.
- Real contract regressions (wrong type, missing required field, unknown enum value, unexpected body presence) produce a typed, non-retryable `RESPONSE_CONTRACT_MISMATCH` error naming the operation, confirming the 2xx response was received (`responseReceived: true`), and listing bounded mismatch paths — never a raw `ZodError` or `500 INTERNAL_SERVER_ERROR`.
- Adding `RESPONSE_CONTRACT_MISMATCH` to `STITCH_ERROR_STATUS` and changing client response/stream mismatch error types is a minor breaking change (`0.142.0`) documented in `docs/guide/upgrading.md#response-contract-mismatch`.
