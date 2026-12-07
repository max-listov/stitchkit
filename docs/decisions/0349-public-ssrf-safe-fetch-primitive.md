---
title: "ADR 0349: Public SSRF-safe DNS-pinned outbound fetch (createSafeFetch)"
description: Export createSafeFetch on stitchkit/server and stitchkit/node over one unified IP classifier and pinned HTTP/HTTPS transport with streaming decompression caps, monotonic private-host allowlists, RFC 6066 TLS SNI, and typed SafeFetchError refusals.
type: decision
status: accepted
amends: ["0275"]
created: 2026-12-06 20:37 +04:00
updated: 2026-12-06 20:37 +04:00
---

# ADR 0349 — Public SSRF-safe DNS-pinned outbound fetch (`createSafeFetch`)

Serves **I8**, **I9**, **I10**, **I12**, **I13**. Amends [0275](0275-a-guarded-fetch-pins-the-validated-address.md).

## Context

[ADR 0275](0275-a-guarded-fetch-pins-the-validated-address.md) established an internal DNS-pinned SSRF boundary (`internal/secure-fetch.ts` and `internal/pinned-http.ts`) shared by OAuth CIMD, media tools, and CLI downloaders/updaters, while `stitchkit/server` exported only `isPublicIp`. Consuming projects making untrusted outbound HTTP calls (external feeds, metadata APIs, artwork, remote media, or self-hosted local adapters) had no public DNS-pinned fetch primitive and risked re-implementing IP filtering, redirect re-validation, TLS SNI, and streaming decompression caps by hand.

Auditing the internal boundary also exposed three structural defects:

1. `internal/secure-fetch.ts` carried a second IPv4/IPv6 table (`isPrivateIp`) beside `internal/request.ts#isPublicIp`; that duplicate missed RFC 6052 well-known NAT64 (`64:ff9b::/96`), while `isPublicIp` missed `192.31.196.0/24`, `192.52.193.0/24`, `192.175.48.0/24`, `2002::/16`, `3fff::/20`, and RFC 4007 zone-scoped IPv6 rejections.
2. `fetchPinnedDocument` duplicated the redirect loop of `fetchGuarded`, and `pinned-http.ts` passed `servername: url.hostname` even for IP literals (violating RFC 6066 and throwing `ERR_INVALID_ARG_VALUE` on Node) and did not transparently bound decompressed streams.
3. Internal callers had no typed error union separating address-privacy refusals (`allowPrivateHosts`-liftable) from scheme, credential, redirect, timeout, or response-size refusals.

## Decision

1. **Export `createSafeFetch`, `SafeFetch`, `SafeFetchOptions`, `SafeFetchLookup`, `SafeFetchError`, and `SafeFetchErrorReason` from `stitchkit/server` and mirror them on `stitchkit/node`.**
   - `SafeFetch` matches `ClientFetch` (`(input: string | URL | Request, init?: RequestInit) => Promise<Response>`), honors `init.redirect` (`'follow' | 'manual' | 'error'`), supports arbitrary HTTP methods and request bodies, applies Fetch Standard redirect method/body downgrades on `301`/`302`/`303`/`307`/`308` only, and irreversibly strips non-negotiation headers on cross-origin redirects.
   - `SafeFetchOptions.lookup` (`(hostname: string) => Promise<readonly string[]>`) is exported without `@types/node` types so consumers can inject deterministic test resolvers or custom DNS policies while every returned IP remains validated and pinned. The socket `transport` seam remains internal-only (amending ADR 0275).
   - `SafeFetchError` carries a closed `reason` union (`SafeFetchErrorReason`) and a `Symbol.for` cross-chunk brand (`SafeFetchError.is` / `[Symbol.hasInstance]`). Caller `AbortSignal` cancellations preserve the caller's exact abort reason rather than wrapping it as a timeout.

2. **One IP classifier and strict outbound address policy.**
   - `internal/request.ts#isPublicIp` is the single IP classification owner (`isPrivateIp` delegates to `!isPublicIp`). It refuses all IANA special-purpose IPv4 ranges, everything outside IPv6 `2000::/3` (including `::1`, `fc00::/7`, `fe80::/10`, `64:ff9b::/96`, `64:ff9b:1::/48`), special-purpose blocks inside `2000::/3` (`2001::/23`, `2001:db8::/32`, `2002::/16`, `3fff::/20`), zone-scoped IPv6 (`%`), and non-canonical IPv6 forms.
   - Outbound hops refuse all `::ffff:0:0/96` IPv4-mapped IPv6 addresses (RFC 4038 §4.2), non-canonical numeric hosts, `localhost`, `*.localhost`, `*.local`, `*.internal` (including single trailing-dot forms), and malformed empty DNS labels (`..`), while `isPublicIp('::ffff:8.8.8.8')` remains `true` for inbound socket-peer extraction (`extractIp`).
   - Every pinned socket passes a defense-in-depth `lookup` callback to `node:http`/`node:https` returning only the validated address, and sets TLS `servername` solely for non-IP DNS hostnames with any trailing dot removed (RFC 6066 §3).

3. **Monotonic `allowPrivateHosts` opt-in for self-hosted adapters.**
   - `allowPrivateHosts` accepts `false` (default), `true`, or a validated snapshot of `host` / `host:port` entries matched strictly against the URL host (never against a resolved IP).
   - Host-list matching uses a monotonic ratchet across redirects: once any hop lands on a host outside the allowlist, subsequent redirects back to an allowlisted private host are refused with `SafeFetchError('redirect-pivot')`.

4. **Streaming decompression bounded before buffering.**
   - By default (`decompress: true`, `maxResponseBytes: 16 * 1024 * 1024`), `gzip`, `x-gzip`, `deflate` (zlib or raw), and `br` responses are lazily decompressed in 16 KiB chunks with synchronous wire and decompressed byte caps (`SafeFetchError('response-too-large')`), stripping `content-encoding` and `content-length` from the returned `Response`. `HEAD`, `204`, `205`, `304`, and 0-byte compressed responses skip `zlib` cleanly; `Range` requests do not auto-inject `Accept-Encoding`.

5. **Internal unification and explicit boundary.**
   - `fetchPinnedDocument` (OAuth CIMD), `fetchGuarded` (media tools and CLI downloaders/updaters), and `readCapped` all execute through `createSafeFetch` with their declared ceilings (`view_file` 20 MiB, `download` 100 MiB, CLI binary downloads 256 MiB with `decompress: false`, CIMD shared 5 s total deadline and `requireHttps: true`).
   - `tools/connections/http.ts` (`fetchConnection`) remains a separate application-configured host-allowlist transport (private hosts allowed by configuration, zero redirects, long-lived SSE, per-phase `ConnectionTimeoutError` / `ConnectionResponseTooLargeError`).

## Consequences

- Consuming applications obtain a single DNS-pinned, SSRF-safe, streaming-bounded `ClientFetch`-compatible primitive on both Bun (`stitchkit/server`) and Node (`stitchkit/node`).
- `isPublicIp` and `createSafeFetch` can no longer diverge on reserved IP blocks; NAT64 `64:ff9b::/96` and RFC 6066 IP-literal SNI defects are eliminated across every internal and public caller.
