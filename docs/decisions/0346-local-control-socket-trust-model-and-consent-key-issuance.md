---
title: "ADR 0346: Local control socket trust model, guard limits, call journal, and native-consent key issuance"
description: Local Unix control sockets verify only same-OS-user access; stitchkit/server and stitchkit/cli provide self-reported client attribution, 0600 rotating call journals, stream-aware header/body/concurrency guards, and fail-closed native-consent key issuance.
type: decision
status: accepted
created: 2026-12-04
updated: 2026-12-04
---

# ADR 0346: Local control socket trust model, guard limits, call journal, and native-consent key issuance

Serves **I4**, **I5**, **I7**, **I9**, **I12**, **I13**.

## Context

Desktop applications expose a Unix domain socket (`createServer({ unix })`) so local tools and agents running under the same OS user can inspect state or request scoped credentials. Previously, the server guide showed delegating the signed-in human's session to any caller reaching the Unix socket. In a consuming project, that caused every local agent mutation to be recorded as human-authored with the human's full permissions across every workspace.

At the same time, every local control listener needed the same boilerplate around `createServer({ unix })`: request-head and explicit-length body caps for `rawRoutes`, bounded concurrency counting open SSE/NDJSON streams, a private `0600` rotating call journal that never records bodies or secrets, sanitized self-reported client attribution headers, and a native-consent key-issuance flow that refuses privilege escalation (`allowsKeyManagement`) and allows only one open consent prompt at a time.

## Decision

1. **Trust boundary without silent session delegation.** The Unix socket (`0600` in a user-owned `0700` directory) proves only that the peer runs as the same OS user. Local control sockets should expose read-only state and consent-gated credential issuance rather than silently acting as the human's session; applications that still intentionally delegate a human session must treat agent edits as indistinguishable from human edits.
2. **Local control primitives in `stitchkit/server`.** Export `extractReportedClient` (always tagging header-derived attribution `verified: false`), `createLocalControlJournal` (`O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW` `0600` + `fchmod(0600)` + serialized `.1` rotation, recording `url.pathname` only), `createLocalControlGuard` (`wrapFetch` enforcing `maxHeaderBytes`, explicit `Content-Length` / `maxBodyBytes` while permitting body-less requests with `req.body === null`, bounded `maxConcurrentRequests` including open SSE/NDJSON streams without cloning `Request` or buffering `2xx` bodies), and `createLocalConsentKeyIssuance` (fail-closed `callerCanManageKeys === true` and `allowsKeyManagement === false` checks before invoking the host's native `consent` port, single-pending-prompt lock + `guardWhileConsentPending`, bounded deadline via `withSignalDeadline`, explicit `retryable: false` on `403`/`408`/`409`, and `Cache-Control: no-store`).
3. **CLI side in `stitchkit/cli`.** Export `defineLocalKeyInitCommand` using `createUnixClientTransport` with a default 90 s timeout (exceeding the host's 60 s consent timeout), `retry: { limit: 0 }`, `transport.close()` in `finally`, and `CliProfileStore` persistence (`0600`) without printing the secret to stdout.
4. **Framework error codes (`STITCH_ERROR_STATUS`).** Register the eight typed refusal codes in `STITCH_ERROR_STATUS`: `HEADERS_TOO_LARGE` (431), `REQUEST_TOO_LARGE` (413), `CONTROL_API_BUSY` (503), `ROLE_NOT_ALLOWED` (403), `KEYS_MANAGE_REQUIRED` (403), `INIT_DENIED` (403), `INIT_TIMEOUT` (408), and `CONSENT_PENDING` (409).

## Consequences

- Adding eight codes to `STITCH_ERROR_STATUS` widens `StitchErrorCode`, which is a breaking change for consumers using exhaustive `Record<StitchErrorCode, ...>` maps on stable entrypoints (`stitchkit`, `stitchkit/contract`, `stitchkit/server`, `stitchkit/handler`). Partial `ErrorCodeMapping` maps continue to compile unchanged.
- `createLocalControlGuard` never clones the incoming `Request`, preserving `http-stream-lifetime.ts` tracking for `server.shutdown()` and `sseRoute`, and never clones `2xx` responses, preventing issued credentials from entering the journal path.
- Applications keep domain role vocabularies and native OS consent dialogs (AppKit / Win32 / GTK) outside StitchKit core (I4).
