---
title: "ADR 0359 — Domain-free auth crypto primitives, isolated Apple OIDC leaf, and fail-closed cookie and TrustFence guards"
description: "Add domain-free server crypto primitives, isolated stitchkit/apple optional-peer leaf, Web-Fetch allowlist reverse proxy, TrustFence strict write-Origin and non-browser Bearer lane, and fail-closed __Host- cookie enforcement."
type: decision
status: accepted
amendedBy: ["0419"]
created: 2026-12-14
updated: 2026-12-14
---

# ADR 0359 — Domain-free auth crypto primitives, isolated Apple OIDC leaf, and fail-closed cookie and TrustFence guards

**Relations:** Sits beside [ADR 0060](0060-official-starter-composes-next-and-stitchkit.md), [ADR 0151](0151-a-trust-fence-names-its-lanes-because-one-of-them-bypasses-hooks.md), [ADR 0260](0260-proxy-origin-trust-is-separate-from-client-ip.md), and [ADR 0340](0340-the-http-input-boundary-trusts-nothing-by-default.md). Serves **I4**, **I6**, **I7**, **I8**, **I9**, **I10**, **I12**, **I14**.

## Context

Applications across the ecosystem repeatedly hand-rolled the same storage-free cryptographic and HTTP boundary mechanics: opaque 256-bit tokens and prefixed API keys, password hashing with dummy-verify timing protection, AES-256-GCM secret sealing at rest, versioned HMAC JSON tokens and signed cookies, CSPRNG one-time/pairing codes, channel-isolated HTTP HMAC request signing with bounded replay guards, server-side OAuth transaction cookies, Apple Sign-In OIDC verification, pure refresh-token rotation state machines, periodic Socket.IO session re-admission, declarative `onRequest` rate-limit hooks, Web-Fetch allowlist reverse-proxying, and environment wiring for `createTrustFence`. Hand-rolled copies drifted in entropy floors, HKDF key separation, `scrypt` `maxmem` bounds, constant-time nonce checks, `//` SSRF guards, and `__Host-` cookie invariants.

## Decision

1. **Domain-free server crypto primitives (`stitchkit/server` and `stitchkit/node`):** Export `defineOpaqueToken`, `definePrefixedApiKey`, `createPasswordHasher`, `createSecretCipher`, `createSignedTokenCodec`, `defineSignedCookie`, `generateOneTimeCode`, `createOneTimeCodeCodec`, `createHmacRequestSigner`, `createReplayGuard`, `createOAuthTransactionCookie`, and `createRefreshRotation` directly from `packages/core/src/server/security/*.ts` via `entrypoints/server.ts` and `entrypoints/node.ts` (zero non-entrypoint barrel files, per the re-export ratchet) with zero database or domain coupling (`I4`), unique per-primitive HKDF-SHA256 tags, 32-byte minimum secrets/entropy floors (amended by ADR 0419: 16 bytes for a token that is accepted once), verify-before-parse decoding, and ES/Web-only declaration types so `stitchkit/node` stays free of `@types/bun` (`I6`).
2. **Isolated `stitchkit/apple` optional-peer leaf (`I7`, `I14`):** Mirror `stitchkit/google` with `jose` (`^6.1.0`) as an optional peer. Keep `jose` types internal to the module, verify asymmetric-only algorithm allowlists and constant-time SHA-256/raw nonces via `secretsEqual`, and cover `stitchkit/apple` in the consumer-lane peer-floor and missing-peer matrices.
3. **Fail-closed `__Host-` cookie validation and `TrustFence` strict-Origin / non-browser Bearer lane (`I9`, `I12`):**
   - `defineCookie` validates RFC 6265bis `__Host-` invariants (`secure: true`, `path: '/'`, no `domain`) unconditionally at construction time whenever `name` starts with `__Host-` (case-insensitive) or `hostOnly: true`, enforces RFC 6265 token characters in `name`, and rejects semicolons and control characters in `path`/`domain`.
   - `createTrustFence` adds opt-in `strictWriteOrigin` (`'missing-origin'` on `TrustRefusalReason`), `allowNonBrowserBearer` (boolean or fail-closed `(request, lane) => boolean` predicate, RFC 9110 §11.1 case-insensitive `Bearer` strictly when `Origin`, `Sec-Fetch-Site`, and `Cookie` are absent), and `allowNonBrowserSockets` (fail-closed predicate for non-browser WebSocket/Socket.IO upgrades without browser session headers), all requiring `strictWriteOrigin: true` while keeping `trustedHosts` first and zero peer-IP inspection per ADR 0151.
   - `LifecycleHooks.onRequest` receives an optional `{ ipAddress }` second argument resolved under ADR 0340 so `createHttpRateLimitHook` enforces per-rule namespaced limits over `createRateLimiter()` with HTTP 429, `Retry-After`, and the canonical error envelope.
   - `createSocketIOServer` adds optional periodic `readmit` (`socket-io-readmit.ts`) with non-overlapping timer cleanup on shutdown/close.
4. **Web-Fetch allowlist reverse proxy and `TrustFence` env wiring (`I6`, ADR 0060, ADR 0260, ADR 0340):** Export RN/Hermes-safe `forwardToApi` and `createApiProxy` on `stitchkit/http` (zero `next/*`, `node:*`, or `zod`; blocks `//` SSRF, `//` open redirects, and hop-by-hop/spoofing headers; forwards `sec-fetch-site`; imposes no artificial `< 16 KB` `Authorization` cap) and `trustedBrowserAuthorities` / `createTrustFenceFromEnv` on `stitchkit/server` and `stitchkit/node` without mixing client-IP `trustProxy` or reading `X-Real-IP`.

## Consequences

- Breaking on `stitchkit/server` for callers constructing `defineCookie({ name: '__Host-...' })` without `secure: true` and `path: '/'` or with `domain`, and for exhaustive switches over `TrustRefusalReason` (now includes `'missing-origin'`); documented in `CHANGELOG.md` and `docs/guide/upgrading.md`.
- `safeInternalReturnPath` moves to `internal/return-path.ts` so `stitchkit/oauth` and `stitchkit/server` share one owner without adding a cross-part edge.
- `create-stitchkit` template adoption ships in a subsequent starter train after core publication (`starter-lane --mode=target` pins published core).
