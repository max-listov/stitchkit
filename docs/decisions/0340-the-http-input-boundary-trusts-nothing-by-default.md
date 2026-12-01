---
title: "ADR 0340 — The HTTP input boundary trusts nothing by default"
type: decision
status: accepted
created: 2026-11-30
updated: 2026-11-30
amends:
  - "0051"
---

# ADR 0340 — The HTTP input boundary trusts nothing by default

**Relations:** Amends [ADR 0051](0051-signed-webhooks-retain-raw-json.md) (an unset `maxJsonBodyBytes` is no longer unbounded). Sits beside [ADR 0260](0260-proxy-origin-trust-is-separate-from-client-ip.md): `trustProxy` now uses the same `trustedPeer` vocabulary as `proxyOrigin`, and the two policies stay independent. Applies [ADR 0042](0042-the-audit-row-may-name-the-cause.md) to schema failures and [ADR 0198](0198-stable-is-earned-and-kept-on-a-budget.md) to the breaks of `stitchkit/server`. Serves **I10**, **I12**, **I13**.

## Context

A security pass over the input boundary found six places where a value the client controls, or a credential nobody bounded, was trusted because no option said otherwise:

- `trustProxy: true` took the **leftmost** `X-Forwarded-For` entry. Behind nginx `$proxy_add_x_forwarded_for` that entry is whatever the client wrote, so `X-Forwarded-For: 127.0.0.1` made `ctx.ipAddress` loopback and passed an `isLoopbackAddress` rule.
- Without `maxJsonBodyBytes` a JSON body was read whole: a 50 MiB anonymous POST answered `200` with the process at 229 MB RSS, and under Node no runtime limit applies.
- Every `ZodError` became `VALIDATION_ERROR` 400 with its issues, including one thrown by handler code parsing an upstream answer or a database row — internal schema paths and enum values reached the caller, and a server fault was reported as a client one.
- `staticRoute` served dot files (`.env`, `.git/config`) that sat in its directory.
- `verifyJwt` accepted a token without `exp` for as long as the secret lived.
- `verifyTelegramInitData` without `maxAgeSeconds` accepted a signed string forever.

## Decision

The boundary's default is the safe answer; trusting more is a named option.

- **Client IP.** `trustProxy` is `{ trustedPeer(address) }`, not a boolean. `X-Forwarded-For` is read only when the real socket peer is a trusted proxy, and then from the right: each trusted hop is skipped and the first untrusted address is the client (the leftmost when every hop is trusted). A hop that is not an IP address makes the client unknown (`''`), never a guess. `X-Real-IP` is not read: it carries no chain to check. Without a socket peer (`extractIp` called without `socketIp`) the header is ignored. One algorithm in `internal/request.ts` serves `createHandler`, `createServer`, `serveNode`, `wrapInRequestContext`, `extractIp` and `getClientInfo`.
- **Body size.** One default, `DEFAULT_REQUEST_BODY_BYTES` = 1 MiB (`server/request-body.ts`), bounds a JSON body when neither the endpoint nor the handler sets `maxJsonBodyBytes`, `parseBody` on a raw route, and the audit payload read. There is no unbounded mode; the refusal stays `400 BAD_REQUEST` before buffering, parsing or the handler.
- **Validation errors.** `VALIDATION_ERROR` is raised only at the contract boundary: `parseContractInput` validates `params`, `input` and multipart fields and throws `invalidInput(zodError)` — an `AppError` with `details.issues` and the `ZodError` as `cause`. `normalizeError` and `errorCode` no longer special-case `ZodError`: any other one is an unexpected throw, answered `INTERNAL_SERVER_ERROR` 500 with the generic message, its text logged and written to the audit row. A tool factory's `context` failing its schema is the application's own value and is a 500 too.
- **Static files.** `staticRoute` answers `404` for any path segment starting with a dot, after the containment check and before the filesystem is asked, unless the exact name is in `allowedDotNames` (`['.well-known']`). Entries that are not one dot-segment name are refused at construction. The check is on the URL; a symlink the author placed in the directory is the author's decision.
- **JWT.** `verifyJwt` requires `exp`; `expiration: 'optional'` accepts a token without one for applications that bound its lifetime elsewhere. A present `exp` is enforced in both modes.
- **Telegram `initData`.** `maxAgeSeconds` defaults to one day; there is no unbounded mode.

## Proof

- `packages/core/tests/client-ip-forwarded.test.ts` — the spoofed chain resolves to the real client and fails a loopback rule over a real Bun socket; a direct loopback request passes. All six tests fail on the leftmost-entry implementation.
- `packages/core/tests/json-body-default-limit.test.ts` — over 1 MiB without a limit is refused before the handler, a 50 MiB stream is cut after about 16 chunks; small bodies and a raised limit pass.
- `packages/core/tests/handler-zod-error-is-internal.test.ts` — invalid input is 400 with issues; a handler's upstream `ZodError` is 500 without them, its text in the audit row.
- `packages/core/tests/safe-auth-defaults.test.ts` — `/.env`, `/.git/config`, `%2Eenv` are 404, `allowedDotNames` serves exactly what it lists; a JWT without `exp` is refused unless optional; `initData` older than a day is refused, an explicit `maxAgeSeconds` wins both ways.

## Consequences

- Breaking for applications using `trustProxy: true`, bodies over 1 MiB without a declared limit, `ZodError` as a client refusal or `instanceof ZodError` in `onError`, published dot files, `exp`-less JWTs and day-old `initData`; migrations `trusted-proxy-chain`, `json-body-default-limit`, `validation-error-is-input-only` and `safe-auth-defaults` in `docs/guide/upgrading.md`.
- A server behind a proxy on the same host still sees loopback as every peer unless `trustProxy` resolves the visitor; the guide and `isLoopbackAddress` say so.
