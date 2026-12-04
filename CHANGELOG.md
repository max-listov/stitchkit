# Changelog

All notable changes to **stitchkit** are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and the
project adheres to [Semantic Versioning](https://semver.org/). Pre-1.0 — the
public API may still change between minor versions.

A release that breaks a public API leads its entry with a **`### ⚠️ Breaking
changes`** section (with before → after migration snippets); a version without
that section is purely additive. To move a project across versions, see
[`docs/guide/upgrading.md`](docs/guide/upgrading.md). **0.1.0–0.7.0 were all
additive**; the first breaking change landed in 0.10.0. Grep the file for
`⚠️ Breaking changes` to find every one.

## [Unreleased]

## [0.137.1] - 2026-12-04

### Fixed

- `stitchkit/application`, `stitchkit/live` — `createWatchHub` now reuses each read's canonical JSON signature for both equality comparison and wire frame fingerprinting instead of serializing values 3–4 times per read, skips canonical serialization via `Object.is` on unchanged references and on custom `same` unchanged checks, memoizes per-revision diff frames across subscribers in one publish, and `watchDiff` skips `Object.is`-identical subtrees, primitive leaves, and array prefixes/suffixes while memoizing shared middle-slice subtrees per diff.
  **Affects:** `stitchkit/application` createWatchHub; `stitchkit/live` watchDiff

## [0.137.0] - 2026-12-04

### ⚠️ Breaking changes

**Who must act:** projects that keep an exhaustive `Record<StitchErrorCode, …>` map, import the `ErrorHookMapping` type directly, or declare an endpoint/runtime tool combining a contradicting `effect` with `tool.annotations.readOnlyHint` / `destructiveHint` ([migration guide](./docs/guide/upgrading.md)).

- `stitchkit`, `stitchkit/contract`, `stitchkit/server`, `stitchkit/handler` — eight local control-socket and native-consent key-issuance codes (`HEADERS_TOO_LARGE` 431, `REQUEST_TOO_LARGE` 413, `CONTROL_API_BUSY` 503, `ROLE_NOT_ALLOWED` 403, `KEYS_MANAGE_REQUIRED` 403, `INIT_DENIED` 403, `INIT_TIMEOUT` 408, `CONSENT_PENDING` 409) are added to `STITCH_ERROR_STATUS` / `StitchErrorCode` (→ ADR 0346). Applications keeping an exhaustive `Record<StitchErrorCode, …>` map must add entries for the eight new codes; partial `ErrorCodeMapping` maps continue to compile unchanged:
  ```ts
  // Before: exhaustive map missing the new codes fails tsc
  const map: Record<StitchErrorCode, string> = { /* ...46 codes... */ }
  // After: add the 8 new codes (or switch to Partial<Record<StitchErrorCode, string>> + unmappedCode)
  ```
  **Affects:** `stitchkit` STITCH_ERROR_STATUS, StitchErrorCode; `stitchkit/contract` STITCH_ERROR_STATUS, StitchErrorCode; `stitchkit/server` STITCH_ERROR_STATUS, StitchErrorCode; `stitchkit/handler` STITCH_ERROR_STATUS, StitchErrorCode
- `stitchkit/server`, `stitchkit/handler` — `ErrorHookMapping` is renamed to the transport-neutral `ErrorCodeMapping` (owned by `stitchkit/contract` and re-exported from `stitchkit`, `stitchkit/server`, and `stitchkit/handler`) so one code-mapping type serves HTTP `createErrorHook`, MCP, agent tools, CLI, and `createToolkit` without an alias (→ ADR 0105, ADR 0238):
  ```ts
  // Before
  import type { ErrorHookMapping } from 'stitchkit/server'
  // After
  import type { ErrorCodeMapping } from 'stitchkit/contract'
  ```
  **Affects:** `stitchkit/server` ErrorHookMapping; `stitchkit/handler` ErrorHookMapping
- `stitchkit`, `stitchkit/contract`, `stitchkit/tools` — direct contradictions between `effect` and `tool.annotations` (`effect: 'read'` with `readOnlyHint: false` or `destructiveHint: true`, and `effect: 'write'` with `readOnlyHint: true`) are now refused at declaration time by `defineContract`, `defineRuntimeTool`, and runtime tool mounting so HTTP client replay, MCP `readOnlyHint`, and CLI refused views can never disagree on whether an operation only reads (→ ADR 0345). Remove the contradicting annotation or align `effect`:
  ```ts
  // Before
  run: { method: 'GET', path: '/run', desc: 'Mutate', effect: 'write', tool: { annotations: { readOnlyHint: true } } }
  // After
  run: { method: 'GET', path: '/run', desc: 'Mutate', effect: 'write' }
  ```
  **Affects:** `stitchkit` defineContract, createContractFactory; `stitchkit/contract` defineContract, createContractFactory; `stitchkit/tools` defineRuntimeTool, createRuntimeToolFactory

### Added

- `stitchkit/server` — add optional `publicReads?: (request: Request) => boolean` to `TrustFenceConfig` (`createTrustFence`) for safe cross-site HTTP reads (such as signed downloads, public avatars, or token-authenticated read-only shares) without manual header-stripping wrappers: skips `cross-site` and `origin-mismatch` strictly after `missing-host`/`untrusted-host` pass, only on `lane === 'http'`, only for exact `'GET'` / `'HEAD'` requests with no `Upgrade` header, and never on `POST`/`PUT`/`PATCH`/`DELETE`/`OPTIONS`, WebSocket upgrades, or the Socket.IO lane (`allowRequest` / `'socket'`); validates function type at startup (`TypeError`) and fails closed (logging via `logger.error` / `console.error`) on predicate throws, non-booleans, or thenables.
- `stitchkit/live` — export peer-free, browser/Bun/Node-portable `createWatchFanout` (plus `WatchFanout`, `WatchFanoutConfig`, `WatchFanoutUpstream`, `WatchFanoutDelivery`, `WatchOpenInput`, and `WatchAccepted`) for local relay hosts multiplexing one upstream watch socket across multiple downstream windows/clients: opens upstream once per shared `(service, action, digest)` key with single-flight coalescing while preserving each holder's `WatchKey.instance`, replays `full` or `unchanged` plus last `state` to late joiners without a second upstream `open`, keeps client `have` strictly downstream while offering host `have` on `reopen()`, translates upstream revision resets onto a monotonic downstream counter so connected windows survive cloud restarts, verifies incoming deltas against `applyWatchDelta` and `argumentsDigest` (resyncing cleanly without corrupting the host copy on mismatch), closes upstream once strictly after the last holder closes or `release(client)` runs, bounds stalled upstream opens with optional `openTimeoutMs` (freeing empty `maxKeys` slots and announcing `unavailable` to active holders), and handles upstream drops via `forget(reason?)` + `reopen()`.
- `stitchkit/server`, `stitchkit/node`, `stitchkit`, `stitchkit/realtime` — export peer-free `createLocalHostClients` and `DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER` (plus `HostClient`, `LocalHostClientData`, `LocalHostClients`, `LocalHostClientsConfig`, `LocalHostClientsSetup`) from `stitchkit/server` and `stitchkit/node`, and expose `readonly id: string | undefined` on `SocketIOClient` and `BoundRealtimeClient` / `RealtimeClient`: composes Zod `labelSchema` validation with `createLocalHostGuard` in one `handshake` (with `WeakMap` provenance fail-closed check) and `cors` header allow-list, delivers `caller: { client, label }` as the first argument of `on(event, (caller, ...args))` and via fail-closed `callerFromRequest(request)`, targets one client directly with `sendTo(client, event, ...args)` (supporting `ack` without room leaks), bounds active clients with `maxClients`, and separates `onClientGone(caller)` from `onLastClientGone(lastCaller)`.
- `stitchkit/testing` — export peer-free, Bun- and Node-portable `checkToolSurface`, `assertToolSurface`, `computeToolSurfaceRatchet`, `writeToolSurfaceBaseline` (atomic `0644`), `formatToolSurfaceReport`, `ToolSurfaceError`, and their Zod schemas/types covering all seven application tool-surface gates in one primitive: `getReads` (audited `GET` registry across `reads`, `effect: 'write'`, and reasoned `debts`), `cliCallable` (`createCliSession` + `buildManagedSurface` catching startup throws and `[unavailable]` commands), `noRefs` (forbidding `$ref`/`$defs`/`definitions` across default/named MCP and AGENT surfaces), `outputJsonSchema` (`toJsonSchema(..., 'output', 'throw')` on `output` and `toolView.output`), `transportParity` (peer-free HTTP/MCP/AGENT/CLI comparison of wire JSON with `toolView` projection, custom mapped error codes, and application error messages), `deadReferences` (portable `node:fs/promises` glob + in-memory scanner with zero-file refusal and strict justified `ignore`), and `schemaRatchet` (strict bidirectional baseline equality for `agentSchemaBytes`, untyped input properties excluding `inputNestingDepth`-opened paths, and bare-array / list-envelope violations).
- `stitchkit/server`, `stitchkit/node`, `stitchkit/cli` — add local Unix control-socket primitives (→ ADR 0346) and document the Unix peer-credentials boundary (→ ADR 0347): `stitchkit/server` and `stitchkit/node` export `extractReportedClient` (`verified: false` sanitized header attribution), `createLocalControlJournal` (`0600` append-only JSONL with serialized `.1` rotation, bounded `maxPendingWrites` backpressure queue with `onError` drop reporting, and metadata-only entries), `createLocalControlGuard` (`maxHeaderBytes` 8 KiB → `431 HEADERS_TOO_LARGE`, explicit `Content-Length` / `maxBodyBytes` 2 MiB → `413 REQUEST_TOO_LARGE` / `400 BAD_REQUEST` while permitting body-less requests, `maxConcurrentRequests` 16 → `503 CONTROL_API_BUSY` holding slots for open SSE/NDJSON streams without cloning `Request`), and `createLocalConsentKeyIssuance` (fail-closed `callerCanManageKeys`/`allowsKeyManagement`, single-pending-prompt lock + `guardWhileConsentPending` → `409 CONSENT_PENDING`, bounded consent deadline → `408 INIT_TIMEOUT` with `retryable: false`, `Cache-Control: no-store`); `stitchkit/cli` exports `defineLocalKeyInitCommand` (90 s default timeout, `retry: { limit: 0 }`, `0600` profile persistence without printing secrets).
- `stitchkit/cli` — export `readSecret` and `readSecretFile` (plus `ReadSecretOptions`, `ReadSecretFileOptions`, `SecretInputStream`): `readSecret` reads a secret from an interactive TTY in raw mode without echo (prompting on `stderr`, restoring terminal mode in `finally`, handling UTF-8 Backspace, ANSI CSI escape sequences, `signal`, and Ctrl-C → `REQUEST_ABORTED` exit 130) or from piped stdin with streaming `maxBytes` enforcement; `readSecretFile` reads regular files through `readRegularFileSync` (`O_NOFOLLOW | O_NONBLOCK`), refusing symlinks/FIFOs and any file wider than `0600` (`FORBIDDEN` with a `chmod 600` hint). Updated the `login` guide example in `docs/guide/cli.md` to stop passing tokens as CLI arguments.
- `stitchkit`, `stitchkit/contract` — export `DEFAULT_TIME_ZONE`, `IanaTimeZoneSchema`, `IanaTimeZone`, and `canonicalizeIanaTimeZone` (browser- and server-safe form validation separate from runtime `Intl` canonicalization, rejecting bare UTC offsets such as `'+08:00'`), and adopt them across `defineDeadlinePolicy`, agent schedule contracts/records/tools, and `stitchkit/xlsx`. Also export `defineEndpoints`, `composeEndpoints`, and `ScopedDefineEndpoints` (exposed on `createContractFactory` and `.configure()`) to split large contracts across files with declaration-site excess-property/scope checking and compile-time + runtime duplicate operation refusal.
- `stitchkit/postgres` — export peer-free `runRollbackTransaction` (plus `InteractiveTransactionClient`, `PlannedRollback`, `TransactionRollback`, `RollbackTransactionResult`) for dry-run and stop-on-first-failure interactive transactions: returning `rollback(value)` keeps the planned rollback outside user `try/catch` blocks, forces `$transaction` to roll back via a per-invocation private signal, returns `{ committed: false, value }`, refuses forgotten `return` or post-settlement calls, and propagates real database or rollback errors with their exact identity and `cause`.
- `stitchkit/observability`, `stitchkit/spend` — `createSpooledSink` and `createSpooledSpendStore` now redeliver spooled records in the same process once the backing store accepts a subsequent write (bounded single-flight auto-drain that stops after 3 consecutive ungrouped refusals so one poison record never blocks healthy rows while a downed store is never stormed), and expose an explicit `flush(): Promise<SpoolRecovery>` safe alongside live `write()` / `begin()` / `settle()` calls and serialized with `recover()`, preserving per-group ordering and waiting for disk acknowledgement and compaction before resolving.
- `stitchkit`, `stitchkit/contract`, `stitchkit/server`, `stitchkit/handler`, `stitchkit/tools`, `stitchkit/tools/mcp`, `stitchkit/tools/agent`, `stitchkit/tools/toolkit`, `stitchkit/cli` — export `ErrorCodeMapping` (and `ToolkitConfig`) and add `errors?: ErrorCodeMapping` (supporting `vocabulary`, `codeMap`/`unmappedCode`, and optional public wire redaction `redact`) across `createErrorHook`, `mountMcp`, `buildMcpServer`, `createMcpHandler`, `createStdioMcpServer`, `mountAgentTools`, `mountAgent`, `createToolInvoker`, `createCli`, `createCliInvoker`, and `createToolkit(defaults?)`. One declared vocabulary or code map now produces the same wire error codes across HTTP, MCP, AGENT, and CLI while keeping project-owned codes untouched, preserving canonical audit messages (`recordedErrorMessage`), preserving CLI default exit codes (with wire-code overrides winning), and failing eagerly when `vocabulary` is combined with `codeMap` or `unmappedCode`.
- `stitchkit`, `stitchkit/contract` — export `isReadOnlyOperation` (and `OperationReadClassification`) as the single canonical read-only predicate shared by typed HTTP client network-failure replay, MCP `readOnlyHint` publication, CLI refused-view withholding, and tool surface gates. `GET`/`HEAD` endpoints declaring `tool.annotations.readOnlyHint: false` or `destructiveHint: true` (without `effect`) are no longer replayed after network failures, while non-`GET`/`HEAD` endpoints declaring `effect: 'read'` or `readOnlyHint: true` replay unless `idempotent: false` is set. → ADR 0345

### Fixed

- `stitchkit/cli`, `stitchkit/server`, `stitchkit/node` — native CLI commands (`defineCliCommand`) throwing `ApiError` (including errors from `createHttpClient` over `createUnixClientTransport`) now project the remote envelope and classify `UnixClientTransportError` causes through the same shared `projectRemoteError` and `projectCliUnixFailure` pipeline as managed commands across both `createCli` and `createCliInvoker`, preserving application 4xx/5xx error codes and emitting Unix transport exit codes (`9` for `not-dispatched`, `10` for `possibly-dispatched`) instead of flattening them to `INTERNAL_SERVER_ERROR` (exit `1`). `UnixClientTransportError` also carries a non-enumerable global brand (`Symbol.for('stitchkit.UnixClientTransportError')`) with `UnixClientTransportError.is()` and `[Symbol.hasInstance]` so separate bundle chunks recognize each other's instances.
  **Affects:** `stitchkit/cli` createCli, createCliInvoker, defineCliCommand; `stitchkit/server` UnixClientTransportError; `stitchkit/node` UnixClientTransportError
- `stitchkit/device-relay` — `DeviceRelayHub.listDevices` and `DeviceRelayHub.getDevice` no longer invoke `sweepExpiredLeases()` on read, so reading device state never tears down leases, mutates broker records, or fires `onDeviceStateChange`. Instead, both methods project freshness against `leaseExpiresAt` and `now()`, returning `{ status: 'offline', offlineReason: 'lease-expired' }` for expired leases without side effects, while `sweepExpiredLeases()`, the background sweep timer, and dispatch (`resolveAuthorizedDevice`) continue to own lease teardown.
  **Affects:** `stitchkit/device-relay` createDeviceRelayHub
- `stitchkit/server`, `stitchkit/handler`, `stitchkit/node`, `stitchkit/tools`, `stitchkit/tools/invoker`, `stitchkit/tools/mcp`, `stitchkit/tools/agent`, `stitchkit/tools/toolkit`, `stitchkit/cli` — declared output validation now checks and returns the JSON wire form for plain objects: own enumerable data properties whose value is `undefined` are omitted recursively across plain objects (including inside `z.json()`, `toolView`, contract stream items, standalone `defineAgentTool`, and runtime tool presenters) before and after schema parsing, matching what `JSON.stringify` drops on the wire so valid responses such as `{ data: { kept: 1, dropped: undefined } }` succeed identically on HTTP, MCP, AGENT, and CLI without the dropped key instead of failing with `INTERNAL_SERVER_ERROR`. Values that JSON cannot represent and that do not vanish as absent object keys (`function`, `NaN`, `Infinity`, `Symbol`, `BigInt`, array-element `undefined`, and class instances such as `Date` inside `z.json()`) remain untouched and are still refused with their exact field path; non-plain outputs (such as `z.date()`), cyclic/`BigInt` `z.unknown()` payloads, root `undefined` refusal, accessor descriptors, and `onStripped` (`warnOnOutputStrip`) keep their existing contracts. MCP and in-process CLI JSON projection (`projectJsonSafe`) also now return the parsed JSON wire value matching the emitted text (stripping any unsafe `__proto__` key from both value and text, and omitting `undefined` object properties before the fallback redaction path).
  **Affects:** `stitchkit/server` createHandler, createServer; `stitchkit/handler` createHandler; `stitchkit/node` createHandler, serveNode; `stitchkit/tools` createToolInvoker, defineAgentTool, mountAgentTools; `stitchkit/tools/invoker` createToolInvoker; `stitchkit/tools/mcp` buildMcpServer, createMcpHandler, createMcpHttpRoute, createStdioMcpServer, mountMcp; `stitchkit/tools/agent` mountAgent; `stitchkit/tools/toolkit` createToolkit; `stitchkit/cli` createCli, createCliInvoker, defineCliCommand

## [0.136.8] - 2026-12-04

### Added

- `stitchkit/postgres` — add peer-free `postgresConnectionConfig` (plus types `PostgresConnectionConfig` and `PostgresConnectionOptions`) to surgically remove `?options=` (including empty, bare, repeated, and percent-encoded `%6fptions`) from PostgreSQL connection strings (`postgres://`, `postgresql://`, `@/` and `///` empty-host Unix socket URLs, `socket:`, and raw `/path` socket strings) without rewriting unrelated query parameters or credentials, validate raw option fragments against PostgreSQL `pg_split_opts` boundaries (refusing control characters, odd trailing backslashes, standalone `--`, and trailing `-c`), and append validated `parameters`, `searchPath` (string or array), and `timeZone` (default `'UTC'`; `null` omits) last so `pg` cannot overwrite enforced session flags while preserving extra `pg.PoolConfig` fields and redacting credentials on invalid URLs.
- `stitchkit/cli` — export `CliTrustRootSchema` (Zod-first schema backing `CliTrustRoot`) validating non-empty Ed25519 SPKI PEM or canonical 32-byte raw base64 public keys and rejecting empty, whitespace-padded, or prototype-polluting key ids.
- `stitchkit/cli/publish` — export `CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE`, `CliDistributionUnpublishedResponse`, and the synchronous, body-free predicate `isCliDistributionUnpublishedResponse` so external probes and release gates identify a genuinely empty CLI channel (`503`, `x-stitchkit-cli-distribution-state: unpublished`, `No verified CLI build is published`) without hardcoding prose or consuming response bodies.

### Fixed

- `stitchkit/cli`, `stitchkit/cli/publish` — close fail-open trust verification and separate empty-channel vs fault `503` responses: `publishCli` now validates `trust` eagerly with `CliTrustRootSchema` (rejecting empty `{ keys: {} }`, padded, prototype-polluting, or non-Ed25519 keys), snapshots `trust` and `signing` against TOCTOU mutation, and requires strictly `verifyCliManifest === 'valid'` (never accepting `'unenforced'`); `applyCliUpdate` validates non-empty `trust` roots with `CliTrustRootSchema`, rejects prototype-polluting key ids even without other keys, freezes `trust`, requires strictly `verifyCliManifest === 'valid'`, and verifies that the selected asset's signed `size`, `compression`, `platform`, `arch`, and `sha256` all match an entry in the signed manifest before downloading while preserving the documented ADR 0193 `'unenforced'` behaviour for an explicit empty `{ keys: {} }`. `createCliDistributionRoutes` now validates `trust` via `CliTrustRootSchema` (rejecting malformed or non-Ed25519 keys even on an empty channel), emits `CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE` strictly for `reason: 'missing'` (classifying missing `root` as `io-error`, non-directory or dangling/escaping symlinks at `root` or any channel/version segment via step-by-step `lstat` as `unsafe-path`, and invalid/empty `trust.keys` as `empty-trust-root`), while returning a distinct fail-closed `503` (`x-stitchkit-cli-distribution-state: unavailable`, `CLI distribution is unavailable`) for all configuration, path, integrity, and signature faults, rejecting prototype-polluting key ids in `trust.keys`, and freezing `trust` at construction time.
  **Affects:** `stitchkit/cli` applyCliUpdate, CliTrustRootSchema, verifyCliManifest; `stitchkit/cli/publish` publishCli, createCliDistributionRoutes, CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE, isCliDistributionUnpublishedResponse
- `stitchkit/cli` — anchor `compareCliVersions` to strict O(N) SemVer 2.0.0 grammar with `$`, refusing trailing garbage (such as `'1.2.0garbage'`), leading zeros in core or numeric prerelease identifiers, malformed prerelease/build segments, and non-safe integer core numbers while supporting `+build` metadata (ignored in precedence).
  **Affects:** `stitchkit/cli` compareCliVersions

## [0.136.7] - 2026-12-03

### Added

- `stitchkit/postgres` — new peer-free `evolving` server entrypoint exporting `withSerializedPrismaTransactions` (plus structural interfaces `PrismaDriverAdapterFactory`, `PrismaDriverAdapter`, `PrismaDriverTransaction`) to serialize statements inside each Prisma interactive transaction (`queryRaw`, `executeRaw`, `commit`, `rollback`, `createSavepoint`, `rollbackToSavepoint`, `releaseSavepoint`) in strict FIFO order without overlapping on one `pg.Client`, while keeping non-transactional pool queries and concurrent transactions parallel, preserving `connectToShadowDb`, `userDefinedTypeParser` re-entrancy, `#private` fields, `Symbol` properties, and `$disconnect()` → reconnect lifecycle without adding `@prisma/adapter-pg` or `pg` as peers. → ADR 0344

## [0.136.6] - 2026-12-03

### Fixed

- `stitchkit/spend` — `reconcilePendingSpend` accepts `maxPendingAgeMs` (`ReconcilePendingSpendOptions`, a positive safe integer validated upfront with `TypeError`): when a gateway's reconciler still returns `undefined` ("not yet", such as OpenRouter's `404` or absent `total_cost`) and at least `maxPendingAgeMs` has elapsed since `record.receipt.at` (or `record.attempt.startedAt` when no receipt exists), `reconcilePendingSpend` settles a rank-3 receipt with `costStatus: 'unknown'` and `failureCode: 'price-never-reported'` so permanently unpriced rows leave `pendingCosts` instead of accumulating forever. Before `maxPendingAgeMs` (or when omitted), `undefined` still leaves the row `pending`; reconciler throws (`failed` / `onError`), gateways without a configured reconciler, and answers that return a price (including cancelled generations with `total_cost`, even past `maxPendingAgeMs`) keep their existing behaviour; invalid record timestamps route to `failed` / `onError`, while a broken `now()` clock or `store.settle` failure still rejects without calling `onError`. `mergeSpendReceipt` also resolves equal-rank exact-timestamp ties in favour of a factual cost (`reported` or `free`) and symmetrically prevents a non-factual rank-3 reconciler receipt from adding or leaving behind `failureCode` / `failureMessage` on a factual receipt, while preserving rank 1–2 transport failure codes.
  **Affects:** `stitchkit/spend` reconcilePendingSpend, ReconcilePendingSpendOptions, mergeSpendReceipt

## [0.136.5] - 2026-12-03

### Added

- `stitchkit/cli/publish` — add git-backed shipping-input versioning and source verification (`deriveCliVersionFromShippingInputs`, `cliShippingInputsChanged`, `assertCleanCliSource`, and options types `CliShippingVersionOptions`, `CliShippingInputsChangedOptions`, `CleanCliSourceOptions`) over declared-only `runNativeCommand` git calls (supporting both worktree and bare repository roots for version/diff queries while refusing shallow clones, subdirectories, non-bare `.git` dirs, non-commit SHAs, and git magic pathspecs, and supporting `*` globs in `untrackedPaths`), plus `createCliDistributionRoutes` (`CliDistributionRoutesOptions`, `CliDistributionUnavailableEvent`) returning portable `RawRoute[]` (`GET` only, compatible with `stitchkit/handler`, `stitchkit/server`, and `stitchkit/node`) to serve verified signed channel manifests (`no-store`), immutable versioned manifests and descriptor-streamed binary assets without `Bun.file`, and `install.sh` with uniform `503 No verified CLI build is published` fail-closed responses.
- `stitchkit/files` — `writeFileAtomic` and `writeFileAtomicSync` accept a POSIX `owner` option (`'preserve'` or `WriteFileAtomicOwner` `{ uid, gid }`, exported from `stitchkit/files`) to preserve an existing regular file's `(uid, gid)` via `lstat` or assign an explicit owner via `fchown` strictly before `fchmod(mode)`, `fsync`, and publication. Ownership is compared against the staged descriptor's real `fstat(fd)` (never inferred from `process.getuid()`/`process.getgid()`), staging files are opened exclusively with `O_NOFOLLOW` and narrowed to `mode & 0o700` until `fchown` completes, failures (including `EPERM`/`EACCES`) remove the staging file and propagate the native system error unchanged while leaving the target untouched, `replace: false` + `idempotent: true` verifies matching `(uid, gid)` for explicit `owner`, and `owner: 'preserve'` + `replace: false`, invalid `mode`/`uid`/`gid` (including the `0xffff_ffff` `(uid_t)-1` no-op sentinel), and Windows ownership requests fail explicitly.

## [0.136.4] - 2026-12-03

### Fixed

- `stitchkit`, `stitchkit/http` — `createHttpClient` retries with a request body (such as an `idempotent: true` `POST`, `PUT`, or `PATCH` with JSON or `FormData`) now buffer the body into concrete `ArrayBuffer` bytes with headers copied beforehand, instead of forwarding `Request.body` (`ReadableStream`) with `duplex: 'half'`. Previously Chromium rejected such retries over HTTP/1.1 with `net::ERR_ALPN_NEGOTIATION_FAILED` before sending the request, causing recoverable network failures to exhaust retries and fail with `ApiError` (`UNKNOWN_ERROR`, `status: 0`) wrapping Ky's `NetworkError`; WebKit/Safari do not support streaming request bodies either, and non-Streams Fetch polyfills (such as React Native's `whatwg-fetch`, where `Request.body` is `undefined`) now forward the `Request` without losing its body. Calls whose method is not retriable now pass `retry: { limit: 0 }` to Ky so Ky skips `Request.prototype.clone()`, keeping the body as direct bytes visible to browser DevTools Protocol and Playwright `request.postData()`, while `createHttpClient` validates `config.retry` upfront and guards `FormData` checks when `FormData` is absent from the global realm.
  **Affects:** `stitchkit` createHttpClient, createClient, createClients, createScopedClients; `stitchkit/http` createHttpClient, createClient, createClients, createScopedClients

## [0.136.3] - 2026-12-02

### Fixed

- `stitchkit`, `stitchkit/realtime` — a transient failure from `peers.client` (such as a dynamic `import()` chunk-load or network error during a dev-server restart or deploy) now reports `terminal: false` to `onConnectError` and retries automatically with exponential backoff bounded by `reconnectionDelay`, `reconnectionDelayMax`, and `reconnectionAttempts` (counting retries after the initial attempt, matching Socket.IO). Previously any `peers.client` failure was reported as `terminal: true`, leaving the client permanently offline until a manual `connect()`. Permanent peer defects (missing `socket.io-client` package, invalid module returned by `peers.client`, missing explicit peer, default bare-specifier failure) and an exhausted `reconnectionAttempts` budget remain `terminal: true` without further retries; `disconnect()` discards any in-flight load and cancels any pending retry timer; and `reconnectionDelay`, `reconnectionDelayMax`, and `reconnectionAttempts` are validated upfront at client creation.
  **Affects:** `stitchkit` createRealtimeClient, createSocketIOClient; `stitchkit/realtime` createRealtimeClient, createSocketIOClient

## [0.136.2] - 2026-12-02

### Fixed

- `stitchkit/files/packaging` — `buildClientPackage` writes its temporary declaration tsconfig inside its temporary build directory instead of beside the project's `tsconfig.json`, so no `.client-package-*.tsconfig.json` file flickers as untracked in Git or editor source control during declaration emission or lingers after an abrupt abort. The temporary host nests symlinks (junctions on Windows) mirroring the project's ancestor `node_modules` chain so monorepo `@types/*` shadowing, non-`@types` `types` packages and explicit relative `typeRoots` keep resolving. → ADR 0343
  **Affects:** `stitchkit/files/packaging` buildClientPackage

## [0.136.1] - 2026-12-01

### Fixed

- `stitchkit/agent-runtime` — a later turn sends what a tool's `toModelOutput` showed the model in the live step: the run records it as `tool-result.modelOutput` and history reads it back, instead of calling `toModelOutput` a second time on the JSON form of the output, where a `Date` is already a string. `toModelOutput: ({ output }) => ({ type: 'text', value: output.at.toISOString() })` passed its first turn and failed the next as `runtime_failure`; a `mountAgentTools` presenter over an output schema with `z.date()` silently became `JSON.stringify` of the output on later turns; and a changed `toModelOutput` rewrote what earlier turns said. A record without the field — written by an earlier version, holding a `file` content part, or branched — is presented through `toModelOutput` as before, and `resolveToolModelOutput` still runs first. A string output of a tool without `toModelOutput` is `{ type: 'text' }` on later turns as in the live step (it was a JSON string there). The field is optional and additive: `AgentToolResultPartSchema` accepts records without it, an earlier version drops it, and it does not cross the executor ↔ server wire. → ADR 0342
  **Affects:** `stitchkit/agent-runtime` behaviour; `stitchkit/agent-runtime` AgentToolResultPartSchema, AgentMessagePartSchema, projectAgentHistory
- `stitchkit/agent-runtime`, `stitchkit/agent-runtime/ai-sdk` — a tool output reaches the model, and every later turn that reads the run back from the store, as `JSON.stringify` writes it: a field left `undefined` drops its key, a `Date` becomes its ISO string, `NaN` becomes `null`. The runtime checked the output against `z.json()` and, on any miss — one optional field set to `undefined` was enough, and so was a `Date` — replaced the whole successful result with `{ message: 'Non-JSON tool output omitted' }`, with no error and nothing in the record to say so; the model then answered as if the tool had returned nothing. The same reading applies to `createAgentRuntime`, `completeText` / `streamComplete` / `completeObject`, a streaming tool's last chunk and a `toModelOutput` JSON value, live and when a later turn replays it (that replay failed the run with a `ZodError` on an `undefined` key). An output `JSON.stringify` cannot write (a BigInt, a cycle, a throwing `toJSON` or getter) fails the call with an `AgentToolError` naming the tool and the field and saying the tool ran, which the model and the record both read — a tool with its own `toModelOutput` too, because a branch presents the result again from the recorded output; a value the runtime did not produce — a provider-executed tool's result, a raw provider chunk, a tool input — is recorded, and a provider's result also sent, as `{ unrecordable: 'a BigInt at <field>' }` instead of failing the run; a provider's failure whose detail JSON cannot carry reads `{ message: 'Tool execution failed' }` in the step and in the record alike. `fromAiSdkTools` reads an AI SDK `toModelOutput` JSON value the same way, where it turned a `Date` into `{}`, `NaN` into `"NaN"`, an `undefined` array item into `"undefined"` and a BigInt into a string. Before: `execute: () => ({ items: [{ a: 1, b: undefined }] })` reached the model as `{"message":"Non-JSON tool output omitted"}`; after: `{"items":[{"a":1}]}`, and `{ n: 2n }` fails the call with `Tool "list_tasks" ran, but its output cannot be sent as JSON: a BigInt at n`.
  **Affects:** `stitchkit/agent-runtime` behaviour; `stitchkit/agent-runtime/ai-sdk` fromAiSdkTools
- `stitchkit/application` — `createNotificationOutbox` keeps an action's receipt as `JSON.stringify` writes it: a field left `undefined` drops its key and a `Date` becomes its ISO string. The receipt was checked against `z.json()`, and one such field recorded the whole receipt as `receipt: null, unrecorded: 'not-json'` although the send succeeded. A receipt JSON cannot carry (a BigInt, a cycle) is still recorded as `unrecorded: 'not-json'`, and the error reported to `onError` now names the field: `Notification action "telegram" returned a receipt that is not JSON: a BigInt at chatId`. Before: `send: () => ({ messageId: 42, sentAt: new Date(0) })` projected `{ receipt: null, unrecorded: 'not-json' }`; after: `{ receipt: { messageId: 42, sentAt: '1970-01-01T00:00:00.000Z' } }`.
  **Affects:** `stitchkit/application` behaviour
- `stitchkit/application/diagnostic-journal` — `createDiagnosticJournal` accepts an event whose optional field is left `undefined`: the event is kept as `JSON.stringify` writes it, and only if `eventSchema` reads that form back. It was refused as `invalid` after passing `eventSchema`, and an event holding a cycle threw a `TypeError` out of `submit` instead of being refused. Before: `journal.submit({ message: 'a', detail: undefined })` → `{ outcome: 'refused', reason: 'invalid' }`; after: accepted.
  **Affects:** `stitchkit/application/diagnostic-journal` createDiagnosticJournal

## [0.136.0] - 2026-12-01

### ⚠️ Breaking changes

**Who must act:** applications reading diarized `segments` / `words` from `openRouterAudioTranscription` in `stitchkit/agent-runtime/openrouter`; applications passing `responseFormat: 'opus' | 'aac' | 'flac'` to `openRouterAudioSpeech`; applications that point an OpenRouter `baseUrl` at a plain-`http:` non-loopback host or at the `/chat/completions` endpoint instead of the API root, or give it credentials, a query or a fragment; tests that derive a provider `baseUrl` from `createFaultProviderServer().url` in `stitchkit/agent-runtime/testing`; applications that catch `OpenRouterHttpError`, type a fetch as `OpenRouterCatalogFetch`, read the request URL in a custom `OpenRouterFetch` as a string, or pass `fetcher` to an OpenRouter catalog, cache or spend reconciler; Linux applications whose `createProcessSandbox` `denyPaths` lie strictly inside a mounted directory (the workspace, `readOnlyPaths`, `writableDirs`, `privateTmpDir` or a system root) in `stitchkit/agent-runtime/sandbox`; applications whose sandbox network policy allows a plain-`http:` non-loopback origin, and Linux applications that run software needing its own user namespace inside a Bubblewrap sandbox or use a setuid `bwrap`, in `stitchkit/agent-runtime/sandbox`; applications of `createDeferredAgentToolSurface` in `stitchkit/agent-runtime` that relied on inactive-call repair without passing `repairToolCall`; applications that await `streamComplete(...).result` without iterating `parts`; applications with `loop.retry` that rely on a retry restarting the run's model steps from the first step or re-running `prepareStep`; standalone completions that relied on no idle deadline; applications importing `stitchkit/react` with `@tanstack/react-query` older than 5.103.0; applications passing `trustProxy` to `createServer`, `createHandler`, `serveNode`, `wrapInRequestContext`, `extractIp` or `getClientInfo`; applications whose endpoints accept JSON bodies over 1 MiB without setting `maxJsonBodyBytes`; applications whose handlers throw a `ZodError` to refuse a caller, or whose own `onError` checks `instanceof ZodError`; applications serving files whose names start with a dot through `staticRoute`, verifying JWTs without `exp` with `verifyJwt`, or calling `verifyTelegramInitData` without `maxAgeSeconds` and accepting strings older than a day. All other applications need no code changes.

- `stitchkit/agent-runtime/openrouter` — `openRouterAudioTranscription` parses diarized responses as OpenRouter sends them: `speaker` is a zero-based integer index and the provider's label arrives as `speaker_label` (`STTSegment` / `STTWord` in the STT API reference). The schema expected a string `speaker`, so every `diarize: true` + `verbose_json` request failed validation after it was billed. `OpenRouterAudioTranscriptionResult.segments` / `.words` are now typed projections (`OpenRouterTranscriptionSegment`, `OpenRouterTranscriptionWord`) with `speaker: number`, `speakerLabel`, `channel` and, on words, `confidence` and `type`; the untouched wire objects stay on `raw`. Before: `result.words?.[0]?.speaker` typed `string`, `result.segments?.[0]?.avg_logprob`; after: `result.words?.[0]?.speaker` is `number`, `result.words?.[0]?.speakerLabel`, `result.raw.segments?.[0]?.avg_logprob`.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterAudioTranscription, OpenRouterAudioTranscriptionResult, OpenRouterAudioTranscriptionResponse, OpenRouterAudioTranscriptionResponseSchema
- `stitchkit/agent-runtime/openrouter` — `OpenRouterSpeechFormat` is `'mp3' | 'pcm' | 'wav'`, the `response_format` values OpenRouter's TTS API reference accepts; `'opus'`, `'aac'` and `'flac'` typed and then failed with a 400 after the request left, and `openRouterAudioSpeech` now refuses them before any request. Before: `openRouterAudioSpeech({ …, responseFormat: 'flac' })`; after: `responseFormat: 'mp3'` (or `'wav'` on Gemini TTS).
  **Affects:** `stitchkit/agent-runtime/openrouter` OpenRouterSpeechFormat, openRouterAudioSpeech(responseFormat)
- `stitchkit/agent-runtime/openrouter` — every OpenRouter path applies one `baseUrl` rule: `https:`, or `http:` only to a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`); embedded credentials, a query string (even an empty `?`) and a fragment are refused when the provider, catalog, cache, spend helper or client is created or called, before any request. `baseUrl` is the API root on every path, so one ending in `/chat/completions` is refused the same way, with a `TypeError` naming the root: the chat driver used to keep such a URL as is while the catalog and non-chat paths appended their endpoint to it (`…/chat/completions/models`); `openRouterProvider({ apiKey, baseUrl: 'https://openrouter.ai/api/v1/chat/completions' })` → `openRouterProvider({ apiKey, baseUrl: 'https://openrouter.ai/api/v1' })`. The chat driver accepted `http://` to any host — the API key then travelled in clear text — and appended a `baseUrl` query to every request, while catalog and non-chat helpers refused credentials and fragments that chat accepted. Before: `openRouterProvider({ apiKey, baseUrl: 'http://gateway.internal/api/v1?team=a' })`; after: `openRouterProvider({ apiKey, baseUrl: 'https://gateway.internal/api/v1', headers: { 'x-team': 'a' } })`.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterProvider(baseUrl), openRouterModelCatalog(baseUrl), loadOpenRouterCatalogSnapshot(baseUrl), fetchOpenRouterModelEndpoints(baseUrl), createOpenRouterCatalogCache(baseUrl), openRouterSpendProvider(baseUrl), createOpenRouterSpendReconciler(baseUrl), openRouterRequestJson(baseUrl), openRouterRequestStream(baseUrl)
- `stitchkit/agent-runtime/testing` — `createFaultProviderServer()` answers `url` as the API root (`http://127.0.0.1:<port>/v1`), not the `…/v1/chat/completions` endpoint, so it is the `baseUrl` every provider takes: `openRouterProvider` refuses an endpoint URL now (above), and `openAiProvider` / `anthropicProvider` append their own endpoint to it. The server still answers every path with the next step. Before: `anthropicProvider({ apiKey, baseUrl: new URL('/v1', server.url).toString() })`; after: `anthropicProvider({ apiKey, baseUrl: server.url })`. A test that fetches `server.url` directly is unaffected.
  **Affects:** `stitchkit/agent-runtime/testing` createFaultProviderServer(url); `stitchkit/agent-runtime/testing` behaviour
- `stitchkit/agent-runtime/openrouter` — chat, catalog, spend and every non-chat client reach OpenRouter through one transport, so a non-2xx answer is always an `AgentProviderError` with `statusCode`, `retryAfterMs`, `requestId` and a bounded, redacted `responseBody`; `OpenRouterHttpError` is removed. One fetch type remains: `OpenRouterCatalogFetch` is removed and `OpenRouterFetch` is `(input: URL, init?: RequestInit) => Promise<Response>` for every `fetch` option — the transport hands it the resolved `URL` (chat and non-chat passed a string). Catalog and spend reads also share the transport's body limit (`AgentProviderError` instead of `RangeError` past `maxResponseBytes`), JSON content-type check and redirect refusal. Before: `if (error instanceof OpenRouterHttpError && error.status === 404)`, `const f: OpenRouterCatalogFetch = …`; after: `if (error instanceof AgentProviderError && error.statusCode === 404)`, `const f: OpenRouterFetch = …`.
  **Affects:** `stitchkit/agent-runtime/openrouter` OpenRouterHttpError, OpenRouterCatalogFetch, OpenRouterFetch, openRouterModelCatalog, loadOpenRouterCatalogSnapshot, fetchOpenRouterModelEndpoints, createOpenRouterCatalogCache, createOpenRouterSpendReconciler, openRouterProvider(fetch), openRouterRequestJson(fetch), openRouterRequestStream(fetch)
- `stitchkit/agent-runtime/openrouter` — the injected transport has one option name across every OpenRouter client: the catalog (`openRouterModelCatalog`), the snapshot and endpoint reads (`OpenRouterSnapshotOptions`), the catalog cache and the spend reconciler take `fetch`, as `openRouterProvider` and the non-chat clients already did; `fetcher` is removed without an alias. Before: `loadOpenRouterCatalogSnapshot({ apiKey, fetcher: gateway.fetchFor('openrouter') })`; after: `loadOpenRouterCatalogSnapshot({ apiKey, fetch: gateway.fetchFor('openrouter') })`.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterModelCatalog(fetcher), OpenRouterModelCatalogOptions, loadOpenRouterCatalogSnapshot(fetcher), fetchOpenRouterModelEndpoints(fetcher), OpenRouterSnapshotOptions, createOpenRouterCatalogCache(fetcher), OpenRouterCatalogCacheOptions, createOpenRouterSpendReconciler(fetcher)
- `stitchkit/agent-runtime/sandbox` — on Linux, a `denyPaths` entry strictly inside a mounted host directory is refused with `SandboxError('SANDBOX_UNAVAILABLE')` naming the path and the mount, whether it exists at start or not. Bubblewrap masks a path by mounting over its directory entry, and a host rename over that entry (the usual atomic update of a token or `.env`) or a file created there after start left a long-lived sandboxed process reading the new secret. A deny that equals or contains a mount now replaces that mount with an empty `tmpfs` or `/dev/null` instead of binding the host path and covering it, so a rename on the host no longer reveals the old file either. macOS Seatbelt matches by path and keeps accepting such paths. Before: `createProcessSandbox({ workspace: '/srv/ws', denyPaths: ['/srv/ws/.env'] })`; after: keep the secret outside every mounted tree (`denyPaths: ['/srv/secrets/.env']`, nothing mounted there) or deny a whole mounted path.
  **Affects:** `stitchkit/agent-runtime/sandbox` createProcessSandbox(denyPaths)
- `stitchkit/agent-runtime/sandbox` — a network gateway rule (`SandboxNetworkPolicySchema` `{ allow: [{ origin, headers }] }`) accepts an `https:` origin, or `http:` only to a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`); any other `http:` origin is refused when the policy is parsed by `createBubblewrapSandboxBackend`'s `create`, `setNetworkPolicy` or `createSandboxSession`. The gateway attaches the rule's `headers` — host credentials — and relays the guest's request, so a plain `http:` origin sent both across the network in clear text. Before: `setNetworkPolicy({ allow: [{ origin: 'http://api.internal', headers: { authorization } }] })`; after: `setNetworkPolicy({ allow: [{ origin: 'https://api.internal', headers: { authorization } }] })` (or a loopback `http:` origin to a local TLS-terminating proxy).
  **Affects:** `stitchkit/agent-runtime/sandbox` SandboxNetworkPolicySchema, SandboxNetworkPolicy, createBubblewrapSandboxBackend(network), createSandboxSession
- `stitchkit/agent-runtime/sandbox` — every Linux Bubblewrap launch (`createBubblewrapSandboxBackend`, `createProcessSandbox`) and `probeProcessSandbox` pass `--unshare-user --disable-userns`, so a sandboxed process can no longer create a nested user namespace: `unshare -U` fails with `ENOSPC`. Inside one it held every capability again and could remount its view of the filesystem. Software that needs its own user namespace in the sandbox (a nested `bwrap`, a browser's namespace sandbox) no longer runs there, and a host where Bubblewrap cannot create a user namespace or runs setuid — which does not support `--disable-userns` — now probes unavailable (`SANDBOX_UNAVAILABLE`) instead of running without a user namespace. Before: `unshare -U true` inside the sandbox exited 0; after: it exits non-zero, and nothing in the sandbox can regain capabilities through a new user namespace.
  **Affects:** `stitchkit/agent-runtime/sandbox` createBubblewrapSandboxBackend, createProcessSandbox, probeProcessSandbox
- `stitchkit/agent-runtime` — deferred inactive-call repair is only the hook `deferred.repairToolCall()` returns, passed as `loop.repairToolCall` or `completeText({ repairToolCall })`. It rode on the mounted tool set as a hidden property: spreading the search tool (`{ ...search, description }`) dropped it, and two merged `deferred.mount()` sets always resolved to the first surface's repair, so the second surface's inactive calls failed. The repair now decides from the tool set the loop holds and its own catalog. Before: `loop: { prepareStep: deferred.prepareStep() }`; after: `loop: { prepareStep: deferred.prepareStep(), repairToolCall: deferred.repairToolCall() }`.
  **Affects:** `stitchkit/agent-runtime` createDeferredAgentToolSurface(mount), completeText(repairToolCall), streamComplete(repairToolCall), createAgentRuntime(loop)
- `stitchkit/agent-runtime` — `streamComplete` takes `parts: 'iterate' | 'ignore'` (`StreamCompleteInput`) instead of guessing the mode from when `parts` is first read. `'iterate'`, the default, backpressures from the first part: a consumer that starts `for await (stream.parts)` after other awaits gets every part, where it used to get an overflow `Error` once 64 parts had passed. `'ignore'` keeps no buffer and refuses `parts`; awaiting `result` alone without it now waits while the 64-part buffer is full. The idle deadline (`idleTimeoutMs`) still bounds a consumer that holds the full buffer (or a slow `onPart`), but the `timeout` it ends with then names the consumer and is never retried, so a late consumer does not pay for a second provider call. Before: `await streamComplete(input).result`; after: `await streamComplete({ ...input, parts: 'ignore' }).result` (or `await completeText(input)`).
  **Affects:** `stitchkit/agent-runtime` streamComplete, StreamCompleteInput
- `stitchkit/agent-runtime` — `createAgentRuntime` and `completeText` / `streamComplete` / `completeObject` run one loop of model steps, so a retry repeats the same unit in both: the model call of the failed step. The runtime used to restart every step of the run (and could not retry at all once a tool had run, failing the run); now earlier steps and their tools stand, the repeated call keeps the request `prepareStep` built (it is not run again), and `onAttemptDiscarded`, `retry/scheduled`, `retry/started` and `attempt-reset` describe that call. A call whose stream already carried a provider-executed tool call or a tool result (a preliminary one included) is not repeated in either. As before, the runtime records `retry/started` and publishes `attempt-reset` after the retry's backoff, so a run stopped during the pause records neither; a standalone `attempt-reset` part still comes before the pause. `attempt-reset` withdraws what the failed call streamed and carries `withdrawn: { text, reasoning }` — the characters of transient text and reasoning that call published, the tail of what the run streamed; `reduceAgentControlEvent` drops that many from the end (and keeps calls still running), so earlier steps stay in the live view, also for a subscriber that joined mid-run, and a hand-written reducer must do the same. A discarded call's usage reaches `onAttemptDiscarded` also when its stream throws while draining after the `finish` that reported it. Before: a 503 in step 3 after a tool in step 2 ended the run as `provider_failure`; after: step 3's call is retried and the tool is not run again.
  **Affects:** `stitchkit/agent-runtime` createAgentRuntime(loop), completeText(retry), streamComplete(retry), completeObject(retry), AgentAttemptResetEventSchema; `stitchkit/agent-runtime` behaviour; `stitchkit/agent-runtime/browser` reduceAgentControlEvent
- `stitchkit/agent-runtime` — `completeText` / `streamComplete` / `completeObject` take `idleTimeoutMs: number | null` and default it to 60 000, the runtime's default; a provider that stops sending used to hold a standalone call forever unless the caller passed `signal` or `idleTimeoutMs`. Before: `completeText({ driver, prompt })` could wait indefinitely; after: it fails with a `timeout` `AgentProviderError` after 60 s of silence — pass `idleTimeoutMs: null` to keep no deadline.
  **Affects:** `stitchkit/agent-runtime` completeText(idleTimeoutMs), streamComplete(idleTimeoutMs), completeObject(idleTimeoutMs), CompleteTextOptions
- `stitchkit/react` — the optional peer `@tanstack/react-query` is `^5.103.0` (was `>=5`). The entry imports `environmentManager`, which `@tanstack/react-query` exports from 5.91.0, and its declarations name `MutationCacheConfig`, which it exports from 5.103.0: on 5.0.0 importing `stitchkit/react` failed with `SyntaxError: Export named 'environmentManager' not found`, and a strict typecheck refused `query-client.d.ts`. The consumer lane now installs every optional peer, and each alternative of an `a || b` range, at its declared floor, and runs there the typecheck, the sources and the installed proofs that load it. Before: `"@tanstack/react-query": "5.90.21"`; after: `"@tanstack/react-query": "^5.103.0"`. → ADR 0339
  **Affects:** `stitchkit/react` *
- `stitchkit/server`, `stitchkit/node`, `stitchkit/handler`, `stitchkit/observability` — `trustProxy` names the proxies you run, `{ trustedPeer(address) }`, instead of `true`, and the client IP is the first address of `x-forwarded-for` read **from the right** that `trustedPeer` does not accept — read only when the real socket peer is itself trusted. `trustProxy: true` took the leftmost entry, which the client writes: behind nginx `$proxy_add_x_forwarded_for`, a request with `X-Forwarded-For: 127.0.0.1` became `ctx.ipAddress === '127.0.0.1'` and passed an `isLoopbackAddress` rule. `x-real-ip` is no longer read, and `extractIp` / `getClientInfo` without `socketIp` ignore the header (answer `''`). Before: `createServer({ trustProxy: true, … })`, `getClientInfo(req, { trustProxy: true })`; after: `createServer({ trustProxy: { trustedPeer: isLoopbackAddress }, … })`, `ctx.ipAddress` in a handler, or `getClientInfo(req, { trustProxy, socketIp: resolveSocketIp(req, server) })`. → ADR 0340
  **Affects:** `stitchkit/server` createServer(trustProxy), createHandler(trustProxy), HandlerConfig, extractIp(trustProxy), getClientInfo(trustProxy), ClientIpOptions; `stitchkit/node` serveNode(trustProxy), createHandler(trustProxy); `stitchkit/handler` createHandler(trustProxy); `stitchkit/observability` wrapInRequestContext(trustProxy), WrapRequestContextOptions
- `stitchkit/server`, `stitchkit/node`, `stitchkit/handler`, `stitchkit/contract` — a JSON request body is bounded at **1 MiB** when neither the endpoint nor the handler sets `maxJsonBodyBytes`; a larger body is refused with `400 BAD_REQUEST` (`JSON body exceeds the 1048576-byte limit`) as soon as the stream crosses it, before buffering, parsing or the handler. Unset used to read the body whole: a 50 MiB anonymous POST answered `200` with the process at 229 MB RSS, and under Node no runtime limit applies at all. `parseBody` and the audit payload read share the same 1 MiB default. Before: an endpoint without `maxJsonBodyBytes` accepted any size; after: declare what it needs, `maxJsonBodyBytes: 8 * 1024 * 1024` on the endpoint or on `createServer` / `createHandler`. → ADR 0340
  **Affects:** `stitchkit/server` createServer(maxJsonBodyBytes), createHandler(maxJsonBodyBytes), HandlerConfig; `stitchkit/server` behaviour; `stitchkit/node` serveNode(maxJsonBodyBytes); `stitchkit/node` behaviour; `stitchkit/handler` createHandler(maxJsonBodyBytes); `stitchkit/handler` behaviour; `stitchkit/contract` defineContract(maxJsonBodyBytes)
- `stitchkit/server`, `stitchkit/node`, `stitchkit/handler`, `stitchkit/contract`, `stitchkit/tools` — `VALIDATION_ERROR` 400 belongs to the contract boundary: the endpoint's `params` / `input` (and multipart fields) fail their schema as an `AppError('VALIDATION_ERROR')` carrying `details.issues` and the `ZodError` as `cause`, and `normalizeError` answers any other `ZodError` as `INTERNAL_SERVER_ERROR` 500 with the generic message, logging it and writing its text to the audit row. A `ZodError` from a handler parsing an upstream answer or a database row used to reach the caller as a 400 listing the internal schema's paths and enum values, and dressed a server fault as a client one. A tool's factory `context` that fails its schema is likewise a 500. A custom `onError` now receives invalid input as that `AppError`, never a raw `ZodError`. Before: `if (error instanceof ZodError) return badInput(zodIssues(error))` in `onError`, `throw Schema.parse(input.extra)` to refuse a caller; after: `if (AppError.is(error) && error.code === 'VALIDATION_ERROR') return badInput(error.details?.issues)`, `badRequest('extra is invalid', { issues: zodIssues(result.error) })`. → ADR 0340
  **Affects:** `stitchkit/server` normalizeError, errorCode, createErrorHook; `stitchkit/server` behaviour; `stitchkit/node` behaviour; `stitchkit/handler` createErrorHook; `stitchkit/handler` behaviour; `stitchkit/contract` behaviour; `stitchkit/tools` createRuntimeToolFactory(context); `stitchkit/tools` behaviour
- `stitchkit/server` — `staticRoute` answers `404` for a path with a segment starting with a dot (`/.env`, `/.git/config`, `/assets/.npmrc`, `%2E`-encoded too); it served whatever hidden file sat in the directory. `StaticRouteOptions.allowedDotNames` names the ones to serve. Before: `staticRoute('/', './public')` served `/.well-known/assetlinks.json`; after: `staticRoute('/', './public', { allowedDotNames: ['.well-known'] })`. → ADR 0340
  **Affects:** `stitchkit/server` staticRoute, StaticRouteOptions
- `stitchkit/server` — `verifyJwt` refuses a token without `exp` (`401 Token has no expiry`); such a token stayed valid for as long as the secret did. `VerifyJwtOptions.expiration: 'optional'` accepts it for tokens whose lifetime the application bounds elsewhere; a present `exp` is enforced either way. Before: `verifyJwt(token, secret)` accepted `signJwt(payload, secret)` without `expiresInSec`; after: sign with `expiresInSec`, or `verifyJwt(token, secret, { expiration: 'optional' })`. → ADR 0340
  **Affects:** `stitchkit/server` verifyJwt, VerifyJwtOptions
- `stitchkit/telegram` — `verifyTelegramInitData` bounds the signature age at one day (`86400` s) when `maxAgeSeconds` is omitted, refusing an older string as `expired`; omitted used to mean never, so a captured `initData` was a permanent credential. Before: `verifyTelegramInitData({ initData, botToken })` accepted a string signed a year ago; after: the same call refuses it — pass the lifetime your session is worth, `maxAgeSeconds: 7 * 86_400`.
  **Affects:** `stitchkit/telegram` verifyTelegramInitData(maxAgeSeconds), VerifyTelegramInitDataOptions

### Added

- `stitchkit/telegram/grammy`, `stitchkit/telegram` — shared widgets: `telegramWidgetApi` sends `is_shared` on `sendWidget` and adds `sendSharedWidget` (one message of the token budget) and `editSharedWidgetData` (no message; `public_data`, `cache_time` 5–3600 s), both checked before the request like the other widget methods; a shared widget's message must carry its `widget.id`, else the call fails as an unknown outcome, so `sendWidget` with `is_shared: true` and `sendSharedWidget` resolve to a message whose `widget.id` is typed `string`; `is_shared` is checked as a boolean before the request. `parseTelegramSharedWidgetQuery` / `TelegramSharedWidgetQuerySchema` read `update.shared_widget_query`. The parameter types (`TelegramSendSharedWidgetParams`, `TelegramEditSharedWidgetDataParams`) stay hand-written because the supported grammY range starts at 1.46, which types no widget method; a type test holds them to the installed grammY's own.
- `stitchkit/agent-runtime/openrouter` — `openRouterAudioSpeech` covers the rest of OpenRouter's `POST /audio/speech` request: `voice` is optional (providers with a default voice), `input` takes multi-speaker turns (`OpenRouterSpeechTurn`: `{ text, voice?, instructions? }`; a blank turn `voice` is refused like a blank request `voice`), request-wide `instructions`, and `outputDelivery: 'url'`, which resolves `OpenRouterAudioSpeechUrlResult` (`{ delivery: 'url', url, expiresAt, mediaType }`) or the byte stream when zero-data-retention makes OpenRouter stream anyway; `timeoutMs` bounds the signed-URL answer through its JSON body, not only its headers. The stream result carries `delivery: 'stream'`; a call without `outputDelivery: 'url'` is still typed as the stream result. `output_delivery` stays an owned key, so `extraBody` cannot set it.
- `stitchkit/agent-runtime/openrouter` — `OpenRouterProviderRouting` takes `options`: provider-specific request fields keyed by provider slug (`{ azure: { diarization: { enabled: true } } }`), sent as `provider.options` by the chat provider and every non-chat client (speech, transcription as JSON and multipart, images, videos, embeddings, rerank, System One). `provider` is an owned key, so these documented OpenRouter options were unreachable before.
- `stitchkit/agent-runtime/openrouter` — `createOpenRouterClient({ apiKey, baseUrl, fetch, … })` (`OpenRouterClientOptions` → `OpenRouterClient`) states the transport settings once and returns the non-chat clients as methods of the same name (`audioTranscription`, `audioSpeech`, `systemOne`, `generateImages`, `submitVideo`, `getVideo`, `downloadVideo`, `embeddings`, `rerank`, `requestJson`, `requestStream`); each method is the existing `openRouter*` function called with the client's settings under the call's own, `headers` and `providerApiKeys` merged key by key with the call's entries winning. An invalid `baseUrl` or static `apiKey` is refused when the client is created. The agent runtime guide gains speech-to-text, text-to-speech, video and `requestJson` + Zod `schema` examples, type-checked against the current exports, and states that audio by URL depends on the model.
- `stitchkit/agent-runtime/openrouter` — every non-chat client validates its request fields with a Zod schema before any request, so a value outside the API (`responseFormat: 'srt'`, `encodingFormat: 'int8'`, a non-boolean `generateAudio`, an empty `questions` map) is a `TypeError` naming the field instead of a paid 400; range checks keep their `RangeError`. Each `…Input` type is inferred from that schema plus `OpenRouterTransportOptions`. The non-chat answers share `OpenRouterUsageSchema` / `OpenRouterUsage` (tokens, `seconds`, `cost`, `is_byok`) and every result extends `OpenRouterResponseMeta` (`status`, `generationId`, `requestId`, `costUsd`, `headers`); the response schemas are exported alike — new `OpenRouterEmbeddingsResponseSchema`, `OpenRouterRerankResponseSchema`, `OpenRouterVideoSubmitResponseSchema`, `OpenRouterVideoStatusResponseSchema`, `OpenRouterSpeechUrlResponseSchema` (with `OpenRouterSpeechUrlResponse`).

### Fixed

- `stitchkit/agent-runtime` — a call to an unknown or inactive tool, or one with invalid input, is recorded with the refusal the model was shown (`Unknown or inactive tool "serach"`, `Invalid input for tool …`), so a later turn that reads the run back from the store tells the model which call to correct. The record said `Tool execution failed`, while the step right after the call carried the real text; a tool's own unexpected throw stays masked in both. Before: the next turn's tool result read `{ message: 'Tool execution failed' }`; after: `{ message: 'Unknown or inactive tool "serach"' }`.
  **Affects:** `stitchkit/agent-runtime` behaviour
- `stitchkit/agent-runtime` — `createAgentRuntime` refuses a composition missing `protocol`, `store`, `models.resolve`, `prompt` or `tools` with `TypeError: createAgentRuntime: missing <names>` when it is made; a composition written in JavaScript, or run without a type check, used to fail its first run as `runtime_failure` with nothing to say which member was missing. The agent runtime guide gains "When a run ends `runtime_failure`": the cause is on the operator `run-terminal` event of `observe: createAgentObservability({ includeInternalCause: true, write })`, never on the result a client sees.
  **Affects:** `stitchkit/agent-runtime` createAgentRuntime
- `stitchkit`, `stitchkit/contract` — an endpoint without `desc` is refused with `Contract "<prefix>": endpoint "<key>" requires desc` instead of a `TypeError` from `ep.desc.trim` (JavaScript, or a contract assembled at runtime); an empty `desc` keeps its own refusal. `defineContract` has one signature with an optional `scope` instead of two overloads, so TypeScript reports a mistake inside an endpoint at that endpoint, naming the missing `desc`, rather than "Property 'scope' is missing" at the call. A `// @ts-expect-error` placed above the contract's `{ prefix }` argument for such a mistake becomes unused: move it above the endpoint property it refers to.
  **Affects:** `stitchkit` defineContract; `stitchkit/contract` defineContract
- Docs — the first examples a reader copies compile and run: the README Quick Start and the getting-started first app call the server where it listens (the client used `baseUrl: '/api'` while the server serves `/notes`, so every call answered `UNKNOWN_OPERATION`), declare their in-memory `db` and print the server's URL; the agent runtime's minimal composition is a whole program that runs without a key through `createScriptedModelDriver`, with a `preflight` that returns nothing; the grammY `configure` and the server guide's `createImplement` / `createScopedImplement` examples type-check. The README and getting-started name the `telegram-bot` template, and the scaffold instructions write `.env` (`bun run env:ensure`) before asking you to edit it. `packages/core/tests/guide-first-path-snippets.test.ts` type-checks these examples against the source entrypoints and runs the two programs.
- `stitchkit/agent-runtime/openrouter` — `openRouterSystemOne` accepts every request OpenRouter's System One API reference accepts and reads every answer it returns: a `score` question with one criterion (two were required), `instructions` and `criteria` as a string, JSON object or JSON array (`instructions` optional except on `box`), the image `box` question and its bounding-box answer, a per-question `refusal`, image `assets` (`{ format: 'png' | 'jpg' | 'jpeg', dataBase64 }`, sent as `data_base64`), `sessionId` (`session_id`) and `user`. A `choice` question no longer needs two criteria, and a `score` legend is the object the API returns.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterSystemOne(questions, assets, sessionId, user), OpenRouterSystemOneInput, OpenRouterSystemOneQuestion, OpenRouterSystemOneResponseSchema, OpenRouterSystemOneResponse, OpenRouterSystemOneResult
- `stitchkit/agent-runtime/openrouter` — a non-chat call without `apiKey`, `Authorization` header or custom `fetch` whose `baseUrl` is OpenRouter's own host (`OPENROUTER_API_BASE_URL`, any case or trailing slash) is refused with a `TypeError` before any request; a set `baseUrl` used to count as a credential-injecting gateway, so the call went out and came back as an HTTP 401. A `baseUrl` on another host is still trusted to inject credentials.
  **Affects:** `stitchkit/agent-runtime/openrouter` behaviour
- `stitchkit/agent-runtime/openrouter` — three non-chat clients match OpenRouter's API reference: `openRouterRerank` accepts multimodal documents (`string` or `{ text?, image? }`, the image an http(s) URL or `data:image/` URI) and parses a result whose `document` echoes only an `image` (it required `document.text` and failed schema validation); `openRouterDownloadVideo` takes the zero-based output `index` (`GET /videos/{jobId}/content?index=`); `openRouterSystemOne` types `state` as a string, JSON object or JSON array and refuses anything else before the request.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterRerank(documents), OpenRouterRerankInput, OpenRouterRerankResult, openRouterDownloadVideo(index), OpenRouterVideoJobInput, openRouterSystemOne(state), OpenRouterSystemOneInput
- `stitchkit/agent-runtime/openai`, `stitchkit/agent-runtime/anthropic`, `stitchkit/agent-runtime/openrouter` — a provider error body no longer leaks a credential into `AgentProviderError.message` / `responseBody`: redaction now drops JSON-quoted values (`"api_key": "…"`, `"access_token": "…"`, `{"authorization":"Token …"}`, `client_secret`, `password`) while keeping the field name and JSON shape, and masks `or-v1-…` and Google `AIza…` keys besides `sk-…` (including a masked `sk-…****1234` tail). Text without a secret is unchanged.
  **Affects:** `stitchkit/agent-runtime/openai` openAiProvider; `stitchkit/agent-runtime/anthropic` anthropicProvider; `stitchkit/agent-runtime/openrouter` openRouterProvider, openRouterRequestJson, openRouterRequestStream
- `stitchkit/agent-runtime/openrouter` — `openRouterAudioTranscription` with `audio: { kind: 'url' }` sends the URL as `input_audio: { url, format? }`, the JSON shape OpenRouter's STT API reference requires (`STTUrlInputAudio`), instead of the multipart-only `source_url` field; the `url` source gains an optional `format` that overrides the one OpenRouter derives from the URL path extension.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterAudioTranscription(audio), OpenRouterAudioSource
- `stitchkit/agent-runtime/openai`, `stitchkit/agent-runtime/anthropic`, `stitchkit/agent-runtime/openrouter`, `stitchkit/agent-runtime`, `stitchkit/tools` — a schema property named `__proto__` survives every JSON Schema rebuild: OpenAI strict kept it out of `properties` and `required`, and Anthropic dropped it from `properties` while `required` still named it. Every structural walk (provider normalizers, `completeObject` strict closing, tool flattening and reference inlining, MCP dialect and served-format rewrites, foreign connection schemas) now goes through one subschema walker that writes own members.
  **Affects:** `stitchkit/agent-runtime/openai` openAiProvider; `stitchkit/agent-runtime/anthropic` anthropicProvider; `stitchkit/agent-runtime/openrouter` openRouterProvider; `stitchkit/agent-runtime` completeObject; `stitchkit/tools` flattenToolJsonSchema, mountAgentTools
- `stitchkit/agent-runtime`, `stitchkit/tools`, `stitchkit/tools/connections`, `stitchkit/cli` — the rebuilds the previous item missed keep a `__proto__` key as an own member and resolve a `$ref` only through own members. `completeObject` in strict mode dropped a `__proto__` value from the model's answer, and set the answer object's prototype when the value was an object. A foreign connection schema whose top-level `allOf` / `oneOf` / `anyOf` named a `__proto__` property lost it from the tool's input. A tool document with a recursive definition beside such a property, or one cut by `inputNestingDepth`, lost it while `required` still named it. JSON-string argument coercion set the prototype of a nested object from its `__proto__` member, so a declared field could be read from it. `$ref: "#/$defs/__proto__"` (or another inherited name) against `$defs` without it resolved to `Object.prototype` in a foreign connection schema and when references are written out (`inputRecursionDepth`); it is now refused as an unresolvable reference.
  **Affects:** `stitchkit/agent-runtime` completeObject; `stitchkit/tools` mountAgentTools; `stitchkit/tools/connections` mountConnections; `stitchkit/cli` coerceJsonArgs
- `stitchkit/cli` — a `defineCliBatchCommand` line whose `id` names an `Object.prototype` member (`toString`, `constructor`, `__proto__`) runs on a fresh checkpoint and replays on resume. Before, the inherited member was read as a recorded entry, so the never-run line was refused with `CONFLICT` (exit code 2), and an entry recorded as `__proto__` became the prototype of `entries` and was lost from the file. `readCliCheckpoint` keeps a `__proto__` entry as an own member.
  **Affects:** `stitchkit/cli` defineCliBatchCommand, readCliCheckpoint
- `stitchkit/http` — exports `readContractIdentity` (with its `ContractIdentity` result) and the stream line errors `StreamLineLimitError` / `StreamTruncatedLineError`, the same owners the root entry exports. A client package for React Native that needed them took them from `stitchkit`, which pulled the root's default Socket.IO peer loader — a computed `import()` — into the phone bundle, and the Hermes compiler refused it with `Invalid expression`. Before: `import { readContractIdentity, StreamLineLimitError } from 'stitchkit'`; after: `from 'stitchkit/http'`, whose module graph holds no computed `import()`.
  **Affects:** `stitchkit/http` readContractIdentity, ContractIdentity, StreamLineLimitError, StreamTruncatedLineError
- `stitchkit/agent-runtime/sandbox` — stopping a Bubblewrap session whose command group could not be proven dead (`COMMAND_CLEANUP`) still closes the network broker, removes its socket directory and releases the state lease, then rejects with that cleanup error; before, the first failure skipped every later step and the session could not be reattached.
  **Affects:** `stitchkit/agent-runtime/sandbox` createBubblewrapSandboxBackend
- `stitchkit/agent-runtime/sandbox` — macOS Seatbelt and the shared spec checks resolve a path through its ancestor only when the entry is genuinely absent (`ENOENT` with nothing at that name); a dangling or looping symlink, a path through a regular file or an unreadable directory now fails with `SandboxError('SANDBOX_UNAVAILABLE')` naming the path and code, as Linux already did, instead of being denied only by its spelling, which a symlink could bypass. Linux and macOS share this one resolver.
  **Affects:** `stitchkit/agent-runtime/sandbox` createProcessSandbox(denyPaths), buildSeatbeltProfile, ProcessSandboxSpecSchema
- `stitchkit/agent-runtime/sandbox` — on Linux with `denyPaths`, every mount source now resolves through that same resolver when the deny plan is made. An explicit mount (`workspace`, `readOnlyPaths`, `writableDirs`, `privateTmpDir`, `unixSockets`, `systemReadOnlyPaths`) through a dangling symlink or a regular file fails with `SandboxError('SANDBOX_UNAVAILABLE')` naming the path and code; before, it was planned by its spelling, and a denied target created before Bubblewrap started was bound and readable. A default optional system mount (`/lib64`, `/etc/ssl`, `/etc/ca-certificates`, `/etc/ld.so.cache`, and with `network: 'allow'` `/etc/resolv.conf`, `/etc/hosts`, `/etc/nsswitch.conf`) that is absent or a dangling symlink at plan time now stays in the plan as the path it would bind, so a covering `denyPaths` entry masks it and one strictly inside it is refused; before, it was left out of the plan but still emitted as `--ro-bind-try`, and a denied path appearing before start was bound.
  **Affects:** `stitchkit/agent-runtime/sandbox` createProcessSandbox(denyPaths)
- `stitchkit/agent-runtime/sandbox` — when the isolation probe of a new Bubblewrap session fails and stopping it fails too (`COMMAND_CLEANUP`), the ephemeral session directory is still removed and the caller still gets `SandboxError('SANDBOX_UNAVAILABLE', 'Bubblewrap could not establish isolation')`, its `cause` an `AggregateError` of the probe and cleanup failures; before, the stop error escaped and the session directory stayed on disk.
  **Affects:** `stitchkit/agent-runtime/sandbox` createBubblewrapSandboxBackend
- `stitchkit/cli` — a `defineCliBatchCommand` checkpoint entry whose digest matches the line but whose recorded answer is not a recorded success is refused with `CONFLICT` (exit code 2) instead of replayed: the replay answered `{ id, replayed: true }` with no `ok` and no `exitCode`, and running the line again would repeat an operation that already ran.
  **Affects:** `stitchkit/cli` defineCliBatchCommand
- `stitchkit/server` — `createEventBus` with declared `topics` refuses a name the topic record only inherits (`toString`, `constructor`) as an undeclared topic; it read the inherited property as the topic's declaration.
  **Affects:** `stitchkit/server` createEventBus
- `stitchkit`, `stitchkit/http` — a contract client and URL builder refuse a path param, a wildcard segment or a `stripPrefixKeys` value that is `.` or `..` with a local `VALIDATION_ERROR` naming the param, before any request; a `stripPrefixKeys` value, which the prefix function writes unencoded, is also refused for `%2e` dot segments (`%2e%2e`, `%2E.`), a backslash-separated `..` and a `?` or `#`. `encodeURIComponent` leaves both as they are, and the URL parser resolved them: `docId: '..'` on `/tenants/:tenantId/docs/:docId` sent `GET /tenants/acme/`, another route, with the client's credentials. A segment that merely contains dots (`a..b`, `.env`) is sent as before.
  **Affects:** `stitchkit` behaviour; `stitchkit/http` behaviour
- `stitchkit/observability` — `redact`, `sanitizePayload` and every logger on them mask more secrets by name and by shape. By name: `passphrase`, `accessKey` / `aws_access_key_id`, `apiKeys` / `x-provider-api-keys`, a key written as one lowercase run that ends in a secret word (`newpassword`, `accesstoken`, `xamzsignature`), and a key whose last word is `auth`, `signature`, `jwt`, `otp`, `pin` or `dsn` (`basicAuth`, `webhookSignature`, `X-Hub-Signature-256`, `SENTRY_DSN`, `userPin`, `pinCode`, `otpCode`); `signatureVersion`, `jwtExpiresAt`, `otpSentAt`, `pinned`, `dsnHost`, `auth_date` and `authMethod` stay readable (`auth` used to mask any key containing the word), and so do model token counts (`maxTokens`, `inputTokens`, `usage.total_tokens`), which were masked as `tokens`. By shape, in any string: the credential after `Bearer` (prose such as "Bearer token" stays), provider keys — `sk-…` (`sk-ant-api03-…`, `sk-proj-…`, a `sk-…****1234` tail) of 8 or more characters after `sk-`, OpenRouter `or-v1-…`, Google `AIza…` — JSON Web Tokens (`eyJ….eyJ….…`), and the user of an `http(s)` / `ws(s)` address with no password, where a Sentry DSN carries its key; a database or SSH user (`postgres://app@db`, `ssh://git@host`) stays.
  **Affects:** `stitchkit/observability` behaviour
- `stitchkit/agent-runtime/openai`, `stitchkit/agent-runtime/anthropic`, `stitchkit/agent-runtime/openrouter` — provider error text (`AgentProviderError.message` / `responseBody`) is redacted by the same secret shapes as the journal, read as untrusted text: besides what it masked, it now drops a JWT, a Telegram bot token in a URL path, a database password, any secret-named assignment (`passphrase=…`, `x-provider-api-keys`), a secret inside a JSON-escaped body such as OpenRouter's `error.metadata.raw` (`{\"api_key\":\"…\"}`) and a masked `or-v1-…****1234` tail. A masked provider key now reads `[REDACTED]` (was `[REDACTED_KEY]`).
  **Affects:** `stitchkit/agent-runtime/openai` openAiProvider; `stitchkit/agent-runtime/anthropic` anthropicProvider; `stitchkit/agent-runtime/openrouter` openRouterProvider, openRouterRequestJson, openRouterRequestStream
- `stitchkit/tracking` — `redactTrackingText` and `redactTrackingValue` take secret names and shapes from the same rule as the journal and provider errors: they now also mask a JWT, a provider key (`sk-…`, `or-v1-…`, `AIza…`), a Telegram bot token, the value after `Basic`, the password in the userinfo of a non-HTTP address such as a `postgres://` connection string, and parameters such as `passphrase`, `session`, `key` and `sig`. The context rules stay tracking's own: `code` beside `state`, `hash` beside `auth_date`, `tgWebAppData`, and no assignment inside a path (`/docs/token:abc`).
  **Affects:** `stitchkit/tracking` redactTrackingText, redactTrackingValue
- `stitchkit/live`, `stitchkit/telegram`, `stitchkit/agent-runtime/anthropic`, `stitchkit/agent-runtime`, `stitchkit/agent-executor/testing`, `stitchkit/tools/connections` — a key that comes from outside and is named `__proto__` stays an own member instead of rewiring a prototype: `watchDiff` no longer loses such a field (two different values compared equal) and `applyWatchDelta` no longer sets the result's prototype; `verifyTelegramInitData` signs a `__proto__` pair like any other, so an unsigned one appended to a valid string now fails with `signature-mismatch`; a streamed Anthropic usage field named `__proto__` no longer supplies inherited token counts; a branched conversation keeps such a field of application JSON, and a recorded model invocation keeps it too (two payloads differing only there hashed alike); `parseReplayTranscript` reads a transcript line the same with and without `workspace`; an OpenAPI parameter named `__proto__` is a property of the tool input, and a parameter the caller did not give is no longer read from the prototype (`constructor`, `toString` used to send the function's source).
  **Affects:** `stitchkit/live` watchDiff, applyWatchDelta; `stitchkit/telegram` verifyTelegramInitData; `stitchkit/agent-runtime/anthropic` anthropicProvider; `stitchkit/agent-runtime` behaviour; `stitchkit/agent-executor/testing` parseReplayTranscript; `stitchkit/tools/connections` mountConnections

### Changed

- Development and starter dependencies refreshed to their latest stable releases (grammy 1.48, ai 7.0.185, react-query-kit 3.4.1, @opentui 0.9.10, Biome 2.6.9, next-intl 4.16, recharts 3.11, oxc-parser 0.160); Prisma stays on 7.10.1 because 8.x is published only as a release candidate.

## [0.135.1] - 2026-11-29

### Added

- `stitchkit/agent-runtime/openrouter` — exported canonical `OPENROUTER_API_BASE_URL` (`https://openrouter.ai/api/v1`) and `OpenRouterFetch` (reused by `OpenRouterProviderSettings['fetch']`), added generic non-chat HTTP transport helpers (`openRouterRequestJson`, `openRouterRequestStream`) with strict relative-path and `baseUrl` validation, `redirect: 'error'` plus defense-in-depth redirect refusal, bounded error/response bodies, `AgentProviderError` classification, open-phase stream timeouts, and `generationId` / `requestId` / BYOK-aware `costUsd` extraction.
- `stitchkit/agent-runtime/openrouter` — added typed non-chat modality clients: `openRouterSystemOne` (`POST /systemone`), `openRouterAudioTranscription` (`POST /audio/transcriptions` via base64 JSON, remote URL, or `FormData` multipart upload), `openRouterAudioSpeech` (`POST /audio/speech` streaming audio), `openRouterGenerateImages` (`POST /images`), `openRouterSubmitVideo` / `openRouterGetVideo` / `openRouterDownloadVideo` (`/videos` submit, poll, and stream download), `openRouterEmbeddings` (`POST /embeddings`), and `openRouterRerank` (`POST /rerank`).
- `stitchkit/agent-runtime/openrouter` — added optional `baseUrl` override support across `openRouterSpendProvider`, `createOpenRouterSpendReconciler`, `openRouterModelCatalog`, `loadOpenRouterCatalogSnapshot`, `fetchOpenRouterModelEndpoints`, and `createOpenRouterCatalogCache`; upgraded `openRouterSpendProvider` and `normalizeOpenRouterUsage` to extract `x-generation-id` response headers, `generation_id`, `usage.input_tokens` / `usage.output_tokens`, and `usage.seconds` (`workUnit: 'seconds'`).

## [0.135.0] - 2026-11-29

### ⚠️ Breaking changes

**Who must act:** applications relying on `timeout` / `endpoint.timeout` implicitly sending `x-stitchkit-timeout-ms` without `propagateDeadline: true`, callers of `toolkit.mountAgent(...)` on `createToolkit()` from `stitchkit/tools/toolkit`, and callers of `evaluateOpenRouterModelAdmission` / `listOpenRouterModels` / `resolveOpenRouterModelCeiling` relying on `maxPromptUsdPerMillion` rejecting cache-write prices or ignoring conditional prompt tiers. All other applications need no code changes.

- `stitchkit`, `stitchkit/http` — `createHttpClient` and `createClient` no longer implicitly emit `x-stitchkit-timeout-ms` when per-call `timeout` or contract `endpoint.timeout` is set; outbound deadline propagation is now strictly explicit opt-in via `propagateDeadline: true` at the client or call site (`options?.propagateDeadline ?? config.propagateDeadline ?? false`), preventing silent CORS preflights on third-party origins (ADR 0337). Before: `await http.get('/x', { timeout: 5_000 })` sent `x-stitchkit-timeout-ms: 5000`; after: pass `{ propagateDeadline: true }` on `createHttpClient` / `createClient` or on the call options to propagate the remaining budget.
  **Affects:** `stitchkit`, `stitchkit/http` createHttpClient(timeout), createClient(timeout), createClients(timeout), createScopedClients(timeout)
- `stitchkit/tools/toolkit` — removed `mountAgent` from `Toolkit` / `createToolkit` so `stitchkit/tools/toolkit` no longer imports or requires the optional `ai` peer (requiring only `@modelcontextprotocol/server`, enforced by `check-agent-runtime-clean.mjs` and the `mcp-only` consumer lane; ADR 0338 amending ADR 0017 and ADR 0284). Before: `tools.mountAgent(services, config)`; after: use peer-free `tools.mountAgentTools(services, config)` for `stitchkit/agent-runtime`, or `mountAgent(services, config)` from `stitchkit/tools/agent` for Vercel AI SDK loops.
  **Affects:** `stitchkit/tools/toolkit` createToolkit(mountAgent), Toolkit
- `stitchkit/agent-runtime/openrouter` — separated `cacheWriteUsdPerMillion` from `promptUsdPerMillion` in `resolveOpenRouterModelCeiling`, added `maxCacheWriteUsdPerMillion` to `OpenRouterAdmissionPolicy` and `OpenRouterModelFilter`, and aligned `listOpenRouterModels` and `evaluateOpenRouterModelAdmission` on one shared ceiling evaluator so both functions return the same verdict for prompt, completion, and cache-write limits while refusal details name the exact offending price field. Before: `maxPromptUsdPerMillion` in admission rejected models on `cacheWrite1hUsdPerMillion` while `listOpenRouterModels` checked only base `promptUsdPerMillion`; after: pass `maxCacheWriteUsdPerMillion` explicitly to cap 5m/1h cache-write rates in both functions.
  **Affects:** `stitchkit/agent-runtime/openrouter` resolveOpenRouterModelCeiling, evaluateOpenRouterModelAdmission(maxPromptUsdPerMillion), listOpenRouterModels(maxPromptUsdPerMillion), createOpenRouterCatalogCache(maxPromptUsdPerMillion)

### Fixed

- `stitchkit/agent-executor/acp` — `openAcpSession` now falls back from `session/resume` to `session/load` on server-side `JsonRpcError` (excluding local timeout `JSON_RPC_LOCAL_TIMEOUT` and caller abort) whenever `sessionCapabilities.load` or `agentCapabilities.loadSession === true` is advertised, resets partial open state before fallback, keeps historical replay notifications isolated from `onUpdate` and live turns until open completes, and preserves `JsonRpcError` subclassing with `{ cause }` when both calls fail.
  **Affects:** `stitchkit/agent-executor/acp` createAcpDriver
- `stitchkit/agent-runtime/openai`, `stitchkit/agent-runtime/anthropic`, `stitchkit/agent-runtime/openrouter`, `stitchkit/agent-runtime`, `stitchkit/tools` — rewrote JSON Schema normalizers (`normalizeOpenAiJsonSchema`, `prepareAnthropicJsonSchema`, `assertNoRecursiveRefs`, `closeStrictObjectNodes`, and `flattenToolJsonSchema`) to walk subschemas strictly by canonical JSON Schema structural keywords (`SCHEMA_KEYWORDS`, `SCHEMA_LIST_KEYWORDS`, `SCHEMA_MAP_KEYWORDS`, `dependencies`) so object properties literally named `pattern`, `minimum`, `maximum`, `minLength`, `examples`, `$schema`, `propertyNames`, `$ref`, or `oneOf` and literal `default`/`const`/`enum` values are preserved verbatim, while `prepareAnthropicJsonSchema` rewrites structural `oneOf` to `anyOf` for Anthropic structured-output grammar compatibility.
  **Affects:** `stitchkit/agent-runtime/openai` openAiProvider; `stitchkit/agent-runtime/anthropic` anthropicProvider; `stitchkit/agent-runtime/openrouter` openRouterProvider; `stitchkit/agent-runtime` completeObject; `stitchkit/tools` mountAgentTools, defineAgentTool, flattenToolJsonSchema
- `stitchkit/agent-runtime/sandbox` — `buildLinuxBubblewrapArgs` now resolves symlinks with `realpathSync` across `denyPaths` and host-backed mounts (including `unixSockets` and ancestor directories while excluding empty `tmpfs` `homeDir`), checks `statSync(realDenied).isDirectory()` for `--tmpfs` masking, and fails closed with `SandboxError('SANDBOX_UNAVAILABLE')` on broken or looping symlinks instead of silently skipping them; documented the Linux/macOS symlink rules and macOS Seatbelt `mach-lookup` boundary in `docs/guide/sandbox.md`.
  **Affects:** `stitchkit/agent-runtime/sandbox` createProcessSandbox
- `stitchkit/agent-runtime` — restored `prepareStep` semantics across both `createAgentRuntime` and `completeText`/`streamComplete`/`completeObject`: `prepareStep.instructions` stays sticky across remaining steps of the attempt (recorded accurately in the request ledger, reset cleanly across retries, and not clobbered by one-shot terminal continuations) while `prepareStep.driver` applies to its own step only; fixed `streamComplete().result` not to deadlock on responses exceeding 64 parts when `parts` is never iterated (bounded 64-part unsubscribed buffer with fail-loud post-overflow iteration while preserving active-consumer backpressure); guarded `retryAfterProviderError` so an `error` part followed by an iterator throw produces at most one retry decision and never doubles discarded usage (and aborts during draining never emit `retry/started`); and bound tool approvals in `collectApprovalContinuations` to their own assistant message and call instance (`order`) with interval-scoped settlement checks so repeated `toolCallId` values across turns never hijack inputs or skip fresh approvals.
  **Affects:** `stitchkit/agent-runtime` createAgentRuntime, completeText, streamComplete, completeObject
- `stitchkit/agent-runtime/ai-sdk`, `stitchkit/tools/agent` — bridged `AgentToolCall.durability` and `reportProgress` across `fromAiSdkTools(mountAgent(...))` via an internal `toolCallId`-scoped `AsyncLocalStorage` context so durable tool `step`/`sleep`/`waitFor` replay and progress events survive Step 1 AI SDK migration without leaking across nested tool calls.
  **Affects:** `stitchkit/agent-runtime/ai-sdk` fromAiSdkTools; `stitchkit/tools/agent` mountAgent
- `stitchkit/agent-runtime/openrouter` — `openRouterModelCatalog` now requests `sort=top-weekly` to match its `popularity: { window: 'week', source: 'openrouter-token-usage' }` metadata.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterModelCatalog
- `stitchkit/agent-runtime` — unified standalone `completeText` / `streamComplete` / `completeObject` and durable `createAgentRuntime` onto one canonical 4-phase step tool executor (`loop/run-tool-executor.ts` + `loop/run-tool-call.ts`, deleting duplicate `run-complete-tools.ts`), added standalone `needsApproval` preflight before any tool executes, brought `beforeStepToolCalls` and tool-level `stepBarriers` (`maxToolCallsPerStep`, `toolDependencies`, `onPredecessorFailure`, failing fast on stream-only keys) to standalone completions, exposed `deferred.repairToolCall()` while binding deferred repair onto `deferred.mount()` so wrapped `prepareStep` and shallow-spread tools never lose repair in either runtime or standalone loops, boxed primitive driver throws in `markProviderOrigin` (fixing discarded return values in `loop/run-model-step.ts` and `loop/run-complete-retry.ts`), preserved multi-segment text positions and provider envelopes under `stepBarriers.stepText: 'after-tools'`, and updated `LanguageModelV4` (`ai@7`) adapter docs.
  **Affects:** `stitchkit/agent-runtime` createAgentRuntime, completeText, streamComplete, completeObject, createDeferredAgentToolSurface
- `stitchkit/agent-runtime/anthropic`, `stitchkit/agent-runtime` — added `effort: 'xhigh'` to `AnthropicRequestPolicySchema`, classified Anthropic `error.details.error_code: 'enforced_spend_limit_reached'` and `billing_error` as non-retryable `'insufficient-credits'` and `timeout_error` (HTTP and mid-stream SSE) as `'timeout'`, respected the `x-should-retry: false` header in `classifyProviderFailure` and `AgentProviderError`, and failed fast before network calls when `temperature`/`topP`/`topK` are passed under effective `anthropic-version >= 2026-10-21`.
  **Affects:** `stitchkit/agent-runtime/anthropic` anthropicProvider, AnthropicRequestPolicySchema; `stitchkit/agent-runtime` AgentProviderError, classifyProviderFailure
- `stitchkit/agent-runtime/openrouter` — tightened OpenAI-compatible Chat SSE `flushState` so EOF after `finish_reason` without `usage` or `[DONE]` throws `AgentProviderStreamCutError` instead of silently dropping usage while clean `[DONE]` without usage still succeeds.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterProvider

## [0.134.2] - 2026-11-29

### Changed

- Standardized Stitch family naming across `stitchkit` docs, guides, API reference, CLI upgrade output, error messages, and comments to `StitchKit` / `stitchkit` (zero single-capital `Stitchkit` forms), normalized `DEFAULT_CORS_ALLOW_HEADERS` to emit lowercase `x-stitchkit-timeout-ms` (`DEADLINE_BUDGET_HEADER`, case-insensitive per RFC 9110), and added a mechanical casing regression test in `packages/core/tests/current-docs.test.ts`. Persisted macOS `Info.plist` key `BUNDLE_SPEC_DIGEST_PLIST_KEY` (`StitchkitBundleSpecDigest`) remains unchanged to preserve live bundle idempotency.

### Fixed

- `stitchkit/server` — `dispatchEndpoint` now disarms the open-phase deadline timer (`method.timeout` and inbound `x-stitchkit-timeout-ms`) as soon as a streaming endpoint handler returns its `AsyncIterable` instead of keeping the timer armed across the open stream lifetime, keeps `ctx.signal` linked directly to `req.signal` (client disconnect), managed shutdown, and `stream.lifetimeMs` without leaking listeners, switches `ctx.remainingTimeoutMs` to `stream.lifetimeMs` (or `undefined`) after open, closes a late-returned iterable with `408 REQUEST_TIMEOUT` if the open deadline expired before the handler returned, and preserves `ctx.signal` client-disconnect forwarding on `rawResponse: true` responses with a body after disarming the open timer.
  **Affects:** `stitchkit/server` createHandler, createServer
- `stitchkit/tools/toolkit` — updated the `0.134.0` peer-free migration guide (`docs/guide/upgrading.md` and generated `llms/upgrading-*.txt` slices), `docs/guide/cli.md`, `docs/guide/getting-started.md`, and `docs/api/reference.md` to explicitly list `stitchkit/tools/toolkit` alongside `stitchkit/tools/agent` and `stitchkit/agent-runtime/ai-sdk` as `ai`-requiring entrypoints under ADR 0284, document the direct MCP-only and peer-free replacements (`stitchkit/tools/mcp`, `stitchkit/tools`, `stitchkit/cli`), and lock the `ai` optional-peer documentation list against `OPTIONAL_PEER_MATRIX` with regression tests.
  **Affects:** `stitchkit/tools/toolkit` createToolkit

## [0.134.1] - 2026-11-28

### Added

- `stitchkit/agent-executor/claude-sdk`, `stitchkit/agent-executor/claude` — added `wrapCommand?: EngineProcessWrapCommand` to `ClaudeSdkDriverConfig` and `ClaudeCliDriverConfig` for full driver parity with `AcpDriverConfig` and `CodexDriverConfig`. In `createClaudeSdkDriver`, `wrapCommand` runs inside `spawnOwnedClaudeCode` before spawning Claude Code (both at `open()` and during `probeCapabilities()`), preserves `providerPid`, `ownerLoss: 'terminate'`, and `session.close()` teardown, fails closed without spawning an unwrapped process on error (such as `SandboxError('SANDBOX_UNAVAILABLE')`), and refuses combination with `spawnClaudeCodeProcess`. Added a mechanical driver-parity test ensuring every `agent-executor` process spawn routes through `resolveWrappedEngineCommand`.

### Fixed

- `stitchkit/agent-runtime/sandbox` — `buildSeatbeltProfile` now emits `(deny network-outbound (remote unix-socket ...))` and `(deny network-bind network-inbound (local unix-socket ...))` for every `denyPaths` entry (including symlink-resolved ancestor paths) ordered after `unixSockets` rules, blocking `connect()` and `bind()` to denied Unix domain sockets under macOS Seatbelt even when `network: 'allow'` while keeping allowed `unixSockets` outside `denyPaths` reachable.
  **Affects:** `stitchkit/agent-runtime/sandbox` buildSeatbeltProfile, createProcessSandbox
- `stitchkit/agent-runtime`, `stitchkit/agent-runtime/harness` — wrapped non-source `CONTEXT` and `TOOLS` callback positions in `AgentRuntimeConfig` and `HeadlessAgentHarnessConfig` with `NoInfer<...>` so `protocol` remains the sole inference site for `CONTEXT` and `tools` remains the sole inference site for `TOOLS`; passing `structuredCompaction(...)` in `history.compact` or a generic `AgentRuntimeStopPolicy` in `loop.stopPolicies` no longer widens `context` to `unknown` (`TS18046`) or widens `TOOLS` to `AgentToolSet` without explicit generic arguments.
  **Affects:** `stitchkit/agent-runtime` AgentRuntimeConfig, createAgentRuntime; `stitchkit/agent-runtime/harness` HeadlessAgentHarnessConfig, createHeadlessAgentHarness

## [0.134.0] - 2026-11-28

### ⚠️ Breaking changes

**Who must act:** applications using `stitchkit/agent-runtime` or `stitchkit/agent-runtime/harness` with AI SDK `LanguageModel`, `ToolSet`, `ModelMessage`, or `LanguageModelUsage` types. [Migration](docs/guide/upgrading.md#agent-runtime-native-model-port)

**Who must act:** applications using `stitchkit/agent-runtime/openrouter` with `baseURL`, `extraHeaders`, `provider_api_keys`, or `@openrouter/ai-sdk-provider`. [Migration](docs/guide/upgrading.md#openrouter-native-driver)

**Who must act:** callers of `stitchkit/tools` referencing `RuntimeAgentModelOutput` or returning legacy deprecated AI SDK tool-output shapes (`file-data`, `image-data`, `file-url`, `image-url`, `file-id`, `image-file-id`) from `present.agent`. [Migration](docs/guide/upgrading.md#tools-agent-tool-model-output)

**Who must act:** tests calling `createReplayAgentProvider` from `stitchkit/agent-runtime/testing` expecting an AI SDK `LanguageModel` instead of an `AgentModelDriver`. [Migration](docs/guide/upgrading.md#agent-runtime-testing-replay-driver)

- `stitchkit/agent-runtime`, `stitchkit/agent-runtime/harness` — `stitchkit/agent-runtime` now owns its single native step loop behind the peer-free `AgentModelDriver` port and removes `streamText`/`generateText` and all AI SDK types from its public declarations. `AgentLanguageModelProvider` is replaced by `AgentModelDriverFactory`, `AgentResolvedModel.model` is renamed to `AgentResolvedModel.driver`, `AgentRuntimeStopPolicy<CONTEXT>` drops its unused first generic, all tool stream events in `AgentModelStreamPart` and `CompleteStreamPart` uniformly use `toolCallId`, and `createAgentRuntime`, `createHeadlessAgentHarness`, `createDeferredAgentToolSurface`, `projectAgentHistory`, `prepareStep`, `stopPolicies`, `history.resolveFile`, and `persistGeneratedFile` now operate on peer-free `AgentToolSet`, `AgentModelMessage`, `AgentModelFileData`, `AgentGeneratedFile`, and `AgentStepResult`. Existing AI SDK v4 models and `ToolSet`s bridge cleanly in step 1 through `fromAiSdkModel` / `fromAiSdkTools` (`stitchkit/agent-runtime/ai-sdk`), and migrate completely off `ai` in step 2 using the native providers and `mountAgentTools` / `defineAgentTool`. → ADR 0336

  ```ts
  // before
  import { mountAgent } from 'stitchkit/tools/agent';
  import type { AgentLanguageModelProvider } from 'stitchkit/agent-runtime';
  const runtime = createAgentRuntime({
    models: { resolve: () => ({ descriptor, model: aiSdkModel }) },
    tools: (ctx) => mountAgent(service, { context: ctx.context, access: { gate: ctx.toolFenceLifecycle } }),
    // ...
  });
  // after (step 1: keep existing AI SDK model/tools via the optional adapter)
  import { fromAiSdkModel, fromAiSdkTools } from 'stitchkit/agent-runtime/ai-sdk';
  const runtime = createAgentRuntime({
    models: { resolve: () => ({ descriptor, driver: fromAiSdkModel(aiSdkModel) }) },
    tools: (ctx) => fromAiSdkTools(mountAgent(service, { context: ctx.context, access: { gate: ctx.toolFenceLifecycle } })),
    // ...
  });
  // after (step 2: peer-free native provider + mountAgentTools)
  import { mountAgentTools } from 'stitchkit/tools';
  import { openRouterProvider } from 'stitchkit/agent-runtime/openrouter';
  const provider = openRouterProvider({ apiKey: env.OPENROUTER_API_KEY });
  const runtime = createAgentRuntime({
    models: { resolve: () => ({ descriptor, driver: provider.create(descriptor.modelId) }) },
    tools: (ctx) => mountAgentTools(service, { context: ctx.context, access: { gate: ctx.toolFenceLifecycle } }),
    // ...
  });
  ```

  **Affects:** `stitchkit/agent-runtime` AgentLanguageModelProvider, AgentResolvedModel(driver), defineModelRegistry, AgentModelRegistry, createAgentRuntime(tools, loop, history), AgentRuntimeConfig(tools, loop, history), AgentRuntime, AgentRuntimePrepareStep, AgentRuntimeStopPolicy, agentChildBudgetStopPolicy, projectAgentHistory, projectAgentHistoryDetailed, AgentHistoryProjectionResult, AgentHistoryProjectionOptions(resolveFile), createDeferredAgentToolSurface, DeferredAgentToolController; `stitchkit/agent-runtime/harness` createHeadlessAgentHarness, HeadlessAgentHarness, HeadlessAgentHarnessConfig, HeadlessAgentModelResolver

- `stitchkit/agent-runtime/openrouter` — `openRouterProvider` is now a peer-free native OpenRouter Chat Completions SSE driver returning `AgentModelDriverFactory` over Web `fetch`, dropping `@openrouter/ai-sdk-provider` and `ai`. `OpenRouterProviderSettings` uses camelCase `baseUrl`, `providerApiKeys`, `appName`, `appUrl`, `headers`, `fetch`, and `extraBody`; `sessionPerConversation` reads `request.correlation.conversationId` directly without requiring `invocations`. → ADR 0336

  ```ts
  // before
  const provider = openRouterProvider({
    apiKey: env.OPENROUTER_API_KEY,
    baseURL: 'https://openrouter.ai/api/v1',
  });
  // after
  const provider = openRouterProvider({
    apiKey: env.OPENROUTER_API_KEY,
    baseUrl: 'https://openrouter.ai/api/v1',
    providerApiKeys: { anthropic: env.ANTHROPIC_BYOK_KEY },
  });
  ```

  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterProvider, OpenRouterProviderSettings(baseUrl, providerApiKeys), OpenRouterProviderAccess(sessionPerConversation), normalizeOpenRouterUsage

- `stitchkit/tools`, `stitchkit/tools/agent` — `RuntimeAgentModelOutput` in `stitchkit/tools` is renamed without an alias to `AgentToolModelOutput`, using canonical non-deprecated `{ type: 'file', data: AgentModelFileData, mediaType, filename? }` content parts in place of deprecated AI SDK part types (`file-data`, `image-data`, `file-url`, `image-url`, `file-id`, `image-file-id`). `mountAgent` in `stitchkit/tools/agent` now adapts `mountAgentTools` and emits only non-deprecated `{ type: 'file', data, mediaType }` parts. → ADR 0336

  ```ts
  // before
  import type { RuntimeAgentModelOutput } from 'stitchkit/tools';
  const out: RuntimeAgentModelOutput = {
    type: 'content',
    value: [{ type: 'image-data', data: base64Png, mediaType: 'image/png' }],
  };
  // after
  import type { AgentToolModelOutput } from 'stitchkit/tools';
  const out: AgentToolModelOutput = {
    type: 'content',
    value: [{ type: 'file', data: { type: 'data', data: base64Png }, mediaType: 'image/png' }],
  };
  ```

  **Affects:** `stitchkit/tools` RuntimeAgentModelOutput, AgentToolModelOutput, RuntimeToolPresenters(agent), defineRuntimeTool, createRuntimeToolFactory, defineDownloadTool, defineUploadTool, defineViewFileTool, defineWaitTool, RuntimeToolDefinitionWithOutput; `stitchkit/tools/agent` mountAgent(behaviour)

- `stitchkit/agent-runtime/testing` — `createReplayAgentProvider` now returns an `AgentModelDriverFactory` producing `AgentModelDriver` instances rather than AI SDK `LanguageModel` instances. → ADR 0336

  ```ts
  // before
  const model = replayProvider.create('demo/model');
  // after: pass the returned AgentModelDriver directly to AgentResolvedModel.driver or completeText
  const driver = replayProvider.create('demo/model');
  ```

  **Affects:** `stitchkit/agent-runtime/testing` createReplayAgentProvider

### Added

- `stitchkit/agent-runtime/openai` — new peer-free **evolving** native OpenAI Responses API (`POST /v1/responses`) provider leaf over Web `fetch` and SSE (`openAiProvider`, `OpenAiProviderSettings`, `OpenAiProviderAccess`, `OpenAiRequestPolicySchema`, `OpenAiRequestPolicy`, `OpenAiReasoningPolicySchema`, `OpenAiReasoningPolicy`, `normalizeOpenAiUsage`). Defaults to stateless `store: false` with automatic `include: ['reasoning.encrypted_content']` round-trip, `role: 'developer'` instructions, loose `strict: false` tool schemas, `item_id` (`fc_*`) vs `call_id` separation, `text.format` structured outputs, `cachePerConversation` (`prompt_cache_key`), and fail-fast refusal of unsupported settings (I9). → ADR 0336
- `stitchkit/agent-runtime/anthropic` — new peer-free **evolving** native Anthropic Messages API (`POST /v1/messages`) provider leaf over Web `fetch` and SSE (`anthropicProvider`, `AnthropicProviderSettings`, `AnthropicProviderAccess`, `AnthropicRequestPolicySchema`, `AnthropicRequestPolicy`, `AnthropicThinkingPolicySchema`, `AnthropicThinkingPolicy`, `normalizeAnthropicUsage`). Enforces mandatory `maxOutputTokens` and `maxOutputTokens > thinking.budgetTokens` before hitting the network, preserves verbatim multi-block `thinking` + `signature` and `redacted_thinking`, splits images out of `is_error` tool results, budgets ≤ 4 cache breakpoints with TTL-order checks, computes total `inputTokens` with `computed` provenance when cache counters are positive (ADR 0109), maps `output_config.format` JSON Schema (refusing schemaless `json-object`), and classifies `529 overloaded_error` as retryable. → ADR 0336
- `stitchkit/agent-runtime/ai-sdk` — new optional-peer (`ai`) **evolving** adapter leaf (`fromAiSdkModel`, `FromAiSdkModelOptions`, `fromAiSdkTools`) bridging any AI SDK v4 `LanguageModel` (via `doStream()`, without `streamText` or `generateText`) and `ToolSet` (normalizing legacy deprecated tool outputs) onto `AgentModelDriver` and `AgentToolSet`. → ADR 0336
- `stitchkit/agent-runtime` — added peer-free stateless single- and multi-step completions and standalone streaming (`completeText`, `streamComplete`, `completeObject`, `AgentStructuredOutputError` including `'interrupted'`, `AgentRetryExhaustedError`, `AgentCompleteStopPolicy`, compile-time `prompt` vs `messages` XOR, fail-closed `tool.needsApproval` refusal via `AgentToolApprovalError` with `reason: 'approval-unsupported'`, `onPart`, `retry`, `stopPolicies`, `idleTimeoutMs`, strict-mode optional-`null` stripping with union/discriminator awareness, and `toJsonSchema(..., 'input')`), full per-step telemetry (`finishReason`, `rawFinishReason`, `toolCallCount`, `costDetails`, split `timings` with `chunkIntervalsMs`, and `response.{modelId,timestamp}`) on both `AgentStepSpend` and `AgentStepFinishedEvent`, leak-free driver lifecycle composition (`wrapModelDriver`, `composeModelDrivers`, `AgentModelDriverDecorator` with `transformSignal` tightening), canonical `AgentProviderError` and `isAgentProviderError`, additive `AgentModelToolSpec` (`type: 'provider'`, with `AgentModelProviderOptionValue` config) union branch with fail-fast driver refusal, per-request `AgentModelRequest.headers` (preserving `content-type: application/json`), dynamic per-call `apiKey` factories on `openRouterProvider`, `openAiProvider`, and `anthropicProvider`, `loop.maxDurationMs` wall-clock run deadlines, `stepBarriers` parity (`onMaxReasoningChars: 'abort' | 'finish-length'`, `stepTextOnInterrupt: 'drop' | 'flush'`, `filterStepText(text, { step, interrupted, finishReason, toolCalls, toolResults })`, and `onPredecessorFailure: 'refuse'` across invalid inputs, batch refusals, approval failures, and `isToolResultFailure` payloads), typed per-tool `input` in `loop.toolApproval`, resolved `model`/`tools`/`context` in `history.compact`, `{ summary, usage }` accumulation in `structuredCompaction`, PII-safe tool dispatch errors (`AgentUnknownToolError`, `AgentInvalidToolInputError`), typed WebCrypto HMAC-SHA256 tool-approval errors (`AgentToolApprovalError`, `AgentInvalidToolApprovalSignatureError`, `AgentToolCallNotFoundForApprovalError`), whole-step batch tool refusal (`loop.beforeStepToolCalls`), bounded terminal continuations (`protocol.acceptTerminal` returning `{ action: 'continue', message, instructions? }`, `loop.maxContinuations`, `carriedToolWork`), stream observability hooks (`loop.onAttemptDiscarded`, `loop.onToolInputStart`), `AgentGeneratedFile.filename` forwarded to `persistGeneratedFile`, and canonical peer-free model-exchange schemas (`AgentModelMessageSchema`, `AgentModelFileDataSchema`, `AgentModelResponseFormatSchema`, `AgentCacheControlSchema`, `AgentModelProviderOptionsSchema`, `AgentModelProviderOptionValue`, `AgentToolModelOutputSchema`). → ADR 0336
- `stitchkit/tools`, `stitchkit/tools/toolkit` — added peer-free `mountAgentTools` (including single-argument `mountAgentTools({ runtimeTools, access })` on both `stitchkit/tools` and `Toolkit.mountAgentTools`), `defineAgentTool` (with distinct `z.input`/`z.output` typing for `.transform()`/`.default()` output schemas, schema-typed `AsyncIterable<TOutputInput>` zero-lag streaming, distributive union return unwrapping for `Value | AsyncIterable<Value>`, direct `DefineAgentToolConfig` pass-through overload, and spread-safe executor-keyed output validation), `DefineAgentToolConfig`, `AgentTool`, `AgentToolSet`, `AgentToolCall`, `AgentToolParseResult`, `AgentToolInputAvailableOptions`, `AgentToolToModelOutputOptions`, `AgentMountConfig`, and `AgentContext` as the single peer-free tool definition and contract projection path. → ADR 0336
- `stitchkit/agent-runtime/testing` — added deterministic peer-free `createScriptedModelDriver` (`ScriptedModelDriver`, `ScriptedModelDriverOptions`, `ScriptedModelStep`) for unit and integration tests without external SDKs. → ADR 0336
- `stitchkit/agent-runtime/openrouter` — added portable `cacheControl` on `OpenRouterRequestPolicySchema`, BYOK `costDetails` (`cost + upstream_inference_cost`), `reasoning_details` and Gemini `thought_signature` round-trip, `native_finish_reason` abnormal-stop guard, `looseTools` preserving explicit per-tool `strict: true`, optional static/dynamic `apiKey` on catalog loaders (`loadOpenRouterCatalogSnapshot`, `fetchOpenRouterModelEndpoints`, `openRouterModelCatalog`), nullable `/models` row resilience and `~`-router model IDs, enriched catalog model/endpoint metadata (`canonicalSlug`, `description`, `createdAt`, `aliasTarget`, `outputModalities`, `tokenizer`, `topProviderContextLength`, `maxCompletionTokens`, `reasoning`, `requestUsd`, `imageUsd`, `cacheReadUsdPerMillion`, `cacheWriteUsdPerMillion`, `cacheWrite1hUsdPerMillion`, `pricingTiers`, `hasConditionalPricing`, endpoint `latencyP50Ms`/`throughputP50`/`uptime1d`/`tag`), pricing ceiling and endpoint summary helpers (`resolveOpenRouterModelCeiling`, `summarizeOpenRouterEndpoints`), snapshot queries (`findOpenRouterModel`, `listOpenRouterModels`, `OpenRouterModelFilter`), discriminated-union `createOpenRouterCatalogCache` (`OpenRouterCatalogCache`, `OpenRouterCatalogCacheOptions`, `OpenRouterCatalogCacheReadResult`, `OpenRouterCatalogStore`) with single-flight coalescing, TTL, retry backoff, and optional pluggable persistence, `include_reasoning` capability detection, and `evaluateOpenRouterModelAdmission` synchronization (`aliasTarget`, `'context-unknown'`, effective context length, and worst-case pricing ceilings). → ADR 0336
- `stitchkit/agent-runtime/browser` — added `AgentSourcePart` type export beside `AgentSourcePartSchema`.
- `stitchkit/agent-runtime/browser` — extended `AgentConversationView`, `AgentControlDelivery`, `AgentControlRequest`, `AgentBrowserRequest`, `AgentControlResponse` and `AgentController` with strict Zod schemas for native and remote interactive session states: `waiting-approval` (`AgentPendingApprovalSchema`, `respondApproval` with optional `idempotencyKey`), `waiting-input` (`AgentPendingInputSchema`, `AgentInputQuestionSchema`, `AgentInputAnswerSchema`, `respondInput`), permission modes (`AgentPermissionModeSchema`, `permissionMode`, `supportedPermissionModes`, `setPermissionMode`), executor host reachability (`AgentHostStatusSchema`, `AgentHostAvailabilitySchema` with `validUntil` and `reason`, overlaying `host-offline` in `deriveAgentConversationState` without turning active `working` state in `deriveAgentConversationActivity` into `idle`), and honest `delivery: 'unknown'` tracking and reconciliation (`reduceAgentControlDelivery`). Cloud sessions leave native-only fields absent without synthetic defaults.
- `stitchkit/device-relay` — new peer-free, browser- and Hermes-safe **evolving** entrypoint for User Device Relay over realtime (`createDeviceRelayHub`, `createDeviceRelayAgent`, `createMemoryRelayBroker`, `RelayBrokerPort`, `deviceRelayRealtimeContract`, `DeviceRelayError`). Multiplexes Fetch-compatible unary RPCs (`createRelayFetch`) and credit-paced resumable cursor streams (`openRelayStream`, with optional `share: true` fan-out that closes upstream when the last subscriber leaves) over a single outbound realtime socket with conservative heartbeat leases, strict owner-only default authorization (`FORBIDDEN` for foreign accounts), default-deny local allowlists on the device agent, and retryable vs. non-retryable failure classification.
- `stitchkit/realtime`, `stitchkit/server` — added account-scoped online device presence, ephemeral capability state slots and targeted remote command bus over a shared `RealtimeServerHandle` (`createDevicePresenceContract`, `createDevicePresenceClient`, `createDevicePresenceRelayAdapter` in `stitchkit/realtime`; `bindDevicePresence` in `stitchkit/server`). Enforces per-account isolation via `accountOf(identity)` without disrupting non-user sockets on the same server, protects reconnect handoffs against stale disconnects of the same `deviceId`, cleans up state on `disconnect`/`readmit`, republishes local capability states automatically on reconnect, and delivers typed command acknowledgements (`ok`, `DEVICE_OFFLINE`, `FORBIDDEN`, `TIMEOUT`, `UNSUPPORTED_CAPABILITY`, `HANDLER_ERROR`, `INVALID_COMMAND`, `DISCONNECTED`) without retrying side-effectful commands.
- `stitchkit/agent-executor`, `stitchkit/agent-executor/acp` — ACP tool calls and tool results now preserve `title`, `kind`, and `locations` (`AcpToolLocationSchema`, `AcpToolLocation`) inside `provider: { schemaVersion: 1, provider: 'acp', data: ... }` (`AgentToolResultPartSchema.provider` added without breaking existing callers); meaningful `tool_call_update` (`in_progress`/`pending`) records with new arguments or metadata emit updated `tool-call` deltas on the same `itemId` while suppressing empty heartbeats; `plan`, `plan_update`, and `plan_removed` notifications map to typed `ExecutorPlanDelta` (`ExecutorPlanDeltaSchema`, `ExecutorPlanEntrySchema`, `ExecutorPlanEntryStatusSchema`, `ExecutorPlanEntryPrioritySchema`, `AcpPlanEntrySchema`, `AcpPlanEntry`). **Upgrade the server before any executor:** strict executor ↔ server wire contracts reject new `plan` deltas and `tool-result.provider` envelopes on older servers ([Upgrade note](docs/guide/upgrading.md#executor-acp-plan-and-tool-provider)).
- `stitchkit`, `stitchkit/contract`, `stitchkit/http`, `stitchkit/server` — added hop-by-hop relative HTTP deadline budget propagation via `DEADLINE_BUDGET_HEADER` (`x-stitchkit-timeout-ms`), per-call `timeout` and `propagateDeadline` on `ClientRequestOptions`, `ClientConfig`, `HttpClientConfig`, and `RequestOptions`, automatic `X-Stitchkit-Timeout-Ms` CORS allow-header, and server-side deadline enforcement in `createHandler` / `createServer` (clamping inbound budgets to the endpoint's declared `timeout`, failing fast with `408 REQUEST_TIMEOUT` on `'0'`, ignoring malformed headers, linking `ctx.signal` to deadline expiry, and exposing monotonic `ctx.remainingTimeoutMs(reserveMs?)` for downstream calls and `createBoundedAdmission`).
- `stitchkit/agent-runtime/sandbox`, `stitchkit/agent-executor`, `stitchkit/agent-executor/acp`, `stitchkit/agent-executor/codex` — added a reusable fail-closed OS process sandbox wrapper (`createProcessSandbox`, `probeProcessSandbox`, `buildSeatbeltProfile`, `ProcessSandboxSpecSchema`) for long-lived streaming stdio/IPC processes (`workspace-strict` and `workspace-readonly` on Linux `bwrap` and macOS Seatbelt `sandbox-exec`, throwing `SandboxError('SANDBOX_UNAVAILABLE', ...)` rather than falling back silently) and added optional `wrapCommand?: EngineProcessWrapCommand` (`EngineProcessCommandSpec`) to `AcpDriverConfig` and `CodexDriverConfig` with preserved `providerPid` and clean `close()`.

### Fixed

- `stitchkit/http`, `stitchkit` — serialize query parameters to a string before handing requests to Ky so runtimes and polyfills without `URLSearchParams.prototype.size` (such as `react-native-url-polyfill`) no longer silently drop query parameters.
  **Affects:** `stitchkit/http` createClient, createHttpClient, createUrlBuilder; `stitchkit` createClient, createHttpClient, createUrlBuilder
- `stitchkit/agent-runtime` — exported `AgentModelProviderOptionValue` with matching `z.input`/`z.output` typing on `AgentModelProviderOptionsSchema` and `AgentModelProviderToolSpec.config` so `OpenRouterRequestPolicy`, `OpenAiRequestPolicy`, and `AnthropicRequestPolicy` assign cleanly under `exactOptionalPropertyTypes: true`, non-JSON inputs are rejected at compile time, and consumer declarations emit zero elided `any`; `AgentModelStreamPart` (`file`) and `AgentGeneratedFile` carry optional `filename` forwarded to `persistGeneratedFile`.
  **Affects:** `stitchkit/agent-runtime` AgentModelProviderOptionValue, AgentModelProviderOptions, AgentModelProviderOptionsSchema, AgentModelProviderToolSpec, AgentModelStreamPart, AgentGeneratedFile

## [0.133.2] - 2026-11-27

### Added

- `stitchkit/agent-executor/acp` — `AcpCapabilitiesProbe` and `AcpSession` now carry an optional `sessionMeta?: Readonly<Record<string, JsonRpcValue>>` field preserving the plain JSON-object `_meta` returned by `session/new` (in `probeCapabilities` and `open`), `session/resume`, and `session/load`. Absent or non-object `_meta` values are ignored without failing parsing, omitting `sessionMeta`.

## [0.133.1] - 2026-11-27

### Added

- `stitchkit/files/packaging` — `buildClientPackage` takes `exportedFiles` and `replaceModules`, so a client package that publishes its own manifest, a data file or a version read from the project's `package.json` can be built by it. `exportedFiles: ['./package.json', './native-stream.json']` writes the archive's own manifest and paths from `files` into `exports`; the proof resolves each by the package name to its packed file in every runtime, imports a `.json` one as JSON and typechecks `import pkg from '<name>/package.json' with { type: 'json' }` under Bundler and NodeNext, and `ClientPackage.proof.exportedFiles` lists them. `replaceModules: { 'package.json': JSON.stringify({ version }) }` builds every import of that file from the given contents, so the client ships one field instead of the project's `scripts` and `devDependencies`; a replacement no bundled module imports is refused with the new reason `replacement-unused`. The entries are now built by `Bun.build` from a script the build writes and runs in the same bounded `bun`, as the command line takes no plugin; the options it passes are the ones the command line spelled. → ADR 0335

## [0.133.0] - 2026-11-27

### ⚠️ Breaking changes

**Who must act:** callers of `stitchkit/agent-executor/codex` that call `unsubscribeThread` on a thread their own driver opened. [Migration](docs/guide/upgrading.md#codex-owned-thread-unsubscribe)

**Who must act:** tests that import `createFakeClaudeSdkQuery`, `createStubClaudeSdkSession` or a `FakeClaudeSdk*` type from `stitchkit/agent-executor/testing`. [Migration](docs/guide/upgrading.md#executor-testing-claude-sdk-subpath)

**Who must act:** callers of `sanitizeProfileEnv` from `stitchkit/agent-executor`. [Migration](docs/guide/upgrading.md#executor-profile-env-sanitizer)

**Who must act:** builds that call `buildClientArtifact` (`stitchkit/files/packaging`) with `package` or `executable`. [Migration](docs/guide/upgrading.md#client-artifact-package-option)

**Who must act:** single-file applications that import `stitchkit/process/owner-loss`. [Migration](docs/guide/upgrading.md#process-bootstrap-rename)

**Who must act:** tests that run `runAgentEngineConformance` (`stitchkit/agent-executor/testing`) on a driver written outside this package. [Migration](docs/guide/upgrading.md#executor-conformance-lifecycle)

- `stitchkit/agent-executor/codex` — `CodexSession.unsubscribeThread` and `CodexSharedServer.unsubscribeThread` now reject with `TypeError` for a thread the driver itself opened (the session's own thread, or any thread open on the same shared server). The raw `thread/unsubscribe` detached such a thread behind the driver: the shared server kept counting its slot toward `maxThreads`, and an active turn never received `turn/completed`, so its stream hung and `startTurn` kept refusing. A thread the driver does not own is still one `thread/unsubscribe` call.

  ```ts
  // before
  await session.unsubscribeThread();
  // after
  await session.close();
  ```

  **Affects:** `stitchkit/agent-executor/codex` CodexSession(unsubscribeThread), CodexSharedServer(unsubscribeThread)

- `stitchkit/agent-executor/testing` — the fake Claude SDK query and the Claude SDK session stub moved to the new evolving entrypoint `stitchkit/agent-executor/testing/claude-sdk`: `createFakeClaudeSdkQuery`, `createStubClaudeSdkSession`, `FakeClaudeSdkQueryConfig`, `FakeClaudeSdkQueryHarness`, `FakeClaudeSdkRecordedCall`, `FakeClaudeSdkRunController` and `FakeClaudeSdkScriptedTurn`. They are typed by `@anthropic-ai/claude-agent-sdk`, and since 0.131.0 their presence made the declarations of the whole testing entrypoint name that optional peer: a Codex or ACP driver's tests that imported `runAgentEngineConformance` without the SDK installed failed to typecheck (`TS2307`) with `skipLibCheck: false`. `stitchkit/agent-executor/testing` now declares no optional peer; `StubOverrides` stays there.

  ```ts
  // before
  import { createFakeClaudeSdkQuery, createStubClaudeSdkSession } from 'stitchkit/agent-executor/testing';
  // after
  import { createFakeClaudeSdkQuery, createStubClaudeSdkSession } from 'stitchkit/agent-executor/testing/claude-sdk';
  ```

  **Affects:** `stitchkit/agent-executor/testing` createFakeClaudeSdkQuery, createStubClaudeSdkSession, FakeClaudeSdkQueryConfig, FakeClaudeSdkQueryHarness, FakeClaudeSdkRecordedCall, FakeClaudeSdkRunController, FakeClaudeSdkScriptedTurn

- `stitchkit/agent-executor` — `sanitizeProfileEnv` is removed. It silently dropped a profile variable whose name `ExecutorProfileConfigSchema` refuses — two answers to one fact — and nothing in the package called it. A name outside `EXECUTOR_ENV_KEY_PATTERN` is refused on every path a profile takes: the schema, `engineEnvironment`, `helloProfile` and every driver's `open()`.

  ```ts
  // before
  const env = sanitizeProfileEnv(untrusted);
  // after: decide what an invalid name means in the application, then let the schema hold the rule
  const env = Object.fromEntries(
    Object.entries(untrusted).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && EXECUTOR_ENV_KEY_PATTERN.test(entry[0]),
    ),
  );
  ```

  **Affects:** `stitchkit/agent-executor` sanitizeProfileEnv

- `stitchkit/files/packaging` — `buildClientArtifact` builds the self-contained file and nothing else: the `package` option and the `ClientArtifact.package` result are removed, and `executable` becomes `executables: { bun }`. The archive it packed bundled the client's peers and carried no declarations; an npm archive of a client is now made one way, by the new `buildClientPackage` (see Added), which needs a `tsconfig` and takes `entries` by subpath. → ADR 0331

  ```ts
  // before
  await buildClientArtifact({
    entry: 'src/api-client.ts', outFile: 'dist/api-client.js', executable: '/opt/bun/bin/bun',
    package: { name: '@acme/api-client', version: '1.4.0', outDir: 'dist', exports: ['createApiClient'] },
  });
  // after
  await buildClientPackage({
    name: '@acme/api-client', version: '1.4.0', outDir: 'dist',
    entries: { '.': 'src/api-client.ts' }, tsconfig: 'tsconfig.json',
    proof: { exports: { '.': ['createApiClient'] } }, executables: { bun: '/opt/bun/bin/bun' },
  });
  ```

  **Affects:** `stitchkit/files/packaging` buildClientArtifact(package, executable), ClientArtifactOptions(package, executable), ClientArtifact(package)

- `stitchkit/process/bootstrap` — replaces the removed `stitchkit/process/owner-loss`, and `bootstrapNativeCommandOwnerLoss()` is `bootstrapPackageProcess()`. A single-file application starts itself again for two package-owned jobs — the owner-loss guard of `runNativeCommand`, and now the recorded process root of work launched through `stitchkit/service-host/work` — and one bootstrap carries both, so a name that says "owner loss" no longer describes what the call does. The old subpath and the old name are removed without an alias; the return value means the same (`true`: the package owns this invocation, skip your dispatcher). → ADR 0332

  ```ts
  // before
  import { bootstrapNativeCommandOwnerLoss } from 'stitchkit/process/owner-loss';
  if (!bootstrapNativeCommandOwnerLoss()) await main();
  // after
  import { bootstrapPackageProcess } from 'stitchkit/process/bootstrap';
  if (!bootstrapPackageProcess()) await main();
  ```

  **Affects:** `stitchkit/process/owner-loss` *

- `stitchkit/agent-executor/testing` — `runAgentEngineConformance` now also proves a session's life, and a driver that passed it before can fail it. After its earlier checks it runs five more on fresh sessions: `open` given an aborted signal, and `open` whose signal aborts from `onStartupPhase`, must reject with the signal's reason; an abort while a turn holds a request must fail the turn's stream with that reason, and `respond` and `startTurn` must then reject with it; `interrupt()` after the turn's end, after an abort and after `close()` must resolve; `close()` while a turn holds a request must fail that turn's stream, resolve when called twice at once and once more, and leave `onStartupPhase` silent. Each wait is bounded at 10 s, so a driver that hangs fails with `Agent engine conformance: <check>: … did not settle within 10000 ms` — under a test timeout shorter than that the runner's own timeout comes first. The capabilities check no longer skips a driver that declares none: `info().capabilities` must equal `driver.capabilities`, both absent or the same, and a `client-id` driver must have `findInput` either way. The kit proved a turn's content and nothing about abort or teardown, which is how one driver's fix for `respond` after `close()` reached the others three releases late and the replay driver ignored the caller's signal (ADR 0333).

  ```ts
  // before: passed the kit although an aborted turn never settled
  async open(input) {
    return openSession(input.profile, input.cwd);
  }
  // after: the session follows the caller's signal, as the kit now asks
  async open(input) {
    input.signal?.throwIfAborted();
    const session = await openSession(input.profile, input.cwd);
    input.signal?.addEventListener('abort', () => session.fail(input.signal?.reason), { once: true });
    return session;
  }
  ```

  **Affects:** `stitchkit/agent-executor/testing` runAgentEngineConformance(behaviour)

### Added

- `stitchkit/agent-executor/claude`, `stitchkit/agent-executor/claude-sdk`, `stitchkit/agent-executor/codex`, `stitchkit/agent-executor/acp` — `onObserverError(error, hook)` on every driver's configuration. A host callback that throws or rejects was contained, so the driver could keep reading its engine, and then dropped without a trace: a bug in `onServerRequest` left a request unanswered and nothing said why. The failure now reaches `onObserverError` with the name of the option that failed — `onStartupPhase`, `onDisconnect`, `onNotification`, `onServerRequest` (Codex), `onUpdate`, `onPermissionRequest`, `transformUpdate`, `onProviderPid` (ACP), `onPermissionRequest`, `onEvent`, `onTurnUsage`, `onQueryExit`, `onProviderPid`, `query.close` (Claude SDK) — or `driver:notification` for a failure inside a Codex shared server's own handling of one notification. A `JsonRpcError` an observer throws to refuse a request outside a turn is its answer and is not reported. Without the option nothing changes; a handler that itself throws is ignored.

- `stitchkit/agent-executor` — the version skew between an executor and its server has a written rule (ADR 0334) and a contract test. Every object of the contract is strict, so a key one release adds is refused by an older reader: the server is upgraded first, and it writes an added reply key (`scope`, `updatedInput`, `interrupt`) only to an executor whose `hello` declares the capability for it. The API reference lists what each release added to the wire, by direction; the test restores the JSON Schema of every message as releases 0.129.0, 0.130.1 and 0.132.3 declared it and fails when today's wire differs from that list.

- `stitchkit/service-host/work` — a new evolving entrypoint that launches work in a boundary of its own and declares who owns it, so a monitor can name the launcher, project and agent behind any process instead of one service holding a hundred of them. `launchWork({ owner, placement, command })` runs a command through the native-command owner inside a transient systemd scope (`placement: { kind: 'transient-scope', manager, slice, limits? }`; Linux, cgroup v2) or under a recorded process root (`{ kind: 'process-root' }`; Linux and macOS) and returns `{ origin, unit, root: { pid, instance }, result, stop() }`; `workCommand` returns the same placement as argv and environment for another spawner, such as a terminal multiplexer. `WorkOwnerSchema` is the owner record — launcher, id, label, and `project`, `agent` and `parent` as a value or an explicit `null`. The launched command and its descendants inherit one variable, `STITCHKIT_WORK_ORIGIN`, which only names the boundary: `checkWorkMembership({ pid, boundary })` asks the boundary and answers `member`, `outside`, `gone` or `unavailable` with a reason, and `inheritedWork()` returns the inherited reference only for a process proven to be inside. A scope is started with `--expand-environment=no`, so a command's `$` arguments arrive as written; that option exists since systemd 254, and an older systemd is refused with `WorkLaunchError` reason `systemd-too-old` instead of a boundary that rewrites its command. No boundary is ever substituted for another: an unavailable one refuses by name (`probeWorkBoundary` asks without launching). `slice: 'caller'` keeps the caller's own slice and its limits; `limits` (`memoryMaxMb`, `memorySwapMaxMb`, `cpuQuotaPercent`, `cpuWeight`, `runtimeMaxSeconds`) become unit properties. → ADR 0332

- `stitchkit/files/packaging` — `buildClientPackage` builds a typed client into an npm archive and returns it only once proven. Every entry (`entries: { '.': …, './monitoring': … }`) is built in one pass over one module graph, so a schema or error class two entries export is one object across them in Node and Bun; `peerDependencies` and `dependencies` stay outside the output and go into the manifest. Declarations are emitted with the project `tsconfig` for the entries' graph only and every relative specifier is rewritten to its `.js` file, so they resolve under `moduleResolution: bundler` and `NodeNext`; a declaration that names a module the package does not declare, or a package that is neither a peer nor a dependency, is refused. The archive is then installed into an empty directory beside its peers: every subpath is imported by name, shared exports are compared, installed versions are checked against the declared ranges, and a strict consumer (`skipLibCheck: false`, plus your own `proof.typecheck` sources) is typechecked under both resolutions. A refusal is a `ClientPackageError` with a closed `reason` and `details`, or a `ForbiddenModuleError`; no archive is left behind. The entrypoint's surface ceiling rises 15 → 20 for `buildClientPackage`, `ClientPackage`, `ClientPackageOptions`, `ClientPackageManifest` and `ClientPackageError`. [Guide](docs/guide/native-io.md#a-typed-client-as-an-npm-package) → ADR 0331

- `stitchkit/tools`, `stitchkit/tools/mcp`, `stitchkit/tools/agent`, `stitchkit/contract`, `stitchkit/agent-runtime`, `stitchkit/testing` — `inputNestingDepth` keeps every advertised tool input within a provider's nesting limit (some providers refuse the whole tool set when one input is nested deeper than ten levels). It counts as such a provider counts — a level per `properties → property` or `items` step, free branches, two levels for a property named `items` or `properties` — and opens the node whose next step would cross the limit as `{}`, as deep as the limit allows, keeping its `description`; the handler still validates with the contract's schema, and `requireTypedProperties` accepts the opened paths. It is set where `inputRecursionDepth` is — the surface (`mountMcp`, `createMcpHandler`, `buildMcpServer`, `mountAgent`, `buildToolManifest`, `createDeferredAgentToolSurface`, `buildSurfaceManifest`) or one tool (`tool.inputNestingDepth`, winning over the surface) — and applies last, so it also bounds unrolled recursion. Absent, nothing changes. `OperationToolOption` (`stitchkit/contract`) names the `tool` options an operation's identity carries, `inputNestingDepth` among them.

- `stitchkit/agent-executor/acp` — `AcpDriver.probeCapabilities({ eachModel: true })` also reads every model's own options: in its ephemeral session, still without inference and before closing and deleting it, the probe selects each value of the `model` option and returns the options the agent answered as `optionsByModel` — for agents that describe `thought_level` only for the active model. An open `AcpSession` now carries `initialized`, its agent's `initialize` answer, so the owner of a live session reads the image input the agent declared (`agentCapabilities.promptCapabilities`) instead of the driver's own ability.

- `stitchkit/contract`, `stitchkit`, `stitchkit/server`, `stitchkit/testing` — a contract operation declares the codes it refuses with: `refuses: [errors.NOT_IDLE, errors.MIN_AWAKE]` lists the factories `defineErrors` returns, which now carry their `code` and `definition`. The server holds the handler to it — an `AppError` with a code neither declared nor the framework's leaves as `INTERNAL_SERVER_ERROR` (500) on HTTP, MCP, the agent surface, the CLI and mid-stream, the original kept on `cause` for `onError`; `implementRemote` applies the same check. Every typed client method gains `refusal(error)`, which narrows `code` to the declared codes plus the framework codes and the new `CLIENT_ERROR_CODES`, with `details` typed by the code's schema, and returns `undefined` for anything else. `MethodDef.refuses`, OpenAPI `x-stitchkit-refusals` (with a response per declared status), an optional `refusals` entry in the surface manifest and the contract fingerprint carry the declaration; each is unchanged for an operation without `refuses`. New types: `RefusalDeclaration`, `DescribedRefusal`, `OperationRefusal`, `DeclaredRefusal`, `ClientErrorCode`, `SurfaceManifestOperationRefusal`. → ADR 0330

### Fixed

- `stitchkit/agent-executor/acp` — a request the agent sends while `close()` waits for its `session/close` (up to 5 s) is now refused instead of left without an answer: `session/request_permission` with the `cancelled` outcome, any other method with `-32601`. Before, the agent waited on a request nobody would answer for the rest of that window. After a caller abort or a lost connection nothing is written, as before.
  **Affects:** `stitchkit/agent-executor/acp` createAcpDriver(open), AcpSession(close)
- `stitchkit/agent-executor/codex` — a server request that reaches a session, a control connection or a shared server while its owner closes it is answered as stopped (an unknown method with `-32601`) when only this driver talks to the app-server, instead of left unanswered until the process is gone. On a Unix-socket transport, where a TUI may still answer, and after an abort or a lost connection, it stays unanswered as before.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, connectControl, openSharedServer), CodexSession(close), CodexControlConnection(close), CodexSharedServer(close)
- `stitchkit/agent-executor/codex` — an external server request a session, a control connection or a shared server still holds when its owner closes it is now answered as stopped before the app-server is stopped, when only this driver talks to that process (stdio). Before, `close()` forgot such a request without an answer. After an abort or a lost connection nothing is written, and on a Unix-socket transport the request is left for the TUI, as before.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, connectControl, openSharedServer), CodexSession(close), CodexControlConnection(close), CodexSharedServer(close)
- `stitchkit/agent-executor/testing` — the replay driver no longer drops a throwing `onStartupPhase` without a trace: `ReplayExecutorDriverConfig.onObserverError(error, hook)` receives it with `'onStartupPhase'`, as the real drivers' option does, and `open()` still succeeds.
  **Affects:** `stitchkit/agent-executor/testing` createReplayExecutorDriver(open), ReplayExecutorDriverConfig(onObserverError)
- `stitchkit/agent-executor/testing` — `createReplayGate` reads a label the same way on every call: labels were trimmed when the gate was created, but `release`, `waitForReached`, `hasReached` and `beforeEmit` looked up the string as given, so `release(' a ')` for the label `a` answered `false` and released nothing. `createStubCodexSharedServer` takes its default `capabilities` from the Codex driver's own declaration instead of a second hand-kept copy. `createFakeCodexAppServer` keeps one `error` listener for the server's whole life: a server error after startup drops the connected clients, rejects their pending `sendRequest` calls and makes later sends throw with it as `cause`, where a second such error used to be an unhandled `error` event.
  **Affects:** `stitchkit/agent-executor/testing` createReplayGate, createStubCodexSharedServer, createFakeCodexAppServer
- `stitchkit/agent-runtime` — recorded now, changed in 0.130.0: a deferred tool search whose `query` is only whitespace selects nothing (`NO_MATCH`). Until 0.129.0 the blank needle matched every name, so such a query selected the head of the whole catalog. An empty string was and is refused by the search input's schema.
  **Affects:** `stitchkit/agent-runtime` behaviour
- `stitchkit/files/packaging` — `forbiddenModules` of `buildClientArtifact` now refuses a module the bundler leaves outside the file too. A platform module such as `'node:child_process'` is never bundled, so it had no module path to match and the import that names it was not read: a client forbidden from spawning processes built without a refusal. The rule now matches the specifier of an external import, and `ForbiddenModuleError.module` carries that specifier.
  **Affects:** `stitchkit/files/packaging` buildClientArtifact(forbiddenModules), ForbiddenModuleError
- `stitchkit/agent-executor/codex` — closing or aborting a thread of a shared server (`openSharedServer`) now interrupts the turn that server still runs for it (once, bounded, also when the `turn/start` reply has not arrived yet: the native id comes from that reply or from an event already received), answers every server request the thread still holds — including approvals received before the `turn/start` reply and external requests — with its stopped answer instead of leaving it unanswered on a process that keeps serving sibling threads, and refuses the thread's late traffic until `thread/unsubscribe` settles instead of delivering it to `onNotification` / `onServerRequest` as an external turn. A turn whose `turn/start` reply cannot be read, whose pre-start events overflow, or whose start times out locally is interrupted while the connection lives instead of running on unobserved.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(openSharedServer), CodexSharedServer(openThread), CodexSession(close, startTurn)
- `stitchkit/agent-executor/codex` — a `thread/closed` notification for a thread the driver owns now ends it: the active turn fails with `Codex closed thread <id>`, a shared server frees the thread's slot, and the session refuses further turns, instead of the turn's stream waiting forever for a `turn/completed` the unloaded thread never sends.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, openSharedServer), CodexSession(startTurn), CodexSharedServer(activeThreadCount)
- `stitchkit/agent-executor/codex` — `account/rateLimits/updated` pushes now merge into the known quota per bucket and slot, inheriting the duration and reset time a sparse push omits, and name the windows only after the merge. A push without `windowDurationMins` updates the window it belongs to instead of adding a `<bucket>:primary` duplicate beside a window that then never updates, and pushes past 32 windows truncate like a read instead of failing the merge and writing an `unhandled` error into the running turn. `CodexDriver.status()` returns that merged quota when a read fails.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(status, open, connectControl, openSharedServer)
- `stitchkit/agent-executor/codex` — more events before a `turn/start` reply than the turn queue holds now fail only that turn on a single session too, instead of ending the session through its reader; the queue's byte limit counts UTF-8 bytes. A second concurrent `CodexSharedServer.close()` waits for the same process stop as the first. A server request held before its thread registered on a shared server is released by its `serverRequest/resolved` instead of occupying the external-request limit until new requests are refused. On a stdio app-server only this driver talks to, an `onServerRequest` observer that throws anything but a `JsonRpcError` now answers the request with a refusal that carries no host text, instead of leaving the engine's turn waiting; on a Unix-socket transport, where a TUI may still answer, the request stays open as before.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, connectControl, openSharedServer), CodexSharedServer(close), CodexServerRequestEvent
- `stitchkit/agent-executor/claude-sdk` — a turn started while the session's idle query exits now runs on a freshly launched query instead of being sent to the exited one, whose input nobody reads: the turn no longer hangs without a delta or an error, and the session no longer refuses every later turn as already running. A message sent to a query that has stopped reading input is refused instead of queued.
  **Affects:** `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver(open), ClaudeSdkSession(startTurn)
- `stitchkit/agent-executor/acp` — with `steerMode: 'prompt'`, an agent that refuses the steer's `session/prompt` while an earlier prompt of the turn runs (or that ended it as the refusal arrived) no longer fails the whole turn and frees the session while that prompt still runs: the refusal is told as a non-terminal `error` delta with `itemId` `steer-refused:<generation>`, the turn stays with the earlier prompt and ends with its result, and `startTurn` stays refused until then.
  **Affects:** `stitchkit/agent-executor/acp` createAcpDriver(open), AcpSession(steerTurn, startTurn)
- `stitchkit/agent-executor/claude-sdk` — the Claude Code process the driver spawns itself (with `onProviderPid` and no `spawnClaudeCodeProcess`) now goes through `stitchkit/process`, like the CLI and ACP engines: no shell, the declared environment only, its own process group, and that group terminated if the executor dies. `session.close()` now waits until that process is gone, as the `AgentEngineSession.close` contract states, instead of returning while it may still write the transcript. `providerPid` is that group's leader, reported once the start is confirmed; an `onProviderPid` that throws stops the engine. A process from a host's own `spawnClaudeCodeProcess` is asked to stop, not waited for.
  **Affects:** `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver(open), ClaudeSdkSession(close, providerPid), ClaudeSdkDriverConfig(onProviderPid, spawnClaudeCodeProcess, stderr)
- `stitchkit/agent-executor/acp` — `AcpDriver.probeCapabilities` now cleans up the session it created after a timeout or a caller abort too: once `session/new` answered, `session/close` and `session/delete` each run under their own bound on a process kept alive for them, then the agent is stopped. Before, an abort or timeout after `session/new` skipped both and left the temporary session with the agent, against the method's documented guarantee. The probe still rejects with the caller's reason or its timeout; a cleanup that also failed joins it in an `AggregateError` led by that reason.
  **Affects:** `stitchkit/agent-executor/acp` createAcpDriver(probeCapabilities)
- `stitchkit/agent-executor/testing` — the replay driver now honours the caller's `AbortSignal` given to `open()`: an abort fails the running turn with the caller's reason, including one waiting on an `expectReply` step whose stream used to hang forever, and `respond` and `startTurn` reject with that reason without consuming the next transcript — as the real drivers do.
  **Affects:** `stitchkit/agent-executor/testing` createReplayExecutorDriver(open)
- `stitchkit/tools/mcp` — lazy discovery: `tool_search` now gives its `maxResults` enable slots to tools still hidden, so repeating a search reaches the matches past the first `maxResults` instead of re-listing tools already enabled (those are still listed, after the new ones, with `newlyEnabled: false`). A surface with `discovery` now sends no catalog stamp on listings or results and announces no served catalog, because each session lists its own subset; before, it stamped the whole surface, so a connection's catalog store could never match a listing.
  **Affects:** `stitchkit/tools/mcp` mountMcp(discovery), buildMcpServer(discovery), createStdioMcpServer(discovery)
- `stitchkit/agent-executor/claude-sdk` — whether a query resumes the session is now decided, at every query launch, by the transcript on disk, as the CLI driver decides `--resume`. Before, the first message sent marked the session resumable, so when that first query died before Claude Code wrote the transcript, every later query resumed a conversation that did not exist and failed. The transcript is read when a query launches rather than in `open()`.
  **Affects:** `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver(open), ClaudeSdkSession(startTurn)
- `stitchkit/contract` — `HTTP_ERROR`, the code a remote service's error without its own envelope is projected to (`stitchkit/tools` remote services), is now registered in `STITCH_ERROR_STATUS` (default status 502; the projection keeps the upstream status), so `isStitchErrorCode()` knows it and `StitchErrorCode` includes it. The registry completeness test missed it because it read only the first code literal of `new AppError(...)`.
  **Affects:** `stitchkit/contract` STITCH_ERROR_STATUS, StitchErrorCode, isStitchErrorCode
- `stitchkit/agent-executor/claude`, `stitchkit/agent-executor/claude-sdk`, `stitchkit/agent-executor/codex`, `stitchkit/agent-executor/acp`, `stitchkit/agent-executor/testing` — every driver now asks one owner whether its session can still be used and guards `interrupt()` and `respond()` in one place, so the rules of a stopped session are the same everywhere. `turn.respond()` on a turn whose stream failed while its session lives rejects with that failure on every driver, where only the Agent SDK leaf did and the others answered `TypeError: Unknown interaction`. `interrupt()` answers the requests the turn holds before it tells the engine, in every driver: over ACP the `cancelled` outcomes are now written before `session/cancel`, not after it. The replay driver refuses an `open` whose signal aborts from `onStartupPhase`, and its `interrupt()` is a no-op once the turn ended or the session stopped.
  **Affects:** `stitchkit/agent-executor` AgentEngineTurn(respond, interrupt); `stitchkit/agent-executor/acp` createAcpDriver(open), AcpSession(startTurn, respond); `stitchkit/agent-executor/codex` createCodexDriver(open, openSharedServer), CodexTurn(respond); `stitchkit/agent-executor/claude` createClaudeCliDriver(open); `stitchkit/agent-executor/testing` createReplayExecutorDriver(open)
- `stitchkit/agent-executor/acp` — a `stdoutLineFilter` that throws now fails the connection with `The ACP stdoutLineFilter threw: <message>` and the thrown value as `cause`, instead of the host's error surfacing as if the agent had failed. The connection still fails closed: the filter decides whether a line is protocol, and a filter that threw decided nothing.
  **Affects:** `stitchkit/agent-executor/acp` createAcpDriver(open, probeCapabilities), AcpDriverConfig(stdoutLineFilter)

### Documentation

- The 0.130.0 migration `executor-status-delta` named the `status` delta as the only wire change. 0.130.0 also added `capabilities` to every engine a `hello` announces, `threadDisposition`, five usage figures, and `scope`, `updatedInput` and `interrupt` on an interaction reply, and every object of the contract is strict: an executor upgraded before its server had its handshake refused. The migration now lists every key by direction and states the order of upgrade.
- The 0.130.0 entry and its migration described `phase` of a `status` delta as `'spawning' | 'initializing' | 'verifying'`. `ExecutorStartupPhaseSchema` has always been an open label of 1–64 trimmed characters; those three are what the drivers emit. Both texts now say so, and the schema is unchanged.
- The 0.132.0 migration `saved-sync-cursor-zero` and the sync guide now say that `beginFullSync` resets the saved cursor to `null`, not to `0`.
- `ContextHandoffBudgetSchema` documents that an omitted `usedTokens` counts as `0` — the caller's statement that the receiving thread is new.

## [0.132.3] - 2026-11-27

### Fixed

- `stitchkit/agent-executor/claude` and `stitchkit/agent-executor/claude-sdk` — reject `AgentEngineTurn.respond` with the session close, disconnect, query-exit, or caller `AbortSignal` error instead of writing to transport or throwing `TypeError`, ignore `AgentEngineTurn.interrupt` once a turn has settled or its session has torn down, stop processing late records after close/abort, and preserve the caller's abort reason across pre-open signal listeners and query startup races.
  **Affects:** `stitchkit/agent-executor/claude` createClaudeCliDriver(open); `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver(open), ClaudeSdkSession; `stitchkit/agent-executor` AgentEngineTurn
- `stitchkit/agent-executor/codex` and `stitchkit/agent-executor/acp` — suppress post-abort `JsonRpcError` replies and unhandled rejections from Codex `onServerRequest` observers before `onDisconnect`, ignore `CodexTurn.interrupt` once a turn settles or its connection tears down, skip dead active-turn observer dispatch, and preserve caller `AbortSignal` reasons across pre-open signal listeners and teardown (including Codex shared servers/threads and ACP sessions).
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, connectControl, openSharedServer), CodexServerRequestEvent, CodexTurn; `stitchkit/agent-executor/acp` createAcpDriver(open), AcpSession

## [0.132.2] - 2026-11-27

### Fixed

- `stitchkit/agent-executor/acp` — reject `AcpPermissionRequestEvent.respond` and `AgentEngineTurn.respond` once an ACP session is closing, disconnected, or aborted, ignore `AgentEngineTurn.interrupt` after teardown, stop delivering `onUpdate` / `onPermissionRequest` during `session/close` and after `AbortSignal` cancellation, deduplicate concurrent `close()` calls, and fail active turns with the closing or abort reason instead of settling late responses.
  **Affects:** `stitchkit/agent-executor/acp` createAcpDriver(open), AcpSession, AcpPermissionRequestEvent, AcpUpdateEvent; `stitchkit/agent-executor` AgentEngineTurn

## [0.132.1] - 2026-11-27

### Fixed

- `stitchkit/agent-executor/codex` — discard buffered pre-`turn/start` frames when a session or shared-server thread closes, disconnects, or aborts, and reject `CodexServerRequestEvent.respond` / `CodexTurn.respond` once the connection is no longer alive.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, connectControl, openSharedServer), CodexServerRequestEvent, CodexTurn
- `stitchkit/agent-executor/codex` — preserve bucket `label`, `resetsAt`, and partially reported window durations when `rateLimitsByLimitId` merges over a sibling `rateLimits` view of the same bucket.
  **Affects:** `stitchkit/agent-executor/codex` codexPlanLimits, codexPlanWindows, createCodexDriver
- `stitchkit/agent-executor/acp` — stop probe cleanup immediately when `timeoutMs` or `AbortSignal` fires during `session/close` or `session/delete`, rejecting with the original timeout or abort reason instead of a duplicate cleanup `AggregateError`.
  **Affects:** `stitchkit/agent-executor/acp` createAcpDriver(probeCapabilities)

## [0.132.0] - 2026-11-27

### ⚠️ Breaking changes

**Who must act:** callers that return `0` from `SyncSessionPorts.readCursor` before their first full snapshot. [Migration](docs/guide/upgrading.md#saved-sync-cursor-zero)

- `stitchkit/sync` — `createSyncSession` now reads changes after every saved nonnegative version, including zero. Return `null` to request the initial snapshot. A completed token-paged snapshot retains its known starting version when the final page omits `latestVersion`.

  ```ts
  // before
  readCursor: () => row?.version ?? 0
  // after
  readCursor: () => row?.version ?? null
  ```

  **Affects:** `stitchkit/sync` createSyncSession, SyncSessionPorts(readCursor)

### Fixed

- `stitchkit/agent-executor` — Claude CLI and SDK profiles can use the user's native sign-in by setting `claudeConfigDir: 'default'` and keeping `home` at the user's `.claude` transcript directory. The child receives no `CLAUDE_CONFIG_DIR` in this mode. Existing profiles still select their configured directory explicitly.
  **Affects:** `stitchkit/agent-executor` ExecutorProfileConfig(claudeConfigDir), ExecutorProfileConfigSchema, engineEnvironment; `stitchkit/agent-executor/claude` createClaudeCliDriver, findTranscriptInput; `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver, findTranscriptInput
- `stitchkit/agent-executor/codex` — preserve the account plan and quota windows when a snapshot carries a sibling per-model map. Overlapping measurements appear once, and model buckets cannot crowd the account out of the 32-window result.
  **Affects:** `stitchkit/agent-executor/codex` codexPlanLimits, codexPlanWindows
- `stitchkit/agent-executor/claude` and `stitchkit/agent-executor/claude-sdk` — named model usage windows carry their reported scope and label. A measured window with no model name still carries its percentage.
  **Affects:** `stitchkit/agent-executor/claude` claudeUsagePlanLimits; `stitchkit/agent-executor/claude-sdk` claudeUsagePlanLimits, createClaudeSdkDriver

## [0.131.0] - 2026-11-27

### ⚠️ Breaking changes

**Who must act:** every caller of `stitchkit/agent-executor/codex` that treats `CodexControlClient` / `CodexSession` RPC replies as raw `JsonRpcValue`, reads `CodexThreadContext.sandbox` as a plain string or `approvalPolicy` as raw `JsonRpcValue`, or passes untyped `JsonRpcValue` to `CodexTurnInput.sandboxPolicy` ([migration](docs/guide/upgrading.md#codex-typed-control-dtos)); every caller of `stitchkit/agent-executor/claude-sdk` that assumes `ClaudeSdkSession.setPermissionMode` resolves to `void`, mutates `ClaudeSdkPermissionRequestMeta.input` in place, or pins `@anthropic-ai/claude-agent-sdk` below `0.3.332` ([migration](docs/guide/upgrading.md#claude-sdk-03332-and-typed-permission-controls)); and every caller of `planLimitsDue` from `stitchkit/agent-executor` that expected clean `no-plan-limit` or `unpublished` answers to become due after `maxAgeMs` ([migration](docs/guide/upgrading.md#plan-limits-due-clean-answers)).

- `stitchkit/agent-executor/codex` — `CodexControlClient` (and `CodexSession` / `CodexControlConnection` / `CodexSharedServer`) RPCs now validate and return typed loose Zod DTOs (`CodexConfigReadResponse`, `CodexReadThreadResponse`, `CodexResumeThreadResponse`, `CodexCollaborationModesResponse`, `CodexTurnsPage`, `CodexItemsPage`, `CodexMcpServerStatusPage`, `CodexSkillsListResponse`, `CodexModelsPage`, `CodexAccountReadResponse`, `CodexRateLimitsResponse`, `CodexThreadsPage`, `CodexLoadedThreadsPage`, `CodexThreadUnsubscribeResponse`, `CodexThreadUnarchiveResponse`, `CodexThreadMetadataUpdateResponse`) and `Promise<void>` for empty mutators (`injectItems`, `archiveThread`, `setThreadName`) instead of raw `JsonRpcValue`, throwing `CodexProtocolError` on malformed server replies; `CodexThreadContext.sandbox` and `CodexTurnInput.sandboxPolicy` now use `CodexSandboxPolicySchema`, `CodexThreadContext.approvalPolicy` uses `CodexApprovalPolicySchema`, and `CodexThreadContext.thread` / `CodexRevertThreadResult.thread` use `CodexThreadSchema`.
  `const raw = (await session.readThread({ threadId })) as { thread: { id: string } }` → `const { thread } = await session.readThread({ threadId })`.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, connectControl, openSharedServer), CodexDriver, CodexSession, CodexControlClient, CodexControlConnection, CodexSharedServer, CodexThreadContext, CodexTurnInput, CodexRevertThreadResult
- `stitchkit/agent-executor/claude-sdk` — `ClaudeSdkSession.setPermissionMode` now returns `Promise<SDKControlSetPermissionModeResponse | undefined>` (recording the server's effective `mode`) instead of `Promise<void>`; `ClaudeSdkPermissionRequestMeta.input` is narrowed to `Readonly<Record<string, JsonRpcValue>>`; and the optional peer range for `@anthropic-ai/claude-agent-sdk` is raised to `^0.3.332`.
  `meta.input.command = 'rewritten'` → `const updatedInput = { ...meta.input, command: 'rewritten' }`.
  **Affects:** `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver(open), ClaudeSdkDriver, ClaudeSdkSession, ClaudeSdkPermissionRequestMeta
- `stitchkit/agent-executor` — `planLimitsDue` now returns `false` for clean `no-plan-limit` and `unpublished` `PlanLimits` answers without an `error`, avoiding periodic re-polling when no plan limits exist or the provider has not published any yet (errored answers still retry once `maxAgeMs` elapses).
  `planLimitsDue({ limits: noPlanLimit, now, maxAgeMs }) // was true past maxAgeMs` → `planLimitsDue({ limits: noPlanLimit, now, maxAgeMs }) // false unless limits.error is set`.
  **Affects:** `stitchkit/agent-executor` planLimitsDue

### Added

- `stitchkit/agent-executor/codex` — added threadless `CodexControlClient.startThreadTurn(CodexControlStartTurnParams, CodexRpcCallOptions?)` (`turn/start` without occupying a local session turn slot), per-call `CodexRpcCallOptions` (`{ timeoutMs?, signal? }`) across every `CodexControlClient` and `CodexSession` RPC method, loose Zod schemas and open-variant types for Codex responses and protocol objects (`CodexProtocolError`, `CodexThreadSchema`, `CodexThreadStatusSchema`, `CodexSandboxPolicySchema`, `CodexTurnStatusSchema`, `CodexTurnItemsViewSchema`, `CODEX_THREAD_SOURCE_KINDS`, `CODEX_TOOL_ITEMS`), discriminated `parseCodexNotification` / `CodexNotificationParams` covering all 14 documented server notifications (including 5 quiet lifecycle events), bounded cursor pagination (`iterateCodexPages`, `findCodexTurnByClientId`), and `codexPlanLimits` (supporting camelCase and snake_case rollout `token_count` envelopes, epoch seconds/milliseconds/ISO `resetsAt`, and `plan_type`).
- `stitchkit/agent-executor/claude`, `stitchkit/agent-executor/claude-sdk` — exported standalone `findTranscriptInput`, `claudeTranscriptHasUuid`, and open-bucket `claudeUsagePlanLimits` (handling both SDK `rate_limits` envelopes and flat `/api/oauth/usage` payloads while preserving `plan`) from both leaves; re-exported 14 `@anthropic-ai/claude-agent-sdk` types and `ClaudeSdkFlagSettings` from `stitchkit/agent-executor/claude-sdk`.
- `stitchkit/agent-executor/acp` — added `AcpSession.providerPid` (cleared on exit/close), open-only `AcpDriverConfig.onProviderPid`, non-inference `AcpDriver.probeCapabilities(AcpProbeCapabilitiesInput)` (`AcpCapabilitiesProbe`, active regardless of `probeMode`, capturing `available_commands_update` / `config_option_update`), opt-in `AcpDriverConfig.permissionRequestDelivery` (`'external-only' | 'all'`) with `duringActiveTurn` on `AcpPermissionRequestEvent`, `acpOptionChoices` (`AcpConfigOptionChoice`) / `acpOptionValues`, and public ACP v1 Zod schemas (`AcpInitializeResultSchema`, `AcpConfigOptionSchema`, `AcpSessionUpdateSchema`, `AcpPermissionOptionSchema`, `AcpPermissionRequestSchema`).
- `stitchkit/agent-executor` — added per-call `signal?: AbortSignal` on `JsonRpcPeer.request` (aborting only that request without closing the peer), exported `JsonRpcValueSchema` / `JsonRpcRecordSchema`, `EXECUTOR_ENV_KEY_PATTERN` / `sanitizeProfileEnv`, `planWindowDurationMins`, optional `PlanLimits.plan` (preserved across `mergeRateLimitEvent`) and `PlanWindow.scope`, and `exactOptionalPropertyTypes: true` compatibility across option-bag interfaces.
- `stitchkit/agent-executor/testing` — added portable Unix-socket WebSocket JSON-RPC `createFakeCodexAppServer`, scripted multi-turn `createFakeClaudeSdkQuery`, 8 fail-loud typed consumer stub factories (`createStubCodexControlClient`, `createStubCodexControlConnection`, `createStubCodexSession`, `createStubCodexSharedServer`, `createStubCodexTurn`, `createStubAgentEngineTurn`, `createStubClaudeSdkSession`, `createStubAcpSession` with `StubOverrides<T>`), and schema-validated fixtures (`makeExecutorDelta`, `makeCodexNotificationEvent`, `makeCodexThreadFixture`).

### Fixed

- `stitchkit/agent-executor/codex` `createCodexDriver` (`unix-connect` and `unix-listen` transports) now iteratively follows Unix socket symlink chains and calls `realpathSync` only on parent directories rather than socket inodes, preventing macOS APFS `EOPNOTSUPP` failures while still enforcing private directory permissions, hop ceilings, and non-socket/trailing-slash refusals.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, connectControl, status, findInput)
- `stitchkit/agent-executor/claude-sdk` `ClaudeSdkRun` void mutator return types now accept `Promise<unknown>` so native `query` from `@anthropic-ai/claude-agent-sdk >= 0.3.332` assigns directly to `ClaudeSdkQuery` without casts, including under `exactOptionalPropertyTypes: true`.
  **Affects:** `stitchkit/agent-executor/claude-sdk` ClaudeSdkQuery, ClaudeSdkRun, createClaudeSdkDriver
- `stitchkit/agent-executor/codex` `CodexListedTurnSchema` now models `itemsView` (`'notLoaded' | 'summary' | 'full'` plus open string fallback) and optional timing fields (`startedAt`, `completedAt`, `durationMs`, `rootTurnId`), and `findCodexTurnByClientId` / `findInput` fail closed on non-`'full'` turns.
  **Affects:** `stitchkit/agent-executor/codex` CodexListedTurnSchema, findCodexTurnByClientId, createCodexDriver(findInput)
- `stitchkit/agent-executor/acp` ephemeral probes attempt all advertised cleanup operations for the session they created. Capability probes report cleanup failures with their operation and preserve a malformed session reply as the primary cause.
  **Affects:** `stitchkit/agent-executor/acp` createAcpDriver(info, status, probeCapabilities)

- `stitchkit/agent-executor/codex` routes notifications and requests by native thread and turn, including events received before the start reply. A fork or previous turn can complete without ending the current iterator. Full quota reads replace the cached snapshot, and unrecognized login status returns `unknown`.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, openSharedServer, status)
- `stitchkit/agent-executor/testing` verifies each required replay reply in its scripted turn. Aborting a fake Claude SDK run releases its input iterator and preserves unused scripted turns.
  **Affects:** `stitchkit/agent-executor/testing` createReplayExecutorDriver, createFakeClaudeSdkQuery
- `stitchkit/agent-executor` skips omitted-ID width measurements at a zero ID limit and measures each candidate once for a positive limit when building a context handoff.
  **Affects:** `stitchkit/agent-executor` buildContextHandoff

## [0.130.1] - 2026-11-26

### Added

- `stitchkit/agent-executor/codex` — added `interruptTurn` (`CodexInterruptTurnParams`, draining matching local active turns across `CodexSession` and `CodexSharedServer` without touching external pending requests), cross-connection `steerTurn` (`CodexControlSteerTurnParams` on `CodexControlClient`, plus explicit `expectedTurnId` and optional `threadId` on `CodexSession.steerTurn` for external/reconnected turns), `resumeThread` (`CodexResumeThreadParams` defaulting `excludeTurns: true`) and `compactThread` on `CodexControlClient` / `CodexSession`, `CodexTurn` (`nativeTurnId` from `turn/start`) and `CodexTurnInput.cwd`, `CodexLocalImageInputSchema` / `CodexLocalImageInput` (`{ type: 'localImage', path }`) on `CodexTurnInputPart`, `CodexThreadContext.thread`, `userAgent` from `initialize` on `CodexControlConnection` / `CodexSession` / `CodexSharedServer`, `maxFrameBytes` and opt-in `serverRequestDelivery: 'external-only' | 'all'` on `CodexDriverConfig` (`requestId` and `duringActiveTurn` on `CodexServerRequestEvent`), and nullable `cursor` on `CodexListTurnsParams` / `CodexListItemsParams`.

## [0.130.0] - 2026-11-26

### ⚠️ Breaking changes

**Who must act:** every caller of `stitchkit/agent-executor` that switches exhaustively on `ExecutorDelta['type']` or forwards `status` deltas to a `0.129.0` server ([migration](docs/guide/upgrading.md#executor-status-delta)).

- `stitchkit/agent-executor` — widened `ExecutorDeltaSchema` / `ExecutorDelta` with `ExecutorStatusDeltaSchema` (`{ type: 'status', phase, ... }`, where `phase` is an open label of 1–64 trimmed characters and the drivers emit `spawning`, `initializing` and `verifying`) so executor startup lifecycle progress can be observed in-band alongside `onStartupPhase` callbacks. Exhaustive `switch (delta.type)` consumers must handle `case 'status':` (ignored by `projectExecutorDeltas`).
  `switch (delta.type) { … case 'window': break; }` → `switch (delta.type) { … case 'status': case 'window': break; }`.
  **Affects:** `stitchkit/agent-executor` ExecutorDeltaSchema, ExecutorDelta, ExecutorStatusDeltaSchema, projectExecutorDeltas

### Added

- `stitchkit/agent-executor` — extended `InteractionReplySchema` with optional `scope: 'once' | 'session'` and `updatedInput` on `approve` and optional `interrupt: boolean` on `deny`, extended `ExecutorUsageDeltaSchema` with optional `cacheCreationInputTokens`, `thinkingTokens`, `totalTokens`, cumulative `total` (`ExecutorTokenUsageSchema`), and per-model `modelUsage` (`ExecutorModelUsageSchema`, bounded to 64 models), added declarative `ExecutorDriverCapabilitiesSchema` (`capabilities` on drivers and `ExecutorEngineInfoSchema`, validated by `runAgentEngineConformance`), `ExecutorThreadDispositionSchema` (`threadDisposition: 'reusable' | 'broken'` on `turn-end` and `TurnReportSchema.failure`), `ExecutorStartupPhaseSchema` (`onStartupPhase` on driver `open` / `connectControl` / `openSharedServer`), and the pure portable context-handoff builder (`buildContextHandoff`, `withInlineHandoffContext`, and `ContextHandoff*` schemas).
- `stitchkit/agent-executor/acp` — added ACP v1 protocol compatibility (`protocolVersion >= 1` accepted while ACP v2 `"info"` responses are refused), `clientInfo`, `sessionMeta`, `stdoutLineFilter`, `probeMode` (`'ephemeral-session' | 'initialize-only' | 'passive'`) / `passiveVersion`, `session/delete` fallback on ephemeral probe cleanup, `transformUpdate`, post-settle `onUpdate` / `onPermissionRequest` / `session.respond()`, `onDisconnect`, `watchPromptOutcome` (`AcpPromptOutcomeOverride` with `threadDisposition`), `usageInputIncludesCachedRead` + `cachedWriteTokens` / `thoughtTokens` / `totalTokens` mapping, `steerMode: 'prompt'` + `session.steerTurn()`, `allow_always` (`scope: 'session'`) and `{ kind: 'input', value: { optionId } }` permission replies (with fail-closed `updatedInput` refusal), and per-open `model` / `thoughtLevel` / `mode` overrides with `session/set_model` fallback.
- `stitchkit/agent-executor/claude`, `stitchkit/agent-executor/claude-sdk` — added active plan-limit pulling via `ClaudeSdkSession.readUsage(opts?)` (`ClaudeSdkUsageRead`), session-scoped `addRules` (`destination: 'session'`) and turn-cancelling `deny` (`interrupt: true`) on `canUseTool` and Claude CLI `control_request` approvals (with fail-closed checks on raw tool names and `suppressAlwaysAllowRule`), `approve.updatedInput` for `AskUserQuestion` and structured `onPermissionRequest` (`ClaudeSdkPermissionRequestMeta` for `ExitPlanMode` / safety metadata), `onElicitation`, `setMcpServers` / `stopTask` / `backgroundTasks`, `onEvent` (`ClaudeRuntimeEventSchema`) + `compact_boundary` → `window { reset: 'context' }`, additive per-turn `onTurnUsage` (`ClaudeSdkTurnUsageSchema`), isolated `driver.probeCapabilities()` (`ClaudeSdkCapabilitiesProbe`), `resumeSessionAt` / `resumeDropsTurn` on `ClaudeSdkOpenInput`, per-model `modelUsage` / `cache_creation_input_tokens` / `thinking_tokens` preservation on `result` records, and `ClaudeSdkDriverConfig.onQueryExit` (`ClaudeSdkQueryExitContext`).
- `stitchkit/agent-executor/codex` — added external turn and request observation (`onNotification`, `onServerRequest`, `onDisconnect` on `CodexDriverConfig`, bounded external request tracking without `-32601` for the 5 handled v2 server requests — `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput`, and `mcpServer/elicitation/request` — and unified `respond()` on `CodexSession` / `CodexControlConnection` with fail-closed `updatedInput` refusal and fail-closed `deny.interrupt` refusal on `item/permissions/requestApproval`), threadless `driver.connectControl(input)` connections, opt-in headless `stdio` multi-thread server `driver.openSharedServer()` (`CodexSharedServer`, ADR 0329), live `readThread`, `listThreads`, `listLoadedThreads`, `listCollaborationModes`, `listTurns`, `listItems`, `archiveThread`, `unarchiveThread`, `unsubscribeThread`, `setThreadName`, `updateThreadMetadata`, `revertThread` (`thread/revert`), and `injectItems` (`thread/inject_items`) RPCs, ordered `CodexSkillInput` (`{ type: 'skill', name, path }`) turn and steer inputs, `open({ forkFrom })` and `deferGoalContinuation` on `thread/fork`, full `item/tool/requestUserInput` metadata (`header`, `options`, `isOther`, `isSecret`), approval metadata and `availableDecisions`-checked `acceptForSession` / `cancel` responses, cumulative `tokenUsage.total` mapping, and `app/list/updated` notification opt-out.
- `stitchkit/agent-executor/testing` — added the in-process, zero-subprocess deterministic replay driver (`createReplayExecutorDriver`, `createReplayGate`, `REPLAY_SCENARIOS`, `unpackReplayScenario`, `replayDialectScenarios`, `parseReplayTranscript`, `formatReplayTranscript`, and `ExecutorReplayTranscriptSchema` / `ExecutorReplayStepSchema`).
- `stitchkit/tools/mcp` — added opt-in lazy tool discovery (`discovery: McpLazyDiscoveryConfig` on stateful `mountMcp`, `buildMcpServer`, and `createStdioMcpServer`; refused on stateless `createMcpHandler`), keeping non-initial contract tools disabled at startup, exposing `tool_search`, revealing matched tools per session with a single `notifications/tools/list_changed`, and enforcing identical `access` policies and catalog stamps.

### Fixed

- `stitchkit/agent-executor/claude-sdk` `createClaudeSdkDriver` now distinguishes unexpected idle EOF from mid-turn EOF when reporting query termination, and notifies `onQueryExit` after clearing live session state without firing on caller `close()`, caller abort, or failed `open()`.
  **Affects:** `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver(open)
- `stitchkit/agent-executor/codex` `createCodexDriver` now guards `stdio` transport startup readiness and rechecks early process exit after `pidReady` on both `stdio` and Unix-socket transports, preventing dropped fatal exit errors during handshake.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver(open, connectControl)

## [0.129.0] - 2026-11-25

### ⚠️ Breaking changes

**Who must act:** every caller of `codexPlanWindows` or `createCodexDriver` (`status()`) from
`stitchkit/agent-executor/codex` that matches window names against `'primary'` or `'secondary'`
([migration](docs/guide/upgrading.md#codex-plan-window-keys)).

- `stitchkit/agent-executor/codex` `codexPlanWindows` and `createCodexDriver` (`status()`) now
  unfold the full `account/rateLimits/read` envelope (including multi-bucket `rateLimitsByLimitId`)
  and key windows as `<limitId|limit>:<windowDurationMins>m` (falling back to `:<slot>` when
  duration is absent, or adding `:<slot>` when both slots share a duration) instead of bare
  `'primary'` / `'secondary'`. Positional names dropped per-model quota buckets and allowed a
  weekly-only window delivered in `primary` to overwrite a five-hour window. Each window also
  carries optional `windowDurationMins` and `label` on `PlanWindowSchema`.
  `windows.find(w => w.name === 'primary')` →
  `windows.find(w => w.windowDurationMins === 300)` (or match `w.name` such as `'codex:300m'` / `'limit:10080m'`).
  **Affects:** `stitchkit/agent-executor/codex` codexPlanWindows, createCodexDriver(status)

### Added

- `stitchkit/agent-executor/claude-sdk` — extended `createClaudeSdkDriver`, `ClaudeSdkDriver`, and
  `ClaudeSdkSession` with host launch and delegation options (`pathToClaudeCodeExecutable`,
  `systemPrompt`, `settingSources`, `enableFileCheckpointing`, `allowDangerouslySkipPermissions`,
  `supportedDialogKinds`, `onUserDialog`, `hooks`, `tools`, `allowedTools`, `disallowedTools`,
  `mcpServers`, `mcpServersDelivery`, `strictMcpConfig`, `plugins`, `agents`, `extraArgs`,
  `stderr`, `spawnClaudeCodeProcess`), `providerPid` / `onProviderPid` observation with safe stderr
  draining, fail-closed `verifyDelegation` (`requireHooksApplied`, `requireNoMcpServers`,
  `timeoutMs`) at `open()` and every query restart, `driver.forkSession()`, and 12 live
  `ClaudeSdkSession` controls (`setModel`, `setPermissionMode`, `applyFlagSettings`,
  `initializationResult`, `supportedModels`, `supportedCommands`, `accountInfo`, `getContextUsage`,
  `mcpServerStatus`, `toggleMcpServer`, `reconnectMcpServer`, `rewindFiles`) with live state
  replayed across query restarts.
- `stitchkit/agent-executor/codex` — extended `createCodexDriver`, `CodexDriver`, and
  `CodexSession` with RFC 6455 WebSocket-over-Unix-socket transport (`unix-listen` with
  `--listen unix://<path>` and `unix-connect` against an existing server, plus typed
  `CodexUnixSocketError`), `serverArgs`, `providerPid`, thread policy & delegation configuration
  (`developerInstructions`, `modelProvider`, `runtimeWorkspaceRoots`, `config`, `prepareThread`,
  `verifyThread`, and applied `threadContext`), per-turn overrides on `startTurn` (`model`,
  fail-closed `modelProvider`, `reasoningEffort`, `collaborationMode`, `approvalPolicy`,
  `sandboxPolicy`, `runtimeWorkspaceRoots`), and live `CodexSession` controls (`readConfig`,
  `listMcpServerStatus`, `listSkills`, `listModels`, `readAccount`, `readRateLimits`, `steerTurn`,
  non-mutating `forkThread`, `compactThread`).
- `stitchkit/agent-executor` — added optional `windowDurationMins` and `label` fields to
  `PlanWindowSchema`, and optional `pid`, `pidReady`, and `stdoutMode` (`'lines' | 'drain'`) to
  `EngineProcess` / `spawnEngineProcess`.

### Fixed

- `stitchkit/agent-executor/claude`, `stitchkit/agent-executor/claude-sdk` `claudeTranscriptPath`
  now resolves the canonical `realpath` of `cwd` (or its nearest existing ancestor) before
  computing the project transcript slug, so symlinked workspaces (such as `/var` → `/private/var`
  or `/tmp` → `/private/tmp`) match the transcript written by Claude Code for both `findInput`
  reconciliation and `open` resume detection, while failing closed on symlink loops or permission
  errors.
  **Affects:** `stitchkit/agent-executor/claude` claudeTranscriptPath, createClaudeCliDriver(findInput, open); `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver(findInput, open)

## [0.128.0] - 2026-11-25

### ⚠️ Breaking changes

**Who must act:** every caller of `createModelInvocationLedger` from `stitchkit/agent-runtime` that
reads `readPayload`, assumes `sent.artifactId` or a `provider/response` record's `artifactId` is
always present, switches exhaustively on `ModelInvocationConfig.authorize` actions, or relies on
`maxPayloadBytes` aborting the provider call
([migration](docs/guide/upgrading.md#invocation-payload-lifecycle)); every caller of
`extractCliGlobalOptions` or `scanCliInvocation` from `stitchkit/cli` that caught `CliArgumentError`
on call or on `.argv` access ([migration](docs/guide/upgrading.md#cli-option-projections-error-field));
and every repository with a `project.json` validated by `stitchkit/declaration` that still declares
`identity.version` ([migration](docs/guide/upgrading.md#declaration-single-version)).

- `stitchkit/agent-runtime` `createModelInvocationLedger` makes `maxPayloadBytes` non-fatal and adds
  encrypted payload expiry redaction (`purgePayloads` / `store.purgeExpiredPayloads`). Exceeding
  `maxPayloadBytes` previously failed the call before or after provider execution, and encrypted
  payload artifacts had no retention purge path. Oversized request/response bodies now omit the
  encrypted artifact with `payloadOmitted: 'max-payload-bytes'` (making `sent.artifactId` on
  `provider/request` and top-level `artifactId` on `provider/response` optional while preserving
  `payloadSha256`) and report `InvocationPayloadTooLargeError` via `complete().receiptError`;
  `readPayload` now returns a discriminated `ModelInvocationPayloadRead`
  (`{ status: 'available', payload, ... }` or `{ status: 'expired', expiredAt, ... }`); and
  `ModelInvocationConfig.authorize` receives a fifth action `'purge-payloads'` alongside
  `'complete'`, `'agent'`, `'read'`, and `'read-payload'` (`ModelInvocationAuthorizationInput`).
  `const body = (await ledger.readPayload(in, ctx)).payload` →
  `const res = await ledger.readPayload(in, ctx); if (res.status === 'available') { … }`.
  **Affects:** `stitchkit/agent-runtime` createModelInvocationLedger, ModelInvocationLedger(readPayload, purgePayloads), ModelInvocationConfig(maxPayloadBytes, authorize), ModelInvocationRecordSchema, ModelInvocationRecord, ModelInvocationPayloadReadSchema, ModelInvocationPayloadRead, ModelInvocationAuthorizationInput, InvocationPayloadTooLargeError, createAgentRuntimeStore, createMemoryAgentRuntimeStore, AgentRuntimeStore(purgeExpiredPayloads)
- `stitchkit/cli` `extractCliGlobalOptions` and `scanCliInvocation` return malformed CLI flag
  errors on an `error?: CliArgumentError` field instead of throwing on call or via a throwing
  `.argv` getter. Dynamic-catalog entrypoints calling `extractCliGlobalOptions` before `createCli`
  had to wrap the helper in `try/catch` and avoid spreading the returned object whenever a user
  passed malformed flags. On error, `extractCliGlobalOptions` returns `argv: []` and
  `scanCliInvocation` returns `command: undefined` and `commandTokens: []` alongside `error`, while
  early notices suppress when `scan.error !== undefined || scan.framework.quiet`. `routeCliArgv`
  preserves its `error?: string` field.
  `try { const p = extractCliGlobalOptions(argv, g); void p.argv } catch (e) { … }` →
  `const p = extractCliGlobalOptions(argv, g); if (p.error) { … }`. → ADR 0327
  **Affects:** `stitchkit/cli` extractCliGlobalOptions, scanCliInvocation, CliGlobalOptionsParse(argv, error), CliInvocationScan(command, commandTokens, error)
- `stitchkit/declaration` `ProjectIdentitySchema` removes `identity.version` so the root
  `package.json` is the single source of truth for a project's version (supporting both SemVer and
  CalVer without a second copy in `project.json`). Because `ProjectIdentitySchema` is strict, a
  `project.json` carrying `identity.version` is now refused. `starter.version` (the scaffolder
  package version) is unchanged.
  `{ "identity": { "slug": "app", "name": "App", "version": "0.1.0", "description": { "en": "…" } } }` →
  `{ "identity": { "slug": "app", "name": "App", "description": { "en": "…" } } }`.
  **Affects:** `stitchkit/declaration` ProjectIdentitySchema, ProjectIdentity, ProjectDeclarationSchema, ProjectDeclaration, parseProjectDeclaration, findProjectRole

### Added

- `stitchkit/agent-executor/claude`, `stitchkit/agent-executor/claude-sdk`, and
  `stitchkit/agent-executor/codex`: turn-input image attachments via optional `resolveFile` and
  `maxImageBytes` (default 5 MiB) on `ClaudeCliDriverConfig`, `ClaudeSdkDriverConfig`, and
  `CodexDriverConfig`, encoding ordered text and base64 image blocks/data URLs and failing closed
  before dispatch on unsupported media types, oversize payloads, or unresolved references.
- `stitchkit/agent-executor/acp`: `AcpApprovalEnforcement` (`'agent-initiated'`) on
  `AcpDriver.approvalEnforcement` and `AcpSession.approvalEnforcement`, advertising that ACP
  tool approvals are initiated by the agent and answered by the host without fabricating approval
  prompts for unprompted tool calls.
- `stitchkit/files`: `match?: 'directory' | 'entry'` on `waitForDirectory` (`WaitForDirectoryOptions`),
  allowing callers to wake when any filesystem entry (regular file, broken or cyclic symlink, or
  directory) appears at the target path while still refusing intermediate non-directory components.
- `stitchkit/service-host`: extended `SystemdServiceUnitConfig` with `startLimitIntervalSec`,
  `successExitStatus`, `timeoutStartSec`, `dynamicUser`, `nice`, `ioSchedulingClass`,
  `privateNetwork`, `privateTmp`, `protectSystem`, `protectHome`, `restrictAddressFamilies`,
  `bindReadOnlyPaths` (`SystemdBindReadOnlyPath`), `runtimeDirectoryMode`, `stateDirectory`, and
  `stateDirectoryMode`, plus `.timer` rendering (`renderSystemdTimerUnit`, `SystemdTimerUnitConfig`,
  `SystemdTimerUnitConfigSchema`) and rollback-guarded `.service` + `.timer` pair inspection and
  installation (per-file atomic writes with rollback: `checkSystemdTimerPair`,
  `installSystemdTimerPair`, `CheckSystemdTimerPairOptions`, `SystemdTimerPairCheckResult`,
  `InstallSystemdTimerPairOptions`, `SystemdTimerPairInstallResult`).
- `stitchkit/agent-runtime`: `sourceIdentity: 'rekey-spill'` on `BranchAgentConversationInput.applicationKeys`,
  rekeying declared application tool JSON fields that carry source spill references (live or
  legitimately expired) while refusing foreign spills and all other source identities (→ ADR 0328).
- `stitchkit/agent-runtime`: `ModelInvocationLedger.purgePayloads` and
  `AgentRuntimeStore.purgeExpiredPayloads` (`PurgeInvocationPayloadsInput`,
  `PurgeInvocationPayloadsResult`) to redact expired encrypted invocation payloads in-place across
  memory, SQLite (including `events_fts`), and Postgres (including `event_search`) in bounded pages
  without losing receipt metadata or digests.
- `stitchkit/agent-runtime` and `stitchkit/tools`: deeply frozen non-executable static catalog
  descriptors (`AgentToolDescriptor`, `AGENT_STATE_TOOL_DESCRIPTORS`,
  `AGENT_SCHEDULE_TOOL_DESCRIPTORS`, `AGENT_CHILD_TOOL_DESCRIPTORS`,
  `AGENT_EVENT_SEARCH_TOOL_DESCRIPTORS`) and widened `listToolNames`, `buildToolManifest`, and
  `describeToolCatalog` to accept `SurfaceRuntimeToolDefinition` (exported from `stitchkit/tools`)
  so hosts can inspect full tool catalogs without an active run.
- `stitchkit/tools`, `stitchkit/tools/agent`, `stitchkit/tools/mcp`, `stitchkit/tools/invoker`,
  `stitchkit/cli`, and `stitchkit/agent-runtime`: `access: { inspect: true }` on `ToolAccess` for
  read-only surface inspection (catalogs, schemas, `--help`, `--schema`, `commands`) that refuses
  every tool invocation fail-closed with `FORBIDDEN` before extensions, hooks, durability,
  multi-round handlers, or auth run.

### Fixed

- `stitchkit/agent-executor/claude` and `stitchkit/agent-executor/claude-sdk`: stream Claude Code
  transcripts line-by-line during `findInput` instead of reading the whole file into a 64 MiB string
  buffer, matching only `type === 'user'` records (never mistaking assistant UUIDs for accepted user
  input) and failing closed on corrupt or overlong records while enforcing a 16 MiB per-record memory
  ceiling.
  **Affects:** `stitchkit/agent-executor/claude` createClaudeCliDriver; `stitchkit/agent-executor/claude-sdk` createClaudeSdkDriver
- `stitchkit/agent-executor/codex`: paginate `thread/turns/list` across all pages (up to 256 pages)
  in `findInput` with cycle/cursor guards instead of stopping after the first page.
  **Affects:** `stitchkit/agent-executor/codex` createCodexDriver
- `stitchkit/files`: confirm the current named path after `readRegularFile` / `readRegularFileSync`
  accepts an opened descriptor, retrying once when the path was swapped concurrently (including to
  a symlink under `noFollow`) instead of returning bytes from an unlinked or replaced target.
  **Affects:** `stitchkit/files` readRegularFile, readRegularFileSync, readJsonFileSync, readJsonOnce, PolledJsonFile, PolledJsonFiles
- `stitchkit/server` and `stitchkit/node`: allow `createUnixClientTransport` to pin an explicit
  POSIX owner UID (`expectedOwnerUid`) for cross-UID group-accessible local daemon sockets while
  preserving parent-directory, symlink, and non-group/world-writable checks on both Bun and Node.
  **Affects:** `stitchkit/server` createUnixClientTransport, UnixClientTransportConfig(expectedOwnerUid); `stitchkit/node` createUnixClientTransport, UnixClientTransportConfig(expectedOwnerUid)
- `stitchkit/agent-runtime`: allow `branchConversation` and `planConversationBranch` to branch
  conversations whose spills legitimately expired via `spill/deleted` (including across
  `throughRunId` cutoffs and multi-hop branches via inert `runtime/branch-observation` records),
  while continuing to refuse corrupt, orphan, or unexplained missing spills with `integrity`
  (→ ADR 0328).
  **Affects:** `stitchkit/agent-runtime` createAgentRuntimeStore, createMemoryAgentRuntimeStore, AgentRuntimeStore(branchConversation, planConversationBranch)
- `stitchkit/process`: re-check PID liveness in `probeProcessOwner` and `probeProcessOwnerSync`
  when process identity observation becomes unavailable after an initial `'alive'` liveness check,
  reporting `{ liveness: 'gone', identity: 'pid-gone' }` when the process exited in the TOCTOU
  window instead of `unavailable / not-probed`, while keeping live-process observation failures
  (`EPERM`, foreign namespace, unreadable `/proc/self`) as `unavailable` with their original
  `cause`.
  **Affects:** `stitchkit/process` probeProcessOwner
- Upgrade scanner (`stitchkit upgrade`): backfilled missing producer exports (`listToolNames`,
  `listContractToolNames`, `createRuntimeToolFactory`, `defineAsyncOperation`,
  `RuntimeToolDefinition*`, `createAgentCodingTools`, and 10 other omitted producer functions) in
  the `0.127.0` changelog `**Affects:**` lines and added a checked-in
  `public-surface-producers.json` release gate (`assertAffectsProducersNamed`) that refuses any
  future breaking, `Fixed`, or `Security` `**Affects:**` line naming a type-only export without its
  producer functions.

## [0.127.0] - 2026-11-25

### ⚠️ Breaking changes

**Who must act:** every caller of `branchConversation` that passes `applicationKeys`
([migration](docs/guide/upgrading.md#branch-application-key-modes)), every host that
creates a built-in runtime tool, a child manager or a schedule service
([migration](docs/guide/upgrading.md#runtime-tools-take-the-run)), every caller
that reads `agentUsageProjection`
([migration](docs/guide/upgrading.md#agent-usage-projection-v2)), every caller
of `createSessionCredentials`
([migration](docs/guide/upgrading.md#session-credentials-refresh-ahead)), and
every runtime reading `RequestContext.startedAt` or running on Node `< 22.3` /
Bun `< 1.4` ([migration](docs/guide/upgrading.md#portable-handler-and-runtime-floor)),
and every caller passing `cost` to `agentChildBudgetStopPolicy` or reading
`AgentStepFinishedEvent.response` as always present
([migration](docs/guide/upgrading.md#step-spend-and-child-budget-policy)),
and CLI/connection callers affected by broken boolean boundaries, pre-call view
column checks, native view handling, `createCliInvoker` global option errors or
top-level foreign schema unions
([migration](docs/guide/upgrading.md#cli-broken-boolean-boundary)),
every host that mounts discovered MCP or OpenAPI tools whose schemas carry
non-standard keywords
([migration](docs/guide/upgrading.md#connections-unknown-schema-keywords)),
every server and client on a unix socket outside a directory its own user owns
([migration](docs/guide/upgrading.md#unix-socket-ownership-checks)),
every reader of `tool-status` events
([migration](docs/guide/upgrading.md#durable-tool-status)), every SQLite companion
host caller ([migration](docs/guide/upgrading.md#companions-take-the-host)), every
custom `AgentRuntimeStore` driver
([migration](docs/guide/upgrading.md#store-driver-contract-step-2)), every caller of
`openRouterProvider` passing policy keys in `extraBody`
([migration](docs/guide/upgrading.md#openrouter-extra-body-policy-keys)),
and every project affected by the planned `0.127.0` breaking boundary cleanup
(`access: { gate } | { open }`, `transports` → `expose`, `CliConfig.commandSettings`,
removal of `appError` and `stitchkit/application/schemas`, sandbox-probe relocation,
store driver contract step 1, async `listSchedules`, and discovered MCP `structuredContent`
— [migration](docs/guide/upgrading.md#application-schemas-and-renames)), callers
switching exhaustively on `NativeCommandError.reason`
([migration](docs/guide/upgrading.md#native-command-stdin-budget-reason)) or mapping every
`StitchErrorCode` ([migration](docs/guide/upgrading.md#discovered-mcp-structured-content)) or
`UnixClientTransportErrorCode` ([migration](docs/guide/upgrading.md#unix-socket-ownership-checks)), every
caller of `listChildBlocking`, of `respondToChildBlocking` or `sendMessage` on a slow
child host, or of two `spawnChild` of one id at once
([migration](docs/guide/upgrading.md#child-blocking-unavailable)), every entry point
that calls `routeCliArgv` with a default command, parses a pure boolean with
`parseCliArgs`, branches on the exit code of an unknown command or declares native
commands `createCli` refuses to `createCliInvoker`
([migration](docs/guide/upgrading.md#cli-public-projections)), every CLI that declares a
command named in option syntax or a script that writes a command option before the
command name ([migration](docs/guide/upgrading.md#cli-option-before-command)), every
reader of `TelegramOperatorDrop.reason` that switches exhaustively
([migration](docs/guide/upgrading.md#operator-channel-flood-wait)), every caller that
catches the refusal of an out-of-range timer option — `reconcileTimeoutMs`, a
connection `timeoutMs` / `idleTimeoutMs`, a streaming route `heartbeatMs`, an
observability drain `timeoutMs`, a conformance `watchdogTimeoutMs`, a surface probe
`timeoutMs`, a realtime request `timeoutMs`, `authorizationTimeoutMs`, an HTTP client,
endpoint or request `timeout`, `reconnectOnServerDisconnect`, `uploadInChunks`'
`retryDelayMs`, a `BackoffPolicy`, a cache bridge `freshWindow`, a managed file
boundary `inspectionTimeoutMs`, a unix client `headersTimeoutMs`, a credit window wait
`timeoutMs`, an agent session or runtime `close` budget, a Telegram update intake
`leaseMs` / `sweepEveryMs`, a wait tool `defaultTimeout` or a wait `timeoutSec`, and the
timer options of `stitchkit/application`, `stitchkit/telegram`, `stitchkit/cli`,
`stitchkit/agent-runtime`, `stitchkit/tools`, `stitchkit/live`, `stitchkit/geo`, `stitchkit/release`
and `stitchkit/tracking` listed below — by its class, and every caller passing a fractional,
negative or `NaN` count, size or age to `createChunkSpool` or `createTelegramOperatorChannel`
([migration](docs/guide/upgrading.md#timer-options-one-rule)), every script that branches on
the exit code of a CLI command over a unix socket
([migration](docs/guide/upgrading.md#cli-unix-delivery-exit-codes)), every caller of
`createDeferredAgentToolSurface().mount` that passes `extend` or `flattenUnionInput`
([migration](docs/guide/upgrading.md#deferred-surface-projection)), every runtime whose
`loop.retry.maxAttempts` is not a positive integer
([migration](docs/guide/upgrading.md#retry-max-attempts)), and every caller of
`sanitizeTelegramHtml`, `parseTelegramHtml`, `splitTelegramHtml` or
`truncateTelegramHtml` that passes links with raw whitespace or a bare `tg:` or
`mailto:` ([migration](docs/guide/upgrading.md#telegram-html-link-rules)), every caller
of `splitTelegramHtml` whose markup can hold a custom emoji or a `tg-time` longer than
its limit ([migration](docs/guide/upgrading.md#telegram-html-split-atom)), every
`createSpooledSink` whose spool file is past its `maxFileBytes`, that watches `recover()`,
or whose store can be down for longer than `maxPendingEntries` records
([migration](docs/guide/upgrading.md#spool-file-over-its-bound)), and every caller that
branches on the class of a SQLite store's transaction failure or of a failed
`createSessionCredentials().login()`
([migration](docs/guide/upgrading.md#double-failure-aggregate-error)).

- `stitchkit/agent-runtime` `branchConversation` declares each application key
  once with a mode. An application's record of the past — the run that took an
  input, the IDs a read of its own data returned — names the source conversation,
  and a declared key refused it, so such a conversation could not be branched.
  `sourceIdentity: 'retain'` carries a value naming the source conversation, a run
  or a message byte for byte and never as a reference of the destination; a value
  naming a spill, an application file or another runtime identity still refuses,
  as does any source identity under the default `'refuse'`. A key is one of the
  runtime reference names, declared once, and a refusal names the key's path in
  the payload. `applicationKeys: ['messageId']` →
  `applicationKeys: [{ key: 'messageId' }, { key: 'runId', sourceIdentity: 'retain' }]`.
  → ADR 0300
  **Affects:** `stitchkit/agent-runtime` BranchAgentConversationInputSchema(applicationKeys), BranchAgentConversationInput(applicationKeys); `stitchkit/agent-runtime` behaviour
- `stitchkit/agent-runtime` `createAgentChildTools`, `createAgentScheduleTools`,
  `createAgentStateTools` and `createAgentEventSearchTools` take the run context
  `tools()` receives. The child and schedule tools took the conversation to act
  for from the model's input, so a model that knew another conversation's ID could
  spend its child budget, message or interrupt its children and place or cancel
  its schedules; the state and event search tools took it from a free host
  argument that nothing tied to the run. Every tool now acts for the conversation
  of the run that called it, the model's input carries no conversation address, a
  child of another parent is refused, and a run context no runtime issued is
  refused by the factory. The factories' config types are exported
  (`AgentChildToolsConfig`, `AgentScheduleToolsConfig`, `AgentStateToolsConfig`,
  `AgentEventSearchToolsConfig`).
  `createAgentChildTools(manager)` → `tools: (run) => mountAgent([], { access: { gate: run.toolFenceLifecycle }, runtimeTools: createAgentChildTools({ manager, run }) })`;
  the same `{ …, run }` replaces `service`, `{ conversationId, state }` and
  `{ conversationId, search, store }`. → ADR 0300
  **Affects:** `stitchkit/agent-runtime` createAgentChildTools, createAgentScheduleTools, createAgentStateTools, createAgentEventSearchTools
- `stitchkit/agent-runtime` `createSqliteAgentChildManager` and the schedule
  service require their limits. The model chose how many children to spawn and,
  without `remainingBudget`, what budget each got; a schedule could repeat every
  millisecond, and a conversation could hold any number of them.
  `remainingBudget` and `maxActiveChildren` are required: a child past the
  limit, a budget that names no limit and a spent parent are refused. The
  service takes `maxActivePerConversation` and `minIntervalMs`. Both limits are
  counted in the transaction that records the row, so they hold between
  processes. The tools add no limits of their own. The remainder's shape is
  exported as `AgentChildRemainingBudget`.
  `createSqliteAgentChildManager({ sqlite, spawn })` →
  `createAgentChildManager({ store: sqlite.store, host: sqlite.host, spawn, remainingBudget, maxActiveChildren: 4 })`;
  `createAgentScheduleService({ sqlite, dispatch })` →
  `createAgentScheduleService({ host: sqlite.host, dispatch, maxActivePerConversation: 20, minIntervalMs: 60_000 })`.
  **Affects:** `stitchkit/agent-runtime` createSqliteAgentChildManager, SqliteAgentChildManagerConfig(remainingBudget, maxActiveChildren), createAgentScheduleService
- `stitchkit/agent-runtime` `createSqliteAgentSpillStore` no longer takes
  `toolCallId`: the store is created once and serves many calls, so a fixed id
  attributed every spill to one call. Each spill records the call whose output it
  holds. `createSqliteAgentSpillStore({ sqlite, conversationId, toolCallId })` →
  `createAgentSpillStore({ host: sqlite.host, conversationId })`.
  **Affects:** `stitchkit/agent-runtime` createSqliteAgentSpillStore(toolCallId)
- `stitchkit/agent-runtime`, `stitchkit/agent-runtime/sqlite/bun` and `stitchkit/agent-runtime/sqlite/node` the runtime companions run on a store's companion
  host, on SQLite and on Postgres alike, and their reads return promises.
  They took the SQLite handle and wrote through its raw connection, so they ran
  on SQLite only, and a second store could not have them. The SQLite and
  Postgres stores now give `host`, one transaction of the store with the purge
  check and the event append inside it, and every companion is written once
  against it. `createSqliteAgentChildManager`, `createSqliteAgentSpillStore`,
  `createSqliteAgentProjectionStore` and `createSqliteAgentEventSearch` are
  `createAgentChildManager`, `createAgentSpillStore`,
  `createAgentProjectionStore` and `createAgentEventSearch`, and take
  `{ host }` (the child manager and the projection store `{ store, host }`);
  `SqliteAgentChildManagerConfig` is `AgentChildManagerConfig`. The SQLite
  store's `database` and `transaction` are gone: a companion's row goes through
  `host.transaction(conversationId, work)`, a read through `host.read(work)`.
  `manager.listChildren`, `projections.load` / `list`, a spill store's
  `authorization` / `search` and `service.start()` return promises; await them.
  The event search runs on both: FTS5 on SQLite, a `tsvector` index on
  Postgres (see Added). `AgentCompanionHost`, `AgentCompanionScope`, `AgentSqlSession`,
  `AgentSqlTables` and `AgentSqlValue` are exported for a companion of the
  application's own (the surface of `stitchkit/agent-runtime` grows by five). `createSqliteAgentProjectionStore({ sqlite })` →
  `createAgentProjectionStore({ store: sqlite.store, host: sqlite.host })`;
  `createSqliteAgentEventSearch({ database: sqlite.database })` →
  `createAgentEventSearch({ host: sqlite.host })`;
  `manager.listChildren(parent)` → `await manager.listChildren(parent)`. → ADR 0314
  **Affects:** `stitchkit/agent-runtime` createSqliteAgentChildManager, createSqliteAgentSpillStore, createSqliteAgentProjectionStore, createSqliteAgentEventSearch, SqliteAgentChildManagerConfig, AgentChildManager(listChildren), createAgentChildManager(listChildren), AgentScheduleService(start), createAgentScheduleService(start); `stitchkit/agent-runtime/sqlite/bun` SqliteAgentRuntimeStore(database, transaction), createBunSqliteAgentRuntimeStore(database, transaction), createSqliteAgentRuntimeStore(database, transaction), SqliteStoreTransaction; `stitchkit/agent-runtime/sqlite/node` SqliteAgentRuntimeStore(database, transaction), createNodeSqliteAgentRuntimeStore(database, transaction), createSqliteAgentRuntimeStore(database, transaction), SqliteStoreTransaction
- `stitchkit/agent-runtime` `AgentChildManager.listChildBlocking` returns
  `{ pending, unavailable }` instead of the bare pending list. Each live child is
  asked for its blocking events within the stop bound; a child that did not answer
  in time was read as one with nothing pending, and one whose host threw or
  rejected failed the whole list for every sibling. Such a child is now named in
  `unavailable` (`reason: 'timeout'`, or `'failed'` with the `cause` — a throw, a
  rejection or a malformed report), and the other children are still presented.
  `const pending = await children.listChildBlocking(parentId)` →
  `const { pending, unavailable } = await children.listChildBlocking(parentId)`.
  [migration](docs/guide/upgrading.md#child-blocking-unavailable)
  **Affects:** `stitchkit/agent-runtime` AgentChildManager(listChildBlocking), createAgentChildManager(listChildBlocking), createSqliteAgentChildManager(listChildBlocking)
- `stitchkit/agent-runtime` `createAgentChildManager` gives a child's host 10 s — the
  bound a stop already had — to answer a blocking response or a message:
  `respondToChildBlocking` and `sendMessage` reject when it does not, where they waited
  without end. An unanswered response leaves its request pending to answer again; an
  unanswered message records no `message-sent` event. The bound is fixed, and it ends
  the wait, not the host's work: while an answer or a message that outlived it is still
  with the host, a second answer to that request is refused (`TypeError`) instead of
  being delivered twice, and another message to that child is refused while any
  message that outlived the bound is still with its host — counted one by one, so the
  first of two to land does not lift the guard for the second; one the host takes late
  retires the request, or is journaled as `message-sent`, when it lands. A second
  `spawnChild` of a child id still being spawned is refused with a `TypeError` before
  its host is asked to start it, where both reached the host.
  `await children.sendMessage(parentId, childId, text)` →
  `await children.sendMessage(parentId, childId, text).catch(reportUnreachableChild)`.
  [migration](docs/guide/upgrading.md#child-blocking-unavailable)
  **Affects:** `stitchkit/agent-runtime` AgentChildManager(respondToChildBlocking, sendMessage, spawnChild), createAgentChildManager(behaviour)
- `stitchkit/agent-runtime` a record id containing NUL (`\0`) is refused by the
  schema. Postgres cannot store it in `text`, so an id the SQLite and memory
  stores accepted failed only on the way into Postgres, in the middle of moving
  an archive. Every store now refuses it alike. `{ conversationId: 'a\0b' }`
  → a different id.
  **Affects:** `stitchkit/agent-runtime` AgentRecordIdSchema, AgentStoreEventEnvelopeSchema, AppendAgentStoreEventSchema
- `stitchkit/agent-runtime` `agentUsageProjection` (bumped to `version: 2`) folds
  canonical `AgentUsage` records from terminal `runtime/transition` events,
  abandoned `recover` events with checkpointed spend and standalone
  `provider/response` receipts instead of non-existent top-level numeric fields
  that always summed to zero. Its projected state changes from
  `{ inputTokens, outputTokens, cost, sources }` to `{ records, usage }`
  (`AgentUsage` with per-field `provenance`), so unreported tokens and prices stay
  `unavailable` instead of collapsing into zero; persisted `version: 1` rows
  re-fold from sequence 1 on the next `advance()`. A run that did not complete,
  measured nothing and holds no part of a provider answer (a refused connection,
  an oversized context, a cancel before the request) is not a record: it leaves
  the cost of the paid runs around it known.
  `projected.value.inputTokens` / `projected.value.cost` →
  `projected.value.usage.inputTokens.value` / `projected.value.usage.cost?.value`
  (checking `provenance`).
  **Affects:** `stitchkit/agent-runtime` agentUsageProjection
- `stitchkit` `SessionCredentialsConfig.storage` requires
  `read(): Promise<{ session; credentials } | null>` so `restore()` can
  distinguish an unreadable keychain from an absent session without clearing
  storage or scope.
  `storage: { write, clear }` → `storage: { read, write, clear }`. → ADR 0306
  **Affects:** `stitchkit` createSessionCredentials(storage.read), SessionCredentialsConfig(storage.read)
- `stitchkit` `createSessionCredentials().refresh()` resolves with the newly
  rotated credentials when post-rotation `storage.write()` fails or times out,
  emits `'storage-failed'` through `onEvent`, retries persistence every
  `storageRetryMs` and refuses to rotate again until flushed; `login()` still
  rejects on storage errors.
  `await expect(auth.refresh(op)).rejects.toThrow('storageTimeoutMs')` →
  `const next = await auth.refresh(op)` and observe `onEvent` (`'storage-failed'`).
  → ADR 0306
  **Affects:** `stitchkit` createSessionCredentials(behaviour), SessionCredentials(refresh)
- `stitchkit/observability` `RequestContext.startedAt` changes from `bigint`
  (`process.hrtime.bigint()` nanoseconds) to `number` (`performance.now()`
  milliseconds) so the handler pipeline uses one monotonic clock across Node,
  Bun, browsers and React Native / Hermes without `process.hrtime`.
  `Number(process.hrtime.bigint() - ctx.startedAt) / 1e6` →
  `performance.now() - ctx.startedAt`. → ADR 0307
  **Affects:** `stitchkit/observability` RequestContext(startedAt), getRequestContext(startedAt); `stitchkit/server` behaviour; `stitchkit/node` behaviour
- `stitchkit` Minimum supported runtimes rise from `node >=22` / `bun >=1.2.0`
  to `node >=22.3.0` / `bun >=1.4.0` because `RequestContext` loads
  `AsyncLocalStorage` lazily through `process.getBuiltinModule('async_hooks')`
  instead of statically importing `node:async_hooks`. → ADR 0307
  **Affects:** `stitchkit` behaviour; `stitchkit/observability` behaviour; `stitchkit/server` behaviour; `stitchkit/node` behaviour
- `stitchkit/agent-runtime` `agentChildBudgetStopPolicy` no longer takes a `cost`
  callback and `AgentStepFinishedEventSchema.response` is now optional. The child
  budget stop policy reads provider-normalized usage (including USD cost from
  adapters such as `openRouterProvider`) through `selectedModel` on
  `AgentRuntimeRunContext`, using the same normalization path as `onStepSpend`,
  while compaction spend emits `step-finished` events without a provider response
  envelope. Every `step-finished` event carries `phase` and `attempt`; a
  `step` or `abandoned-attempt` always names its `modelId`, `provider` and
  `response`, a `compaction` names none of them and carries the number of the
  step it prepared, so model steps are counted by `phase === 'step'`.
  `AgentStepSpendSchema` is the same split as a union on `phase`.
  `agentChildBudgetStopPolicy({ manager, childConversationId, cost })` →
  `agentChildBudgetStopPolicy({ manager, childConversationId })`.
  **Affects:** `stitchkit/agent-runtime` agentChildBudgetStopPolicy(cost), AgentStepFinishedEventSchema(response), AgentStepFinishedEvent(response)
- `stitchkit/cli` a bare boolean framework flag separated from a trailing `true`
  or `false` token by a stripped command name or application option (e.g.
  `--dry-run inspect false`, `inspect --dry-run --profile demo false`, or before the
  command `--quiet --profile demo true inspect`, which exited `1` with
  `Unknown command "true"`) now
  fails with `CliArgumentError` (exit code 2, zero handler calls) and a hint to
  write `--flag=false` or `-- false`, replacing silent boundary rewriting. A bare
  `--help` or `--schema` parted that way asks for nothing, so the line is refused
  instead of answered: `myapp --schema --profile demo false` exits `2` (it exited
  `1` with `Unknown command "false"`).
  Adjacent `--flag false` remains a boolean value. The projections refuse the
  argv they can no longer write: `routeCliArgv` returns the refusal in `error`
  with an empty `commandArgv`, and `extractCliGlobalOptions` still returns
  `globals` but throws `CliArgumentError` when `argv` is read after a lifted
  global stood between a bare framework boolean and `true` or `false`
  (non-framework option boundaries return in `separatedBefore`). A line that
  starts with `--` names no command: `routeCliArgv` reports `A command is
  required before "--"` instead of `command: "--"`. → ADR 0310
  **Affects:** `stitchkit/cli` parseCliArgs, extractCliGlobalOptions, routeCliArgv, scanCliInvocation; `stitchkit/cli` behaviour
- `stitchkit/cli` view column flags (`--table`, `--sort`, `--sum`, `--count-by`,
  `--top --by`) are now validated against the output schema before calling the
  handler whenever the schema defines an unambiguous object collection, so an
  unknown column fails with exit code 2 and zero handler calls — including when
  the handler would return an empty collection (previously exit code 0). Open or
  ambiguous output schemas retain post-call validation. → ADR 0310
  **Affects:** `stitchkit/cli` behaviour
- `stitchkit/cli` native commands now honour view flags (`--table`, `--sort`,
  `--sum`, `--count-by`, `--top`) when they declare an `output` schema and fail
  with exit code 2 (zero handler calls) when view flags are passed to a native
  command without `output`, instead of silently ignoring those flags. → ADR 0310
  **Affects:** `stitchkit/cli` defineCliCommand; `stitchkit/cli` behaviour
- `stitchkit/cli` `createCliInvoker` now parses global option values through the
  same schema-aware coercer as `createCli` (accepting JSON strings for
  structured globals) and throws `CliArgumentError` on invalid globals instead of
  raw `ZodError`. → ADR 0310
  **Affects:** `stitchkit/cli` createCliInvoker
- `stitchkit/cli` the public projections read a line with the grammar `createCli` reads it with, so an
  entry point that lifts, routes and parses argv itself (`extractCliGlobalOptions` → `routeCliArgv` →
  `parseCliArgs` → `createCliInvoker`) reaches the same refusal, arguments, exit code and handler calls.
  `routeCliArgv(argv, defaultCommand)` → `routeCliArgv(argv, { defaultCommand, separatedBefore })`: it
  takes the `separatedBefore` that `extractCliGlobalOptions` returned and returns `separatedBefore`
  indexed by `commandArgv`, so `inspect --verbose --profile demo false` parses as
  `{ verbose: true, text: 'false' }` on both paths (it was `{ verbose: false }` through the chain), and a
  separated value option no longer takes the token after the boundary. `extractCliGlobalOptions` keeps a
  `--` that stands before the command in `argv` (it was dropped, so the route ran the command `createCli`
  refuses), and a line answered by help, `--version` or `--schema` reports no application global's error
  (`--profile --help` shows help instead of throwing). `routeCliArgv` returns `error` for a line that
  fails before a command is named (`--json=maybe`). It also returns `error` for every other line
  `createCli` refuses before a command runs, a repeated or malformed framework option on either side of
  the command included (`nosuch --json --json` is that refusal, exit `2`, not an unknown command), unless
  help, `--version` or `--schema` answers the line (`--verbose --schema` lists the commands, as
  `createCli` does). A line help or `--schema` answers is routed even when removing the
  command parts a bare framework boolean from `true` or `false` (`--json inspect true --help`):
  the word is kept apart in `separatedBefore`, so `parseCliArgs` reads `--json` as written and
  answers help, as 0.126 and `createCli` do. `parseCliArgs` refuses a pure boolean written inline
  with a word that is not a boolean (`--verbose=maybe`) with `CliArgumentError`, as `createCli` does,
  instead of leaving the string for Zod; a line that asks for help or `--schema` is still answered, before
  any argument it cannot read (`parseCliArgs(['--verbose=maybe', '--help'], schema).options.help` is
  `true`, with empty `toolArgs`, as it was `true` in 0.126; `-x --help` and `--count abc --help` answer
  help too, where 0.126 threw), and a bare framework boolean that `separatedBefore` parts from
  `true`/`false` is refused instead of read as either. `ParsedCliArgs.options` carries `schema`
  (`--schema`). `createCli` exits `4` (`UNKNOWN_OPERATION`, overridable through `exitCodes`) for an
  unknown command, the code `createCliInvoker` already returned; it exited `1`.
  `routeCliArgv(argv, 'help')` → `routeCliArgv(argv, { defaultCommand: 'help' })`. → ADR 0310
  [migration](docs/guide/upgrading.md#cli-public-projections)
  **Affects:** `stitchkit/cli` routeCliArgv(defaultCommand), CliArgvRoute(separatedBefore), CliRouteOptions, parseCliArgs, CliRunOptions(schema), ParsedCliArgs(options), extractCliGlobalOptions, createCli; `stitchkit/cli` behaviour
- `stitchkit/cli` `createCliInvoker` checks its native commands as `createCli` does, when it is
  created: a command name declared twice or shared with a managed command, `commandSettings` aliases or
  positionals that name a field the command does not have, and an alias of its passthrough field throw
  instead of being accepted, the later declaration silently replacing the earlier one.
  `invoker.commands` no longer lists a managed command that cannot run (one with an `unavailableReason`).
  `createCliInvoker({ commands: [inspect, inspect] })` → one `inspect`. → ADR 0310
  [migration](docs/guide/upgrading.md#cli-public-projections)
  **Affects:** `stitchkit/cli` createCliInvoker, CliInvoker(commands)
- `stitchkit/cli` on a CLI without a default command, a command option written where
  the command name belongs (`myapp --verbose inspect`, `myapp --verbose=maybe inspect`)
  is a usage error, exit `2`: "`--verbose is an option of a command, not a command: put
  it after the command name (<command> --verbose)`". It exited `4` with
  `Unknown command "--verbose"`. `createCli` and `routeCliArgv` (as `error`, no
  `command`) answer it alike; help and `--version` still answer such a line, and
  framework options before the command (`myapp --json inspect`) are unchanged. A
  command name in option syntax (`--custom`, `-x`) is now reserved and refused when
  declared: no projection can tell it from an option.
  `myapp --verbose inspect` → `myapp inspect --verbose`. → ADR 0310
  [migration](docs/guide/upgrading.md#cli-option-before-command)
  **Affects:** `stitchkit/cli` createCli, createCliInvoker, routeCliArgv; `stitchkit/cli` behaviour
- `stitchkit/server` and `stitchkit/node` `createServer({ unix })` and
  `createUnixClientTransport` now reject socket paths exceeding **103 UTF-8
  bytes** (cross-OS `sun_path` limit) and verify parent directory ownership and
  permissions (real directory, not symlink, owner uid, `(mode & 0o022) === 0`);
  `createUnixClientTransport` also verifies the target socket's owner before
  connecting and throws non-retryable `UNIX_TARGET_REFUSED` (`delivery:
  'not-dispatched'`) on refusal. A socket in a shared directory such as `/tmp`,
  a socket owned by another user and a system daemon's socket under a
  root-owned directory are refused for every caller that is not that owner;
  there is no option that turns the check off.
  Before: `createServer({ unix: '/tmp/app.sock' })`. After:
  `createServer({ unix: join(runtimeDir, 'app.sock') })`, where `runtimeDir` is a
  directory the same user owns with mode `0700`. → ADR 0318
  An exhaustive switch on `UnixClientTransportErrorCode` adds `'UNIX_TARGET_REFUSED'`.
  **Affects:** `stitchkit/server` createServer, createUnixClientTransport, UnixClientTransportErrorCode; `stitchkit/node` createUnixClientTransport, UnixClientTransportErrorCode
- `stitchkit/tools/connections` a discovered MCP or OpenAPI tool whose input or
  output schema carries a keyword outside JSON Schema draft-07, draft 2020-12
  and the OpenAPI 3.0 Schema Object is no longer mounted: it is reported through
  `onSkippedTool` with the keyword's name. Vendor annotations such as `enumNames`,
  `markdownDescription` and `propertyOrdering` are such keywords, and so are the
  refused `$anchor`, `$dynamicRef` and `$dynamicAnchor`; `x-*` extensions pass.
  A tool that mounted and accepted any value under those keywords is now absent
  until its schema is written in standard keywords. → ADR 0310
  **Affects:** `stitchkit/tools/connections` behaviour
- `stitchkit/tools/connections` top-level `oneOf`/`anyOf` object schemas in
  discovered MCP and OpenAPI tools now merge their object branches (with any root
  `properties`/`required`, preserving `$schema`) instead of collapsing into an
  unvalidated `z.looseObject({})`, while non-object branches fail closed into
  `onSkippedTool`. A root object schema that carries `allOf`, `minProperties`,
  `maxProperties`, `propertyNames`, `patternProperties`, or `oneOf`/`anyOf` beside
  other keywords keeps its properties, its required fields and those constraints the
  same way, and a root that cannot be read as one object is refused instead of
  accepted. The constraints are checked locally, on every mount, before the call
  reaches the server: an argument that breaks one is refused here, where it was sent.
  [migration](docs/guide/upgrading.md#connections-top-level-union) → ADR 0310
  **Affects:** `stitchkit/tools/connections` behaviour
- `stitchkit/application` and `stitchkit/application/schemas` removed the redundant
  `stitchkit/application/schemas` entrypoint (all canonical schemas are already
  browser-clean on `stitchkit/application`), renamed `notificationOutboxStateSchema`
  to `createNotificationOutboxStateSchema`, and tightened
  `public-surface-budget.test.ts` to refuse limits or overlaps naming nonexistent
  entrypoints. → ADR 0311
  **Affects:** `stitchkit/application` createNotificationOutboxStateSchema, notificationOutboxStateSchema; `stitchkit/application/schemas` *
- `stitchkit/telegram` renamed `postgresTelegramUpdateStoreSchema` to
  `postgresTelegramUpdateStoreDdl`. → ADR 0311
  **Affects:** `stitchkit/telegram` postgresTelegramUpdateStoreSchema, postgresTelegramUpdateStoreDdl
- `stitchkit/telegram/html` decides which `href` stays a link by fixed rules,
  the same in every runtime, instead of the runtime's `URL`: 0.126 called
  `URL.canParse`, which React Native does not have, and React Native's `URL`
  accepts what a WHATWG parser refuses, so one input gave two outputs. An `href`
  is kept when it is trimmed of whitespace and holds no whitespace or control
  character anywhere, its scheme is `http:`, `https:`, `tg:` or `mailto:`, an
  `http:`/`https:` link names a host (a bracketed IPv6 address or a name without
  the characters a host forbids; optional user info; a port up to 65535), and a
  `tg:`/`mailto:` link has something after its scheme. Newly refused, so the
  words stay and the tag goes: an `href` with a raw space or tab inside
  (`https://x.test/a b`, previously percent-encoded or stripped by `URL`), and a
  bare `tg:` or `mailto:`. Newly kept: a dotted host that `URL` refused as an
  invalid IPv4 address (`https://1.2.3.999`), an `xn--` label `URL` could not
  decode, a host with U+FFFD. Encode a space as `%20` before it reaches the
  parser: `<a href="https://x.test/a b">` → `<a href="https://x.test/a%20b">`.
  [migration](docs/guide/upgrading.md#telegram-html-link-rules)
  **Affects:** `stitchkit/telegram/html` parseTelegramHtml(href), sanitizeTelegramHtml(href), splitTelegramHtml(href), truncateTelegramHtml(href)
- `stitchkit/telegram/html` `splitTelegramHtml` refuses a custom emoji or a
  `tg-time` longer than the limit, which cannot be cut, with a `RangeError`. It
  returned that atom as a part over the limit, followed by an empty part, and
  Telegram refuses both. A custom emoji or a time whose text begins with a space or
  a line break is no longer dropped with the break a cut is made at, leaving an
  empty part: the cut goes before it, and a part whose visible text is blank but
  holds one is sent (`'abcd<tg-emoji emoji-id="1"> xy</tg-emoji> efgh'` at limit 5
  gave `['abcd', '', 'efgh']`, now `['abcd', '<tg-emoji emoji-id="1"> xy</tg-emoji>', 'efgh']`).
  `truncateTelegramHtml` already cut before an atom and is unchanged. `splitTelegramHtml('ab <tg-emoji emoji-id="1">abcdefghij</tg-emoji> cd', { limit: 5 })`:
  `['ab', '<tg-emoji emoji-id="1">abcdefghij</tg-emoji>', '', 'cd']` → `RangeError`;
  pass a limit the longest atom fits in.
  [migration](docs/guide/upgrading.md#telegram-html-split-atom)
  **Affects:** `stitchkit/telegram/html` splitTelegramHtml(limit)
- `stitchkit/observability` `createSpooledSink` keeps a spool file within
  `maxFileBytes` (default 64 MiB) instead of reading it whole. `recover()` and
  compaction read it line by line, holding at most `maxFileBytes` and
  `maxPendingEntries` of it. A debt that does not fit the bound — a file a long
  outage left under 0.126, or one whose bound was lowered — is moved to
  `<path>.<milliseconds>.overflow`, named by the new `SpoolRecovery.quarantined` and
  reported as `SPOOL_QUARANTINED`; the spool goes on with an empty file, so new
  records are spooled instead of refused behind an old debt. Records of a file too
  large to read within the bound are not offered to the store: the quarantined file
  is owed work, replayed by a spool at its path with a bound it fits. A file over its
  bound is compacted once per process even with nothing delivered. A spool file that
  cannot be read (anything but missing) is no longer answered
  `{ replayed: 0, failed: 0 }`: `recover()` sets `unread: true`, reports
  `SPOOL_UNREADABLE` with the read error as `cause`, and leaves the file as it is. A
  record past `maxPendingEntries` (default 10 000) or `maxFileBytes` is no longer
  spooled — 0.126 spooled every record while the store was down. It is still offered
  to the store; when the store refuses it too it is kept nowhere, and `write` rejects
  with code `SPOOL_UNSPOOLED` and the store's error as `cause`, where a row on disk
  rejects with the store's own error. `onSpoolError` reports `SPOOL_FULL` with the
  bound (`entries` or `bytes`).
  `const { failed } = await sink.recover()` →
  `const { failed, quarantined, unread } = await sink.recover()`.
  [migration](docs/guide/upgrading.md#spool-file-over-its-bound). → ADR 0323
  **Affects:** `stitchkit/observability` createSpooledSink(behaviour), SpooledSink(write), SpoolRecovery(quarantined, unread)
- `stitchkit` `stitchkit/agent-runtime/sqlite/bun` `stitchkit/agent-runtime/sqlite/node`
  two failures of one operation reject with one `AggregateError` — the first failure
  first in `errors` and as its `cause`, then the second — instead of one of them
  alone. A SQLite store transaction or schema initialization whose `ROLLBACK` fails
  for a reason other than "no transaction is active" threw the rollback's error and
  lost the failure that ended the transaction; the connection could be left inside
  the transaction, and the next `BEGIN` failed for a reason nobody saw.
  `createSessionCredentials().login()` whose storage write fails and whose clear of
  the stored session it replaced fails too rejects with the `AggregateError`, where
  it rejected with the write failure. Code that branches on the class of such a
  rejection reads the first failure from `cause`.
  `catch (error) { if (error instanceof X) … }`
  → `catch (error) { const first = error instanceof AggregateError ? error.cause : error; if (first instanceof X) … }`.
  [migration](docs/guide/upgrading.md#double-failure-aggregate-error). → ADR 0326
  **Affects:** `stitchkit` SessionCredentials(login), createSessionCredentials(login); `stitchkit/agent-runtime/sqlite/bun` behaviour; `stitchkit/agent-runtime/sqlite/node` behaviour
- `stitchkit/telegram` the operator channel waits Telegram's `retry_after` only up to
  `maxRetryAfterMs` (new option, default 60 000 ms — the minute over which Telegram
  counts a group's messages). A longer flood wait would hold every queued message
  behind one, so that message is dropped with the new reason `flood-wait` (with its
  classified failure) and the next one is tried at the usual pace. It waited as long
  as Telegram asked. A `switch` over `TelegramOperatorDrop['reason']` gains a case:
  `case 'over-budget':` → `case 'over-budget': case 'flood-wait':`.
  [migration](docs/guide/upgrading.md#operator-channel-flood-wait)
  **Affects:** `stitchkit/telegram` TelegramOperatorDrop(reason), TelegramOperatorChannelConfig(maxRetryAfterMs), createTelegramOperatorChannel; `stitchkit/telegram` behaviour
- `stitchkit/agent-runtime` relocated the seven process-sandbox probe exports
  (`AgentSandboxGradeSchema`, `AgentSandboxGrade`, `AgentSandboxRestrictionSchema`,
  `AgentSandboxRestriction`, `probeAgentProcessSandbox`,
  `missingSandboxRestrictions`, `recordAgentSandboxProbe`) to
  `stitchkit/agent-runtime/sandbox`. → ADR 0311
  **Affects:** `stitchkit/agent-runtime` probeAgentProcessSandbox, recordAgentSandboxProbe, missingSandboxRestrictions, AgentSandboxGradeSchema, AgentSandboxGrade, AgentSandboxRestrictionSchema, AgentSandboxRestriction
- `stitchkit`, `stitchkit/contract`, `stitchkit/server` and `stitchkit/node` removed
  `appError`; `new AppError(code, options?)` now derives its default HTTP status from
  `STITCH_ERROR_STATUS[code]` (falling back to `500` when unknown, with explicit
  `status` winning). → ADR 0311
  **Affects:** `stitchkit` AppError, appError; `stitchkit/contract` AppError, appError; `stitchkit/server` AppError, appError; `stitchkit/node` AppError, appError
- `stitchkit/agent-runtime` and `stitchkit/agent-runtime/testing` store driver
  contract step 1 makes `history.hasMessage` and `events.find` required (removing
  fallback scans) and `AgentScheduleService.listSchedules` async
  (`Promise<readonly AgentSchedule[]>`); `AgentStoreConformanceConfig` now requires
  explicit `capabilities: { branch, planBranch }` and
  `commitConflict: { arm() } | { impossible: 'single-writer' }`. → ADR 0311
  **Affects:** `stitchkit/agent-runtime` AgentScheduleService(listSchedules), createAgentScheduleService(listSchedules), AgentRuntimeStoreDriver; `stitchkit/agent-runtime/testing` runAgentStoreConformance, AgentStoreConformanceConfig
- `stitchkit/agent-runtime` and `stitchkit/agent-runtime/testing` store driver
  contract step 2: a store built by `createAgentRuntimeStore` reports
  `store.capabilities` (`{ archive, historyRestore, purge }`, frozen) for its
  driver's optional members, and an operation that needs a missing one is refused
  with `AgentStoreUnsupportedCapabilityError` (a `TypeError` with `.capability`
  `'archive' | 'historyRestore'`) before it writes. Before, `importConversation`
  without `driver.archive` dropped an archive's spills and companion projections,
  and without `driver.history.restore` it turned compacted baseline rows back into
  active history; `planConversationBranch` answered `ready` for a branch that would
  then fail. A half-implemented `driver.archive` is refused when the store is
  built. The memory store keeps companion projections through import and export.
  `stitchkit/agent-runtime/testing` `capabilities` now also declares `archive` and
  `historyRestore`, compared with `store.capabilities` and proven by behaviour:
  `// before: capabilities: { branch: true, planBranch: true }` →
  `// after: capabilities: { branch: true, planBranch: true, archive: true, historyRestore: true }`.
  → ADR 0311
  **Affects:** `stitchkit/agent-runtime` AgentRuntimeStore(importConversation), AgentRuntimeStore(branchConversation), AgentRuntimeStore(planConversationBranch), createAgentRuntimeStore; `stitchkit/agent-runtime` behaviour; `stitchkit/agent-runtime/testing` runAgentStoreConformance, AgentStoreConformanceConfig
- `stitchkit/agent-runtime` and `stitchkit/agent-runtime/browser` `tool-status` events
  are durable: each is published right after the checkpoint that holds its call (or
  its result) and carries `eventId` and `snapshotVersion` instead of `runtimeEpoch`
  and `sequence`, so a reader that reconnects finds the call (or its result) in the
  snapshot and the cursor drops a repeat. `// before: { type: 'tool-status', runtimeEpoch, sequence, … }` →
  `// after: { type: 'tool-status', eventId, snapshotVersion, … }`.
  **Affects:** `stitchkit/agent-runtime` AgentToolStatusEventSchema, AgentRuntimeEvent; `stitchkit/agent-runtime/browser` AgentToolStatusEventSchema, AgentRuntimeEvent
- `stitchkit/tools`, `stitchkit/tools/connections` and `stitchkit/agent-runtime/coding-tools`
  renamed `transports` to `expose` on runtime tool definitions, managed native tool
  factories, async-operation capability maps, `ToolNameEntry.expose`, coding tool
  definitions, and MCP/OpenAPI client connection configs; passing the removed
  `transports` key now throws a `TypeError` at definition/mount time. → ADR 0311
  **Affects:** `stitchkit/tools` defineRuntimeTool, createRuntimeToolFactory, defineAsyncOperation, defineDownloadTool, defineUploadTool, defineWaitTool, defineViewFileTool, listToolNames, listContractToolNames, ToolNameEntry, RuntimeToolDefinition, RuntimeToolDefinitionWithOutput, RuntimeToolDefinitionWithoutOutput, RuntimeToolFactory, RuntimeAsyncOperationConfig; `stitchkit/cli` RuntimeToolDefinition, RuntimeToolDefinitionWithOutput, RuntimeToolDefinitionWithoutOutput; `stitchkit/tools/mcp` RuntimeToolDefinition, RuntimeToolDefinitionWithOutput, RuntimeToolDefinitionWithoutOutput; `stitchkit/tools/connections` defineMcpClientConnection, defineOpenApiConnection, McpClientConnectionConfig, OpenApiConnectionConfig; `stitchkit/agent-runtime/coding-tools` createAgentCodingTools, AgentCodingToolDefinition
- `stitchkit/cli` consolidated top-level `optionAliases`, `positionals`,
  `results`, `passthrough`, and `wait` (and duplicate `lifecycle`) into one typed
  `CliConfig.commandSettings` map (`CliCommandName`, `CliCommandSettings`),
  validated uniformly with runtime `TypeError` on removed top-level keys; CLI
  success output now shares the safe JSON projection used by MCP (`bigint` and
  cycles never crash `JSON.stringify`). `parseCliArgs` takes the same word: its
  `optionAliases` map is `aliases`. → ADR 0311
  **Affects:** `stitchkit/cli` createCli, createCliInvoker, CliConfig, CliInvokerConfig, CliPresentationPolicyConfig(optionAliases, positionals, results), parseCliArgs(optionAliases)
- `stitchkit/tools/connections`, `stitchkit`, `stitchkit/contract` and `stitchkit/server`
  discovered MCP tools advertising an object `outputSchema` now validate and return `result.structuredContent` across MCP,
  Agent and CLI mounts (charging `outputSchema` bytes to `maxSchemaBytes`) and
  fail loudly with `MCP_STRUCTURED_CONTENT_MISSING` (`502`) when an upstream
  server omits `structuredContent` on a non-error response. For such a tool the
  structured value is the whole answer on every transport: the `content` parts
  the server sent beside it (text, images) are no longer passed through. The
  value is checked with the local verdict its input gets, on every mount (a
  re-exposed MCP tool and an agent tool included), so a format the remote server
  judges (`uri-reference` with a relative path) does not fail the call. The code joins
  `StitchErrorCode` and `STITCH_ERROR_STATUS`, so a map written as
  `satisfies Record<StitchErrorCode, …>` adds `MCP_STRUCTURED_CONTENT_MISSING`. → ADR 0311
  **Affects:** `stitchkit/tools/connections` behaviour; `stitchkit` StitchErrorCode, STITCH_ERROR_STATUS; `stitchkit/contract` StitchErrorCode, STITCH_ERROR_STATUS; `stitchkit/server` StitchErrorCode, STITCH_ERROR_STATUS
- `stitchkit/tools`, `stitchkit/tools/mcp`, `stitchkit/tools/agent`,
  `stitchkit/tools/invoker`, `stitchkit/tools/toolkit`, `stitchkit/cli` and
  `stitchkit/agent-runtime` replaced optional `lifecycle` with mandatory mount-time
  `access: { gate: ToolGate } | { open: ToolOpenReason; afterHandle? }`
  (`ToolAccess`, `ToolGate`, `ToolOpenReason`) on `mountAgent`, `mountMcp`,
  `buildMcpServer`, `createMcpHandler`, `createStdioMcpServer`, `createToolInvoker`
  (moved from per-call `ToolInvocationOptions`),
  `createDeferredAgentToolSurface().mount`,
  `createToolkit().{mountMcp,mountAgent,createCli}`, and managed
  `createCli` / `createCliInvoker` (native-only CLIs without
  `services`/`runtimeTools` omit `access`), with runtime `TypeError` before the
  first call and stricter `composeToolLifecycle(gate, ...rest): ToolGate` rejecting
  `undefined`. → ADR 0311
  **Affects:** `stitchkit/tools` composeToolLifecycle, createToolInvoker, ToolInvokerConfig, ToolInvocationOptions; `stitchkit/tools/mcp` mountMcp, buildMcpServer, createMcpHandler, createStdioMcpServer; `stitchkit/tools/agent` mountAgent; `stitchkit/tools/invoker` createToolInvoker; `stitchkit/tools/toolkit` createToolkit; `stitchkit/cli` createCli, createCliInvoker, CliConfig, CliInvokerConfig; `stitchkit/agent-runtime` createDeferredAgentToolSurface
- `stitchkit/agent-runtime` `createDeferredAgentToolSurface` takes the input
  projection (`extend`, `flattenUnionInput`, `inputRecursionDepth`); `mount` refuses
  it with a `TypeError`. The manifest the selector ranked and
  `activation.maxSchemaBytes` measured was built without the projection `mount`
  applied, so the ceiling did not bound the schemas the model received (`extend`
  fields and flattened unions were never counted). The manifest, the ceilings and
  the mount now use the surface's one projection.
  `deferred.mount(runContext, { access, extend, flattenUnionInput: true })`
  → `createDeferredAgentToolSurface({ …, extend, flattenUnionInput: true })` and
  `deferred.mount(runContext, { access })`.
  [migration](docs/guide/upgrading.md#deferred-surface-projection)
  **Affects:** `stitchkit/agent-runtime` createDeferredAgentToolSurface(extend, flattenUnionInput, inputRecursionDepth), DeferredAgentToolMountConfig(extend, flattenUnionInput), DeferredAgentToolCommonConfig
- `stitchkit/agent-runtime` `createAgentRuntime` refuses a `loop.retry.maxAttempts`
  that is not a positive safe integer, and so does `recordAgentRetryDecision`
  (`TypeError`). `Infinity` retried a retryable provider failure, each attempt paid,
  without end; `NaN`, `0`, a negative number or a fraction silently meant "never
  retry". `loop: { retry: { maxAttempts: 0, delayMs } }`
  → `loop: { retry: { maxAttempts: 1, delayMs } }`.
  [migration](docs/guide/upgrading.md#retry-max-attempts)
  **Affects:** `stitchkit/agent-runtime` createAgentRuntime(loop), recordAgentRetryDecision, AgentRetryPolicy(maxAttempts)
- `stitchkit/agent-runtime/openrouter` `openRouterProvider(settings, access?)` now
  refuses `settings.extraBody` keys owned by the request policy (`provider`,
  `reasoning`, `session_id`, `usage`) with a `TypeError` so provider-level
  `extraBody` cannot silently overwrite per-request routing, reasoning or usage
  policies.
  `openRouterProvider({ apiKey, extraBody: { provider: { order: ['anthropic'] } } })`
  → `openRouterProvider({ apiKey }, { defaultPolicy: { provider: { order: ['anthropic'] } } })`.
  **Affects:** `stitchkit/agent-runtime/openrouter` openRouterProvider(extraBody)
- `stitchkit/process` `NativeCommandError.reason` (when `code === 'COMMAND_LIMIT'`)
  adds `'stdin-budget'` for streamed `stdin` (`ReadableStream<Uint8Array>`) in
  `runNativeCommand` and `streamNativeCommand` exceeding `maxStdinBytes`
  (previously thrown as an untyped `Error`). Exhaustive switches on
  `NativeCommandError.reason` must add a `'stdin-budget'` branch.
  `case 'deadline': case 'output-budget':` → `case 'deadline': case 'output-budget': case 'stdin-budget':`.
  **Affects:** `stitchkit/process` NativeCommandError(reason)
- `stitchkit/tools` and `stitchkit/tools/connections` a timer option is refused by the
  one timer rule every other component uses: an integer from 1 to 2147483647
  milliseconds. `effect(…, { reconcileTimeoutMs })` refused an out-of-range value
  with a `TypeError` and accepted a fraction such as `1.5`; it now refuses both with a
  `RangeError`. A connection's `timeoutMs` and `idleTimeoutMs` that are not numbers
  (a string read from JSON) are a `TypeError` instead of a `RangeError`; numbers out
  of range stay a `RangeError`. Every refusal names the option and the value it
  received. `catch (error) { if (error instanceof TypeError) … } // reconcileTimeoutMs: 0`
  → `catch (error) { if (error instanceof RangeError) … } // reconcileTimeoutMs: 0, 1.5`.
  [migration](docs/guide/upgrading.md#timer-options-one-rule). → ADR 0320
  **Affects:** `stitchkit/tools` EffectRunOptions(reconcileTimeoutMs); `stitchkit/tools/connections` defineMcpClientConnection(timeoutMs, idleTimeoutMs), defineOpenApiConnection(timeoutMs, idleTimeoutMs)
- `stitchkit` `stitchkit/http` `stitchkit/realtime` `stitchkit/contract` `stitchkit/react`
  `stitchkit/files` `stitchkit/server` `stitchkit/node` `stitchkit/tools`
  `stitchkit/observability` `stitchkit/testing` `stitchkit/application`
  `stitchkit/application/diagnostic-journal` `stitchkit/telegram`
  `stitchkit/telegram/screens` `stitchkit/cli` `stitchkit/agent-runtime`
  `stitchkit/agent-runtime/browser` `stitchkit/agent-runtime/realtime`
  `stitchkit/agent-runtime/testing` `stitchkit/agent-runtime/openrouter` `stitchkit/live`
  `stitchkit/google` `stitchkit/geo` `stitchkit/release` `stitchkit/tracking`
  `stitchkit/tracking/performance` every other timer option follows the same timer
  rule: an integer from 1 (0 for a drain bound, a run timeout or a retry delay) to
  2147483647 milliseconds, refused before anything starts. A value past 2147483647
  used to pass and fire at once; it is now a `RangeError`. A value these options
  refused with a `TypeError` — 0, a negative or a fractional number — is now a
  `RangeError`: a streaming route's `heartbeatMs` (`sseRoute`, `ndjsonRoute`,
  `streamingRoute`), the drain `timeoutMs` of `createObservability().flush()`/`close()`,
  `runManagedResourceConformance`'s `watchdogTimeoutMs`, `runSurfaceProbes`'
  `timeoutMs` (checked before any driver runs), `createBoundedAdmission`'s
  `drain({ timeoutMs })` and `run(…, { timeoutMs })`, the diagnostic journal's
  `flush`/`close` `timeoutMs`, `createTelegramBotTransport`'s `connectAttemptMs`,
  `connectBudgetMs` and `responseTimeoutMs`, `createAgentRuntime`'s
  `loop.idleTimeoutMs`, a retry policy's `delayMs` result, `createAgentController`'s
  `timeoutMs`, `createAgentRaceBarrier`'s timeout, the `timeoutMs` of
  `openRouterModelCatalog` (now checked when the catalog is created, not on its first
  `load()`) and of `createOpenRouterSpendReconciler`, and `bindAgentHarnessRealtime`'s
  `authorizationTimeoutMs` (now checked before it creates the control server or binds
  the realtime contract), `createManagedFileBoundary`'s `inspectionTimeoutMs` (now
  checked before it binds its root) and `createUnixClientTransport`'s
  `headersTimeoutMs`. The `gracePeriodMs` / `forceTimeoutMs` of `AgentRuntime.close()`
  and `createAgentSessionCoordinator().close()` refused a negative, fractional or `NaN`
  value with a `TypeError` and now with a `RangeError` (0 allowed), still before
  admission closes. `heartbeatMs`, a drain `timeoutMs` and a realtime request
  `timeoutMs` accepted a fraction and now refuse it. A value that is not a number is a
  `TypeError` where it was a `RangeError`: a realtime request `timeoutMs`,
  `ScreenOutcome.notice`'s `expiresInMs`, the `maxWaitMs` call option of
  `telegramOutboundBudget`, `applyCliUpdate`'s `verifyTimeoutMs` and
  `createTelegramUpdateIntake`'s `leaseMs` and `sweepEveryMs`; a number out of range
  stays a `RangeError`. `createCacheBridge`'s `freshWindow` refused a negative or
  non-finite value with a plain `Error`, and a credit window's
  `acquire(bytes, { timeoutMs })` refused with a `ZodError`; both now answer by the
  timer rule (`freshWindow` 0 allowed), a fraction refused too. Options that reached a
  timer with no check are now refused where they are taken, before anything is sent,
  scheduled or opened — 0, a negative, `NaN` or a value past the ceiling used to fire
  at once: `createHttpClient`'s and `createClient`'s `timeout`, a contract endpoint's
  `timeout` (at `defineContract`), a request's `timeout` (before the request is sent),
  `createSocketIOClient`'s `reconnectOnServerDisconnect` (0 allowed) and
  `uploadInChunks`' `retryDelayMs` (0 allowed, before the first part).
  `BackoffPolicySchema` refuses a `minDelayMs` or `maxDelayMs` past the ceiling with
  its `ZodError`. A wait timeout in seconds follows the rule in seconds: `defineWaitTool`
  and `mountWait` refuse a `defaultTimeout` that is negative, not finite or longer than
  2147483.647 seconds when they are defined, and a wait refuses such a per-call
  `timeoutSec` — from `timeoutFromInput`, `timeoutFromArgs`, `timeoutFromId`,
  `--wait-timeout` or a CLI wait's `timeout` — before its first poll; a fraction and 0
  stay valid. Such a timeout used to abort every poll at once. The download and
  view-file tools (`defineDownloadTool`, `mountDownload`, `defineViewFileTool`,
  `mountViewFile`) refuse `timeoutMs` when they are defined, with a `RangeError`, where
  they refused it at the first fetch with a plain `Error`;
  `createSecureClientMetadataFetcher`'s `timeoutMs`, a contract stream endpoint's
  `lifetimeMs` and `heartbeatMs`, a `defineEvents` topic's `listenerTimeoutMs` and
  `createDecisionPipeline`'s `policyTimeoutMs` are a `RangeError` (a `TypeError` when
  not a number) where they were a plain `Error`, and each refuses a fraction too;
  `applyCliUpdate` refuses `timeoutMs`, `idleTimeoutMs` and `verifyTimeoutMs` before it
  downloads anything (a `verifyTimeoutMs` was checked only after the download).
  `createGoogleOidcClient` keeps answering a bad `timeoutMs` with
  `GoogleOidcError('MISCONFIGURED')`, now also past the range, with the timer refusal as
  its `cause`. More options that reached their timer with no check are refused where
  they are taken: `createWatchClient`'s `holdMs` (0 allowed) and `openTimeoutMs`, before
  a watch opens; `createWatchHub`'s `holdMs` (0 allowed), at construction instead of at
  the first release, and its `backoff`, parsed with `BackoffPolicySchema` at
  construction instead of at the first failed read; `createGeoIpResolver`'s
  `reload.intervalMs`, at creation (an `intervalMs` of 0 or below used to turn reloading
  off silently; `reload: false` does that); `createReleaseWatcher`'s `maxDeferMs`
  (0 allowed); `createTrackingClient`'s `heartbeatMs`, `deliverTrackingBatch`'s
  `retryDelayMs` (0 allowed, before the first request) and
  `createPerformanceCollector`'s `earlyDelayMs` (0 allowed). A schema field that becomes
  a timer states the ceiling: `ShutdownOptionsSchema` (`gracePeriodMs`,
  `realtimeCloseTimeoutMs`, `forceTimeoutMs`), `ApplicationRestartInputSchema`
  (`gracePeriodMs`, `forceTimeoutMs`), `createNotificationOutbox`'s `pollIntervalMs` and
  a fault plan's `timeout-before-first-byte` `milliseconds` refuse a value past
  2147483647 with their `ZodError`. Every refusal names the option and the value it
  received. A drain or a journal `close` refused this way no
  longer stops admission first.
  `catch (error) { if (error instanceof TypeError) … } // sseRoute({ heartbeatMs: 0 })`
  → `catch (error) { if (error instanceof RangeError) … } // sseRoute({ heartbeatMs: 0 })`.
  `mountWait(server, { …, defaultTimeout: 30 * 86_400 })`
  → `mountWait(server, { …, defaultTimeout: 24 * 86_400 })`.
  [migration](docs/guide/upgrading.md#timer-options-one-rule). → ADR 0320
  **Affects:** `stitchkit` bindRealtimeClient(behaviour), createHttpClient(timeout), createClient(behaviour), createSocketIOClient(reconnectOnServerDisconnect), uploadInChunks(retryDelayMs), BackoffPolicySchema(minDelayMs, maxDelayMs), defineContract(behaviour); `stitchkit/http` createHttpClient(timeout), createClient(behaviour), uploadInChunks(retryDelayMs); `stitchkit/realtime` createSocketIOClient(reconnectOnServerDisconnect); `stitchkit/contract` defineContract(behaviour); `stitchkit/react` createCacheBridge(freshWindow); `stitchkit/files` createManagedFileBoundary(inspectionTimeoutMs); `stitchkit/server` sseRoute(heartbeatMs), ndjsonRoute(heartbeatMs), streamingRoute(heartbeatMs), createUnixClientTransport(headersTimeoutMs), ShutdownOptionsSchema(gracePeriodMs, realtimeCloseTimeoutMs, forceTimeoutMs); `stitchkit/node` createUnixClientTransport(headersTimeoutMs), ShutdownOptionsSchema(gracePeriodMs, realtimeCloseTimeoutMs, forceTimeoutMs); `stitchkit/tools` defineWaitTool(defaultTimeout), mountWait(defaultTimeout), defineDownloadTool(timeoutMs), mountDownload(timeoutMs), defineViewFileTool(timeoutMs), mountViewFile(timeoutMs), createSecureClientMetadataFetcher(timeoutMs); `stitchkit/observability` createObservability(behaviour); `stitchkit/testing` runManagedResourceConformance(watchdogTimeoutMs), runSurfaceProbes(timeoutMs); `stitchkit/application` createBoundedAdmission(behaviour), createCreditWindow(behaviour), createDecisionPipeline(policyTimeoutMs), ApplicationRestartInputSchema(gracePeriodMs, forceTimeoutMs), createWatchHub(holdMs, backoff), createNotificationOutbox(pollIntervalMs); `stitchkit/application/diagnostic-journal` createDiagnosticJournal(behaviour); `stitchkit/telegram` createTelegramBotTransport(connectAttemptMs, connectBudgetMs, responseTimeoutMs), telegramOutboundBudget(maxWaitMs), createTelegramUpdateIntake(leaseMs, sweepEveryMs); `stitchkit/telegram/screens` ScreenOutcome(notice); `stitchkit/cli` applyCliUpdate(verifyTimeoutMs, timeoutMs, idleTimeoutMs), pollUntilDone(behaviour); `stitchkit/agent-runtime` createAgentRuntime(loop, close), createAgentSessionCoordinator(behaviour), AgentRetryPolicy(delayMs); `stitchkit/agent-runtime/browser` createAgentController(timeoutMs); `stitchkit/agent-runtime/realtime` bindAgentHarnessRealtime(authorizationTimeoutMs); `stitchkit/agent-runtime/testing` createAgentRaceBarrier(behaviour), defineAgentFaultPlan(behaviour), AgentFaultStepSchema(behaviour); `stitchkit/agent-runtime/openrouter` openRouterModelCatalog(timeoutMs), createOpenRouterSpendReconciler(timeoutMs); `stitchkit/live` defineEvents(behaviour), createWatchClient(holdMs, openTimeoutMs); `stitchkit/google` createGoogleOidcClient(timeoutMs); `stitchkit/geo` createGeoIpResolver(reload); `stitchkit/release` createReleaseWatcher(maxDeferMs); `stitchkit/tracking` createTrackingClient(heartbeatMs), deliverTrackingBatch(retryDelayMs); `stitchkit/tracking/performance` createPerformanceCollector(earlyDelayMs)
- `stitchkit/files` `stitchkit/telegram` a count, a byte size or an age is a safe
  integer, refused when the factory is created, where it was used as written:
  `createChunkSpool` refuses a `maxFileBytes` that is not a positive safe integer and
  a `staleAfterMs` that is not a non-negative one (`TypeError`) — a `NaN`
  `staleAfterMs` made `sweep()` remove every upload; `createTelegramOperatorChannel`
  refuses a `maxQueued` or `maxAttempts` that is not a positive safe integer
  (`TypeError`) — `maxAttempts: NaN` retried forever, `maxQueued: NaN` queued
  without bound — and a `minIntervalMs` outside the timer rule (`RangeError`, 0
  allowed), which a negative or `NaN` value silently became 0. A fraction computed
  from another value (`hours * 3.6e6`) is refused too.
  `createChunkSpool({ …, staleAfterMs: hours * 3.6e6 })` →
  `createChunkSpool({ …, staleAfterMs: Math.round(hours * 3.6e6) })`.
  [migration](docs/guide/upgrading.md#timer-options-one-rule) → ADR 0324
  **Affects:** `stitchkit/files` createChunkSpool(maxFileBytes, staleAfterMs), ChunkSpoolConfig(maxFileBytes, staleAfterMs); `stitchkit/telegram` createTelegramOperatorChannel(maxQueued, maxAttempts, minIntervalMs), TelegramOperatorChannelConfig(maxQueued, maxAttempts, minIntervalMs)
- `stitchkit/cli` a command that fails on `createUnixClientTransport` answers the
  transport's `UNIX_*` code and exits by delivery: `9` when the request never left
  (`UNIX_CONNECT_FAILED`, `UNIX_TARGET_REFUSED`, `UNIX_CLIENT_CLOSED`,
  `UNIX_CONNECTION_LIMIT`, `UNIX_REQUEST_TOO_LARGE`; the message names the socket),
  `10` when it may have reached the application (`UNIX_DELIVERY_UNCERTAIN`,
  `UNIX_HEADERS_TIMEOUT`; "Outcome unknown, not retried"), and `1` when an answer
  came back. Every such failure exited `1`. `exitCodes` overrides each.
  `if [ $? -eq 1 ]; then start-app; fi` → `if [ $? -eq 9 ]; then start-app; fi`.
  [migration](docs/guide/upgrading.md#cli-unix-delivery-exit-codes) → ADR 0325
  **Affects:** `stitchkit/cli` DEFAULT_EXIT_CODES, createCli(behaviour)

### Added

- `stitchkit/telegram/html` adds zero-dependency `markdownToTelegramHtml` and
  `splitTelegramMarkdown` (`TelegramMarkdownSplitOptions`,
  `TelegramMarkdownSplitError`, `TelegramMarkdownSplitRefusal`): GitHub-flavored
  Markdown (inline formatting, safe `http`/`https`/`tg`/`mailto` links, fenced
  code blocks, GFM tables in `<pre>`, headings, lists/checkboxes, blockquotes,
  `<details>`/`<summary>` with the body's blank lines preserved) compiles through the canonical HTML AST so every
  output passes `checkTelegramHtml` and is a `sanitizeTelegramHtml` fixed point.
  Conversion is linear in the text and never recurses on its depth: quotes,
  `<details>` and inline styles nested deeper than 32 stay text. For Telegram
  HTML, convert first and cut with `splitTelegramHtml`, which counts what the
  reader sees — a table aligned in `<pre>` can be several times longer than its
  Markdown. `splitTelegramMarkdown` is for text that stays Markdown: its `limit`
  counts Markdown, a fenced block split across chunks is closed and reopened,
  and a table split across chunks repeats its header row and separator.
  Plain text stays plain: every emphasis delimiter (`*`, `**`, `_`, `__`, `~~`,
  `||`) opens only where no letter or digit stands before it and closes only
  where none follows, so `2*3*4`, `a*b or c*d` and `snake_case` convert to
  themselves. A link whose destination the link rules refuse stays its source
  text — `[click](javascript:alert(1))` reads exactly so — instead of losing its
  destination; it never becomes a link. A literal double quote in a Markdown
  destination is refused; `%22` is accepted, as are quotes in the label or title.
  `parseTelegramHtml` / `sanitizeTelegramHtml` also allow `code`, `a`, `pre`,
  `tg-emoji` and `tg-time` inside `blockquote` (matching Telegram Bot API).

- `stitchkit/agent-runtime` `loop.stepBarriers` guards each model step: a bound on
  tool calls (`maxToolCallsPerStep`: the extra call is refused to the model as a
  `STEP_TOOL_CALL_LIMIT` tool error and is not put to approval), call order by
  entity (`toolDependencies`, with `createToolDependencyResolver` over the
  `effect` of contract endpoints under their mounted tool names: a read waits for
  the step's earlier write of its entity, a write for the earlier reads and
  writes), a bound on reasoning (`maxReasoningCharsPerStep`, `policy_stop`), and
  `stepText: 'after-tools'` (a step's text shown only after its tool calls all
  succeeded). A bound no step could meet is refused by `createAgentRuntime`. The
  browser controller and `useAgent` are no longer marked experimental; both stay
  `evolving`.
- `stitchkit/spend` (new, evolving, server-only, peer-free) — one gateway `fetch`
  per paid model provider (`createSpendGateway(...).fetchFor(name)`): the attempt
  is recorded before the request is sent and closed on every outcome — success,
  HTTP error, broken or cancelled stream, transport failure; credentials only for
  the provider's origin, the caller's credential headers dropped, redirects
  refused, `x-request-id` = attempt id; attribution required
  (`runWithSpendAttribution`); usage read from the response
  (`openAiCompatibleUsage`); a spooled ledger (`createSpooledSpendStore`; a record
  that could be neither spooled nor stored rejects with `SPOOL_UNSPOOLED`, the
  database's error as `cause`), the
  monotone receipt merge (`mergeSpendReceipt`), `reconcilePendingSpend` and
  `closeOrphanedSpend`. A cost is set only when the provider reported it.
  `admit` refuses a call before it is sent and records it as `refused`; a
  receipt whose attempt the database has not taken waits on disk with it, and
  `reconcilePendingSpend` reports a receipt it cannot merge through `onError`
  and goes on with the rest. The labels of the current attribution are merged
  with those of the gateway's `context()` instead of replacing them.
  `stitchkit/spend/testing` adds `assertSpendCoverage`, red on a model SDK
  import (subpaths and `@scope/*` included), a provider key or a provider host
  outside the gateway files, which reads a declaration without a closing `;` as
  its own statement rather than joining it to the import after it. `stitchkit/agent-runtime`
  `modelInvocationSpendAttribution` fills a gateway's attribution from the
  current model attempt. → ADR 0317
- `stitchkit/agent-runtime/openrouter` — one access layer for OpenRouter models:
  a request policy (`OpenRouterRequestPolicySchema`: `sessionId` or
  `provider.order`, routing, `maxPrice`, `reasoning.effort` up to `max`,
  `looseTools`) applied by `openRouterProvider(settings, { defaultPolicy,
  resolvePolicy, sessionPerConversation })`, which delivers `looseTools`'
  `strict: false` for every tool on the wire; a route pinned per thread
  (`createOpenRouterRouteResolver`, bounded `createMemoryOpenRouterRouteStore`); a
  stored catalog snapshot with endpoints (`loadOpenRouterCatalogSnapshot`,
  `fetchOpenRouterModelEndpoints`) and admission from it
  (`evaluateOpenRouterModelAdmission`: admitted, unverified or rejected with a
  reason, as a schema; floating aliases and `openrouter/auto` always refused; an
  unknown price never zero, and a stated price over the policy's limit rejects the
  model even when the other price is unknown); and the
  `stitchkit/spend` provider and reconciler (`openRouterSpendProvider`,
  `createOpenRouterSpendReconciler`). The catalog requests refuse redirects and
  bound their bodies; `openRouterModelCatalog` leaves out a price OpenRouter does
  not know instead of failing, and its HTTP error names the request path.
- `stitchkit/agent-executor` — the contract between an executor that drives
  external coding agents and the server that hands it turns: hello with
  engines and private profiles, thread leases under a fence, turn phases and
  reports applied once, interrupts and answers to an engine's requests, over
  `defineContract` and the realtime contract. Deltas extend the message parts,
  which moved to a neutral part the runtime shares; `projectExecutorDeltas`
  folds them into a message. A lease refusal (`ExecutorLeaseRefusal`) is an
  `AppError` with status 409 and a code of `EXECUTOR_ERRORS`, so an operation
  that returns the service's promise answers
  `409 { error: { code: 'EXECUTOR_FENCE_STALE' } }` without a mapper of its own.
  A turn carries the `turnOrdinal` the server offered it under (`TurnOfferSchema`,
  `TurnReportSchema`, `ExecutorResumableTurnSchema`). `createExecutorLeases` keeps
  receipts for each thread's last `retainedTurns` turns (default 64, at most 1024)
  and the highest ordinal it let go, so the lease state is bounded by threads, not
  by history. A report is acknowledged `{ outcome: 'applied' | 'duplicate', ackedSeq }`;
  a report of a turn at or below the ordinal let go — its first report included — is
  `{ outcome: 'not-retained' }`, never applied again; a report whose turn belongs to
  another thread or was offered under another ordinal is refused with
  `EXECUTOR_UNKNOWN_TURN`. `resume(resumable)` answers a hello the same way: each
  resumable turn is `{ outcome: 'acked', ackedSeq }` (0 for a turn never seen) or
  `{ outcome: 'not-retained' }` (`ExecutorHelloAckSchema.resumable`). A hello takes the same ids a report takes (at most 256
  characters) and bounds its lists (engines, profiles, resumable turns, credential
  names, model ids, plan windows).
  `ExecutorEngineInfo.models` names which fact it is: `{ answer: 'listed', ids }`
  (an empty list — the engine offers none), `{ answer: 'not-asked' }` (the Claude
  and Codex drivers do not ask their engine) or `{ answer: 'failed', error }`.
  An ACP profile's `home` is its agent's `HOME` unless `profile.env` sets one, so
  two profiles with two homes are two sign-ins. Evolving. → ADR 0316
- The engine drivers, each a leaf the base entrypoint does not know:
  `stitchkit/agent-executor/claude` (`createClaudeCliDriver`, the unmodified
  CLI over `stream-json`), `stitchkit/agent-executor/claude-sdk`
  (`createClaudeSdkDriver`, the Agent SDK's `query` passed in by the
  application, read by the same classifier; the SDK is an optional peer whose
  types alone the leaf names), `stitchkit/agent-executor/codex`
  (`createCodexDriver`, `codex app-server`) and `stitchkit/agent-executor/acp`
  (`createAcpDriver`, an Agent Client Protocol v1 agent: model, thought level
  and mode set by category, images when the agent takes them, MCP servers,
  `session/resume` or `session/load`, `session/list`; protocol 2 refused at
  hello, a pending permission answered `cancelled` on interrupt, no
  reconcile; `requestTimeoutMs`, `maxFrameBytes` and `maxImageBytes` out of
  range are refused when the driver is created, before any agent is spawned).
  Every driver answers an interrupt alike: a request the engine sends after
  `interrupt()` is refused at once (ACP `cancelled`, Claude deny, Codex
  `cancel`), a request the Claude CLI sends between turns is denied, and every
  request an interrupt, the turn's end or a lost engine answers is closed with a
  `request-resolved` delta. A session whose engine died on its own fails its turn
  and lets go of the caller's signal; `close()` only collects what it left. An
  answer the engine could not take leaves its request held and open to another
  answer. A failure to stop the engine after opening failed is
  thrown with that failure as one `AggregateError` whose `cause` is the opening
  failure. The Claude drivers read `loginExpiresAt` as the ISO-8601 time the CLI
  writes (any other form is `login: unknown`) and refuse a resume whose
  transcript cannot be opened for a reason other than absence. A driver refuses a
  profile whose `engine` is not its own with a `TypeError`, before it reads a file
  or starts the engine: the profile's home is kept under that engine's variable,
  so another engine would run on the executor's own account.
  `spawnEngineProcess` bounds queued stdin (`maxPendingStdinBytes`) and
  `createJsonRpcPeer` bounds its local waits (`JSON_RPC_LOCAL_TIMEOUT`). Every
  option of `spawnEngineProcess` is checked before the engine is started, and
  `maxStdinBytes` (default 256 MiB) bounds what one connection writes over its
  life: `send()` refuses a line past it with a `RangeError` and the engine keeps
  running.
  A `control_request` of a subtype the Claude driver does not know is answered
  with the CLI's `ControlErrorResponse` and still reaches the consumer as an
  `unhandled` error, so the turn does not wait on it.
  `stitchkit/agent-executor/testing` holds the conformance kit and the
  scripted engine every driver is proven against;
  `AgentEngineDialectScenarios.requestAfterInterrupt()` proves the interrupt
  rule on every dialect; `requestAtTurnEnd()` and `requestThenCrash()` prove that
  a request still held when the turn ends is closed with `request-resolved` before
  the end, and that neither it nor one held by an engine that died is left open to
  the consumer's answer. `AgentEngineConformanceConfig.open()` also returns
  `answered(request)`, how the kit sees that the engine itself was answered when a
  turn ended with its request held. `runFakeClaudeEngine` plays a scenario as Claude Code
  does on `stream-json` (Codex and ACP are played by their own fakes); the
  scenario schemas (`FakeEngineScenarioSchema`, `FakeEngineStepSchema`) stay
  dialect-neutral. Evolving. → ADR 0316

- `stitchkit/agent-runtime/postgres` — the agent store on Postgres.
  `createPostgresAgentRuntimeStore({ transaction, query })` gives the store,
  the conversation reader and the companion host over the application's own
  client (Bun SQL, Prisma, `pg`): SERIALIZABLE write transactions retried on a
  serialization conflict, at a statement or at `COMMIT`, up to `maxAttempts` (32; a
  value that is not a positive safe integer is refused with `TypeError`); a versioned schema
  created under an advisory lock or checked when migrations own it
  (`createTables: false`, `postgresAgentRuntimeStoreDdl(prefix)`, which seeds
  its own schema version); the schema is created in `READ COMMITTED` whatever
  the database's default isolation; every
  companion — schedules, children, spills, projections — on the same tables.
  `createPostgresAgentRuntimeStoreDriver` is the driver alone. Evolving. → ADR 0314
- `stitchkit/agent-runtime` `createAgentEventSearch` searches the Postgres store
  too, with the SQLite semantics: every word of the query, in any order, and a
  query of punctuation refused. Each event gets a `tsvector` (`simple`) in
  its own table, indexed when a search needs it rather than inside
  `appendEvent`, so an event of any size is stored; a document past the
  `tsvector` limit is indexed from fewer characters. `postgres` options:
  `diacritics` (`preserve`, or `unaccent` through the extension, refused
  without it), `maxIndexedChars` (65 536) and `maxSyncEvents` (10 000; a search
  further behind indexes that many and refuses, the next continues).
  `PostgresAgentEventSearchConfig` is exported. → ADR 0315
- `stitchkit/server` `createLocalHostGuard` (also on `stitchkit/node`): a desktop
  app's host is an ordinary server on loopback that answers only its own windows.
  Loopback keeps other machines out but not a web page on the same machine, which
  can call the port and open a WebSocket there, nor a DNS-rebinding page. The guard
  refuses a non-loopback `Host`, an `Origin` outside its list and a missing or wrong
  Bearer secret (compared in constant time, length included), as `hooks.onRequest`
  on every route and as Socket.IO `allowRequest` and `handshake`; `guard.cors` allows
  the same origins, so a window in a webview passes its preflight and reads every
  answer, and is `undefined` when `origins` is empty, which `createHandler` and
  `createServer` take as no CORS. → ADR 0303
- `stitchkit` A call that got no answer — a dropped connection, not a response — is
  sent again only when that is safe, and the endpoint says when: `idempotent: true`
  whatever the method, a `GET`/`HEAD` that does not say `idempotent: false` and does
  not declare `effect: 'write'` (both clients read the declared effect before
  falling back to the method). The bare
  `createClient` now repeats such a call up to `ClientConfig.retry.limit` times
  (default 2; a value that is not a non-negative integer is refused), and a
  cancellation during the pause ends the call at once; a client on
  `createHttpClient` passes the endpoint's `idempotent` to its transport retry
  through the new `RequestOptions.idempotent`, and repeats an unflagged `HEAD` like a
  `GET`. → ADR 0303
- `stitchkit/sync` (new, evolving): the client half of an offline-first sync, with
  no driver and no domain, for a browser, Hermes and Bun. `decideOutboxBatch` says
  which outbox rows leave next — FIFO across pages, a row ripe when no earlier
  unresolved row shares one of its keys (`keysOf`, by default its entity), a waiting
  row holding all its keys, exact message bytes; a quarantined or held row holds its
  keys until a person retries or discards it, unless the policy says
  `setAside: 'releases-keys'`. `replaceableOutboxRow` says a row may take another edit
  only before it ever left, and `coveredOutboxIds` lets a `confirmed` row leave once
  the cursor covers the version its change got. `deriveOverlay` keeps pending local
  edits on top of remote rows until acknowledged; `decideRemoteRow`,
  `staleAfterFullSync` and `orphansOf` keep a local delete winning and clean only
  what a complete snapshot allows; `createSyncSession` runs one cursor session at a
  time with catch-up, deferred and server-forced full snapshots, the same page again
  after a dropped transport and a generation check after every wait, on synchronous
  or asynchronous ports; a full snapshot saves the version it began at and catches
  up from there, so an entity deleted while it was paged still disappears. A full
  snapshot may be paged by an opaque `nextToken`; an interrupted full snapshot —
  paged by version or by token — continues from a saved `SyncSnapshotResume`
  (`{ snapshot, after, from }` or `{ snapshot, token, from }`) after a restart, so
  its last page still rebases pending changes and its catch-up starts at the
  version it began at, deletes made while it ran included. Every full snapshot has
  an id: `apply(page, { current, snapshot })` names it on each of its pages (`null`
  in an incremental session), `rebasePending(snapshot)` after its last one, and a
  snapshot continued after a restart keeps it. Mark the rows a snapshot page writes
  with it: the rows marked with the id are the `server` set of
  `staleAfterFullSync`, so a snapshot continued in a new process does not call the
  rows of the one before stale; a `stale_cursor` refusal
  (`SYNC_STALE_CURSOR`) loads a full snapshot at once, a server-forced snapshot that
  cannot begin is reported as `begin_failed` and retried as a full sync, and after
  every full snapshot `rebasePending` merges the pending changes onto it before its
  cursor is saved; `saveProgress` saves where the session stands after every page
  that has more — the next cursor of an incremental session, a `SyncSnapshotResume`
  in a full snapshot — and `readCursor` returns it; there is one progress port, no
  `saveSnapshotToken`. `createSyncSession` refuses a `deadlineMs` outside the timer
  range, and `decideOutboxBatch` a policy whose `emptyEnvelopeBytes`, `maxBytes` or
  `maxChanges` is not a positive safe integer or whose `retryAfterMs` is not a timer
  delay (`RangeError`; a `retryAfterMs` that is not a number is a `TypeError`),
  before anything is sent or decided.
  Push results are read one by one with an open outcome vocabulary
  (`classifyChangeResults`): each says `acknowledge` (with the `version` the change
  got), `retry` or `hold` — a rejection is held for a person unless
  `rejected: 'acknowledge'`, a failure after `holdAfterFailures`, an unknown outcome
  within a bound, instead of dropping the acknowledgements beside it.
  `syncPushRequestSchema` requires push limits. The client half works against a
  server of the app's own as well. → ADR 0304
- `stitchkit/sync/postgres` (new, evolving): the server half inside the
  application's own transaction. `allocateVersions` and `publish` number every
  writer of a stream from a counter row locked until commit, so versions commit in
  their order and a reader never skips one; `push` runs each change once by a
  `(scope, replicaId, changeId)` ledger with a content fingerprint and the stored
  outcome — an applied or replayed change answers the newest version its transaction
  took, so the client keeps it on top until its cursor covers it; a rejection rolls back
  what the change wrote and is recorded on its own,
  a failure returns its cause for the server's log; `changesAfter` pages a feed of
  one row per entity; `prune` forgets old ledger records of one scope or all.
  `memorySyncStore`, `createSyncServerStore` for another database, and
  `checkSyncStore`, the rules every store keeps, concurrent writers included.
  → ADR 0304
- `stitchkit/application` `runSqliteMigrations` and `runSqliteMigrationsAsync`:
  ordered SQLite migrations with a `schema_migrations` ledger and a 32-bit FNV-1a
  checksum — the shape offline-first apps already ship, so their databases read as
  theirs. Ordering does not mutate the caller's list or require `Array.prototype.toSorted`
  on React Native. Every applied migration is checked before anything runs
  (`SqliteMigrationLedgerMismatchError`), a ledger ahead of the code is not an
  error, and each migration is one transaction that the synchronous runner never
  awaits inside; a failure is `SqliteMigrationFailedError` naming the scope and
  version, with the driver's error as `cause`; a ledger row whose version is not a
  positive safe integer, or a version recorded twice, is
  `SqliteMigrationLedgerUnreadableError`. The ledger is read again inside
  each transaction, so two connections that open one file at the same moment
  both finish: the later one skips what the first already applied. A `ROLLBACK`
  that fails for a reason other than "no transaction is active" is not swallowed:
  the `SqliteMigrationFailedError`'s cause is an `AggregateError` of the migration
  error and the rollback error. `ledger` names the table one list is recorded in
  (default `schema_migrations`), so independent lists share one database — a
  queue's tables and a replica's — and each numbers its versions from 1; a ledger
  name that is not a plain SQL identifier is a `TypeError` before anything runs. A
  `begin` other than `DEFERRED`, `IMMEDIATE` or `EXCLUSIVE` is a `TypeError` before
  the ledger is created; it never reaches the SQL.
  The sync guide's synchronous `expo-sqlite` wrapper binds through
  `getFirstSync`/`getAllSync`/`runSync`, so no prepared statement stays open, and
  refuses a `bigint`, which `expo-sqlite` does not bind. → ADR 0304
- `stitchkit/agent-runtime` `branchConversation` answers every refusal at once,
  with its address. A branch stopped at the first refusal and named no event, so a
  host with an archive of hundreds of events learnt what to declare one attempt at
  a time. Every refusal a declaration or an authorization lifts is now collected
  into `AgentConversationBranchRefusedError` (a `TypeError`): its `refusals` each
  carry a `code`, the event `seq` and `eventKind`, the `messageId`, the `toolName`
  and the key `path`, never a value; a source the branch cannot read stops it at
  once as an `integrity` refusal with the same address.
  `store.planConversationBranch(input)` returns the same list without writing, with
  every attachment reference to grant and declare and the keys to declare. Every
  identity is defined before any value is judged, so the answer no longer depends on
  the order the source recorded them in. → ADR 0301
- `stitchkit/contract` `RuntimeContext.toolCallId` names the provider's id of the
  call on the agent transport, where it was already set without a declared type.
  Like every transport-owned field it is reserved: an auth rule that contributes
  `toolCallId` to the context is refused instead of replacing the call's identity.
- `stitchkit/agent-runtime/coding-tools` `AgentCodingArtifactStore.write` receives
  the `toolCallId` of the call whose output it holds; the shell tool passes it.
- `stitchkit` `createSessionCredentials` adds opt-in proactive refresh
  (`refreshAhead`, `SessionRefreshAhead`, `refreshIfDue`), startup `restore()`
  (`SessionRestoreResult`), `refresh(op, { rejected })` (`SessionRefreshOptions`),
  refresh-endpoint failure classification (`defaultClassifyRefreshFailure`,
  `SessionRefreshFailure`, `SessionRefreshRejectedError`,
  `classifyRefreshFailure`), monotonic backoff retries (`retry`), deferred
  post-rotation write retry (`storageRetryMs`), lifecycle events (`onEvent`,
  `SessionCredentialsEvent`) and clock injection (`clock`, `SessionClock`).
  → ADR 0306
- `stitchkit/handler` (new, evolving, browser & React Native/Hermes safe):
  portable `createHandler`, `implement`, `createImplement`, `createErrorHook`,
  error helpers and `serveBridge` with zero Node built-ins; pairs with
  `createBridgeFetch`, `BridgeFailureError` and the v1 bridge frame schemas on
  `stitchkit/http` so a WebView / Expo DOM window calls an in-process React
  Native host through the same typed client and replay rules. `createBridgeFetch`
  bounds a request body by `maxFrameBytes` while reading it, not after buffering
  it. Both halves refuse bytes that are not UTF-8 with `failure: 'unsupported'`
  instead of decoding them with U+FFFD, whatever the type says
  (`text/plain; charset=windows-1251`, `application/json` with a `0xff` byte) and
  without a type (fetch gives a string body `text/plain`, so an untyped body was
  built from bytes); UTF-8 bytes travel unchanged under their own `Content-Type`. A
  React Native host without a body stream reads a typed body with its own `text()`,
  and without `TextDecoder` passes an untyped body only when it is ASCII. A
  streaming response (`text/event-stream`, `application/x-ndjson`: a contract
  `stream` or a raw route) is refused with `unsupported` as soon as the host sees its
  type, and its stream is cancelled; one frame carries one whole response. A reply
  frame the window's `Headers` or `Response` refuses (a header value that is not a
  ByteString, such as a `Content-Disposition` with a Cyrillic file name from a host
  whose `Headers` does not check values) rejects the call with a `TypeError` instead
  of leaving it pending past its abort and timeout, and the client does not replay
  it, nor an invoke reply that is not a reply frame or answers another id. A reply
  the window drops — over its own `maxFrameBytes`, or not valid for it (a failure
  code from a newer host) — still ends the call it names, with `frame-too-large` or
  a `TypeError`, instead of leaving it to the caller's timeout. `createBridgeFetch`
  takes a `windowInstance` of 1–128 characters and refuses a longer one with a
  `TypeError` when it is created, so every id the window sends can be found at the
  head of a reply too large to parse. A string `init.body`
  follows the type rule a `Request` body follows (`application/octet-stream`,
  `application/x-ndjson` and `text/event-stream` are refused before sending), and a
  UTF-8 byte order mark reaches the window as the handler wrote it. → ADR 0307
- `stitchkit/files` adds non-blocking regular-file and bounded polled JSON
  config primitives (`readRegularFile`, `readRegularFileSync`, `fileIdentity`,
  `RegularFileError`, `JsonValueRefusal`, `DEFAULT_JSON_FILE_BYTES`, `parseJsonBytes`,
  `readJsonFileSync`, `readJsonOnce`, `PolledJsonFile`, `PolledJsonFiles`, `PolledJsonEntry`,
  `MAX_POLLED_JSON_CACHE_BYTES`, `JsonFileReading`, `JsonValueSchema`) refusing
  FIFOs, directories, sockets and concurrent modifications while decoding strict
  fatal UTF-8. Reads take `{ limit, noFollow, accept }` (plus `signal`
  async) and refuse with a typed `RegularFileError.reason`: `noFollow` refuses a
  symbolic link as the last path component through `O_NOFOLLOW`, and `accept`
  checks the `fstat` of the descriptor the bytes come from before reading them,
  sync and async, admitting the file only on `true`. Bytes that are not the value
  are refused too, with the original failure as `cause`: `encoding` (not strict
  UTF-8), `syntax` (not JSON, or a `__proto__` key at any depth — refused, never
  dropped) and `schema` (refused or thrown); an error of the operating system keeps
  its own `code`. A polled reading tells them apart the same way: `unreadable` when
  the file could not be read, `invalid` with that `reason` when its bytes are not the
  value. `PolledJsonFiles.refresh(entries)` tracks a set of `{ path, options }` that
  changes as it runs — each path with its own read options, so explicit files that
  follow links and drop-ins read with `noFollow` and `accept` share one set — reports
  `removed` for a path that left it, refuses a path listed twice and refuses rather
  than evicts past `MAX_POLLED_JSON_PATHS`; `refreshAsync(entries, { signal })` does the
  same without holding the event loop and commits nothing when aborted. The
  unchanged-identity shortcut answers from metadata only for a file read at least
  3 s after its last change (newer of ctime and an mtime not ahead of the clock): a
  younger file is read and
  compared again on each poll, since a same-length rewrite inside one tick of a
  coarse filesystem clock (vfat, FUSE, 9p, kernels without fine-grained timestamps)
  leaves size, mtime and ctime as they were. `maxCacheBytes` counts the bytes each
  cached file held when read.
  `waitForDirectory` resolves when a directory appears, watching its nearest existing
  ancestor instead of polling; `keepAlive: false` lets the process exit while it waits,
  and a watch the system refuses with `ENOENT`/`ENOTDIR` is retried after `settleMs`.
  → ADR 0308
- `stitchkit/observability` adds `repeatLimited` (`RepeatLimitOptions`,
  `DEFAULT_REPEAT_WINDOW_MS`, `DEFAULT_REPEAT_MAX_KINDS`) and optional `repeat`
  integration on `createBoundedLogger` and `createJsonLogger` for bounded
  per-kind suppression of repeated `warn`/`error` entries with
  `repeatedSinceLastWrite` and LRU eviction flush, applied after redaction and
  before `entryBytes` bounding. A kind is the level, the message and the stable
  data fields with every number as `#` — an attempt, a duration or a status is the
  same kind whatever its value — and the reason under `cause` or `error`: its `name`,
  its `code`, and its `message` unless the message names a code that is a name, as a
  system error's does (`ENOENT: no such file or directory, open '/path'`) — so one
  `ENOENT` for many paths is one kind, while two failures under one category code
  (`INTERNAL_ERROR`, `COMMAND_FAILED`) or one numeric code (an exit status `1`, an
  HTTP `500`) with different messages stay apart.
  `kindOf(level, message, data)` names the kind instead, for a string field such as
  a path; levels never merge. The count of a kind that stops repeating is written
  when its window ends. A kind holds the data of its last suppressed entry only
  until that count is written. → ADR 0308
- `stitchkit/contract` (and `stitchkit`) adds closed `OperationEffect`
  (`'read' | 'write'`), `OperationEffectSchema`, optional `effect` on
  `defineContract` endpoints (validated at definition time),
  `contractOperationEffects` and fail-closed `requireContractOperationEffects`.
  The declared effect reaches hooks and tools as `OperationIdentity.effect` and
  `RuntimeToolIdentity.effect`, and decides whether a call is a repeatable read
  before the method does: `effect: 'read'` on a `POST` is one unless it is marked
  destructive, `effect: 'write'` on a `GET` never is.
  → ADR 0308
- `stitchkit/service-host` (new, evolving, peer-free server entrypoint) adds
  host service supervision primitives: manifest-verified artifact directories
  and atomic versioned `releases/` + `current` activation/rollback
  (`verifyArtifactDirectory`, `activateVersionedArtifact`,
  `rollbackVersionedArtifact`), Linux `systemd` unit rendering/inspection/reload
  with foreign `UnitPath` drop-in detection and stability-window rollback
  (`renderSystemdServiceUnit`, `checkSystemdUnit`, `installAndStartSystemdUnit`,
  `reloadSystemdUnit`, `systemdUnitActive`, `systemdMainPid`), macOS `launchd`
  plist rendering and `bootout` + `bootstrap` reload with rollback
  (`renderLaunchdPlist`, `parseLaunchctlPrint`, `inspectLaunchdJob`,
  `reloadLaunchdJob`; an argument or environment value with a line break is
  refused, since `launchctl print` shows it unescaped and it could name another
  program), and live PID / Unix-socket ownership verification with
  post-check `probeProcessOwner` TOCTOU protection (`verifySupervisedProcess`,
  `parseProcNetUnixListeningSockets`). A socket path is matched by the
  filesystem node it resolves to (read with `ss`), so a listener whose name was
  unlinked does not own the path another process took, and a server that binds
  one name and publishes another by hard link owns the published one. A socket
  counts only where `/proc/net/unix` and `ss` agree on it — an `@abstract` name
  included, which now needs `ss` too — and every line of both tables must be a
  record: a socket name holding a line break, which would write records of its own,
  makes the check `socket-unverifiable`; the `ss` name field is read greedily, so a
  name that spells another socket's node does not claim it. Any other character is
  part of the name — a carriage return, U+2028, U+2029, a trailing space.
  Installing a systemd unit refuses a name systemd loads from another file or
  has masked (`FOREIGN_FRAGMENT`, checked before the write and again after
  `daemon-reload`) and a `Type=oneshot` unit (`UNSUPPORTED_UNIT_TYPE`);
  reloading a launchd job refuses a plist whose `Label` is not the job's, and a
  job of that label loaded from another plist (`FOREIGN_FRAGMENT`, before
  `bootout`). The path a manager reports is compared with `plistPath` or
  `unitPath` after resolving the links in their directories, so a file under a
  linked directory — `/tmp` → `/private/tmp`, `/var`, `/etc` on macOS — is the job's
  or unit's own; a link at the path itself is still refused. `checkSystemdUnit`
  reports it as `fragmentIsUnitPath`, and `verifySupervisedProcess` matches
  `expectedExe` against the kernel's fully resolved executable path. Host adapters
  carry `canonicalPath(path)` and the process identity adapter
  `resolveExecutablePath(path)`; a custom adapter implements them. `checkSystemdUnit` answers `missing` only when nothing else
  answers for the name: a vendor, transient or generated unit, or one loaded
  with no unit file, is `fragment-mismatch`. Both roll back to the bytes that
  were there and to the state the service was in: a stopped unit stays stopped,
  the enable links of the unit and of the units its `[Install]` names in `Also=` are
  read before an `enable`, and every link it added is removed again — whatever the
  `[Install]` text says, and also after an `enable` or `bootstrap` that answered an
  error — the links must then be the ones found before and `is-enabled` must read
  the state found then; a launchd job ends loaded or not loaded as it was found; a
  rollback reports `rolledBack: true` only when every step of it succeeded.
  Host commands run by absolute path (`/usr/bin/systemctl`, `/bin/launchctl`,
  `/usr/bin/plutil`, iproute2 `ss` at `/usr/bin/ss` or `/usr/sbin/ss`) with a
  declared environment (`PATH=/usr/sbin:/usr/bin:/sbin:/bin`, `HOME`,
  `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`); a socket check on a host
  without `ss`, or whose socket table cannot be read, answers
  `runtime-unavailable` with reason `socket-unverifiable`. The executable
  of `execStart` and `execStartPre` may not begin with a systemd prefix
  (`-`, `@`, `:`, `+`, `!`), and an activated release is writable by its owner
  only. A relative or unnormalised `unitPath` or `plistPath` (`//`, `/./`, `/../`, a
  trailing `/`) is `INVALID_CONFIG` before any command. A symbolic link or another
  non-regular node at `unitPath` or `plistPath` is refused with `FOREIGN_FRAGMENT`
  (`rolledBack: false`) before anything is read, written or unloaded — the target is
  not ours to replace — and a rollback puts the previous file back with the mode it
  had, not the candidate's. Both host adapters carry `inspectPath(path)`
  (`ServiceHostPathState`: `missing`, `file` with its `mode`, `symlink` with its
  `target`, `other`, by `lstat`); a custom `SystemdHostAdapter` or
  `LaunchdHostAdapter` implements it. Activation fsyncs every
  release file and directory before `current` names the release, and the directory
  of `current` after each switch. → ADR 0309
- `stitchkit/agent-runtime` unified per-step spend accounting
  (`AgentStepSpendSchema`, `AgentStepSpend`, `AgentStepSpendPhaseSchema`,
  `AgentStepSpendPhase`) with `AgentRuntimeConfig.onStepSpend`,
  `onStepSpendError`, and `stepSpendTimeoutMs` (default `5000`). Fires after
  `provider/response` is persisted for every completed model step (`step`),
  billed retried attempt (`abandoned-attempt`), and compaction call
  (`compaction`); non-audited `provider/response` records now persist `usage`,
  and `observe` `step-finished` events emit from the same fact with `phase`,
  `attempt`, `provider`, and isolated `spendHookError` diagnostics.
  `onStepSpendError` is awaited up to the same `stepSpendTimeoutMs` as
  `onStepSpend`, so a store that hangs both cannot hold the step; a reporter that
  times out is carried on `step-finished` as `reportFailed` with the timeout as
  `reportError`.
- `stitchkit/cli` `scanCliInvocation` (with `CliInvocationScanOptions`,
  `CliInvocationScan`, and `CliFrameworkOptions`): single-pass CLI argv scanner
  backing `createCli`, `routeCliArgv`, `extractCliGlobalOptions`, and early
  profile notice suppression. → ADR 0310
- `stitchkit/files` `writeFileAtomic` and `writeFileAtomicSync` add explicit
  opt-in `idempotent: true` for `{ replace: false }` (rejected with `TypeError`
  otherwise): byte-identical existing regular files with matching `0o7777` mode
  succeed without replacing the inode, using `O_NOFOLLOW`, 1 bounded
  `EEXIST → ENOENT` retry, staged cleanup and directory sync; `readRegularFile`
  now also detects `mode` changes during its retry check. → ADR 0312
- `stitchkit/service-host` adds `startConfigReloader` and
  `createPolledJsonConfigSource` (`ConfigReloader`, `ConfigReloaderOptions`,
  `ConfigReloaderShutdownOptions`, `ShutdownTarget` compatible with
  `bindProcessSignals`): validates new config before stopping the active handle,
  coalesces burst reloads to 1 pending slot, deduplicates invalid config digests
  and rolls back on start failure. While nothing is running, each poll starts
  the last config again, so a transient start failure heals without a file
  change. A `stop` that outlives `stopTimeoutMs` stays the only `stop` of its
  handle: later reloads and `shutdown()` wait for it, and the config that waited
  behind it starts when it ends. `checkSystemdUnit` adds `expectedDigest`,
  allows trusted `<dir>/service.d/*.conf` and template drop-ins, and handles
  `LoadState=masked`; `verifySupervisedProcess` re-snapshots `/proc/net/unix`
  and re-runs `probeProcessOwner` across in-process reloads. → ADR 0312
- `stitchkit/observability` adds windowed `createEventLoopDelayMonitor`
  (`EventLoopDelayMonitorOptions`, `EventLoopDelaySnapshot`) over lazy
  `perf_hooks.monitorEventLoopDelay` with an O(1) ring buffer, Node empty-histogram
  and Bun `p99 <= max` guards, and an `unref()` bucket timer; browser-safe
  `repeatLimited` is also re-exported from root `stitchkit`. → ADR 0312
- `stitchkit/application` adds browser-clean exhaustive
  `formatDiagnosticJournalLockDiagnosis` over `DiagnosticJournalLockDiagnosis`.
  → ADR 0312
- `stitchkit/service-host` extends macOS `launchd` helpers with `lintLaunchdPlist`,
  `readLaunchdPlist` (`PLUTIL_PATH`, guarding `Code=257`), `bootoutLaunchdJob`,
  `ReloadLaunchdJobOptions.validatePlist`, `AssociatedBundleIdentifiers` and
  `LimitLoadToSessionType`. → ADR 0313
- `stitchkit/declaration` `ProjectDeclarationSchema` adds optional strict
  `starter: { version }` (semantic version recorded by `create-stitchkit` when
  scaffolding a repository; omitted legitimately by non-starter projects).
  → ADR 0311
- `stitchkit/service-host/macos` (new, evolving, peer-free server entrypoint)
  adds fail-closed Developer ID `codesign` (`findDeveloperIds`,
  `resolveSigningIdentity`, `signBundle`, `verifySignedBundle`, which has
  `codesign` evaluate a requirement anchored in Apple's root with the Developer
  ID markers and the team, so a self-made chain carrying Apple's names is
  refused), strict C11
  `.app` launcher generation/compilation (`renderMacosLauncherSource`,
  `compileMacosLauncher`), Apple 824×824 squircle `AppIcon.icns` generation
  (`generateAppIconIcns`, `renderAppleSquircleSvg`, `assertSafeSvg`), idempotent
  atomic `.app` bundle installation with `RENAME_SWAP` rollback via Darwin N-API
  (`ensureSignedBundle`, `swapDirectoriesDarwin`, `renderBundleInfoPlist`,
  `computeBundleSpecDigest`), streaming LaunchServices maintenance
  (`registerBundle`, `forgetRegistration`, `scanLsregisterDump`,
  `forgetStaleRegistrations`, `forgetBuildTree`), and TCC responsibility
  inspection (`inspectResponsibleProcess`, `verifyProcessSubtreeResponsibility`,
  `MacosResponsibilityReason`; a native lookup that failed without an errno asks
  the process table whether the process is gone instead of reading it as `ESRCH`).
  `createDefaultMacosCommandRunner` runs every command with a declared environment
  only: `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, the caller's `HOME`, `TMPDIR`,
  `DEVELOPER_DIR`, `SDKROOT` and `TOOLCHAINS` when set, and the call's `env` on top,
  so a host tool never sees a secret the process happens to hold.
  → ADR 0313
- `stitchkit/primitives` `orderKeyBetween`, `isOrderKey`, `OrderKeySchema`, `OrderKeyError`:
  a fractional order key strictly between two keys (`null` is an open end), sorted by plain
  string comparison — JavaScript's `<`, `COLLATE "C"`, SQLite's default collation — so a list
  is never renumbered. The format and, for the same ascending bounds, the keys are those of the
  `fractional-indexing` package's default alphabets, so keys an application already stores
  read as well-formed; below the integer next to the smallest one the key carries a fraction
  where the package returns one it then refuses. Bounds not strictly ascending or not
  well-formed throw `OrderKeyError` with `reason` `order` or `malformed`. Plain JavaScript,
  browser- and Hermes-safe.
- `stitchkit/realtime` exports `bindRealtimeClient` and its types
  `RealtimeClientTransport`, `BoundRealtimeClient` and `BindRealtimeClientOptions`
  (the root's one binding, shared by both entrypoints). A React Native/Hermes app
  binds a contract to the socket it already created with `createSocketIOClient`,
  so watched reads and an agent controller share one connection without importing
  the root entry, whose default peer loader is a computed `import()` the Hermes
  compiler refuses. The consumer lane walks the installed subpath module by module
  as Metro does, compiles it with `hermesc` and runs the binding in the Hermes V1 VM.
- `stitchkit/server` `signLink` and `verifySignedLink`: a short-lived link for a request that
  cannot carry a header (`<audio src>`, `<img src>`). `signLink` appends `expires` and an
  HMAC-SHA-256 `signature` over the method, the path and every query parameter, for 1 second
  to `MAX_SIGNED_LINK_SECONDS` (seven days); `verifySignedLink(request, { secret })` compares
  the signature in constant time, then the expiry, and returns `{ ok: true, expiresAt }` or a
  `reason` (`unsigned`, `malformed`, `forged`, `expired`). Called from `createAuthHook`'s
  `resolve`, a `rawResponse` endpoint stays behind the auth gate with no guard of its own.
  Web Crypto only; nothing is stored.
- `stitchkit/tools`, `stitchkit/tools/agent`, `stitchkit/tools/mcp`, `stitchkit/contract`
  `inputRecursionDepth` advertises a tool input with no `$ref`, `definitions` or `$defs`.
  Some model providers refuse a whole request when one tool carries a reference cycle
  (`z.lazy`, `z.json()`), others never read a definition behind `allOf: [{ $ref }]`. With
  the option every reference is written out in place, each recursive definition is
  unrolled the declared number of levels, and the last level becomes an open node typed by
  every JSON type the definition accepts (`{ type: 'object' }`, `{ type: 'array', items: {} }`,
  or an `anyOf` of them), so the document still accepts every value the contract does; the
  handler parses the contract's own recursive schema. Declare it on a surface — `mountAgent`,
  `mountMcp`, `buildMcpServer`, `createMcpHandler`, `validateMcpSchemas`, `buildToolManifest`,
  `describeToolCatalog`, `collectTools`, `createToolInvoker`,
  `createDeferredAgentToolSurface` and `buildSurfaceManifest` (`toolSurfaces.AGENT`, `mcpPreparation`) — and per tool
  in the endpoint's `tool` group, where `tool.inputRecursionDepth` wins over the surface's
  value. A value that is not a positive integer is refused where it is declared. With the
  option, an `allowUntyped` path for a property inside a recursive definition is reported
  from its full path. Without it every document is unchanged, byte for byte.
  `mountAgent(services, { access, inputRecursionDepth: 1 })`;
  `tool: { name: 'formula_create', inputRecursionDepth: 3 }`. → ADR 0319

### Changed

- `stitchkit/agent-runtime/browser` `createAgentController` keeps the last
  snapshot on screen across a reconnect, where it showed an empty view, until the
  new attach answers; that answer replaces it whatever its version.
  **Affects:** `stitchkit/agent-runtime/browser` createAgentController
- `stitchkit/observability` `createSpooledSink` keeps its spool file `0o600`
  (an existing file is narrowed too) and bounded — `maxPendingEntries` (default
  10 000) and `maxFileBytes` (default 64 MiB, compacting first; → ADR 0323, and what
  a writer sees at a bound is under ⚠️ Breaking changes) — closes off a
  line torn by a crash before appending, and keeps a line it cannot decode
  through compaction instead of erasing it. Compaction replaces the file
  atomically and leaves no temporary file behind when the rename fails. What
  `recover()` does with a file past `maxFileBytes`, or one it cannot read, is under
  ⚠️ Breaking changes ([migration](docs/guide/upgrading.md#spool-file-over-its-bound)).
  The spool mechanism is shared with
  `stitchkit/spend`.
  **Affects:** `stitchkit/observability` createSpooledSink(behaviour), SpooledSinkConfig

- Maturity-table breaking-change cadence figures in `docs/guide/getting-started.md`
  now cover every core entrypoint over the window since `0.94.0`
  (`BREAKING_METADATA_SINCE`), derived from breaking-item leading entrypoints
  instead of the previous 0.56.2 keyword list.
- `stitchkit/telegram` The outbound budget fails closed: a Bot API method it does
  not know costs one message instead of nothing, and a 429 on it pauses its chat
  (or the whole token when no `chat_id` is present). A send method Telegram added
  after the budget's list was written previously went out unbudgeted into flood
  waits. Every method and deprecated alias grammY's types name is now classified
  as a send or as free (`FREE_METHODS`: reads, edits of a sent message,
  administration, `sendChatAction`, `answerWidgetQuery`, `editSharedWidgetData`),
  and `sendRichMessageDraft` and `sendChatJoinRequestWebApp` count as sends.
  → ADR 0305 (amends ADR 0274)
  **Affects:** `stitchkit/telegram` behaviour
- `stitchkit/cli` `CliSurfaceSource` factories (`services` and `runtimeTools`)
  now receive `(auth, globals)` so a local CLI can compute a variant's unix
  socket path from parsed global options. Its exit codes for a unix-socket failure
  are under ⚠️ Breaking changes ([migration](docs/guide/upgrading.md#cli-unix-delivery-exit-codes)).
- `stitchkit/cli` removed the ADR 0296 transitional exit-2 refusal for leading
  framework flags before a native command in a CLI with a managed factory and no
  `defaultCommand`; leading framework flags now route identically across all CLI
  profiles. → ADR 0310 (amends ADR 0296)
  **Affects:** `stitchkit/cli` behaviour
- `release:check` refuses an `**Affects:**` line that names an export its entrypoint does not
  have, from 0.127.0 on. A breaking item's names are looked up in the tree's export snapshot and
  in the previous core release, since a breaking change may remove the export it names; a fix's
  names in the tree only, since a fix ships in this release and removes nothing. A misspelt or
  stale name never matches a consumer's import in `stitchkit upgrade`; the refusal lists each one
  with where the name is exported now.
- Signals are linked one way across the framework: the durability parks and effects, the
  directory inbox, change subscriptions, the surface probes, file inspection, the OpenRouter
  catalog and spend reads, model invocations, authorization hooks and each provider attempt of a
  run link a caller's signal for as long as their work runs and detach from it when it ends,
  instead of `AbortSignal.any`, whose listeners some runtimes keep on a long-lived source until it
  aborts.

### Fixed

- `stitchkit/agent-runtime/harness` control replies no longer leave an unobserved
  rejection of the run result behind when the run fails.
  **Affects:** `stitchkit/agent-runtime/harness` createAgentHarnessControlServer
- `stitchkit/agent-runtime/harness` `stitchkit/agent-runtime/realtime` a control
  request the harness rejects still answers `REQUEST_REJECTED`, and its cause now
  reaches `onError` (new on `AgentHarnessControlServerConfig`;
  `AgentHarnessRealtimeConfig` inherits it, so its `onError` also sees rejected
  requests), else `console.error`; it was dropped.
  **Affects:** `stitchkit/agent-runtime/harness` createAgentHarnessControlServer(onError); `stitchkit/agent-runtime/realtime` bindAgentHarnessRealtime(onError)
- `stitchkit/agent-runtime/realtime` `bindAgentHarnessRealtime` keeps no entry per
  revoked conversation on a socket: `revoke()` without `matches` added one to every
  socket, never removed. A revoke now marks only the authorizations in flight.
  **Affects:** `stitchkit/agent-runtime/realtime` bindAgentHarnessRealtime(behaviour)
- `stitchkit/tools` `resolveMedia`, `mountViewFile` and `defineViewFileTool` cancel
  the body of a URL answered with a status that is not 2xx before refusing it with
  `VIEW_HTTP_ERROR`, as they already did for a video or an oversized answer, so the
  pinned connection is released at once instead of when the response is collected.
  **Affects:** `stitchkit/tools` resolveMedia(behaviour), mountViewFile(behaviour), defineViewFileTool(behaviour)

- `stitchkit` `createHttpClient` on Bun repeats a `GET` whose connection closed
  before any answer came (`ECONNRESET`, `ConnectionClosed`), as it always did for a
  refused one. The transport retry promised for network failures recognised only a
  refused connection there, so a host that restarted mid-call failed every read.
  Both `createClient` and `createHttpClient` now also classify
  `UnixClientTransportError` by code and delivery state — retrying idempotent
  calls only on `UNIX_CONNECT_FAILED` (`not-dispatched`) and
  `UNIX_DELIVERY_UNCERTAIN` (`possibly-dispatched`) and never retrying
  `UNIX_RESPONSE_TOO_LARGE` or other post-response failures — while on Node
  `createUnixClientTransport` classifies `HPE_*` parser failures as
  `UNIX_RESPONSE_ABORTED` (`response-received`) and in-flight `close()` as
  `UNIX_CLIENT_CLOSED` without retrying.
  **Affects:** `stitchkit` behaviour; `stitchkit/server` createUnixClientTransport; `stitchkit/node` createUnixClientTransport
- `stitchkit/server` `createServer({ unix })` no longer removes a live sibling's
  unix socket on concurrent starts or shutdown: startup probe, reclaim and bind
  serialize under a per-socket lock, publish via an atomic staged hard link so
  Bun's `server.stop()` never unlinks a replaced path, unlink only the `(dev, ino)`
  recorded at bind time, treat only `ECONNREFUSED` and `ENOENT` as stale (refusing
  `ENAMETOOLONG`, `EINVAL`, `EACCES` and probe errors without unlinking), and run
  the liveness probe via `process.execPath` with `BUN_BE_BUN=1` and
  `--config=/dev/null` so compiled binaries work without `bun` on `PATH` and
  without `bunfig.toml`/`BUN_OPTIONS` interference. The staging name of the hard
  link fits the platform's `sun_path` (at most 107 bytes on Linux, 103 on Darwin).
  The startup lock (`.<name>.lock` beside the socket) records and judges its holder
  by the exclusive lock's rule, not a bare PID: the record names this machine and
  one process lifetime, so a lock left by a process that has exited, whose PID now
  names a different process, or whose boot is over is taken at once, under a guard
  file that lets only one start take it, and a holder that is still running is
  waited for (5 s). A lock with no readable owner record is taken once it is 30 s
  old. On macOS the lock loads the packaged Darwin addon for process identity, like
  `withExclusiveLock`. A failure to remove the lock after the socket is bound
  (`EIO`, `EBUSY`, …) is logged with its cause and does not replace the outcome:
  `createServer` returns the listening server, and the next start takes the lock
  this process left with no descriptor open on it.
  **Affects:** `stitchkit/server` createServer(unix)
- `stitchkit/server` Malformed percent-encoding in URL query parameters now
  answers `400 BAD_REQUEST` instead of crashing with an uncaught `URIError`
  (500) on React Native / Hermes and Node/Bun. → ADR 0307
  **Affects:** `stitchkit/server` createHandler; `stitchkit/node` createHandler; `stitchkit/handler` createHandler
- `stitchkit/files` declarations resolve without `@types/node`: `fileIdentity`
  and the `accept` callback of `readRegularFileSync` take `FileIdentityStats`
  and `FileStatsView`, which `fs.Stats` and `fs.BigIntStats` satisfy, instead of
  naming `node:fs`; a project that type-checks without Node types can import the
  entrypoint again. The two types are exported from `stitchkit/files`.
  **Affects:** `stitchkit/files` fileIdentity, readRegularFileSync, FileIdentityStats, FileStatsView
- `stitchkit/http` a call that outlives its `timeout` rejects with
  `REQUEST_TIMEOUT` in React Native. The timeout aborted with a `DOMException`,
  a global React Native does not have, so the timer threw and the call never
  settled; uploads and aborted streams raised the same error the same way.
  Abort and timeout errors are now an `Error` named `AbortError` or
  `TimeoutError` wherever `DOMException` is missing. An upload that reports
  progress (`onUploadProgress`) no longer requires the `TextEncoder` and
  `ReadableStream` globals. Reading a Unicode JSON reply with upload progress
  enabled preserves the same text as the ordinary call; binary replies stay bytes.
  **Affects:** `stitchkit/http` behaviour; `stitchkit` behaviour
- `stitchkit` `createSessionScope` starts an operation in React Native and on a
  page served over plain HTTP: the operation id no longer comes from
  `crypto.randomUUID`, which neither has, so `login()` no longer throws there.
  A refresh that outlives `refreshTimeoutMs` rejects with a `TimeoutError`.
  **Affects:** `stitchkit` createSessionScope, createSessionCredentials
- `stitchkit/tools/connections` OpenAPI 3.0 `nullable: true` now validates `null`
  (passing `dialect: 'openapi-3.0'` for OpenAPI 3.0.x specs and normalizing
  `nullable: true` for MCP and 2020-12 schemas). → ADR 0310
  **Affects:** `stitchkit/tools/connections` behaviour
- `stitchkit/tools/connections` discovered tools using `not`, `if`/`then`/`else`,
  `dependentRequired`, `dependentSchemas`, `unevaluatedProperties`,
  `unevaluatedItems`, or draft-07 `dependencies` now mount instead of being
  dropped, stripping those keywords locally and delegating enforcement to the
  remote server via `markRemoteSchemaVerdict`. → ADR 0310
  **Affects:** `stitchkit/tools/connections` behaviour
- `stitchkit/cli` invalid inline boolean framework flags such as `--quiet=maybe`
  now refuse with exit code 2 before any profile notice is printed (instead of
  silently evaluating to `false` in early notice checks). → ADR 0310
  **Affects:** `stitchkit/cli` behaviour
- `stitchkit/cli` boolean flag words (`true`/`false`, `TRUE`/`FALSE`) are now
  matched case-insensitively across routing, framework flags, application
  globals, and command fields so `--quiet TRUE cmd` routes to `cmd` consistently.
  → ADR 0310
  **Affects:** `stitchkit/cli` behaviour
- `stitchkit/agent-runtime` `branchConversation` carries the runtime's own
  records by their type. A conversation whose ledger held model invocation
  records (`invocations`) could not be branched at all, and one whose history
  held a deferred tool selection receipt or an event search call branched only
  when the host declared the runtime's reference names with
  `sourceIdentity: 'retain'`. Invocation records now cross as inert receipts that
  still name the conversation and run that made the call, without the encrypted
  payload body; a tool selection receipt follows its run; what `session_search`,
  `session_trace` and `session_event` were asked and answered crosses as the
  model read it, payload bodies removed. An event kind without a branch rule no
  longer compiles. → ADR 0300
  **Affects:** `stitchkit/agent-runtime` behaviour
- `stitchkit/agent-runtime` `branchConversation` reads a child's events through
  the schema the child manager writes them with, so their usage and stop fields
  (`usage`, `overrun`, `policyName`, `enforced`, `stopDurationMs`) no longer fail
  the branch with `ZodError: unrecognized_keys`: a conversation whose children
  reported usage or were stopped can be branched. A spill is read back and exported through
  the one archive spill schema instead of a looser copy, so a malformed stored
  spill (an `authorization` of `false`) is refused instead of travelling into an
  archive.
  **Affects:** `stitchkit/agent-runtime` AgentRuntimeStore(branchConversation), AgentRuntimeStore(planConversationBranch), createAgentRuntimeStore(branchConversation), createMemoryAgentRuntimeStore(branchConversation), createAgentSpillStore
- `stitchkit/agent-runtime` `createAgentChildManager` no longer writes `stopped`
  over a child that finished while it was being stopped. A host that answers a
  stop by finishing the child resolved its result before the stop returned, and
  `stopChildren` or `interruptChild` then rewrote the finished row to `stopped`,
  dropped its `resultReference` and journalled a second terminal state. A child
  now moves out of `spawned`/`running` in one write transaction that reads and
  updates the row, and the event is appended only when the row moved, on SQLite
  and Postgres, from one process or two; a result that arrived before the stop
  returned is recorded first. A late `recordStepUsage` of an ended child is still
  counted, and its event names the state the row is in rather than `running`.
  **Affects:** `stitchkit/agent-runtime` createAgentChildManager(stopChildren, interruptChild, recordStepUsage)
- `stitchkit/agent-runtime` `interruptChild` and the cleanup of a spawn whose
  record failed ask the child's host to stop within the same stop bound as
  `stopChildren`: a host that never answered held the `interrupt_child` tool and
  `spawnChild` forever, and a host that threw escaped `interruptChild` with the
  child left live. An unconfirmed stop records `lost` with `reason`
  (`stop-timeout`, `stop-failed`, or `unreachable` for a cascade over a child this
  process cannot reach), not `stopped`; `waitChild` resolves once a stop has
  recorded how the child ended — `stopped`, or `lost` for a host that did not confirm
  or could not be reached — also for a waiter that came before the stop, such as the
  `subagent` tool, without waiting for a host that never reports a result, and a
  failed spawn cleanup rejects with an `AggregateError` of the record
  failure (also its `cause`) and each cleanup failure. A child-budget stop asks the
  child's stop policy once within the bound (a policy that threw or timed out was
  asked again, doubling the wait), and its journal entry says `enforced` as the
  stop ended. A child-budget stop the host confirms records the child `stopped`, as
  an interrupt does: `recordStepUsage` returned `enforced: true` and left the row
  `running`, so the child held its place under `maxActiveChildren` until its host
  reported a result, and the next spawn was refused. Stops that meet on one child
  while its host is answering — an interrupt and the parent's cascade, a budget stop
  and either — share one delivery: the host is asked once and each records the same
  outcome, where a second stop asked the host again and a quick refusal of it could
  record `lost` over a stop still being confirmed.
  **Affects:** `stitchkit/agent-runtime` createAgentChildManager(interruptChild, spawnChild, stopChildren, waitChild, recordStepUsage), agentChildBudgetStopPolicy(behaviour), createAgentChildTools(behaviour)
- `stitchkit/agent-runtime` `createAgentChildManager` stops a child whatever point of
  its spawn the parent's stop meets. `stopChildren` found a child whose row was
  written but whose handle was not yet held and recorded it `lost` (`unreachable`)
  while it kept running and spending; earlier still — while the spawn checked the
  limit, asked `remainingBudget` or read the seed history — it did not see the child
  at all, and the spawn went on to start it. A spawn is now visible to a stop from its
  first line: stopped before the host is asked to start the child, `spawnChild`
  rejects and no child exists; stopped after, the child is stopped through
  `stopPolicy` as soon as its handle is held and `spawnChild` returns the state that
  stop recorded. `stopChildren` waits for a spawn in flight within the stop bound. The
  `subagent` and `subagent_fork` tools of a run whose signal has aborted refuse before
  spawning.
  **Affects:** `stitchkit/agent-runtime` createAgentChildManager(spawnChild, stopChildren), createAgentChildTools(behaviour)
- `stitchkit/agent-runtime` `createAgentChildManager` keeps one blocking relay queue
  per parent. There was one queue for every parent, so a child host that never
  answered held `listChildBlocking` and `respondToChildBlocking` of every other
  parent too.
  **Affects:** `stitchkit/agent-runtime` createAgentChildManager(behaviour)
- `stitchkit/agent-runtime` a streaming tool (`async *execute`) records one
  `tool-result` and one `completed` tool status — its final value. Each
  intermediate value was persisted as another result of the same call. Under
  `stepBarriers.toolDependencies` an `execute` that returns a promise of an async
  iterable ends in its last value too, whether or not the call waited for another.
  **Affects:** `stitchkit/agent-runtime` createAgentRuntime(behaviour)
- `stitchkit/cli` a value piped on stdin into a positional field
  (`commandSettings.<command>.positionals`) that the field cannot take (`---`,
  `--hello`, or `abc` for a number) is refused with exit code `2` on native,
  managed and discovered commands alike, instead of an uncaught
  `CliArgumentError`.
  **Affects:** `stitchkit/cli` createCli
- `stitchkit/cli` a field declared with `.readonly()` parses and shows as the
  schema it wraps — a boolean is a flag, a number is coerced, a view column is
  found — as it does without `.readonly()`, and `--no-<name>` sets a boolean
  `<name>` to `false` only when no field is itself named `no-<name>`.
  **Affects:** `stitchkit/cli` createCli, createCliInvoker, parseCliArgs
- `stitchkit` `createSessionCredentials().login()` whose `storage.write()` fails
  or times out leaves no session behind: the scope is cleared, its timers are
  stopped and `read()` no longer returns credentials that were never stored. A
  `login()` or `logout()` that replaced the operation in the meantime is left
  as it is. Storage is cleared too, of the stored session the login replaced, so
  a restart no longer restores the previous account the app saw signed out (what
  `login()` rejects with when that clear fails too is under ⚠️ Breaking changes).
  **Affects:** `stitchkit` createSessionCredentials, SessionCredentials(login)
- `stitchkit`, `stitchkit/http` a long-lived caller signal no longer collects one
  listener per request on React Native, whose `AbortSignal.any` keeps its
  listeners until a source aborts. A request's link to the caller is released when
  the call settles, a stream's when the stream ends, the session refresh
  deadline's when the exchange settles. A caller abort still ends a stream or raw
  body that outlived its open.
  **Affects:** `stitchkit` createClient(behaviour), createHttpClient(behaviour), createSessionCredentials(refresh); `stitchkit/http` createClient(behaviour), createHttpClient(behaviour)
- `stitchkit/tools/mcp` runtime tools take the surface's `flattenUnionInput` on
  MCP, as contract tools do: `buildMcpServer` / `createMcpHandler` prepared
  runtime tools (discovered connection tools included) without it, so a
  discriminated union in a runtime tool's input was listed as `oneOf` while
  `buildSurfaceManifest` showed it flattened.
  **Affects:** `stitchkit/tools/mcp` buildMcpServer, createMcpHandler
- `stitchkit/tools/mcp` the `requireTypedProperties` refusal that recommends
  `z.json()` now says that its schema refers to itself and that a surface whose
  model provider refuses recursive schemas also sets `inputRecursionDepth`.
  **Affects:** `stitchkit/tools/mcp` validateMcpSchemas, createMcpHandler, mountMcp
- `stitchkit/server`, `stitchkit/node` `createUnixClientTransport` rejects a call
  with `UNIX_CLIENT_CLOSED` when `close()` lands while the request body is being
  read (`not-dispatched`, nothing is sent) or after the request went out
  (`response-received`), on Bun and Node. It checked `closed` only before reading
  the body and sent the request anyway.
  **Affects:** `stitchkit/server` createUnixClientTransport; `stitchkit/node` createUnixClientTransport
- `stitchkit/files` `createChunkSpool` publishes a spool file once through the
  atomic writer with mode `0o600`, and a failure to remove its staging file no
  longer replaces the outcome of the publish.
  **Affects:** `stitchkit/files` createChunkSpool
- `stitchkit/telegram/html` parses markup in time linear in its length and no
  longer overflows the stack on deep nesting: `sanitizeTelegramHtml` of 16 000
  nested `<b>` threw `RangeError`, and a tag with a long run of spaces, a long
  run of line breaks, or thousands of open `<span>`s took seconds. An element
  nested more than 32 deep keeps its words and loses its tag. `splitTelegramHtml`
  and `truncateTelegramHtml` measure the tree once instead of walking and
  re-measuring it for each part, so a long text cut into many parts no longer
  takes time that grows with both (400 000 characters of markup cut at 64: 2.4 s →
  0.17 s). The parts are unchanged.
  **Affects:** `stitchkit/telegram/html` parseTelegramHtml, sanitizeTelegramHtml, splitTelegramHtml, truncateTelegramHtml, checkTelegramHtml
- `stitchkit/telegram` `stitchkit/telegram/grammy` `stitchkit/files` `stitchkit/tools`
  `stitchkit/tools/connections` `stitchkit/agent-runtime` a signal aborted without a
  reason fails a wait with an
  `AbortError`, never with `undefined` or a substitute error: in `telegramOutboundBudget`
  and `callTelegramBotApi`, the grammY `telegramBudgetTransformer`
  (`'The operation was aborted'`, was `'This operation was aborted'`), the managed file
  boundary, `withExclusiveLock` (also while its machine identity command runs), the
  view-file tool (was the read error) and agent-runtime compaction.
  `createTelegramBotTransport` parsed the bytes received so far as the answer; it now
  rejects with an `AbortError`. An MCP connection over SSE closes an aborted request's
  session with the signal's reason, an `AbortError` when it has none, instead of a
  generic session-closed error. A platform `AbortController` always gives a reason,
  so only a hand-made signal-like object sees this.
  **Affects:** `stitchkit/telegram` telegramOutboundBudget(behaviour), callTelegramBotApi(behaviour), createTelegramBotTransport(behaviour); `stitchkit/telegram/grammy` telegramBudgetTransformer(behaviour); `stitchkit/files` createManagedFileBoundary(behaviour), withExclusiveLock(behaviour); `stitchkit/tools` defineViewFileTool(behaviour), mountViewFile(behaviour); `stitchkit/tools/connections` defineMcpClientConnection(behaviour); `stitchkit/agent-runtime` behaviour
- `stitchkit/observability` `createSpooledSink`: a record written while `recover()`
  ran and refused by the store was dropped from memory when the replay finished, so
  the next record of its group could reach the store first; it now stays undelivered
  behind what the file still owes. A spooled spend ledger shares the spool and keeps
  the same order.
  **Affects:** `stitchkit/observability` createSpooledSink(behaviour)
- `stitchkit/application` a managed schedule whose period, first delay or drain
  deadline is past 2147483647 ms waits for it in steps of that ceiling instead of a
  timer that fired at once — `createManagedSchedule({ everyMs })` of more than 24.8
  days used to tick at once.
  **Affects:** `stitchkit/application` createManagedSchedule(everyMs, startAfterMs)
- `stitchkit/application` the application kernel waits for a force deadline — the
  grace period plus the force timeout — in steps of the longest a timer holds. With
  both budgets near 2147483647 ms their sum fired at once and aborted the close of a
  startup rollback, a restart, or the force of a shutdown forced by its signal, before
  either budget had run.
  **Affects:** `stitchkit/application` createApplication(behaviour)
- `stitchkit` `stitchkit/http` `uploadInChunks` doubles its retry pause up to
  2147483647 ms instead of past it, where the timer fired at once and the repeats of a
  part ran back to back.
  **Affects:** `stitchkit` uploadInChunks(retryDelayMs); `stitchkit/http` uploadInChunks(retryDelayMs)
- `stitchkit/tools/mcp` `stitchkit/server` the request line of an MCP endpoint
  (`createMcpHandler` mounted by `createMcpHttpRoute`) logs the `405` it answers to
  the `GET` that opens a Streamable HTTP event stream, and to the `DELETE` that ends
  a session, at `info` instead of `warn`: the protocol names `405` as the answer
  "not offered here" and the official client carries on. The handler marks such a
  response and the line reads the mark, never a path or method, so the `401` of a
  missing token, a `405` to any other method and every other `4xx` stay `warn`, and
  a `5xx` stays `error`; the line's format and fields are unchanged, on the built-in
  sink and on `logging.logger`.
  **Affects:** `stitchkit/tools/mcp` createMcpHandler(behaviour), createMcpHttpRoute(behaviour); `stitchkit/server` createServer(behaviour), createHandler(behaviour); `stitchkit/node` createHandler(behaviour); `stitchkit/handler` createHandler(behaviour)

### Security

- `stitchkit/agent-runtime` the child and schedule tools act only for the conversation of
  the run that called them. They took the conversation from the model's input, so a model
  that knew another conversation's ID could spend that conversation's child budget,
  message or interrupt its children and place or cancel its schedules; the state and event
  search tools read a conversation nothing tied to the run. The change and its migration
  are the breaking item on `createAgentChildTools` above
  ([migration](docs/guide/upgrading.md#runtime-tools-take-the-run)).
  **Affects:** `stitchkit/agent-runtime` createAgentChildTools, createAgentScheduleTools, createAgentStateTools, createAgentEventSearchTools
- `stitchkit/server` and `stitchkit/node` a unix socket is bound and dialled only inside a
  directory its own user owns, and a client connects only to a socket with that owner. A
  socket in a shared directory such as `/tmp` could be replaced by another user, who then
  received the requests or answered them. The change and its migration are the breaking
  item on `createServer({ unix })` above
  ([migration](docs/guide/upgrading.md#unix-socket-ownership-checks)).
  **Affects:** `stitchkit/server` createServer, createUnixClientTransport; `stitchkit/node` createUnixClientTransport

## [0.126.0] - 2026-11-21

### ⚠️ Breaking changes

**Who must act:** every server that passes `read` to `createWatchHub`
([migration](docs/guide/upgrading.md#watch-read-request)), and authors of a hand-written
agent store that branches on its own and runs the conformance kit
([migration](docs/guide/upgrading.md#branch-conformance-application-files)).

- `stitchkit/application` `createWatchHub` passes `read` one request object
  with a per-read `signal`. A shared read kept running after its last subscriber
  left, and a subscriber arriving before it settled received its stale answer as
  current. The signal aborts when the last subscriber leaves or the hub closes;
  an aborted read's outcome is dropped without an `unavailable` state, a log line
  or backoff, and the next read of the key starts after it settles.
  `read: (operation, args, scope) => …` → `read: ({ operation, args, scope, signal }) => …`.
  → ADR 0297
  **Affects:** `stitchkit/application` createWatchHub(read), WatchHubConfig(read)
- `stitchkit/agent-runtime/testing` `runAgentStoreConformance` checks
  application-owned file parts when a store implements `branchConversation`: a
  declared `applicationFiles` reference must reach the branch under its destination
  reference, and an undeclared one must refuse before any write. A hand-written store
  that branches on its own must accept the new field; stores built on the shipped
  planner pass unchanged. See the
  [migration](docs/guide/upgrading.md#branch-conformance-application-files). → ADR 0298
  **Affects:** `stitchkit/agent-runtime/testing` runAgentStoreConformance

### Added

- `stitchkit/server` decides CORS per request origin. `cors.origin` may be a
  function answering each exact origin with `{ credentials: true }`,
  `{ credentials: false }` or `false`, sync or async, so a server can allow
  partner pages without cookies beside its own pages with them. The answer is
  reached once per request and used by every exit, every response varies by
  `Origin`, and a failing or malformed answer grants nothing and runs nothing.
  A `safelistedBody` text body is read only from an origin granted with
  credentials. Types `CorsOriginPolicy` and `CorsOriginDecision`. → ADR 0299

### Fixed

- `stitchkit/application` `createWatchHub` keeps the pause after a failed read
  across subscriber churn. A subscriber that left and returned while the source
  was down got a new read at once, at the rate of its reconnects instead of the
  backoff. The pause now belongs to the key: the returning subscriber is told the
  known state and waits out the rest, an abandoned read does not reset the count,
  and a failed key is kept until its pause ends. → ADR 0297
  **Affects:** `stitchkit/application` behaviour
- `stitchkit/agent-runtime` `branchConversation` takes `applicationKeys`. A
  conversation whose tool output or message metadata held the application's own
  `messageId`, `reference` or another name the runtime reserves for its
  references could not be branched at all. Declared names cross as data; a
  declared key whose value names a source identity still refuses, and the order
  of `applicationKeys` and `applicationFiles` no longer changes the request
  fingerprint. → ADR 0298
  **Affects:** `stitchkit/agent-runtime` BranchAgentConversationInputSchema, BranchAgentConversationInput; `stitchkit/agent-runtime` behaviour
- `stitchkit/process` confirms a stopped process group with the kernel before
  taking a process-table snapshot. Every stop of a group spawned `ps` once, which
  took about 30 ms on an idle host and outlasted a short cleanup budget on a busy
  one, failing the command with `COMMAND_CLEANUP` after its work had succeeded.
  **Affects:** `stitchkit/process` behaviour; `stitchkit/agent-runtime/coding-tools` behaviour
- `stitchkit/agent-runtime` branches and restores conversations whose file parts
  reference files the application stores. Every file part was read as a runtime
  spill, so an uploaded image refused the whole branch with `Branch contains a
  foreign or missing spill reference`. `branchConversation` takes
  `applicationFiles`, each `{ reference, destinationReference }` naming the
  reference the host already granted the destination; an undeclared file part
  still refuses, now with `Branch contains a foreign or missing file reference`.
  → ADR 0298
  **Affects:** `stitchkit/agent-runtime` BranchAgentConversationInputSchema, BranchAgentConversationInput; `stitchkit/agent-runtime` behaviour

## [0.125.0] - 2026-11-19

### ⚠️ Breaking changes

**Who must act:** CLI authors who named a command after a framework option, and callers who
place framework flags before a native command in a CLI with a managed command factory and no
default command. See the [migration](docs/guide/upgrading.md#cli-framework-option-command-names).

- `stitchkit/cli` reserves framework option spellings as shell command names.
  A declared command such as `--quiet` could otherwise make an existing script
  run a different handler. Rename it and update its callers:
  `app --quiet inspect` → `app quiet-mode inspect`. In a CLI with a managed
  factory and no default command, put a native command first:
  `app --quiet whoami` → `app whoami --quiet`. The former order now reports
  the ambiguity before a handler or factory runs. → ADR 0296
  **Affects:** `stitchkit/cli` createCli, routeCliArgv

### Fixed

- `stitchkit/cli` accepts framework flags before an explicit command on CLIs
  without a default command. For a static CLI, `app --quiet status --json`
  and `app status --quiet --json` run the same command with the same settings.
  A command name or application option between `--dry-run` and a positional
  `false` keeps the preview active, including on CLIs with a default.
  On a named command, `--schema false` and `--help false` now allow execution
  just like their inline forms.
  **Affects:** `stitchkit/cli` routeCliArgv, createCli

## [0.124.5] - 2026-11-19

### Fixed

- `stitchkit/cli` honours `--quiet` for the default sole-profile notice, including
  when profile selection happens before command discovery. Profile errors still
  report their cause and exit code.
  **Affects:** `stitchkit/cli` behaviour

## [0.124.4] - 2026-11-18

### Fixed

- `stitchkit/cli` help names the format of an argument discovered from a server:
  `<string> [uuid]`. A served `"format": "uuid"` arrives with a `"pattern"`, and
  the schema restored from the two was written back as a conjunction of patterns
  with no `format`, so help printed `[all of: string [pattern /…/] & string
  [pattern /…/]]`. A format the reader has no check for was lost outright:
  `time`, `idn-email`, `iri`, `json-pointer`, and `uri-reference` came back as
  `uri`. A discovered schema now keeps every `format` as its server spelled it,
  and its patterns as they were served, in help, `--schema`, a re-served MCP tool
  list, agent tools and manifests; the digest of a discovered surface with such
  fields changes once.
  **Affects:** `stitchkit/cli` behaviour; `stitchkit/tools/connections` behaviour
- `stitchkit/tools` writes `"format"` for a string whose format is followed by a
  pattern — `z.uuid().regex(…)`, `z.email().regex(…)` — in MCP tool lists, agent
  tools, manifests and OpenAPI; before, the document carried the format's
  expression and the pattern under `allOf` and no name. The name is written where
  it says all the check does, and the expression it implies is left out; a check
  narrower or wider than its name (`z.uuidv4()`, `z.guid()`) keeps the document
  it had. A surface digest over such a field changes once.
  **Affects:** `stitchkit/tools` behaviour; `stitchkit/server` behaviour

## [0.124.3] - 2026-11-18

### Added

- `stitchkit/telegram/screens` has a view content for rich messages with local files:
  `{ richUpload: { contentKey, build } }` (`RichUploadViewMessage`). grammY uploads the
  files on send and on content edits, and an unchanged content key keeps them in place
  across renders. `rich` keeps the Bot API's inline type.

### Fixed

- `stitchkit/telegram/screens` preserves the previous menu when Telegram refuses to
  send its replacement, and its original buttons still work. After a failed display
  `stay()` from `onError` delivers its toast and notices without drawing the refused
  view again. A toast that comes after the press was answered is said in the chat: a
  remark under the menu in a private chat, an ephemeral message to the user who
  pressed in a group. `screens.open` that fails inside a handler rejects there, and
  `onError` hears it once with the handler's trigger.
  **Affects:** `stitchkit/telegram/screens` behaviour
- `stitchkit/cli` help names the format of a string argument (`<string> [uuid]`,
  `[email]`, `[uri]`, `[date-time]`) and prints the pattern of any other shaped string
  (`[pattern /^[a-z]+$/]`). A formatted string used to print as a bare `<string>`, and
  the caller learned the format from the server's refusal.
  **Affects:** `stitchkit/cli` behaviour

## [0.124.2] - 2026-11-17

### Fixed

- `stitchkit`, `stitchkit/http` — **a streaming endpoint reads the response of another runtime's
  fetch.** The typed client refused any response that was not the global `Response` class with
  `Streaming endpoint did not return a Response`, so a `ClientFetch` built on `expo/fetch` in React
  Native — whose `FetchResponse` is its own class — never read a stream, and the bare-fetch client
  failed on it with a `TypeError`. Both client paths now take a response by its shape, a `body`
  with `getReader()`, and both refuse one without a readable body with that same error.
  `parseNDJSON`, `parseSSE` and `readBoundedBody` recognise a source by its shape as well: a
  reader, then `Symbol.asyncIterator`, else the response's `body`; a response with no `body` at
  all is a `TypeError` that says so.
  **Affects:** `stitchkit` createClient(stream), createClients(stream), parseNDJSON, parseSSE, readBoundedBody; `stitchkit/http` createClient(stream), createClients(stream), readBoundedBody

## [0.124.1] - 2026-11-17

### Added

- `stitchkit/tools/connections` — **an idle deadline: a slow link that keeps delivering is not a
  dead one.** `limits.discovery.idleTimeoutMs` and `limits.call.idleTimeoutMs` end an operation
  when nothing has arrived for that long; the response headers and every body chunk restart it,
  inside the operation's total `timeoutMs`. The failure is `ConnectionTimeoutError` with
  `deadline: 'idle'` and `timeoutMs` the idle limit; its tool projection keeps
  `reason: 'deadline-exceeded'` and adds `details.deadline`. New types `ConnectionDeadline` and
  `ConnectionTimeoutContext` (the constructor's third argument). → ADR 0293
- `stitchkit/tools/connections` — **a stored catalog is mounted while it is the server's.**
  `defineMcpClientConnection({ catalog: { load, store } })` compares the catalog stamp a
  Stitchkit server sends with its `initialize` answer against the stored `tools/list` result
  and mounts the stored one when they match, so an unchanged catalog costs no transfer. A
  changed catalog or another surface lists and stores again; a listing is stored only when every
  tool in it carries the announced stamp, so a rolling deploy cannot store another build's
  catalog; a failing store is a miss, never a mount failure. New types
  `McpConnectionCatalogStore` and `McpConnectionCatalogEntry`. → ADR 0293
- `stitchkit/tools/mcp` — **`createMcpHandler` sends the served surface's catalog stamp as the
  `stitchkit-catalog` response header**, on `initialize` included; a handler with `rawTools`
  sends none. → ADR 0293
- `stitchkit/cli` — **`applyCliUpdate({ partialPath })` continues an interrupted download.** It
  appends to the part, records the URL, the build's digest and the server's validator beside it,
  and asks for the rest with `Range` and `If-Range`; a continued file that fails decoding, size
  or digest is discarded and downloaded once more from zero, and a lock refuses a second update
  into the same part. `idleTimeoutMs` (default 30 seconds) ends a silent download. → ADR 0293

### Changed

- `stitchkit/tools/connections` — **MCP discovery with no declared deadline allows 300 seconds
  in total and 30 seconds of silence**, instead of 30 seconds in total: a catalog of a few hundred
  tools takes minutes on a slow link, and a dead one still fails after 30 seconds of silence. A
  declared connection-level or discovery `timeoutMs` keeps meaning exactly what it did, with no
  idle deadline unless one is declared too; a call keeps 30 seconds and no idle deadline.
  → ADR 0293
  **Affects:** `stitchkit/tools/connections` behaviour
- `stitchkit/cli` — **`applyCliUpdate` with no declared `timeoutMs` downloads within 30 minutes
  and 30 seconds of silence**, instead of 120 seconds in total; a declared `timeoutMs` keeps
  meaning what it did. → ADR 0293
  **Affects:** `stitchkit/cli` behaviour

### Fixed

- `stitchkit/tools/mcp` — **the catalog stamp covers a tool's MCP Apps `ui` resource**, which
  `tools/list` publishes; a changed resource left the digest unchanged. Every stamp moves once.
  **Affects:** `stitchkit/tools/mcp` behaviour

## [0.124.0] - 2026-11-17

### ⚠️ Breaking changes

**Who must act:** code that builds or reads an `image` or `audio` block of `McpMediaContentSchema` with a `name` — a tool that returns such a block, or a reader of a `defineViewFileTool`, `mountViewFile` or `resolveMedia` result. See the migration: [media-block-file-name](docs/guide/upgrading.md#media-block-file-name).

- `stitchkit/tools`, `stitchkit/tools/contract` — **the file name of an image or audio block
  lives in its `_meta`, and the block has no `name`.** MCP's `ImageContent` and `AudioContent`
  declare no file name, and the MCP server SDK drops a field they do not declare from `content`
  before a result is sent: the `name` added in 0.123.7 reached `structuredContent` and an Agent,
  and never a host reading `content` or a caller of the raw `mountViewFile`. A block of
  `McpMediaContentSchema` is now the protocol's block field for field — `type`, `data`,
  `mimeType`, `annotations`, `_meta` — and the name is `_meta['stitchkit/fileName']`, exported
  as `MCP_FILE_NAME_META_KEY`. `defineViewFileTool`, `mountViewFile` and `resolveMedia` set it;
  the handler output, the Agent result, `structuredContent` and MCP `content` carry the same
  block. A `name` on a block is not read any more: the schema drops it, and a TypeScript object
  typed `McpMediaContent` does not compile with it.
  Before: `{ type: 'image', data, mimeType, name: 'shot.png' }`. After: `{ type: 'image', data, mimeType, _meta: { [MCP_FILE_NAME_META_KEY]: 'shot.png' } }`.
  [migration](docs/guide/upgrading.md#media-block-file-name). → ADR 0292
  **Affects:** `stitchkit/tools` McpMediaContentSchema, McpMediaContent, ViewFileOutputSchema, ViewFileOutput, defineViewFileTool, mountViewFile, resolveMedia; `stitchkit/tools/contract` McpMediaContentSchema, McpMediaContent, ViewFileOutputSchema, ViewFileOutput

### Fixed

- `stitchkit/cli` — **`--output-dir` saves the media of a raw `mountViewFile` under its source
  name through an MCP connection.** That result has no `structuredContent`, so the name the
  block lost on the wire left the file named `image-<sha256>.png`. The CLI reads the name where
  the block now carries it, `_meta['stitchkit/fileName']`.
  **Affects:** `stitchkit/cli` behaviour

## [0.123.7] - 2026-11-17

### Added

- `stitchkit/cli` — **`--output-dir` saves the files a result carries inline and prints links
  to them.** The blocks of a successful result's top-level `content` that hold a file — `image`
  and `audio` of `McpMediaContentSchema`, and an embedded `resource` of any type with `blob` or
  `text` (a PDF, a spreadsheet, a CSV) — are saved without a `download` callback, in the same
  batch, pinned directory and atomic contained writer as URL downloads. This covers a
  `defineViewFileTool` result and a tool mounted through MCP. A part of any other shape is left
  alone. A media block's `name`, or the last path segment of a resource's `uri`, supplies the
  file's basename; a block that names no file is `<type>-<sha256 of its bytes><extension>`.
  Canonical base64 is validated and `maxDownloadBytes` is checked before the bytes are
  allocated, one file at a time. On stdout each saved block becomes
  `{ type: 'resource_link', uri: 'file://…', name, mimeType, size }`, so the bytes are not
  printed again; a block that could not be saved keeps its bytes and the exit is `1`. A result
  policy still receives the operation's own result. A result with no media prints and exits as
  it does without the flag, and stderr says that nothing was saved — so `--output-dir` on a CLI
  without a `download` callback runs the command instead of refusing it with exit `2`.
  [guide](docs/guide/cli.md#saving-result-media). → ADR 0291

- `stitchkit/tools`, `stitchkit/tools/contract` — **An image or audio block carries the file
  name of its source.** `McpMediaContentSchema` gains an optional `name` on its `image` and
  `audio` blocks. `defineViewFileTool`, `mountViewFile` and `resolveMedia` set it: a managed
  file keeps its own name, a URL takes its download name — the path's base name with the body's
  extension. The name travels inside the block, over MCP as well. A download whose body is
  `audio/mp4` is named `.m4a`.

### Fixed

- `stitchkit/cli` — **Two `--output-dir` files with one name do not replace each other.** A
  `download` callback that named two different files alike left the last one on disk while both
  printed `saved`. A name is written once per batch: the same bytes again are one file,
  different bytes fail that file with `another file of this batch is already saved as "<name>"`
  and exit `1`, and the first file stays.
  **Affects:** `stitchkit/cli` behaviour

- `stitchkit/cli` — **A `maxDownloadBytes` that is not a positive safe integer is refused when
  the CLI is created**, with the shared limit message that ends in the value received. A
  fractional, zero, negative or non-finite cap used to reach the first download.
  **Affects:** `stitchkit/cli` createCli(maxDownloadBytes)

- `stitchkit/files` — **Reclaiming a dead owner's lock never removes a live one.** A reclaimer
  judged the lock's record, then removed the file by its inode number. If the judged owner
  released in between and a new holder created the lock on the freed inode, the live lock was
  removed and two processes held it at once — seen under load when several processes recovered
  a lock and its reclaim guard together. The reclaimer now keeps a descriptor open on the judged
  file, so its inode cannot be reused, and removes it only while the name still holds that file
  with the judged record; a lock replaced meanwhile refuses the reclaim and is waited for.
  **Affects:** `stitchkit/files` withExclusiveLock(behaviour)

## [0.123.6] - 2026-11-16

### Added

- `stitchkit/telegram/grammy` — **`telegramWidgetApi(api)`: the Bot API 10.4 widget methods over
  the client a bot already has.** `sendWidget`, `editMessageWidgetData` and `answerWidgetQuery`
  take their Bot API parameters and `{ signal }`, and go through the client's `api.raw`, so every
  transformer of that client runs them: with `telegramBudgetTransformer` installed a send or an edit
  spends one message of the token's budget and an answer waits for none. No second client, limiter
  or retry. Input over Telegram's byte limits throws `ZodError` before any request; an already
  aborted signal throws `TelegramNotDispatchedError`; a request is handed on once; `message is not
  modified` on an edit is success; an unexpected successful answer is an error whose outcome is
  unknown. The public surface ceiling of `stitchkit/telegram/grammy` moves from 1 to 7 names for
  the function, its interface, the three parameter types and the call options.
  [guide](docs/guide/telegram.md#widgets)

- `stitchkit/telegram` — **Widget limits and shapes.** `TELEGRAM_WIDGET_LIMITS`, the byte-counted
  `TelegramWidgetHtmlSchema` (1–32768 bytes, at most 4096 after the runtime's zlib at level 9 — an
  estimate of Telegram's, so keep a margin) and
  `TelegramWidgetDataSchema` (0–1024 bytes; NUL and unpaired surrogates refused, `''` is a value),
  `TelegramWidgetMessageSchema` for the sent message and `TelegramWidgetQuerySchema` for
  `Update.widget_query`, both parsed loosely so fields Telegram adds pass through.
  `parseTelegramWidgetQuery` returns the id of a query that does not parse, so it can be refused
  instead of left to time out. The public surface ceiling of `stitchkit/telegram` moves from 107 to
  116 names for the limits, four schemas, their three types and the parser.

## [0.123.5] - 2026-11-13

### Fixed

- `stitchkit/telegram` — **Widget sends and message widget data edits spend the outbound
  budget.** `sendWidget`, `sendSharedWidget` and `editMessageWidgetData` each cost one message
  under `telegramOutboundBudget().run`, share the send schedule and apply the existing 429
  pause policy. An inline widget edit without a chat pauses the token on 429. `answerWidgetQuery`
  and `editSharedWidgetData` remain free; the budget never retries a call.
  **Affects:** `stitchkit/telegram` telegramOutboundBudget, TelegramOutboundBudget(run)

- Tests — settle the manual clock's rejected advance before asserting its callback error,
  and verify that a subsequent advance runs the remaining timer after the failure.

## [0.123.4] - 2026-11-12

### Added

- `stitchkit/files` — **`bindUnixSocket({ path, mode }, bind)`: a unix socket that exists only
  with its mode.** `bind(2)` takes a socket's rights from the umask and accepts no mode, so `chmod`
  after `listen` leaves `0755` on disk until it runs, and a process watching the path sees it even
  with `chmodSync` on the next line. The function narrows the umask to exactly `mode` for the one
  synchronous `bind(path)` — `Bun.serve({ unix: path })` or a `node:http`/`node:net`
  `listen(path)` — and restores it in `finally`. The path must be free beforehand and a socket with
  exactly `mode` afterwards: a failed or late bind and a directory whose default ACL overrides the
  umask are refused, a socket born with other rights is removed first. Services that each kept
  their own "narrow the umask around `Bun.serve`" copy take this one; the `stitchkit/files` budget
  grows by the function and `UnixSocketBinding`.

### Fixed

- `stitchkit/server`, `stitchkit/agent-runtime/sandbox` — **a unix socket with `mode` is born with
  it instead of being narrowed after it exists.** `createServer({ unix: { path, mode } })` listened
  under the process umask and called `chmodSync` next: an observer in another process saw the socket
  `0755` in 9 of 30 starts under umask `022`, and a readiness check that met it in that window
  refused the service. The sandbox HTTP gateway did the same with `await chmod(…, 0o600)`. Both now
  bind through `bindUnixSocket`; the stale-socket probe still runs before the bind, under the
  normal umask. A socket the filesystem would give other rights than `mode` now fails the start
  instead of being published wider.
  **Affects:** `stitchkit/server` createServer(unix); `stitchkit/agent-runtime/sandbox` createBubblewrapSandboxBackend(behaviour)

## [0.123.3] - 2026-11-12

### Added

- `stitchkit/telegram/voice`, `stitchkit/telegram` — **the waveform of a voice message, one format
  for every bot.** `readTelegramVoiceWaveform(pcmPath, { signal })` reads a mono 16-bit PCM side
  copy of a recording in chunks and returns the packed waveform `sendVoice` takes on a local Bot
  API server that accepts one; `readTelegramVoiceWaveformSupport(await bot.api.getMe())` says
  whether the server does (`supports_voice_waveform`, `voice_waveform_version` 1). The levels are
  scaled the way Telegram Desktop scales them — 1.8 × the mean peak, never below a floor — so
  silence stays zero and a quiet recording is not stretched to look loud. The new browser-safe
  entrypoint `stitchkit/telegram/voice` holds the format itself: `packTelegramVoiceWaveform(peaks)`,
  `unpackTelegramVoiceWaveform(waveform)` for a page drawing the bars, and
  `TelegramVoiceWaveformError` with its reasons. Bots that each packed 5-bit levels, read `getMe`
  and scaled the bars their own way now share one implementation; the `stitchkit/telegram`
  budget grows by these two names, and `stitchkit/telegram/voice` starts evolving at nine.

## [0.123.2] - 2026-11-12

### Added

- `stitchkit/http`, `stitchkit` — **a contract client takes arguments once: `bound`.**
  `createClient(contract, http, { bound: { slug } })` returns methods without `slug`: the key
  leaves every method's arguments in the type, and an operation whose every argument is bound is
  called with none (`client.session()`, `client.session.withOptions(options)`). The value travels
  where the caller's argument would — a path parameter, a key `pathPrefix` consumes, the query of
  a `GET` / `DELETE`, a body or multipart field — and reaches only the endpoints that declare the
  key, so nothing is added to a query or body that did not name it. An application with one fixed
  value per client no longer wraps every operation and repeats its input types. The same option
  works in `createClients`, `createScopedClients`, `createUrlBuilder`, `createUrlBuilders` and
  `createScopedUrlBuilders`. `ScopedHttpClient`, `ScopedUrlBuilder`, `ScopedEndpointFn` and
  `ScopedUrlFn` gain an optional third type parameter naming the bound keys, and
  `ContractClientConfig` a second one for the bound object.
  [guide](docs/guide/client.md#bound-arguments)

## [0.123.1] - 2026-11-12

### Fixed

- `stitchkit/files`, `stitchkit/process`, `stitchkit/application`, `stitchkit/telegram` — **the first exclusive lock of a
  process no longer waits on a child process whose end is never reported.** On macOS the first
  acquisition reads the machine identity from `ioreg`, and a liveness probe may ask `ps`. Inside
  `bun test`, Bun's `node:child_process` can lose a child's end under host load; `execFile` then
  called back with neither the output nor its own timeout, and `withExclusiveLock` hung without
  honouring `signal` or `timeoutMs`. Under Bun both commands now start through `Bun.spawn`, and on
  every runtime the 2 s deadline ends the wait itself, whether or not the child's end arrives. A
  `signal` that fires during the identity read ends the acquisition with `LOCK_ABORTED`; nothing is
  published from a read that did not answer, and a cancelled read is asked again by the next
  acquisition.
  **Affects:** `stitchkit/files` behaviour; `stitchkit/process` behaviour; `stitchkit/application` behaviour; `stitchkit/telegram` behaviour

## [0.123.0] - 2026-11-11

### ⚠️ Breaking changes

**Who must act:** HTTP callers and `onError` code maps that read `NOT_FOUND` to mean "no such route" or "no such tool or command", contract-client callers that branch on the router's `METHOD_NOT_ALLOWED`, and applications whose CLI exposes a command with an input field named `schema`. See the migrations: [unknown-operation](docs/guide/upgrading.md#unknown-operation), [cli-schema-option](docs/guide/upgrading.md#cli-schema-option).

- `stitchkit/server`, `stitchkit`, `stitchkit/cli`, `stitchkit/tools/invoker` — **a call no surface
  can route is `UNKNOWN_OPERATION`, not `NOT_FOUND`.** A client built from a newer contract could
  not tell "this server has no such operation" from "the operation found nothing". The server
  answers an unmatched route `404 UNKNOWN_OPERATION` with `details: { method, path }`; a contract
  client reports that and the router's `405` for its own call as `UNKNOWN_OPERATION` with
  `details.operation` (`prefix.key`). The in-process surfaces say the same: an unknown command in
  `createCliInvoker`, an unknown `--wait` target and an unknown name in `createToolInvoker`.
  `NOT_FOUND` is a handler's answer. The CLI exit code stays `4`.
  Before: `error.code === 'NOT_FOUND'` for an unknown route, command or tool. After: `error.code === 'UNKNOWN_OPERATION'`.
  [migration](docs/guide/upgrading.md#unknown-operation). → ADR 0288
  **Affects:** `stitchkit/server` behaviour; `stitchkit` behaviour; `stitchkit/cli` behaviour; `stitchkit/tools/invoker` behaviour

- `stitchkit/cli` — **`schema` is a reserved option name.** `<app> <command> --schema` prints one
  JSON line with the JSON Schema of the command's input and output (`item` for a stream command),
  derived from the operation's Zod schemas, without validating arguments or calling anything. A
  command field named `schema` is therefore a startup error for a contract command and makes a
  runtime-catalogue command unavailable.
  Before: `input: z.object({ schema: z.string() })`. After: `input: z.object({ schemaName: z.string() })`.
  [migration](docs/guide/upgrading.md#cli-schema-option). → ADR 0289
  **Affects:** `stitchkit/cli` behaviour

### Added

- `stitchkit/contract`, `stitchkit/server`, `stitchkit` — **a contract has a fingerprint, and
  a client can read the server's.** `contractFingerprint(contracts)` is a synchronous digest of
  the operations HTTP carries, whole and per operation; annotations and field order do not move
  it. `withContractIdentity(services)` returns the services to mount together with
  `contractIdentityContract`, and `readContractIdentity(contracts, client)` returns both sides as
  a value over HTTP or a Unix socket; Stitchkit compares nothing. The surface ceilings rise for
  these names: `stitchkit/contract` 106 → 110 (`contractFingerprint`, `ContractFingerprintSchema`,
  `ContractFingerprint`, `contractIdentityContract`), `stitchkit/server` 222 → 223
  (`withContractIdentity`), `stitchkit` 237 → 243 (the four contract names it re-exports,
  `readContractIdentity`, `ContractIdentity`).
  [guide](docs/guide/client.md#which-contract-does-the-server-speak). → ADR 0288
- `stitchkit/server` — the router's `405 METHOD_NOT_ALLOWED` carries
  `details: { method, path, allow }`, so a caller can tell it from a `405` a handler throws.
- `stitchkit/files/packaging` — **a client builds into one self-contained file.**
  `buildClientArtifact` bundles an entry module into a single file, writes its SHA-256 beside it,
  refuses a module graph that reaches one of `forbiddenModules` with `ForbiddenModuleError`, and
  can pack an npm archive proven to install and import in an empty directory. The surface ceiling
  rises 10 → 15 for `buildClientArtifact`, `ClientArtifact`, `ClientArtifactOptions`,
  `ForbiddenModule` and `ForbiddenModuleError`.
  [guide](docs/guide/native-io.md#a-client-as-one-self-contained-file).
- `stitchkit/process` — **a contract operation runs in a process of its own.**
  `createOperationProcesses` returns contract handlers (`unary`, `stream`) that execute one call
  per child process: the caller's abort and `timeoutMs` end the process, `maxResponseBytes`
  answers `OPERATION_RESPONSE_TOO_LARGE`, a call beyond `maxConcurrent` answers `OPERATION_BUSY`
  instead of queueing, and a stream delivers items as they are produced. `runOperationProcess`
  is the child side. The surface ceiling rises 15 → 22 for `createOperationProcesses`,
  `runOperationProcess`, `OperationProcesses`, `OperationProcessesConfig`, `OperationCallContext`,
  `OperationProcessIo` and `OperationProcessService`.
  [guide](docs/guide/native-io.md#a-contract-operation-in-a-process-of-its-own). → ADR 0290
- `stitchkit/cli` — **a managed command prints and exit-codes its own result.**
  `CliConfig.results` declares `present` and `exitCode` per command name, with the signatures and
  guarantees of `defineCliCommand`; `defineCliResult(output, policy)` types them against the
  operation's output schema, and a policy typed against another schema is refused at startup.
  `createCliInvoker` applies `exitCode`. The surface ceiling rises 89 → 91 for `defineCliResult`
  and `CliResultPolicy`. [guide](docs/guide/cli.md#the-same-policy-for-a-managed-command). → ADR 0289
- `stitchkit/contract`, `stitchkit/cli` — **a contract stream runs as a command.** A streaming
  endpoint may list `'CLI'` in `expose`; the command prints a line per validated item, formats
  items through `results[command].present`, and cancels the operation when stdout is closed,
  `CliConfig.signal` aborts or `stream.lifetimeMs` passes (exit `7`).
  [guide](docs/guide/cli.md#a-contract-stream-as-a-command). → ADR 0289
- `stitchkit/remote` — `implementRemote` forwards a streaming endpoint as a stream: the proxy
  keeps the contract's `stream` descriptor and its handler yields the remote items, so a proxied
  stream is carried by HTTP and by a CLI command like a local one.

### Fixed

- `stitchkit/cli` — a result written after the reader of stdout has gone (`| head`) is dropped
  and the command exits with its own code; the write is no longer retried through the
  asynchronous stream.
  **Affects:** `stitchkit/cli` behaviour

## [0.122.2] - 2026-11-10

### Fixed

- `stitchkit/agent-runtime` — a deferred tool search carrying `reason: 'inactive_call'` reads its
  query as a tool name only when it is the exact name of a tool on the surface; any other query
  is ranked like an unmarked one, through `search.select` when configured. The whole query was
  taken as a name whenever the field was present, and a model that set the field on a query in
  words received `NO_MATCH` from a catalog holding the tool. The input schema tells the model the
  field is the runtime's to write; that sentence adds about 50 bytes to the search tool's schema,
  which counts toward `activation.maxSchemaBytes`.
  **Affects:** `stitchkit/agent-runtime` behaviour

## [0.122.1] - 2026-11-10

### Fixed

- `stitchkit/tools/mcp` — the MCP server publishes `readOnlyHint: true` for a `GET` tool that
  declared no `readOnlyHint`; it published only declared annotations, so a read was
  indistinguishable from a write to every MCP client. A declared `readOnlyHint` is published as
  written, and a `GET` declaring `destructiveHint: true` gets none. The catalog digest hashes the
  published annotations and moves once on upgrade. A `GET` endpoint with an effect must declare
  `readOnlyHint: false`: a host may run a read-only tool without asking. → ADR 0287
  **Affects:** `stitchkit/tools/mcp` behaviour
- `stitchkit/tools/connections` — `defineMcpClientConnection` carries the annotations a server
  published onto the tools it mounts; it dropped them, so a CLI built over an MCP surface printed
  a read's complete result on a refused view (`--table` with an unknown column) while the same
  command over the contract printed nothing. A hint of the wrong type is dropped and the tool
  stays. The mounted tool is as read-only as its server says it is. → ADR 0287
  **Affects:** `stitchkit/tools/connections` behaviour
- `stitchkit/cli` — a `GET` command declaring `destructiveHint: true` without `readOnlyHint`
  keeps its result on stdout after a refused view; it was treated as a read. → ADR 0287
  **Affects:** `stitchkit/cli` behaviour

## [0.122.0] - 2026-11-10

### ⚠️ Breaking changes

**Who must act:** scripts and agents that read stdout after a managed CLI command exits with `CLI_PRESENTATION_FAILED` when the command is a `GET` endpoint or a tool declaring `annotations.readOnlyHint: true`. Commands with an effect and native `defineCliCommand` presenters change nothing. See the [migration](docs/guide/upgrading.md#read-view-refusal).

- `stitchkit/cli` — **a read withholds its result when the requested view is refused.**
  A misspelled `--table`, `--count-by`, `--sum` or `--sort` field on a command that only reads
  prints nothing to stdout: the diagnostic names the field and the fields that are there, and the
  answer is one corrected call away. A command only reads when its tool declares
  `annotations.readOnlyHint: true`, or declares no `readOnlyHint` and its method is `GET`. A command
  with an effect still prints its complete result, because repeating it would repeat the effect.
  `details.resultOnStdout` states which case occurred.
  Before: `app user_list --table id,nosuchcolumn` → exit `8`, every record on stdout.
  After: exit `8`, stdout empty; `app user_list --table id,name` returns the table.
  [migration](docs/guide/upgrading.md#read-view-refusal). → ADR 0286
  **Affects:** `stitchkit/cli` behaviour

### Added

- `stitchkit/server` — `generateOpenApiDocument({ security })` describes how a caller presents its
  credential: named HTTP bearer, basic or API key (header, query, cookie) schemes become
  `components.securitySchemes`, and each protected operation gets a standard `security`
  requirement, keyed by the scopes the contracts already declare. Generation refuses a protected
  scope with no scheme, naming the operation, instead of advertising it as open. Without
  `security` the document is unchanged. Two new type exports, `OpenApiSecurity` and
  `OpenApiSecurityScheme`, raise the `stitchkit/server` surface ceiling from 220 to 222 so a host
  can type its scheme table. [guide](docs/guide/server.md#security-schemes--security)
- `stitchkit/agent-runtime` — a long tool tells the agent's screen what it is doing. What a
  handler reports through `ctx.reportProgress` under the agent runtime becomes a transient
  `tool-progress` event of the run (`AgentToolProgressEventSchema`) with the call's `callId`; it
  was a no-op there, so the run showed `started` and nothing else until the result. The model
  still reads only the tool's result. Messages are cut to `AGENT_TOOL_PROGRESS_MESSAGE_MAX`,
  reports of one call closer than 250 ms are dropped, and nothing is published after the call
  settles. In `stitchkit/agent-runtime/browser`, `reduceAgentControlEvent` keeps each running
  call's last report in `transientByRun[runId].tools` (`AgentRunTransient`,
  `AgentToolActivity`) and drops it on the call's terminal status. A reducer or `switch` written
  by hand over `AgentRuntimeEvent` sees one more `type`. The surface ceilings move from 373 to 374
  (`stitchkit/agent-runtime`) and from 92 to 96 (`stitchkit/agent-runtime/browser`) for these
  names. [guide](docs/guide/agent-runtime.md)

## [0.121.0] - 2026-11-09

### ⚠️ Breaking changes

**Who must act:** hosts that build a complete `AgentCodingToolLimits` value, read exact `list_directory`, `glob` or `search_files` outputs, rely on a symlink `run_command` cwd or on `glob` returning no paths for a missing `path`, or send search regexes with named backreferences or counted repetition above 1,000. A host mounting the coding tools with partial limits and ordinary queries changes nothing. See the [migration](docs/guide/upgrading.md#bounded-coding-search).

- `stitchkit/agent-runtime/coding-tools` — **search reports its coverage and bounds traversal before reading.**
  `search_files` prunes incompatible glob branches before authorization/open, streams matches,
  honors cancellation and bounds directory opens, entries, total content bytes, elapsed time and
  the entire serialized result. `coverage` distinguishes a complete empty result from denied,
  unreadable, cancelled or limited work. Directory errors carry a relative path, operation and code.
  Regex searches keep JavaScript syntax, modifiers and Annex B forms. A line whose backtracking
  work, with repetition capped at the line's length, stays within 2^24 steps runs natively; any
  other line runs on a cached linear automaton that observes the deadline inside the line (ten to
  forty times slower than native matching, with no catastrophic case). Named backreferences,
  counted repetition above 1,000 and, for patterns that need the automaton, more than 16,384 automaton states,
  65,536 construction steps or 4,194,304 overlapping character-set memberships now refuse beside numbered backreferences and
  lookaround; an invalid pattern's refusal carries the engine's reason.
  Before: `{ query: '(?<w>a)\\k<w>', regex: true }` → after: `{ query: '(a)a', regex: true }`.
  A `glob` path or `run_command` cwd that is missing, a file or a symlink refuses with
  `NOT_FOUND`/`BAD_REQUEST` and a hint, as `list_directory` does; a missing `glob` path used to
  return no paths.
  Hosts constructing a full
  `AgentCodingToolLimits` value add the five search ceilings; partial `limits` use finite defaults.
  [ADR 0285](docs/decisions/0285-search-bounds-the-work-before-reading.md),
  [migration](docs/guide/upgrading.md#bounded-coding-search).
  List and glob use the same budgets and coverage, including bounded canonical spelling checks;
  list raw enumeration respects maxListEntries and glob patterns have a 4,096-unit ceiling.
  Every filesystem tool pins root before either policy; an ordinary command enters its pinned
  cwd through the descriptor's `/proc` link on Linux and through an isolated fchdir guard on
  macOS. Symlink cwd descendants refuse; custom sandbox launchers own cwd capture.
  **Affects:** `stitchkit/agent-runtime/coding-tools` createAgentCodingTools, AgentCodingToolLimitsSchema, AgentCodingToolLimits; `stitchkit/agent-runtime/coding-tools` behaviour

### Fixed

- `stitchkit/process` — **`timeoutMs` counts from the moment the command started.** A guarded
  command (`ownerLoss: 'terminate'`) starts its guard first; that start, tens of milliseconds, used
  the command's own budget, so a short budget timed out a command that never got to run. The
  guard's start is now bounded by `timeoutMs` or 5 seconds, whichever is longer.
  **Affects:** `stitchkit/process` behaviour
- API reference export tables are checked against each actual entrypoint in both directions.

## [0.120.0] - 2026-11-05

### ⚠️ Breaking changes

**Who must act:** code importing the MCP server, `mountAgent` or `createToolkit` from `stitchkit/tools`. Code that imports only the registry, tool names, runtime and native tools, the invoker, the OAuth provider or the durability engine from `stitchkit/tools` changes nothing. See the [migration](docs/guide/upgrading.md#tools-barrel-subpaths).

- `stitchkit/tools` — **the tools barrel loads no optional peer; MCP, the agent mount and the toolkit have their own subpaths.**
  An application serving its operations over HTTP and CLI could not import `listToolNames` without
  installing `@modelcontextprotocol/server` and `ai`: the barrel re-exported the MCP server factories,
  `mountAgent` and `createToolkit`, and ESM resolution of the entry needed both optional peers. Import
  the MCP server — `createMcpHandler`, `createMcpHttpRoute`, `buildMcpServer`, `mountMcp`,
  `mountMcpResource`, `validateMcpSchemas`, `createStdioMcpServer`, `bindStdioProcessSignals`, the
  catalog stamp and MCP Apps helpers and their config types — from `stitchkit/tools/mcp`, which already
  exported them; `mountAgent`, `AgentMountConfig` and `AgentContext` from the new
  `stitchkit/tools/agent` (the `ai` peer); `createToolkit` and `Toolkit` from the new
  `stitchkit/tools/toolkit` (both peers). A build check walks the built `stitchkit/tools` graph and fails
  on any optional peer import. `// before: import { createMcpHandler, mountAgent } from 'stitchkit/tools'`
  → `// after: import { createMcpHandler } from 'stitchkit/tools/mcp'; import { mountAgent } from 'stitchkit/tools/agent'`.
  [ADR 0284](docs/decisions/0284-the-tools-barrel-loads-no-optional-peer.md);
  [migration](docs/guide/upgrading.md#tools-barrel-subpaths).
  **Affects:** `stitchkit/tools` createMcpHandler, createMcpHttpRoute, buildMcpServer, mountMcp, mountMcpResource, validateMcpSchemas, createStdioMcpServer, bindStdioProcessSignals, inlineMcpAppBundle, mcpCatalogMeta, readMcpCatalogStamp, EXT_APPS_BUNDLE_PLACEHOLDER, MCP_CATALOG_META_KEY, RESOURCE_MIME_TYPE, McpServer, McpHandlerConfig, McpHttpConfig, McpHttpHandler, McpHttpSecurityConfig, McpLegacyPolicy, McpMountConfig, McpServerBuildConfig, McpServerSharedConfig, DirectMcpSurfaceConfig, FiniteMcpSurfaceConfig, McpSurfaceDefinition, McpSurfaceRegistry, McpSchemaValidationConfig, ValidateMcpSchemasConfig, IncompatibleSchemaPolicy, McpStdioHandle, StdioMcpServerConfig, StdioAuthConfig, StdioCloseTarget, StdioProcessSignalsOptions, StdioProcessSignalsBinding, StdioProcessSignalsErrorPhase, McpCatalogStamp, McpResourceDef, McpAppResourceMeta, McpAppCsp, mountAgent, AgentMountConfig, AgentContext, createToolkit, Toolkit

### Added

- `stitchkit/tools/agent` — `mountAgent` with only Zod and the `ai` peer; `stitchkit/tools/toolkit` — `createToolkit`, the one subpath that needs both the MCP server SDK and `ai`. Both start evolving.

## [0.119.0] - 2026-11-04

### ⚠️ Breaking changes

**Who must act:** code configuring `createContractFactory`, importing its `Explicit*` exposure types or calling HTTP clients of endpoints typed as `EndpointDef` / `FactoryScopedEndpoint`; tracking clients passing `referrerMap` and servers reading `utm` from an event batch; code comparing, strictly parsing or mutating a `stitchkit/geo` snapshot. An application on the no-config factory with literal endpoints and the default GeoIP mapper only re-reads its snapshots. See the [migrations](docs/guide/upgrading.md).

- `stitchkit`, `stitchkit/contract`, `stitchkit/http` — **factory exposure is a transport default, configured after scope.**
  `createContractFactory<Scope>({ toolExposure: 'explicit' })` →
  `createContractFactory<Scope>().configure({ toolExposure: { default: ['HTTP'] } })`.
  Choose `['HTTP', 'CLI']` to expose ordinary endpoints through HTTP and CLI; explicit endpoint arrays
  replace the default. Intrinsic HTTP-only endpoints intersect implicit defaults with HTTP, preserving
  an empty intersection. Explicit non-HTTP multipart exposure is now refused rather than silently
  disappearing from tools, and multipart endpoints refuse tool options. The constructor rejects
  arguments, including the removed string policy, instead of silently opening MCP/AGENT. No-config
  authoring keeps its runtime defaults. `ExplicitToolExposureEndpoints` and `ExplicitScopedDefineContract`
  are renamed `ConfiguredToolExposureEndpoints` and `ConfiguredScopedDefineContract`. Configuration
  keys outside the policy fail to compile.
  [ADR 0283](docs/decisions/0283-factory-default-exposure-is-materialized-by-capability.md);
  [migration](docs/guide/upgrading.md#factory-default-exposure).
  HTTP client methods and URLs now require guaranteed HTTP, not a possible member of a widened array:
  an endpoint typed as the broad `EndpointDef` or `FactoryScopedEndpoint` has none, with or without a
  factory; keep helper endpoints literal with a const generic.
  **Affects:** `stitchkit` createContractFactory, ContractFactoryConfig, ContractFactoryToolExposure, ExplicitScopedDefineContract, ExplicitToolExposureEndpoints, EndpointDef, FactoryScopedEndpoint, defineContract(behaviour), createClient, createClients, createScopedClients, createUrlBuilder, createUrlBuilders, createScopedUrlBuilders, ScopedHttpClient, TypedHttpClient, ScopedUrlBuilder, TypedUrlBuilder; `stitchkit/contract` createContractFactory, ContractFactoryConfig, ContractFactoryToolExposure, ExplicitScopedDefineContract, ExplicitToolExposureEndpoints, EndpointDef, FactoryScopedEndpoint, defineContract(behaviour), ScopedHttpClient, TypedHttpClient, ScopedUrlBuilder, TypedUrlBuilder; `stitchkit/http` createClient, createClients, createScopedClients, createUrlBuilder, createUrlBuilders, createScopedUrlBuilders

- `stitchkit/tracking` — **attribution carries raw facts; channel classification belongs to the server.**
  Remove `referrerMap`, `ReferrerRule`, `parseReferrer` and `hostname` from resolver inputs and host page contexts. A referrer never
  becomes UTM; real `utm_*` tags retain case and whitespace, including tags without a source. Current-touch
  contains the current capture rather than retaining an earlier campaign, and unversioned stored attribution
  resets once because inferred tags cannot be distinguished from real ones. An event batch no longer
  carries `utm`: attribution is the visit's entry fact, sent with the bootstrap. The value of every
  configured click marker is masked in a referrer, and `createTrackingClient` refuses an invalid
  `clickIdParams` list at creation. `// before: { referrerMap: rules }`
  → `// after: { clickIdParams: ['gclid', 'msclkid'] }; classify entry.referrer on the server`.
  [ADR 0282](docs/decisions/0282-tracking-carries-facts-not-channel-classification.md); [migration](docs/guide/upgrading.md).
  **Affects:** `stitchkit/tracking` resolveAttribution, ResolveAttributionInput, ResolvedAttribution, ReferrerRule, parseReferrer, parseUtmFromSearch, TrackingClientConfig, TrackingPageContext, browserTrackingHost, createTrackingClient(behaviour); `stitchkit/tracking/contract` TrackEventsRequest, createTrackingSchemas(behaviour), createTrackingContract(behaviour)

- `stitchkit/geo` — **the default snapshot is the complete City + ASN record, readonly and owned by a schema.**
  The default mapper and resolver add continent, registered country, all GeoNames IDs,
  `accuracyRadiusKm` and every source language in `localizedNames` for five place groups, so an
  unchanged record yields new keys: a snapshot compared by equality or parsed by an application's
  strict schema changes. `GeoAttribution` is inferred from `GeoAttributionSchema` and readonly down
  to its dictionaries; an empty label or an out-of-range coordinate is omitted as a field. The
  registered country is its own fact and never fills the located country. Custom `map` results are
  untouched. `// before: expect(await geo.resolve(ip)).toEqual({ city: 'Bangkok' })` →
  `// after: { city: 'Bangkok', localizedNames: { city: { en: 'Bangkok' } } }`.
  [migration](docs/guide/upgrading.md#geo-full-snapshot).
  **Affects:** `stitchkit/geo` GeoAttribution, mapGeoIpRecord(behaviour), createGeoIpResolver(behaviour)

### Added

- `stitchkit/geo/contract` — a browser-safe entrypoint with `GeoAttributionSchema` and
  `GeoAttribution`, so a shared contract validates a stored or transported place snapshot without
  the server-only resolver.

- `stitchkit/tracking/contract` — attribution and visit bootstrap include optional `clickId`, the name of
  the first nonempty parameter in the application's ordered `clickIdParams` list. The client retains no
  click-ID values and recognises no markers by default.
  **Affects:** `stitchkit/tracking/contract` AttributionData, AttributionDataSchema, VisitEntryContext, VisitEntryContextShape, createTrackingSchemas

### Fixed

- `stitchkit/tracking` — a bootstrap preserves partial campaign tags without passing absent values to the
  redactor, and collects raw landing facts even when browser storage is unavailable. Campaign credentials
  are masked before persistence as well as before transport.
  **Affects:** `stitchkit/tracking` createTrackingClient(behaviour)

## [0.118.1] - 2026-11-03

### Added

- `stitchkit/server` — `staticRoute(prefix, dir, { cacheControl })` sets `Cache-Control` on every file the route serves, its `304`s and ranges included. [ADR 0281](docs/decisions/0281-static-files-are-served-by-one-responder.md)
  **Affects:** `stitchkit/server` staticRoute, StaticRouteOptions

### Fixed

- `stitchkit/server` — `staticRoute` serves a file the way `serveFile` does. It read the whole file into memory and answered without `ETag`, `Last-Modified` or `Accept-Ranges`, so a browser re-downloaded every image and video on every visit, and a `<video>` that needs `206` (Safari, a Telegram Mini App on iOS) got the whole file. It now streams the body, revalidates to `304` and answers a single range with `206` or `416`; containment refusals are unchanged. `serveFile` runs on Node as well as Bun, and on both a directory is `404`. [ADR 0281](docs/decisions/0281-static-files-are-served-by-one-responder.md)
  **Affects:** `stitchkit/server` staticRoute(behaviour), serveFile(behaviour)

## [0.118.0] - 2026-11-03

### ⚠️ Breaking changes

**Who must act:** an application with its own `TelegramUpdateStore`. A bot on a store shipped here needs no change. See the [migration](docs/guide/upgrading.md).

- `stitchkit/telegram` — **`TelegramUpdateStore.due` is paged by `afterUpdateId`.** A row stays due until it is claimed, so the first page of a long queue hid the rest. A store has to continue strictly after the cursor; one that ignores it fails the sweep by name rather than reading the same page for ever, and `checkTelegramUpdateStore` holds the rule. `// before: due({ now, pendingBefore, limit })` → `// after: due({ now, pendingBefore, limit, afterUpdateId })`
  **Affects:** `stitchkit/telegram` TelegramUpdateStore(due), TelegramUpdateDueQuery, checkTelegramUpdateStore, createTelegramUpdateIntake(store)

### Fixed

- `stitchkit/telegram` — after a crash the update intake keeps every chat in order however long the queue was. `start` took 100 rows and left the rest to `pendingGraceMs`, while a new update of the same chat ran at once; an update arriving during the start overtook even a short queue. `start` now schedules the whole queue, what arrives meanwhile waits behind it, and a sweep reaches past a full page of rows already scheduled. A `retry` that throws no longer breaks its chat's line; `onStoreError` reports it. `close` no longer works through the queue: it waits for the handlers running, as it says, and the rest stays recorded.
  **Affects:** `stitchkit/telegram` createTelegramUpdateIntake(behaviour)

## [0.117.0] - 2026-11-02

### ⚠️ Breaking changes

**Who must act:** code that relied on a 429 to one chat to stop the token's other chats, and code importing a tracking schema or `createTrackingContract` from `stitchkit/tracking`. See the [migration](docs/guide/upgrading.md).

- `stitchkit/tracking` — **the wire shapes moved to `stitchkit/tracking/contract`.** A published entry holds its schemas whether or not they are used, so every page that sent an event carried `zod`: 30 KB gzip for a 6 KB client. `// before: import { createTrackingContract } from 'stitchkit/tracking'` → `// after: import { createTrackingContract } from 'stitchkit/tracking/contract'` → [ADR 0280](docs/decisions/0280-real-visitor-speed-is-collected-after-the-page.md)
  **Affects:** `stitchkit/tracking` createTrackingContract, createTrackingSchemas, AttributionData, AttributionDataSchema, DEFAULT_BUILD_ID_PATTERN, TrackEventsRequest, TrackEventsResponse, TrackEventsResponseSchema, TrackingContractConfig, TrackingContractEndpoints, TrackingDisposition, TrackingDispositionSchema, TrackingDispositionStatus, TrackingDispositionStatusSchema, TrackingEventEnvelope, TrackingEventShape, TrackingOutboxState, TrackingOutboxStateSchema, TrackingSchemas, TrackingSchemasConfig, UtmData, UtmDataSchema, VisitBootstrapResponse, VisitBootstrapResponseSchema, VisitEntryContext, VisitEntryContextShape

- `stitchkit/telegram` — **a 429 on a send pauses that chat, not the token.** A notification group on its limit held every reply and campaign of the bot for its whole `retry_after`. `run` now pauses the payload's `chat_id`; refusals from `tokenPauseChats` chats inside `tokenPauseWindowMs` pause the token, as does a 429 with no chat. `pauseAfter(error)` without a chat stays a token pause. `// before: run('sendMessage', { chat_id }, …) held every chat` → `// after: only that chat, until refusals spread` → [ADR 0278](docs/decisions/0278-a-telegram-429-holds-the-chat-that-got-it.md)
  **Affects:** `stitchkit/telegram` TelegramOutboundBudget(run)

### Added

- `stitchkit/telegram` — `refusal: 'call'` on `run` and `telegramBudgetTransformer` keeps a call's own 429 from pausing anything, for a chat known to run into its limit. `maxWaitMs` on `run`, `acquire` and `telegramBudgetTransformer` bounds a queue wait: the call ends with `TelegramNotDispatchedError`, stage `queue`. `chatId` on `acquire`, `pauseAfter` and `waitUntilResumed`, `tokenPauseChats`, `tokenPauseWindowMs` and `stats().pausedChats` complete the chat scope.
  **Affects:** `stitchkit/telegram` TelegramOutboundBudget, TelegramOutboundBudgetConfig, TelegramOutboundBudgetStats, TelegramOutboundCallOptions, TelegramOutboundChatOptions, TelegramNotDispatchedStage
- `stitchkit/tracking/performance` — a new evolving entrypoint: `createPerformanceCollector` collects LCP, INP, CLS, TTFB and FCP from real visitors through the optional peer `web-vitals`, loaded as its own chunk once the page is idle, with an `early` sample, a `final` beacon and a bounded pending queue. A lab agent or a browser under automation sends nothing. [ADR 0280](docs/decisions/0280-real-visitor-speed-is-collected-after-the-page.md)
  **Affects:** `stitchkit/tracking/performance` createPerformanceCollector, isLabUserAgent, PerformanceCollector, PerformanceCollectorConfig, PerformanceHost, VitalsLibrary, VitalsMetric, VitalsObserver
- `stitchkit/tracking/contract` — the performance sample: a metric that did not arrive is `null`, and `summarizePerformanceMetric` withholds a p95 below 100 samples.
  **Affects:** `stitchkit/tracking/contract` PerformanceMetricSummary, PerformanceSample, PerformanceSampleSchema, PerformanceVitals, PerformanceVitalsSchema, summarizePerformanceMetric
- `stitchkit/tracking` — `redactTrackingText` and `redactTrackingValue` mask passwords, sign-in credentials and signed launch data, and leave navigation and campaign parameters byte for byte.
  **Affects:** `stitchkit/tracking` redactTrackingText, redactTrackingValue
- `stitchkit/tracking/server` — `trackingTelemetryHealth` turns outbox reports into a verdict, counting a lifetime `dropped` only by what it grew inside the window.
  **Affects:** `stitchkit/tracking/server` trackingTelemetryHealth, TrackingOutboxReport, TrackingTelemetryHealth
- `stitchkit/xlsx` — a new evolving entrypoint: `renderXlsx` writes a workbook from rows and typed columns (text, number, date, datetime, money, boolean) with no dependency. Text is stored as text, so the file holds no formula, and a value Excel could not hold exactly refuses with its cell's address. [ADR 0279](docs/decisions/0279-a-workbook-is-written-without-a-dependency.md)
  **Affects:** `stitchkit/xlsx` renderXlsx, XLSX_MEDIA_TYPE, XlsxCellError, XlsxColumn, XlsxColumnSchema, XlsxSheetSchema, XlsxWorkbook, XlsxWorkbookSchema
- `stitchkit/primitives` — exact money across decimals: `moneyFromDecimal`, `moneyToDecimal` with the currency's scale as a parameter, `multiplyMoneyByDecimal`, `roundMoney`; a rounding table as data in `defineRoundingPolicy` and `roundDecimal`; and the public `DecimalStringSchema` and `DecimalInputSchema`, which refuse a number.
  **Affects:** `stitchkit/primitives` moneyFromDecimal, moneyToDecimal, multiplyMoneyByDecimal, roundMoney, defineRoundingPolicy, roundDecimal, RoundingPolicy, RoundingPolicySchema, RoundingMode, RoundingModeSchema, DecimalStringSchema, DecimalInputSchema
- `stitchkit/agent-runtime` — `AgentRunUnsettledError` rejects `result` when the store never answered: `.run` names the record that is still active with nobody executing it, for `runtime.abandon()`.
  **Affects:** `stitchkit/agent-runtime` AgentRunUnsettledError
- `stitchkit/agent-runtime/testing` — `runAgentStoreConformance({ armCommitConflict })` proves an adapter retries a serialization conflict reported at `COMMIT`.
  **Affects:** `stitchkit/agent-runtime/testing` AgentStoreConformanceConfig(armCommitConflict)

### Fixed

- `stitchkit/tracking` — `createTrackingClient` no longer pulls `zod` into the browser, which was four fifths of its weight, and a size test holds it under 8 KB gzip with the IndexedDB outbox. The client also masks secrets in the landing path, the referrer and campaign tags before sending or storing them.
  **Affects:** `stitchkit/tracking` createTrackingClient(behaviour)
- `stitchkit/files` — `withExclusiveLock` no longer admits two holders inside one process. A release closed its descriptor before removing the name, so a waiter in the same process read the lock as abandoned and took it, and the releasing holder then removed that new lock if it reused the inode. The name now goes first.
  **Affects:** `stitchkit/files` withExclusiveLock(behaviour)
- `stitchkit/agent-runtime` — a store failure around a run no longer leaves it active with no executor. Acquisition and the terminal commit retry a thrown failure; a run that cannot be acquired closes as `abandoned`; a failed first draft ends as `runtime_failure`; `classifyRunFailure` survives a failing read. The next turn of the conversation proceeds instead of refusing on the stranded record. The reference Prisma adapter retries `TransactionWriteConflict` on `COMMIT`, and `AgentRuntimeStoreDriver.transaction` names that duty.
  **Affects:** `stitchkit/agent-runtime` behaviour

## [0.116.0] - 2026-11-02

### ⚠️ Breaking changes

**Who must act:** code that relied on a 429 from an edit or a read to stop a token's sends. See the [migration](docs/guide/upgrading.md).

- `stitchkit/telegram` — **a 429 pauses the token only on a method that spends the budget.** A limit on editing one message said nothing about sending the next one, and one progress card stopped a whole campaign. An edit or a read that sees a 429 returns it unchanged and pauses nothing. `// before: budget.run('editMessageText', …) paused the token` → `// after: call budget.pauseAfter(error) where you want that` → [ADR 0277](docs/decisions/0277-a-telegram-budget-serves-replies-first.md)
  **Affects:** `stitchkit/telegram` TelegramOutboundBudget(run)

### Added

- `stitchkit/telegram` — the outbound budget has `interactive` and `bulk` lanes over one rate: `run(…, { lane })`, `acquire(cost, signal, { lane })`, and `stats().queuedBulk`. A waiting interactive call is granted first, so a reply does not queue behind a campaign.
  **Affects:** `stitchkit/telegram` TelegramOutboundBudget, TelegramOutboundLane

- `stitchkit/telegram/grammy` — `telegramBudgetTransformer(budget, { lane })` runs a client's calls in one lane.
  **Affects:** `stitchkit/telegram/grammy` telegramBudgetTransformer

### Fixed

- `stitchkit/agent-runtime/coding-tools` — a path spelled differently from the name stored on disk refuses before any policy reads it, so a rule on `credentials` cannot be passed by asking for `CREDENTIALS` on a case-insensitive volume.
  **Affects:** `stitchkit/agent-runtime/coding-tools` createAgentCodingTools

- `stitchkit/cli` — grouped views print largest first even when a key looks like a number, and a string equal to `null` or `(absent)` is quoted instead of merging with the missing value. `renderCliView` returns the order as `order`.
  **Affects:** `stitchkit/cli` createCli, renderCliView

## [0.115.0] - 2026-11-02

### ⚠️ Breaking changes

**Who must act:** a CLI that uses `--output-dir` on Windows, from a macOS bundle built without `createNativePackaging`, into a directory it cannot write or over bind-mounted files; a coding-tools host that allows `edit` but refuses `read` for a path; code that reads `zoneProps['aria-orientation']` or selects `[aria-orientation]` in a `role: 'none'` zone. See the [migration](docs/guide/upgrading.md).

- `stitchkit/cli` — **`--output-dir` downloads write through a pinned directory, so they need a contained filesystem backend.** A lexical check could not stop `writeFile` following an existing symbolic link out of the output directory. The configured directory is pinned once per batch and direct children are atomically replaced through its descriptor: a pre-existing symbolic link or hard link cannot redirect bytes into an external file, and replacing the output path while a response is in flight does not redirect later files. Initial root aliases select the configured directory once; missing roots are created through pinned parents. Ordinary overwrites retain permission bits, and new files honour the process umask. Replacing is a new file, not a rewrite: it needs write permission on the directory, gives the file to the process user, replaces a read-only file, and refuses a bind-mounted one. There is no path-based fallback: Windows and other unsupported platforms refuse the download, and a macOS bundle or compiled binary must carry the native backend. A partial failure keeps the operation result on stdout and returns a non-zero exit. `// before: bun build --compile cli.ts` → `// after: createNativePackaging from stitchkit/files/packaging`. → [ADR 0276](docs/decisions/0276-a-download-writes-through-its-root-capability.md)
  **Affects:** `stitchkit/cli` createCli(download)

- `stitchkit/react/keyboard` — **`NavZoneProps['aria-orientation']` is optional.** `useNavZone({ role: 'none' })` omits `aria-orientation` along with the container and item roles, preserving native links and buttons without an unsupported ARIA attribute. Listbox and tablist zones keep their orientation; arrow navigation and roving focus still follow the configured axis. `// before: const axis: ZoneOrientation = zone.zoneProps['aria-orientation']` → `// after: read the `orientation` option you passed`
  **Affects:** `stitchkit/react/keyboard` useNavZone, NavZoneProps

- `stitchkit/agent-runtime/coding-tools` — **`edit_file` asks `read` before it reads.** A miss, an occurrence count or a digest told a caller about a file the host refused, one guess at a time. `authorize({ operation: 'read', path })` now runs before the content is read, and a refused or doomed edit never reaches `operation: 'edit'`. `// before: a host allowing only edit` → `// after: allow read for that path too`
  **Affects:** `stitchkit/agent-runtime/coding-tools` createAgentCodingTools(edit_file)

### Fixed

- `stitchkit/agent-runtime/coding-tools` — NUL paths refuse before host authorization and native entry lookup. Reads and edits reject special files without blocking on a writerless FIFO. Writes create only the missing directories the host approved; a changed directory plan refuses with `CONFLICT`. A write over a directory, one that loses a race for a new name, and a path that changed while the host decided are named `CONFLICT` refusals rather than internal errors; a socket refuses like other special files. `edit_file` rereads the file after authorization, so a change made while the host decided is a `CONFLICT` rather than lost, and `write_file` takes the same path lock. Overwrites keep exact permission bits under any umask and drop setuid and setgid. The macOS filesystem backend preserves the errno codes used by these guards, including `ENOENT` for approved nested creation, and a listing survives an entry removed while it runs.
  **Affects:** `stitchkit/agent-runtime/coding-tools` createAgentCodingTools

- `stitchkit/cli` — record views read only own properties at every dotted path segment; inherited properties are unknown fields, including a getter of a class instance a handler returned in process. Legitimate own `constructor`, `prototype` and `toString` keys remain readable. Descending sort keeps `null` and absent values last, matching ascending sort. `--table` columns are checked against the whole collection, so `--top` no longer reports a field that only later records carry as unknown.
  **Affects:** `stitchkit/cli` createCli, renderCliView

- `stitchkit/cli` — aggregate views accept empty collections: count and grouped sum return `{}`, ungrouped sum returns `0`, sorted records return `[]`, and tables retain their header without data rows. Field paths remain validated; a field of the result object around an empty collection, or an unknown field in a nonempty one, still preserves the canonical result with a presentation failure.
  **Affects:** `stitchkit/cli` createCli, renderCliView

- `stitchkit/react/keyboard` — key layers register, update and clean up in the browser layout-effect phase. An active layer receives a key dispatched by the caller's later layout effect on the initial mount or an activation commit, with the current handler; inactive, inert and removed layers do not. Abandoned renders leave the last committed state intact, a layer hidden behind a Suspense fallback goes quiet and returns to its place on reveal, and SSR installs no listener. `useEscapeLayer` and the outside-key layer of `useNavZone` share this lifecycle.
  **Affects:** `stitchkit/react/keyboard` useKeyLayer, useEscapeLayer, useNavZone

## [0.114.2] - 2026-10-31

### Fixed

- `stitchkit/tools`, `stitchkit/cli` — the guarded fetch behind `view_file`, `mountDownload` and the CLI `--output-dir` download pins every hop to the address that passed the public-address check. It resolved a hostname, validated the answer, then let `fetch` resolve the same name again, so a resolver that answers public and then private could open a private or loopback socket (SSRF rebinding). The connection is now opened to the validated address with the URL's `Host` header and, over TLS, its server name, on every redirect hop; a URL carrying credentials is refused rather than moved to whatever host a redirect names. Streaming, backpressure, the header/body deadlines, the body cap and output-dir containment are unchanged; `allowPrivateHosts` / `allowPrivateDownloadHosts` still widen the address check without a second lookup.
  **Affects:** `stitchkit/tools` behaviour; `stitchkit/cli` behaviour


## [0.114.1] - 2026-10-31

### Added

- `stitchkit/react/keyboard` — `useNavZone` takes `mode: 'focus'` (`FocusZoneOptions`, and `ZoneOptions` for the union): the arrows move focus and Enter stays with the focused element, so a list of links or buttons no longer needs `document.activeElement.click()`; the zone reports nothing and has no `onChange`. `highlight` and `select` are unchanged. → ADR 0212
- `stitchkit/react/keyboard` — `ignore(event)` on a zone returns `true` for a key the application is using itself, such as an item dragged with the keyboard: the zone then neither moves, nor takes the key, nor calls `preventDefault`, inside the zone and outside it. `ZoneKeyEvent` types the event.
- `stitchkit/react/keyboard` — `mergeRefs(...refs)` makes one ref callback of several, for the zone's `ref` beside a drag handle's or a measuring hook's; `openedByKeyboard()` answers whether the element with focus shows a focus ring, to decide in the handler that opens a menu whether the first item takes focus. The surface ceiling is 23 names with `KeyLayerPhase`.
- `stitchkit/react/keyboard` — a zone's `outside: 'move'` makes the first arrow pressed with focus in no zone act as if focus were already on the current item: it moves from it and, in select mode, chooses the neighbour, for a list that answers the first arrow with a change. The default `'focus'` is the behaviour so far: focus lands on the current item and nothing else.
- `stitchkit/react/keyboard` — `useKeyLayer({ kind: 'local', phase: 'capture' })` listens before the element that has focus does, so a menu over a text field takes the arrows and Enter before the field acts on them; a key it takes is consumed with `preventDefault` and `stopPropagation`. Any other kind refuses the capture phase when it mounts, an `overlay` stays a barrier for layers of either phase, and the test bed models the phase (`listeningInCapture`, `propagationStopped`). → ADR 0212
- `stitchkit/react` — `EntityCacheListConfig` takes `insertCompare(incoming, existing)` instead of `compare` for a list whose server order the row does not determine: only a row entering the list is placed (before the first row it sorts ahead of, ties by `createAt`), no other row moves and an updated row keeps its place. `compare` and `insertCompare` together are refused when the handlers are created.
- `stitchkit/react/keyboard/testing` — a new evolving, peer-free entrypoint: `createKeyboardTestBed()` with a window, elements (`parent`, `inert`, `hidden`, field and zone marks) and key events, beside `createKeyLayerStack` and `createNavZone`, so the order of layers, `scope`/`inert` and the edges of a zone are tested without a DOM. The surface ceiling is 16 names. → ADR 0212
- `stitchkit/telegram/grammy` — a new evolving entrypoint with `telegramBudgetTransformer(budget)`, the token's outbound budget as one grammY client transformer: `bot.api.config.use(telegramBudgetTransformer(budget))` replaces the hand-written `budget.run` closure. It takes grammY's signal without a cast; a cancellation before the request was handed to the client (in the queue, or just after the grant) throws `TelegramNotDispatchedError`, and a cancellation after it was handed on stays the client's own error with an unknown outcome. `grammy` appears in the declarations only and is never imported at run time; the surface ceiling is 1 name. → ADR 0274

### Fixed

- `stitchkit/telegram` — `TelegramOutboundBudget.run` pauses the token for a 429 that `send` resolves with, not only one it throws. A grammY client transformer sits below the place where grammY turns the Bot API's `{ ok: false, error_code: 429, parameters: { retry_after } }` body into a `GrammyError`, so a budget wired through `run` as documented paced every send and never paused: the next send left 40 ms after a 429 instead of after `retry_after`. A returned rate limit now pauses for the stated wait (or `retryAfterFallbackMs`), any other returned answer pauses nothing, and the response is returned unchanged; a client already wired through `run` is repaired without a change. → ADR 0274
  **Affects:** `stitchkit/telegram` behaviour

- `stitchkit/react/keyboard` — a zone inside an area marked `data-local-keys` keeps its arrows. Any marked ancestor used to switch the zone off silently — a dropdown panel marked so that page shortcuts leave it alone left its own list with no keys. Only a field inside the zone, such as an input in one of its rows, keeps its keys from the zone now; an area that contains the zone, or the zone's own element carrying the mark, does not.
  **Affects:** `stitchkit/react/keyboard` behaviour
- `stitchkit/react/keyboard` — the props `useNavZone` returns carry no key without a value: `role`, `aria-selected`, `aria-current` and `aria-label` were present as `undefined` and, spread after an attribute of the element's own or of another library, erased it (a drag handle's `role="button"` among them). They are now optional keys that are absent.
  **Affects:** `stitchkit/react/keyboard` NavZoneProps, NavZoneItemProps
- `stitchkit/react/keyboard` — `useNavZone` no longer changes the zone while rendering. The zone adopts a render's options when it commits, and the render works out its own tab stop from its own options, so a render React starts and throws away — a suspended transition — leaves the keys meaning what the last committed render said. A new `value` still takes the pointed item back to the chosen one.
  **Affects:** `stitchkit/react/keyboard` behaviour
- `stitchkit/react/keyboard` — focus on the zone's own element, such as a menu that took focus when it opened, lands the first arrow in either direction on the current item instead of one step beyond it. A zone does fewer scans of `items` per key and drops the ref callback cached for an item when its element goes, so a list whose ids change over time no longer keeps a callback for every id it ever showed: one ArrowDown at 20 000 ids takes about 28–30 µs (was 70–79) with numeric ids and 132–139 µs (was 188–194) with string ids.
  **Affects:** `stitchkit/react/keyboard` behaviour
- `stitchkit`, `stitchkit/http` — `contractEndpointMatchers` compiles each route when the matcher is created instead of on every call. A matcher used to decode every path segment and build a regular expression for every literal segment on each call, so a server that asks several hundred matchers about each request spent a large share of its CPU there. A literal segment is now a string comparison, a segment holding a dynamic-prefix marker is one precompiled expression, a parameter is skipped, and a segment is decoded only where it is compared and only when it contains a `%`. The answers are unchanged: 73,807 pathnames over 14 route shapes (parameters, trailing wildcard, `stripPrefixKeys` markers, percent-encoding, a malformed escape, empty and repeated slashes) are asked of both algorithms with no difference. A full linear search over 620 matchers takes about 36–51 µs for a path in the middle of the list (was 332–394 µs) and 76–101 µs for a path nothing matches (was 717–766 µs).
  **Affects:** `stitchkit` behaviour; `stitchkit/http` behaviour

## [0.114.0] - 2026-10-30

### ⚠️ Breaking changes

**Who must act:** code with an exhaustive `switch` or `Record` over `TelegramSendFailureReason` or `TELEGRAM_SEND_FAILURE_REASONS`, or a consumer table that must handle every reason. Code that only reads `retryable` and `recipientUnreachable` needs no change.

- `stitchkit/telegram` — **`TelegramSendFailureReason` gains `bot-to-bot-disabled`.** A `400 USER_BOT_TO_BOT_DISABLED` is now a permanent refusal instead of `unknown`; it is not retried and does not mark the recipient unreachable, because Telegram reports it when either bot has not enabled Bot to Bot messaging. Before: the reason was `unknown` and an exhaustive table compiled. After: add the reason and decide how to report it (`retryable: false`, `recipientUnreachable: false`). → ADR 0274
  **Affects:** `stitchkit/telegram` TelegramSendFailureReason, TELEGRAM_SEND_FAILURE_REASONS, classifyTelegramSendFailure(reason)

### Added

- `stitchkit/telegram` — `telegramOutboundBudget` gives one bot token one process-wide outbound budget: aliases of the token share it, different tokens are independent, `sendMediaGroup`/`sendPaidMedia` cost their media length, `copyMessages`/`forwardMessages` cost their message ids, and a 429 pauses every sender of the token. `budget.run(method, payload, signal, send)` is the transformer adapter; it paces, never retries and leaves a network/5xx outcome to the caller. The `stitchkit/telegram` surface ceiling rises from 98 to 102 names for the function and its three public types.

## [0.113.3] - 2026-10-30

### Fixed

- `stitchkit/cli` — a failed aggregate view or native `present` callback preserves the successful command's complete original result on stdout. A separate, non-retryable `CLI_PRESENTATION_FAILED` diagnostic reports `details.operationSucceeded: true` and exits with `8` (configurable), so recovering a creation receipt does not require repeating the mutation. Real operation failures and pre-execution argument errors retain their own outcome.
  **Affects:** `stitchkit/cli` behaviour

## [0.113.2] - 2026-10-28

### Fixed

- `stitchkit/cli` — a runtime catalogue entry whose field conflicts with a framework option or application global no longer prevents unrelated commands from running. Help retains it with its full cause; invocation returns non-retryable `CLI_COMMAND_UNAVAILABLE` before argument parsing or side effects. Native and contract-defined commands retain startup validation; parsed in-process input stays callable. → ADR 0273
  **Affects:** `stitchkit/cli` behaviour

## [0.113.1] - 2026-10-28

### Fixed

- `stitchkit/tools/connections` — restored MCP and OpenAPI tool schemas leave string-format and pattern refusals to the remote instead of substituting a generic datetime/email/regex error before sending. MCP relays the original validation message; OpenAPI retains its existing safe HTTP error projection. Record-key wrappers retain only reported local failures; structural errors, bounds and locally authored schemas keep their existing checks. → ADR 0272
  **Affects:** `stitchkit/tools/connections` behaviour

## [0.113.0] - 2026-10-26

### ⚠️ Breaking changes

**Who must act:** custom `AgentRuntimeStoreDriver` adapters must apply the new `insert` history mutation; custom `AgentRuntimeStore` implementations of `seedConversationInput` must honour `placement`. Applications on the built-in memory or SQLite stores need no change.

- `stitchkit/agent-runtime` — **a store driver applies `insert` history mutations.** `seedConversationInput` with `placement: 'after-settled'` places an exchange completed without a model ahead of an active run's first message, which no existing mutation can express. A driver whose `history.apply` does not handle `{ type: 'insert', message, beforeMessageId? }` corrupts or refuses that write. Before: `apply` handled `admit`, `upsert-assistant`, `replace-compacted-range` and `seed`. After: it also places `message` ahead of the active row `beforeMessageId`, at the end when absent, and replaces a message already present where it stands. `runAgentStoreConformance` proves it; the Prisma example shows the implementation. See [ADR 0271](docs/decisions/0271-an-exchange-without-a-model-is-settled-history.md) and the [migration](docs/guide/upgrading.md).
  **Affects:** `stitchkit/agent-runtime` AgentRuntimeStoreDriver, AgentHistoryMutationSchema, AgentRuntimeStore(seedConversationInput)

### Added

- `stitchkit/agent-runtime` — `seedConversationInput` takes `placement: 'after-settled'` to write a keyed exchange that happened without a model (committed user and completed assistant messages, no run) after the settled history and ahead of any active run. It is ordinary history: in the snapshot, in compaction and in the next provider request; no model call and no run. → ADR 0271

- `stitchkit/agent-runtime` — a stop policy's `when` receives the run context next to `steps`: `context`, `run`, `signal`, `toolFenceLifecycle` and `contextUsage`, the same shape `prepareStep` gets, typed by the runtime's `CONTEXT`. A rule that depends on its own run no longer needs a module map keyed by `runId`. A policy that reads only `steps` is unchanged.

## [0.112.3] - 2026-10-26

### Fixed

- `stitchkit/tools/mcp`, `stitchkit/tools/connections` — a tool whose input holds a `z.tuple` is now served as a valid 2020-12 schema: the tuple is written as `prefixItems` (rest as `items`) instead of draft-07's `items` list, which Claude's MCP client refused (`must be object,boolean`) and dropped the tool without a server-side error. The stitchkit MCP client reads a tuple from an older server's document with the same meaning. → ADR 0270
  **Affects:** `stitchkit/tools/mcp` behaviour; `stitchkit/tools/connections` behaviour

## [0.112.2] - 2026-10-25

### Added

- `stitchkit/tracking` — `resolveTrackedClick` and `createTrackingClient` accept `hrefPolicy: 'full'` to retain internal and outbound click query parameters and fragments before consumer `decorate` redaction. The default `path-only` policy, navigation classification, labels and listener cleanup stay unchanged; URL credentials remain excluded.

## [0.112.1] - 2026-10-25

### Fixed

- `stitchkit/agent-runtime` — an empty or control-only failed assistant now retains its non-success marker when explicitly included with `evidencePolicy.failedAssistant: 'assistant-marked'`. The default still omits failed evidence. The compaction guide explains the existing failed-prefix recovery policy, status-aware summarization, and why a closed tool exchange cannot settle an external effect. → ADR 0269
  **Affects:** `stitchkit/agent-runtime` projectAgentHistory, projectAgentHistoryDetailed

## [0.112.0] - 2026-10-24

### ⚠️ Breaking changes

**Who must act:** scripts that combine named array options with bare positional arguments without an explicit `positionals` policy must name the scalar fields or declare their destinations. Flag-only calls and explicitly declared positional policies need no migration.

- `stitchkit/cli` — **array options require named arguments or an explicit positional policy.** Without a declared `positionals` policy, a named array option together with any bare positional is now a usage error before dispatch. Schema-order inference could mistake the array's remaining elements for unrelated optional fields and execute a different call. Before: `app resolve --references alpha.md beta.md gamma.md` could assign `beta.md` and `gamma.md` to other fields. After: `app resolve --references alpha.md --references beta.md --references gamma.md`, or `app resolve --references:='["alpha.md","beta.md","gamma.md"]'`. Name scalar fields with flags too, or declare their exact positional policy. Command help describes one element per option; only a declared trailing positional array is variadic. See [ADR 0268](docs/decisions/0268-named-cli-arrays-require-explicit-positional-destinations.md) and the [migration](docs/guide/upgrading.md).
  **Affects:** `stitchkit/cli` createCli, parseCliArgs

## [0.111.3] - 2026-10-20

### Fixed

- `stitchkit/files` — **a lock an earlier image of the same process left is taken over at once.** A process image replaced in place (`bun --watch` restarts with `execve`) keeps its PID and kernel start time, so the lock the previous image held matched the new one in every field and stayed held until the PID changed (`liveness alive, identity matched`). A record that names this very process is now held only while a descriptor of this process is open on the lock; without one the owner is gone (`identity descriptor-closed`) and the lock is reclaimed under the usual guard. A hold taken by a worker thread or another copy of the package in the same process is never displaced. → ADR 0265
  **Affects:** `stitchkit/files` withExclusiveLock; `stitchkit/server` createFileStateStore; `stitchkit/application/diagnostic-journal` createDiagnosticJournal; `stitchkit/telegram` runTelegramBroadcast
- `stitchkit/tools/connections` — **a value inside a union of a discovered tool's schema is judged by the server, not by the client.** A server with `flattenUnionInput` advertises a nested discriminated union as one object whose shared field is an unlabelled `anyOf`, so a CLI or agent call through `defineMcpClientConnection` refused a wrong block with `No union branch matched — branch 1 … and 6 more branches` while the server would have named the field. A refusal that is only a union's now sends the value and shows the server's answer (`blocks.0.data.artifactId: expected string`); every other local refusal still stops the call, without the union lines. → ADR 0266
  **Affects:** `stitchkit/tools/connections` defineMcpClientConnection, defineOpenApiConnection, mountConnections
- `stitchkit/tools` — **with `flattenUnionInput`, each `anyOf` alternative of a field the variants share says which discriminator values select it.** The flat object advertised the discriminator as an enum and the field as alternatives in canonical order, so a model saw `type: text | image | quiz` beside three `data` shapes with no way to pair them. Each alternative now carries `description: "When type = image."` (`When type = photo | video.` for a shape two values share); the schema stays without `oneOf`. → ADR 0267
  **Affects:** `stitchkit/tools` behaviour

## [0.111.2] - 2026-10-17

### Added

- `stitchkit/process`: `streamNativeCommand` starts a command like `runNativeCommand` and returns its stdout and stderr as `ReadableStream<Uint8Array>` while it runs, with `result` and `stop()`. It uses the same owner, so a stream keeps the group ownership, the `stop` policy, the bounds and every group-stop fix of `runNativeCommand`; a slow reader slows the child through pipe backpressure. The `stitchkit/process` surface ceiling rises from 12 to 15 for `streamNativeCommand` and its two types.

## [0.111.1] - 2026-10-17

### Fixed

- `stitchkit/server` — **an open contract stream keeps a constant number of objects however many frames it sends.** Each frame raced the source against a promise that lived as long as the stream, so every frame left a reaction and the frame itself retained until the stream ended; a subscription sending a frame a second grew by about 1.6 MB a minute. The stream now waits for each frame through a listener it removes itself. A source that never has to wait is also stopped at the stream's `lifetimeMs`, which it used to outlive. → ADR 0264
  **Affects:** `stitchkit/server` createServer, createHandler, implement
- `stitchkit/voice` — **`SpeechQueue` no longer keeps a reaction and the spoken clip for every sentence it has said.** → ADR 0264
  **Affects:** `stitchkit/voice` SpeechQueue
- `stitchkit/tools/mcp` — **`createMcpHandler` no longer keeps the authenticated principal of every request it has answered until it is closed.** → ADR 0264
  **Affects:** `stitchkit/tools/mcp` createMcpHandler
- `stitchkit/application/grammy` — **the update gate follows grammY's polling signal once instead of adding a listener on every `getUpdates`.** → ADR 0264
  **Affects:** `stitchkit/application/grammy` behaviour

## [0.111.0] - 2026-10-17

### ⚠️ Breaking changes

**Who must act:** applications whose raw routes call `parseBody` on JSON larger than 1 MiB, and applications whose OAuth clients send `/register` or `/token` bodies larger than 64 KiB. Everyone else changes nothing.

- `stitchkit/server` — **`parseBody` reads at most 1 MiB by default** and returns `null` for a larger body, where it used to read any size into memory. An unbounded read of a raw route's body is a hole in the bounded-everything rule (I10), and `maxJsonBodyBytes` never covered raw routes. Before: `await parseBody(req, Schema)` parsed a body of any size; after: pass the limit your route needs, `await parseBody(req, Schema, { maxBytes: 8 * 1024 * 1024 })`. → ADR 0262
  **Affects:** `stitchkit/server` parseBody
- `stitchkit/tools` — **`mountOAuthProvider` reads at most 64 KiB of a `/token` or `/register` body** and answers `413` with `invalid_request` for a larger one, where it used to read any size. Before: no limit; after: the default is 64 KiB and `mountOAuthProvider({ ..., maxRequestBodyBytes: 256 * 1024 })` raises it. → ADR 0262
  **Affects:** `stitchkit/tools` mountOAuthProvider

### Added

- `stitchkit/observability`: `request.payloadMaxBytes` sets how much of a request body the audit row reads with `includePayload` (default: the handler's `maxJsonBodyBytes`, or 1 MiB), and an event whose body was larger carries `payloadTruncated: true` beside its `null` payload.
- `stitchkit/tools`: `mountOAuthProvider({ maxRequestBodyBytes })` sets the most bytes `/token` and `/register` read of a request body (default 64 KiB).
- `stitchkit`, `stitchkit/http`: `readBoundedBody(source, { maxBytes, signal?, limitError, abortError? })` reads a `ReadableStream<Uint8Array>`, an async byte iterable or a `null` body into bytes without reading past `maxBytes` plus one chunk. The source is cancelled when the limit is crossed and when the signal aborts, an abort is honoured before the first read and while a read never settles, and the caller picks both errors. A consuming project no longer needs its own copy; the request-text, unix-client, connection-response, capped-download and sandbox-gateway readers of the framework now run on the same chunk loop. → ADR 0262
- `stitchkit/server`, `stitchkit/node`: `defineRequestIngress<T>(name)` returns a typed key whose `attach(request, value)` is called by the code that builds a `Request` (a local socket ingress, a relay) and whose `from(ctx)` an endpoint, `authorize`, `beforeHandle` or `onError` reads. A header, `clone()` and `new Request(request)` carry nothing; a request from another ingress has no value. `ctx.req` is documented, and tested on every HTTP context, as the very `Request` the handler received. → ADR 0261
- `stitchkit upgrade` prints a second section, **Fixes that touch this project**, with the same verdicts as breaking items for every fix of the range that names what it touches (`fixes` and `fixesWithoutAffects` in `--json`); `release:check` requires the `**Affects:**` line on a Fixed item that leads with a public entrypoint, from the release after 0.110.6. → ADR 0263

### Fixed

- `stitchkit/server`, `stitchkit/node`: a `createUnixClientTransport` request that is aborted while its body is being read rejects with the abort reason at once instead of waiting for the next chunk of a stalled source, and cancels the body when it crosses the request size limit.
  **Affects:** `stitchkit/server`, `stitchkit/node` createUnixClientTransport
- `stitchkit/server`: with `observability.includePayload`, the audit row reads the cloned request body up to `payloadMaxBytes` (by default the handler's `maxJsonBodyBytes`, or 1 MiB; an endpoint's own `maxJsonBodyBytes` is not known when the body is cloned, so set `payloadMaxBytes` for endpoints that accept more) and cancels that branch there; before, the clone branch of the body stream drained the whole body into memory even when the handler's own branch was cut at `maxJsonBodyBytes`.
  **Affects:** `stitchkit/server` createServer(observability.includePayload)

## [0.110.6] - 2026-10-15

### Added

- `stitchkit/server`: `createServer({ proxyOrigin: { trustedPeer } })` restores the external HTTP/HTTPS scheme from a single trusted ingress before fetch composition and routing. It validates the real TCP peer and one `X-Forwarded-Proto`, rejects competing URL headers, preserves wire Host/ports and native cancellation, peer lookup and WebSocket upgrade. `trustProxy` remains client-IP-only. The server surface grows by one configuration type, `ProxyOriginConfig`, owned by this entrypoint so the trust decision is explicit and independently testable (I8, I9, I12).

### Fixed

- `stitchkit/process`: bounded process-group settlement observations remain readable through nested cleanup errors in Node CI, including up to 16 actual states, the group id, sample count and elapsed time. Observation failures retain their original cause. Cleanup deadlines and the definition of a live process are unchanged; these diagnostics do not claim to repair a historical native termination failure.
  **Affects:** `stitchkit/process` runNativeCommand
- `stitchkit/process`: stopping a process group repeats `SIGKILL` for members still confirmed alive within the original cleanup deadline. Fresh kernel absence ends further signals; dead-only, invalid and failed process observations never trigger a blind re-signal.
  **Affects:** `stitchkit/process` runNativeCommand

## [0.110.5] - 2026-10-15

### Added

- `stitchkit/cli`: `--field:=JSON` assigns a whole JSON value, including explicit `null` for nullable fields, through the existing schema-driven parser. Ordinary `--field null` remains the string `"null"`; optional omission stays absent. Native/discovered help advertises the syntax; malformed JSON and conflicting assignments refuse before dispatch.

## [0.110.4] - 2026-10-15

### Fixed

- `stitchkit/agent-runtime`: conversation branch and restore retain provider options on recorded message parts and canonical reasoning/tool calls. The writer and branch reader share strict journal schemas; unknown fields, invalid digests and foreign runtime references still refuse atomically. Installed Bun/Node proofs cover fresh streaming exports and a synthetic archive produced by 0.109.4.

## [0.110.3] - 2026-10-15

### Added

- `stitchkit/agent-runtime`: `AgentStoreTransitionRecordSchema` and its inferred `AgentStoreTransitionRecord` type inspect the persisted journal, including full transitions and compact hash-only streaming checkpoints. `AgentStoreTransitionSchema` continues to describe executable mutations. These two names belong to the runtime entrypoint (I3, I8, I15).

### Fixed

- `stitchkit/agent-runtime`: branch and restore accept complete SQLite streaming exports with companion projections, including schema v4 exports written by 0.109.4. Companion cache envelopes are validated and their values discarded; destination projections rebuild from the rekeyed ledger without importing source state or effects. Ordinary archive import also restores compacted history and admissions through the shared replay writer. Unknown journal payloads still refuse atomically; see ADR 0259.

## [0.110.2] - 2026-10-15

### Added

- `stitchkit/agent-runtime`: atomic `store.branchConversation()` creates an independent conversation from an exact settled prefix or a validated archive. Typed identities and spill references are rekeyed; stable retries return a durable lineage receipt, while control observations remain inert and artifact access requires fresh destination policy. Six input/result/receipt type and schema exports belong to this entrypoint (I3, I8, I12, I15). Unknown opaque payloads fail before any destination write. Abandon transitions retain their exact terminal assistant for reconstruction after compaction; incomplete legacy recovery archives refuse.

## [0.110.1] - 2026-10-14

### Added

- `stitchkit/realtime` provides the shared typed Socket.IO client and retained-topic helpers through an explicit-peer graph that Hermes can compile. Pass `peers: { client: () => import('socket.io-client') }`; root Node/Web clients keep optional lazy peer resolution. HTTP uploads are also available from `stitchkit/http`, so native/shared modules can use public leaves throughout their graph (I7, I8).

### Fixed

- Process-group cleanup accepts a fresh kernel absence after SIGKILL instead of relying only on a potentially stale process-table snapshot. Permission refusals and unknown/exiting states still require proof; the same cleanup deadline applies and failures retain their last observed states.
  **Affects:** `stitchkit/process` runNativeCommand
- A synchronously throwing injected Socket.IO peer loader now reaches `onConnectError`, clears connection intent and allows the next `connect()` to retry, just like an asynchronously rejected loader.

## [0.110.0] - 2026-10-14

### ⚠️ Breaking changes

**Who must act:** applications with exhaustive lifecycle termination/previous-exit switches must handle `interrupted`. Other applications can adopt the HTTP and native cleanup fixes without code changes.

- `stitchkit/application` — an abandoned `draining` process now ends as `interrupted`, including a drain before readiness. Before: `previousExit === "abnormal"` (or `"startup-failed"`) mixed unfinished shutdowns with crashes; after: add `case "interrupted"` to exhaustive handlers. Handoff and hot reload stay unchanged. `StartFact.previousDrainUpperBoundMs` measures the recorded drain-to-successor upper bound without claiming a kill signal or exact death time.
  **Affects:** `stitchkit/application` LifecycleTerminationSchema, LifecycleTermination, PreviousExitSchema, PreviousExit, StartFact, transitionProcessStart

### Fixed

- A fast owner-loss guard exit no longer overtakes a buffered start handshake or discards captured output while the handshake is in flight. The control stream determines whether the handshake was missing, and output readers attach before waiting for it. Native lifetime qualification checks descendant death within its cleanup window before asserting stable output.
  **Affects:** `stitchkit/process` runNativeCommand(ownerLoss: 'terminate')

### Added

- `stitchkit/http` exposes the existing typed HTTP client factories and `ApiError` without the optional Socket.IO graph, so React Native/Hermes can compile HTTP-only applications. Contracts remain available from `stitchkit/contract`. The shared exports deliberately reuse the same HTTP implementation (I7, I8).

## [0.109.4] - 2026-10-13

### Fixed

- `stitchkit/process` — stopping a command's process group no longer passes a negative delay to a
  timer on a loaded host. The grace wait and the Darwin permission retry read the clock once for both
  the decision to wait and the length of the wait, so Node no longer prints `TimeoutNegativeWarning`
  to the application's stderr when the deadline passes between two reads.
  **Affects:** `stitchkit/process` runNativeCommand

## [0.109.3] - 2026-10-13

### Added

- `stitchkit/application` — `createApplicationOpenTelemetry` reports
  `stitchkit.application.schedule.runs_woken` and `.wakes_coalesced` beside the existing schedule
  counters, so a dashboard shows how many runs came from `wake()` and how many came from the
  period.

## [0.109.2] - 2026-10-13

### Added

- `stitchkit/application` — `ManagedSchedule.wake()` runs the schedule now, for the owner of the
  event that creates its work. The run takes the timer's path (`dependsOn`, `overlap`,
  `errorPolicy`, `onError`, counters); calls in one tick or during a busy run collapse into one
  following run; before activation and after stop it does nothing. The period keeps its grid, so
  `everyMs: 1000` polling becomes `everyMs: 60_000` plus `wake()`. `ManagedScheduleRunContext`
  gains `trigger` (`'timer' | 'wake'`) and `ManagedScheduleStatus` gains `runsWoken`,
  `wakesCoalesced` and `lastTrigger`.

## [0.109.1] - 2026-10-11

### Fixed

- Public declarations for `stitchkit`, `stitchkit/server`, `stitchkit/contract` and
  `stitchkit/application` no longer depend on the DOM-only aliases `RequestInfo`,
  `RequestCredentials` or `HeadersInit`. Strict Bun consumers can typecheck them without adding
  `DOM` to `lib`; browser Fetch inputs, credentials and headers keep their narrow standard types.

## [0.109.0] - 2026-10-10

### ⚠️ Breaking changes

**Who must act:** CLI commands whose schema accepts a free `record<string, unknown>` and whose
scripts relied on spelling-based conversion of dotted values.

- `stitchkit/cli` — **free record leaves preserve argv text instead of guessing a primitive.**
  `--data.count=5` under `z.record(z.string(), z.unknown())` now produces `{ count: "5" }`, where it
  previously produced `{ count: 5 }`. Pass the whole record as JSON when it contains typed values,
  or declare a structured object schema so each dotted leaf has a type.
  `// before: --data.count=5` → `// after: --data='{"count":5}'`
  **Who must act:** scripts that depended on automatic number/boolean inference inside a free
  record. See [migration](docs/guide/upgrading.md#free-cli-record-leaves-are-lexical).
  **Affects:** `stitchkit/cli` runCli(dotted record values)
  → ADR 0257

### Added

- `stitchkit/telegram` — `handleAttempt` receives an immutable
  `{ updateId, attempt, claimId }` fence and an `ownerLost` signal. The memory, SQLite and PostgreSQL
  stores add `claimOwned`, `renewOwned`, `owns` and `settleOwned` for that exact claim; optional
  `handleExhaustion` delivery keeps a terminal failure in the same update row until exact
  acknowledgement. Existing `handle(update)` callbacks are still called with exactly one argument
  and legacy PostgreSQL base operations do not require the new column. A `createTable: false`
  consumer applies `postgresTelegramUpdateStoreSchema(table)` before opting into the new capability.
  Shared intake scheduling options are exported as `TelegramUpdateIntakeOptions`.
  → ADR 0256

### Fixed

- `stitchkit/cli` — dotted object flags now follow their declared leaf schema. String fields and
  free `record<string, unknown>` values preserve lexical input such as `007`, `+007`, `1e3`,
  `true` and `false`, while declared number and boolean leaves still coerce before validation.
- Typed clients now retain the exact custom-transport rejection in `ApiError.cause` when caller
  cancellation or an endpoint deadline wins. Public errors remain `REQUEST_ABORTED` or
  `REQUEST_TIMEOUT`, and the private cause is absent from JSON and string rendering.

## [0.108.5] - 2026-10-10

### Fixed

- `stitchkit/cli` — JSON object and record flags now keep working after an MCP input schema is
  restored through `z.fromJSONSchema`, including schemas with `propertyNames`, `minProperties` or
  `maxProperties`. The CLI accepts both `--data '{"code":"007"}'` and
  `--data='{"code":"007"}'`, preserves lexical strings and nested values, and still applies the
  restored object guards before remote dispatch. Application transform pipes remain untouched.

## [0.108.4] - 2026-10-09

### Fixed

- `stitchkit/agent-runtime/coding-tools` — `edit_file` now inserts `newText` literally when
  `replaceAll: true`; JavaScript replacement tokens such as `$$`, `$&`, `` $` `` and `$'` no
  longer rewrite the requested text. Single replacements already had this literal behavior.

## [0.108.3] - 2026-10-09

### Added

- `stitchkit/process/owner-loss` — `bootstrapNativeCommandOwnerLoss()` lets a single-file Bun
  application keep `stitchkit/process` behind a dynamic import while carrying the same package-owned
  owner-loss guard in its bundle. Call it before application argv routing and skip that routing when
  it returns `true`; consumers do not inspect or copy the private guard protocol. → ADR 0255

### Fixed

- `stitchkit/cli` — numeric, bigint and boolean `z.literal()` fields now receive their primitive
  values from argv, including homogeneous literal sets, unions, wrappers and array elements. String
  literals retain their lexical form (`007` stays `"007"`), and mixed-type literal sets remain raw
  rather than guessing a type from spelling.

## [0.108.2] - 2026-10-09

### Added

- `stitchkit/process` — `runNativeCommand` takes `ownerLoss: 'terminate'`: on Linux and Darwin under
  Bun or Node, a package-owned per-command guard binds the command's process group to a private
  inherited kernel channel. If the JavaScript caller is killed or crashes, channel EOF makes the
  guard KILL its own group without polling, `finally` or PID reclamation. The option requires
  `group: 'own'`; unsupported platforms refuse with `COMMAND_UNAVAILABLE`. It is opt-in because each
  guarded call uses one extra short-lived process and descriptor. Output, stdin, target exit status,
  deadlines and cancellation retain the existing contract; `onLeaderStarted` reports the guard that
  leads the owned group. → ADR 0255

## [0.108.1] - 2026-10-07

### Fixed

- `stitchkit/process` — **under Bun, `runNativeCommand` no longer waits for its deadline on a command
  that has already exited.** Bun's `node:child_process` can lose a child's `exit` event while the host
  is heavily loaded inside `bun test` (a bare `spawn` of `sh -c 'echo x; exit 1'` received no event at
  all in 4 of 30 parallel runs at load average ~90), so the call hung until `timeoutMs` and failed with
  `Command deadline exceeded`. Under Bun a command is now launched through `Bun.spawn`, presented to the
  command owner with the same events, streams, group ownership and failure reporting; Node still uses
  `node:child_process`. The deadline, stop policy and process-group cleanup are unchanged.
  **Affects:** `stitchkit/process` runNativeCommand

## [0.108.0] - 2026-10-06

### ⚠️ Breaking changes

**Who must act:** code with an exhaustive `switch` or `Record` over `TelegramSendFailureReason` or
`TelegramSendFailure['evidence']`; builds whose entry imports a `stitchkit` installation other
than the one their native packaging plugin came from.

- `stitchkit/telegram` — **a request that never left is its own send outcome.**
  `TelegramSendFailureReason` gains `not-dispatched` (retryable, recipient reachable) and
  `TelegramSendFailure.evidence` gains `transport`: `classifyTelegramSendFailure` returns them for a
  `TelegramNotDispatchedError` anywhere in the cause chain, so a broadcast retries such a send as
  `transient` and the operator channel sends it again, where both used to give it up as unknown.
  `// before: const code: Record<TelegramSendFailureReason, string> = { …, unknown: 'E_UNKNOWN' }`
  → `// after: const code: Record<TelegramSendFailureReason, string> = { …, 'not-dispatched': 'E_NOT_SENT', unknown: 'E_UNKNOWN' }`
  **Who must act:** exhaustive code over the reasons or the evidence. See
  [migration](docs/guide/upgrading.md#a-request-that-never-left-is-its-own-send-outcome). → ADR 0253
  **Affects:** `stitchkit/telegram` TelegramSendFailureReason, TelegramSendFailure(evidence), TELEGRAM_SEND_FAILURE_REASONS, classifyTelegramSendFailure(reason)
- `stitchkit/files/packaging` — **a packaging plugin fails a build that carries another
  installation's loader.** The plugin packages only the default Darwin loader of the `stitchkit` it
  was created from; an entry that imports another installation (another version, or the same
  version under another path, as when a build tool brings its own copy) used to build, ship that
  installation's default loader and refuse the addon on macOS at run time. The build now fails with
  an error naming both versions and roots.
  `// before: Bun.build({ plugins: [toolCopy.createNativePackaging(…).plugin] }) // entry imports another stitchkit`
  → `// after: Bun.build({ plugins: [entryCopy.createNativePackaging(…).plugin] })`
  **Who must act:** builds that take the plugin from a `stitchkit` the entry does not import. See
  [migration](docs/guide/upgrading.md#a-packaging-plugin-packages-only-its-own-installation). → ADR 0254
  **Affects:** `stitchkit/files/packaging` createNativePackaging(plugin)

### Added

- `stitchkit/telegram` — `createTelegramBotTransport()`, a `fetch` for the Bot API senders that
  connects before it writes: a failure before the first byte is `TelegramNotDispatchedError`
  (`stage`: `lookup`, `connect`, `request`), any later one stays unknown. Addresses race in the
  resolver's order (Happy Eyeballs); the lookup, the connection rounds, the answer's time and its size are bounded.
  The senders' `fetch` option is now typed `TelegramFetch` (`(url, init) => Promise<Response>`), which
  the global `fetch` still satisfies. → ADR 0253
- `stitchkit` — `parseNDJSON` and `parseSSE` read any byte source: a `Response`, a
  `ReadableStream<Uint8Array>` (a Bun child's `stdout`) or an `AsyncIterable<Uint8Array>` (a Node
  child's `stdout`), with `signal` cancelling the source. `createNDJSONDecoder` drives the same
  bounded reader by `push(chunk)` / `end()` for a socket's `data` callback. A line past
  `maxLineBytes` throws `StreamLineLimitError` (`limitBytes`, `lineBytes`) at the chunk that crossed
  the limit, so memory stays bounded; a source ended inside a line under `finalLine:
  'require-newline'` throws `StreamTruncatedLineError`. They extend the `RangeError` and `SyntaxError`
  thrown before, so `instanceof` still holds; their `name` is now the class name and their message
  ends with the bytes seen. A decoder stops at
  its first error, and an abort rejects with the signal's reason even when `onParseError` is set.
- `stitchkit/files/packaging` — `inspectNativeArtifact(bytes)` classifies a built artifact as
  `packaged`, `unpackaged` or `no-loader` by a marker every generated loader now carries
  (`module.exports.stitchkitNativeLoader`), in latin1 and UTF-16LE. It replaces the documented search
  for `STITCHKIT_NATIVE_NOT_PACKAGED`, which every bundle with a lock carries as an error code and so
  refused correct builds. → ADR 0254
- `stitchkit upgrade` — every breaking item from 0.104.0 carries an `**Affects:**` line naming its
  entrypoints and exports (or `behaviour`), and `release:check` refuses a breaking item without it.
  The CLI reads the project's imports (`--cwd`, default `.`) and gives each item a verdict:
  `affects this project` with `path:line`, `not used here`, `behavioural — check by hand` with the
  importing files, or `not declared — check by hand` for older items; `--json` prints the verdicts.
- `stitchkit/testing` — `createManualClock()`: manual time for schedules, retries and deadlines. Due
  timers fire in deadline order with real event-loop yields between them, so `advance(10_000)` does
  not skip a retry armed at the fifth second; `hold` keeps time still while real work of unknown
  length runs and fails naming it past `holdLimitMs`; `until` moves deadline to deadline; one move
  runs at a time. It is the
  clock of `createManagedSchedule`, a durable sleep, a revision signal and bounded admission.

### Fixed

- `stitchkit/server`, `stitchkit/process`, `stitchkit/files` — loading these leaves no longer calls
  a Node API: process identity built its command runner with `promisify(execFile)` at module scope,
  so a browser bundle that reached the server leaf for an error class (where `node:util` is an empty
  module) threw `promisify is not a function` while loading, although nothing called it.

## [0.107.0] - 2026-10-06

### ⚠️ Breaking changes

**Who must act:** builds that call `createNativePackaging` with `delivery: 'embedded'`; also rebuild
any artifact made without the packaging plugin by 0.105.0–0.106.1.

- `stitchkit/files/packaging` — **embedded delivery names no output paths.** A standalone executable
  carries the Darwin addon inside itself, so `createNativePackaging({ delivery: 'embedded' })` takes
  only `platform` and `architecture`; `entryPath` and `assetPath` changed nothing in the executable
  and are now refused by the type and the schema. The ready result types its addon as
  `NativePackagingEmbeddedAsset` (`bytes`, `size`, `sha256`, no `outputPath`), with
  `NativePackagingEmbeddedOptions` and `NativePackagingEmbeddedResult` beside it. Companion
  delivery is unchanged.
  `// before: createNativePackaging({ platform: 'darwin', architecture: 'arm64', delivery: 'embedded', entryPath, assetPath })`
  → `// after: createNativePackaging({ platform: 'darwin', architecture: 'arm64', delivery: 'embedded' })`
  **Who must act:** builds with `delivery: 'embedded'`. See
  [migration](docs/guide/upgrading.md#embedded-native-packaging-names-no-paths). → ADR 0252
  **Affects:** `stitchkit/files/packaging` createNativePackaging(delivery: 'embedded'), NativePackagingOptions, NativePackagingResult, NativePackagingAsset

### Fixed

- `stitchkit/files`, `stitchkit/server`, `stitchkit/process` — a bundle or compiled executable
  built without native packaging no longer carries the absolute path of the package on the build
  machine. Since 0.105.0 the default Darwin loader computed its addon path from `__dirname`, which
  Bun inlines as a string, so the artifact named the builder's directories and on another Mac
  looked for the addon there. The loader now reads its own file through `module.filename`, which is
  not an absolute path inside a bundle, and refuses there: the first call that needs the addon
  reports the Darwin backend `unavailable` with the new stage `packaging` and native code
  `STITCHKIT_NATIVE_NOT_PACKAGED`, and the message names `createNativePackaging`. An installed
  package loads the addon as before (ADR 0252).
- `stitchkit` — the package declares `"sideEffects": false`: it has no import side effects, so a
  bundler drops what a consumer does not use. A bundle that imports only the managed file boundary
  from `stitchkit/files` no longer carries the lock, process identity or the Darwin loader, and
  needs no decision about native packaging.

- `stitchkit/agent-runtime` — `createDeferredAgentToolSurface({ runtimeTools })` accepts a
  `RuntimeToolDefinition[]` from `stitchkit/tools` again, without a cast. Since 0.105.0 the
  registration type holds `present` as `unknown` while the deferred catalog expected
  `{ agent?: unknown }`, so the two public types of one package no longer met.
  `DeferredAgentRuntimeToolDefinition.present` is open like the registration's; a presenter that is
  not a function, or that has no `output` schema, is still refused at construction.

### Documentation

- The 0.105.0 entry "bundles no longer emit Darwin addons" said an unpackaged bundle looks for the
  addon beside the original package files and reports the backend `unavailable` elsewhere. In
  0.105.0–0.106.1 "beside the original package files" was the absolute path of the package on the
  build machine, inlined into the artifact. The native IO guide and the 0.103.13 migration now say
  what each release does, which calls load the addon (process identity, exclusive locks and
  contained Agent file operations, on macOS only; never the managed file boundary), and how to
  check an artifact by its loader instead of by the presence of `.node` bytes.

## [0.106.1] - 2026-10-06

### Documentation

- `stitchkit/process` — the native IO guide no longer says `setsid -f helper` returns once the new
  session exists: it forks and returns at once, its child calls `setsid()` a moment later, and a
  leader that exits immediately still caught it in the group in 13 of 300 launches under load. The
  deterministic form is a leader that waits until the helper has reported, after its own
  `setsid()`, that it left.
- `stitchkit/process` — `NativeCommandError` names both causes of `COMMAND_CLEANUP`: handles left
  open past `cleanupTimeoutMs` after a stop, and output pipes left open past `drainTimeoutMs` after
  the leader exited. The error's `cause` holds the failure of the bound that tripped.

## [0.106.0] - 2026-10-06

### ⚠️ Breaking changes

**Who must act:** code passed to `runNativeCommand`'s `onLeaderSettled` that treats
`kind: 'error'` as "the command was stopped" (a caller abort, `timeoutMs`, an exceeded output budget
or a failing sink).

- `stitchkit/process` — **a stopped leader settles as `'stopped'`, with its exit.**
  `NativeCommandSettlement` gains `{ kind: 'stopped', cause, exitCode, signal }`: a stopped command
  waits for the stop signals and the leader's exit, then settles with the stop's `cause` and the
  exit code and signal the kernel reported (`SIGTERM`, or `SIGKILL` once the grace ended), which
  were lost before. `'error'` now means only that no exit of the leader was observed (it could not
  start, or its exit did not arrive within `cleanupTimeoutMs`); `'exit'` is unchanged. The hook
  still runs once, after the stop sequence instead of beside it.
  `// before: onLeaderSettled: (e) => { if (e.kind === 'error') stopped(e.cause) }` →
  `// after: onLeaderSettled: (e) => { if (e.kind === 'stopped') stopped(e.cause, e.signal) }`
  **Who must act:** code that handles a stop in `kind === 'error'`. See
  [migration](docs/guide/upgrading.md#a-stopped-leader-settles-as-stopped). → ADR 0248
  **Affects:** `stitchkit/process` runNativeCommand(onLeaderSettled), NativeCommandOptions(onLeaderSettled), NativeCommandSettlement

### Added

- `stitchkit/process` — `runNativeCommand` takes `stdio: 'inherit'`: the command gets the caller's
  stdin, stdout and stderr, so a terminal stays a terminal (colour, prompts, `isatty`); `capture`,
  `onOutput`, `stdin`, `maxOutputBytes` and `drainTimeoutMs` are refused by name with it.
- `stitchkit/process` — `runNativeCommand` takes `group: 'caller'`: the command joins the caller's
  process group, so a Ctrl-C at the terminal reaches it; only its leader is stopped (default stop
  `{ target: 'leader', signal: 'SIGTERM', graceMs: 100 }`), and `descendants` and a group stop are
  refused, since its group is the caller's. → ADR 0248

## [0.105.2] - 2026-10-06

### Added

- `stitchkit/process` — `runNativeCommand` takes `onLeaderStarted({ pid })`, called once right
  after the leader exists (a throw stops the command with that error), and `drainTimeoutMs`,
  which bounds how long the output pipes may stay open after the leader exited: a holder that
  left the group with `setsid` otherwise keeps the command waiting until `timeoutMs` or the
  signal, and with the bound it ends with `COMMAND_CLEANUP`.

### Documentation

- `stitchkit/process` — the native IO guide no longer says that `cleanupTimeoutMs` bounds the drain
  after the leader exited; it bounds the wait after a stop, and `drainTimeoutMs` bounds the drain.

## [0.105.1] - 2026-10-06

### Added

- `stitchkit/process` — `NativeCommandResult.descendantsStopped` reports that the group still had
  members after the leader exited and that `descendants: 'terminate-after-leader'` stopped them,
  so a helper ended this way is visible in the result instead of only missing afterwards.
- `stitchkit/files/packaging` — `assetPath` accepts `[hash]`, replaced by the first 16 hex digits
  of the addon's published SHA256, so two installed versions get different companion names
  (`addons/darwin-arm64-[hash].node`); the loader requires exactly that name.

### Fixed

- `stitchkit/files` — `sweepAtomicStaging` returns `[]` for a `directory` that does not exist yet
  instead of throwing `ENOENT`; any other listing failure still throws.
- `stitchkit/process` — an option `runNativeCommand` does not know is refused by name, and the
  removed `killGraceMs` names its replacement, `stop: { target: 'group', graceMs }`: a spread
  object can carry a key the type never checked.

### Documentation

- `stitchkit/process` — the 0.105.0 note that a descendant leaving the group with `setsid` is
  unaffected holds only when it has left before the leader exits: `setsid helper &` and
  `nohup helper &` race the leader and are stopped, `setsid -f helper` survives. The native IO
  guide shows the measured forms, how a guardian or worker that holds a child until it exits
  maps onto `runNativeCommand`, and why a child inheriting the terminal stays a plain spawn.
- `stitchkit/files/packaging` — calling `createNativePackaging` has to stay in the build step;
  importing the leaf from a module that is also bundled is side-effect free.

## [0.105.0] - 2026-10-05

### ⚠️ Breaking changes

**Who must act:** consumers who bundle `stitchkit/files`, `stitchkit/process` or contained-file
tools for Darwin and relied on the bundler embedding or copying the native addon, and callers
of `withExclusiveLock` that depended on age-based reclaim of an empty lock file; code that names
a removed runtime-tool type, imports `stitchkit/agent-runtime/harness-tools` or compares agent
control error codes; callers that send a JSON array as text to a string-or-array tool field;
code that constructs an `AppError` or an `ApiError` with more than its code; build scripts
that read `sourcePath` from a `createNativePackaging` asset, pass it a `platform` other than
`'darwin'` or parse `native-assets.json`; and
operators of a diagnostic journal that must not start over damaged retained files, code that
constructs or reads `DiagnosticJournalRecoveryError`, and protocols that embed
`DiagnosticJournalRecoveryStatusSchema`; and callers of `runNativeCommand` that pass `killGraceMs`
or rely on a helper in the command's process group outliving the command;
and code that imports `publishCli` or its types from `stitchkit/cli`.

- `stitchkit/cli` — **`publishCli` moves to the new evolving entrypoint `stitchkit/cli/publish`.**
  `publishCli`, `CliPublicationOptions`, `CliPublicationPhase` and `CliPublicationResult` are no
  longer exported from `stitchkit/cli`, with no re-export left behind. Publication is release
  infrastructure whose limits, staging and recovery are still being found, and the stable CLI
  could not hold its shape; the manifest, signatures, installer and updater it writes for stay in
  `stitchkit/cli`, which remains stable. The call, its options and its result are unchanged.
  `// before: import { publishCli, type CliPublicationOptions } from 'stitchkit/cli'` →
  `// after: import { publishCli, type CliPublicationOptions } from 'stitchkit/cli/publish'`
  **Who must act:** code that imports `publishCli` or a `CliPublication*` type from
  `stitchkit/cli`. See [migration](docs/guide/upgrading.md#cli-publication-has-its-own-entrypoint).
  → ADR 0245
  **Affects:** `stitchkit/cli` publishCli, CliPublicationOptions, CliPublicationPhase, CliPublicationResult

- `stitchkit/process` — **`killGraceMs` becomes the `stop` policy.** How a cancelled command
  stops is one named object: `target` `'group'` (the signal goes to every member, as before) or
  `'leader'` (cooperative cancellation: only the leader is signalled, its exit ends the grace and
  whatever it left in the group gets KILL), `signal` (`SIGTERM` by default, or `SIGINT`, `SIGHUP`,
  `SIGQUIT`, `SIGUSR1`, `SIGUSR2`), `graceMs` up to one hour (was 10 000 ms), and `killOn`, an
  `AbortSignal` that ends any grace with KILL to the whole group. The output pipes stay open
  through the grace and its output is dropped, so a leader writing while it shuts down does not
  meet a broken pipe. The process surface ceiling grows by one name, `NativeCommandStopPolicy`.
  `// before: runNativeCommand({ …, killGraceMs: 500 })` →
  `// after: runNativeCommand({ …, stop: { target: 'group', graceMs: 500 } })`
  **Who must act:** callers that pass `killGraceMs`. → ADR 0243
  **Affects:** `stitchkit/process` runNativeCommand(killGraceMs), NativeCommandOptions(killGraceMs)

- `stitchkit/process` — **a command's leftover group members are stopped after its leader
  exits.** `runNativeCommand` takes `descendants: 'terminate-after-leader' | 'leave'`, and
  omitting it means `'terminate-after-leader'`: once the leader has exited, whatever it left in
  the command's process group is stopped by the `stop` policy before the pipes drain, so a
  command no longer leaks its helpers or waits for one that holds its output pipe. A real daemon
  leaves the group with `setsid` and is unaffected. `'leave'` keeps a helper that has to outlive
  the command.
  `// before: runNativeCommand({ …, timeoutMs })  (the leader's helpers kept running)` →
  `// after: runNativeCommand({ …, timeoutMs, descendants: 'leave' })`
  **Who must act:** callers whose command starts a helper in its own process group that must
  keep running after the command returns. See
  [migration](docs/guide/upgrading.md#a-command-stops-what-its-leader-left).
  → ADR 0246
  **Affects:** `stitchkit/process` runNativeCommand(descendants), NativeCommandOptions(descendants)

- `stitchkit/server`, `stitchkit/files`, `stitchkit/process` — **bundles no longer emit Darwin
  addons.** The packaged Darwin loader names its addon by a computed path, so a Bun bundle of
  these entrypoints is one JS file with no `.node` output on every operating system, and
  `bun build --outfile` works again for Linux server apps. An artifact that must carry the
  Darwin addon is built with the `stitchkit/files/packaging` plugin; without it the bundle looks
  for the addon beside the original package files and reports the backend `unavailable`
  elsewhere, never a dead owner.
  `// before: bun build src/native.ts --compile --outfile=dist/native  (addon embedded)` →
  `// after: Bun.build({ …, plugins: [createNativePackaging({ platform: 'darwin', architecture: process.arch, delivery: 'embedded', entryPath, assetPath }).plugin] })`
  **Who must act:** Darwin packagers of bundled or compiled artifacts using these entrypoints.
  Linux and portable bundles need no change. See [migration](docs/guide/upgrading.md#released-migration-010313).
  → ADR 0235
  **Affects:** `stitchkit/server`, `stitchkit/files`, `stitchkit/process` behaviour
- `stitchkit/files/packaging` — **`createNativePackaging` checks each addon against a digest the
  package published, and returns the verified bytes.** `native-assets.json` is now written when
  Stitchkit is built, at `formatVersion: 2`, with the `path`, `size` and `sha256` of every Darwin
  addon present then; the reader refuses any other format version. Before, `sha256` was computed
  from whatever file sat in `node_modules`, so an addon substituted after installation got its own
  "original" digest. Each selected addon is now read once and compared by size and SHA256; a
  difference returns `{ state: 'mismatch', code: 'NATIVE_ASSET_DIGEST_MISMATCH', architecture,
  expected: { size, sha256 }, actual: { size, sha256 } }` for the first differing addon, and an
  architecture the manifest does not list is `missing`. `platform` is the closed enum `'darwin'`:
  another platform is a type error and a schema refusal that throws, no longer an `unsupported`
  result, which now names only an unsupported architecture. A ready asset drops `sourcePath` and
  carries `bytes` (the verified bytes) and the published `size` and `sha256`; embedded delivery
  gives Bun those same bytes instead of reading the file again. Call it once per build and reuse
  the result.
  `// before: copyFileSync(asset.sourcePath, join(outdir, asset.outputPath))  (asset: { sourcePath, outputPath, sha256 })` →
  `// after: writeFileSync(join(outdir, asset.outputPath), asset.bytes)  (asset: { outputPath, size, sha256, bytes })`
  `// before: native-assets.json { formatVersion: 1, assets: { arm64: 'native/darwin-arm64.node' } }` →
  `// after: native-assets.json { formatVersion: 2, assets: { arm64: { path, size, sha256 } } }`
  `// before: createNativePackaging({ platform: target.platform, … })  (non-Darwin → 'unsupported')` →
  `// after: if (target.platform === 'darwin') createNativePackaging({ platform: target.platform, … })`
  **Who must act:** build scripts that read `asset.sourcePath`, re-hash the addon themselves,
  switch over the refusal `code`/`state`, parse `native-assets.json`, or pass a `platform` other
  than the literal `'darwin'`.
  See [migration](docs/guide/upgrading.md#native-packaging-verifies-published-digests).
  → ADR 0241
  **Affects:** `stitchkit/files/packaging` createNativePackaging(platform), NativePackagingAsset(sourcePath), NativePackagingResult(code)
- `stitchkit/files` — **`withExclusiveLock` publishes its lock with the owner already recorded,
  and `ownerlessGraceMs` defaults to `null`.** The owner record is written to a temporary file
  and hard-linked to the lock name, so the name never exists without an owner and a stalled
  holder can no longer be displaced after the former 5 000 ms default. An empty lock file
  left by an older writer is reclaimed by age only when asked for:
  `// before: withExclusiveLock(path, run)  (an empty lock older than 5 s was taken)` →
  `// after: withExclusiveLock(path, run, { ownerlessGraceMs: 5_000 })  (only for legacy empty files)`
  The lock directory must support hard links, and a holder killed mid-publication leaves a
  `.lock-*.tmp` sibling that the next reclaim removes.
  **Who must act:** callers that relied on the age-based reclaim of an empty or unreadable lock
  file, and locks on a filesystem without hard links; every other caller is unaffected.
  See [migration](docs/guide/upgrading.md#exclusive-locks-publish-their-owner-first).
  → ADR 0238
  **Affects:** `stitchkit/files` withExclusiveLock(ownerlessGraceMs), ExclusiveLockOptions(ownerlessGraceMs)
- `stitchkit/tools/connections` — **a `timeoutMs` or `maxResponseBytes` that is not a positive
  integer within range throws a `RangeError`** instead of falling back to the default. This
  shipped in 0.104.0 without a breaking entry.
  `// before: timeoutMs: 0  (the default applied silently)` →
  `// after: timeoutMs: 0  (RangeError; omit the option to take the default)`
  **Who must act:** callers that passed 0, a negative, a fractional or an oversized limit.
  See [migration](docs/guide/upgrading.md#connection-limits-are-validated).
  **Affects:** `stitchkit/tools/connections` defineMcpClientConnection(timeoutMs), defineOpenApiConnection(timeoutMs), McpConnectionLimits, ConnectionOperationLimits
- `stitchkit/testing` — **`serializeSurfaceValue` is removed.** It was a second name for the
  package's one canonical serializer. `canonicalJson` from `stitchkit/primitives` is that
  serializer, bounded and with a typed refusal:
  `// before: serializeSurfaceValue(manifest)` →
  `// after: canonicalJson(manifest, { maxBytes: 16 * 1024 * 1024 })`
  **Who must act:** tests that call `serializeSurfaceValue`.
  See [migration](docs/guide/upgrading.md#one-canonical-json-serializer).
  → ADR 0199, ADR 0238
  **Affects:** `stitchkit/testing` serializeSurfaceValue
- `stitchkit/agent-runtime` — **`canonicalAgentJson` follows the one admissibility table of
  `canonicalJson`.** A value nested deeper than 100 levels is refused with a
  `CanonicalJsonError`, and an `undefined` object member is omitted instead of failing. It still
  reads a value as `z.json()` did, so `-0` hashes as `0` and an own `__proto__` member is dropped
  (the public `canonicalJson` refuses `-0` and keeps `__proto__`). Bytes of every value both
  accepted are unchanged, so stored digests and archives still match.
  `// before: canonicalAgentJson({ a: undefined }) threw, a 101-level value was accepted` →
  `// after: canonicalAgentJson({ a: undefined }) === '{}', a 101-level value throws (reason 'depth')`
  **Who must act:** code that puts a value nested deeper than 100 levels into agent store events,
  archives or projections. See
  [migration](docs/guide/upgrading.md#one-canonical-json-serializer).
  **Affects:** `stitchkit/agent-runtime` canonicalAgentJson
- `stitchkit/application` — **`DirectoryInbox` sets a hard-linked entry file aside as
  `invalid`, and `accept` takes the schema's input type.** A dropped file with more than one
  link is never trusted, because another name can still rewrite it (since 0.104.0, without a
  changelog entry). `DirectoryInboxConfig` gains the schema input type as a second type
  parameter, and `DirectoryInbox` and `DirectoryInboxResource` take that input type as their one
  parameter (it was the entry type); for a schema without a transform the two are equal and
  nothing changes.
  `// before: accept({ ...identity, entry: { amount: 42 } })  (the output of z.string().transform(Number))` →
  `// after: accept({ ...identity, entry: { amount: '42' } })  (the input; it is stored as given and parsed on delivery)`
  **Who must act:** producers that drop hard links into an inbox directory, and callers that pass
  `accept` the output of a transforming schema.
  See [migration](docs/guide/upgrading.md#directory-inbox-entries).
  **Affects:** `stitchkit/application` DirectoryInbox, DirectoryInboxConfig, DirectoryInboxResource; `stitchkit/application/directory-inbox` createDirectoryInbox
- `stitchkit/application` — **`createDiagnosticJournal` checks only the last line of each file
  when it opens** (`startupScan: 'tails'`, the default), so opening no longer parses and
  validates every line of every retained generation. The scan still reads each file once in
  large blocks to count lines, so opening still takes time proportional to the bytes retained,
  at read speed. `recovery` in the status no longer reports a damaged row in the
  middle of a file unless the journal is opened with `startupScan: 'full'`.
  `// before: createDiagnosticJournal({ path, eventSchema, limits })  (every line of every file was parsed)` →
  `// after: createDiagnosticJournal({ path, eventSchema, limits, startupScan: 'full' })  (the same full scan)`
  **Who must act:** operators that read `recovery` at startup to find damaged rows in the middle
  of a file. See [migration](docs/guide/upgrading.md#journal-startup-scan).
  **Affects:** `stitchkit/application/diagnostic-journal` createDiagnosticJournal(startupScan)
- `stitchkit/application/diagnostic-journal`, `stitchkit/application` — **opening a diagnostic
  journal moves a file it cannot keep in place aside and starts, instead of refusing to start.**
  A torn active file with `maxFiles: 1`, a generation name that is not a regular file and a
  retained file that cannot be read are renamed to `<file>.quarantined-<epoch>` beside the
  journal (`onStartupRefusal: 'quarantine'`, the default) and never deleted. Every open lists
  every quarantined file beside the journal in `getStatus().recovery.quarantined` until the
  operator removes it: the ones it moved first, with their `reason`, then earlier ones without
  one; at most 32, with `quarantinedUnlisted` counting the rest.
  `onStartupRefusal: 'fail'` keeps refusing, now always with
  one typed `DiagnosticJournalRecoveryError` whose `reason` is
  `'torn-without-retention-slot' | 'not-a-regular-file' | 'unreadable'`; its constructor takes
  an options object and `recovery` is present only for a torn single slot.
  `DiagnosticJournalRecoveryStatusSchema` gains the optional `quarantined` and
  `quarantinedUnlisted` fields; the schema is `.strict()`, so a reader parsing with an older copy
  refuses a status that carries them.
  `// before: createDiagnosticJournal({ path, eventSchema, limits })  (threw on a damaged or unreadable retained file)` →
  `// after: createDiagnosticJournal({ path, eventSchema, limits, onStartupRefusal: 'fail' })  (the same refusal, typed)`
  **Who must act:** operators of a journal that is a source of truth and must not start over
  damage (declare `'fail'`); code that constructs `DiagnosticJournalRecoveryError` or reads its
  `recovery`; protocols that embed `DiagnosticJournalRecoveryStatusSchema` and their readers.
  See [migration](docs/guide/upgrading.md#journal-startup-quarantine).
  → ADR 0240
  **Affects:** `stitchkit/application/diagnostic-journal` createDiagnosticJournal(onStartupRefusal); `stitchkit/application` DiagnosticJournalRecoveryError, DiagnosticJournalRecoveryStatusSchema

- `stitchkit/cli`, `stitchkit/tools`, `stitchkit/tools/mcp` — **one runtime-tool declaration.**
  `RuntimeToolExecution`, `RuntimeToolExecutionWithOutput` (cli), `RuntimeMcpToolDefinition`,
  `RuntimeMcpToolDefinitionWithOutput` (tools/mcp) and `ToolSurfaceDefinition` (tools) are removed.
  `RuntimeToolDefinition`, `RuntimeToolDefinitionWithOutput` and `RuntimeToolDefinitionWithoutOutput`
  are the same neutral, peer-free types on all three entrypoints, and the presenters are the
  adapter's extension: the fourth type argument of `RuntimeToolDefinitionWithOutput`
  (`RuntimeMcpToolPresenters<…>` on `tools/mcp`, `RuntimeToolPresenters<…>` on `tools`), or
  `defineRuntimeTool`, which fixes it. `RuntimeToolDefinition` is the one registration type, and an
  inline handler written in `runtimeTools: [...]` is typed again instead of failing with TS2339 on
  `never`. `ToolSurfaceProjection` is the one surface container.
  `// before: satisfies RuntimeToolExecutionWithOutput<typeof input, typeof output>` →
  `// after: satisfies RuntimeToolDefinitionWithOutput<typeof input, typeof output>`
  `// before: satisfies RuntimeMcpToolDefinitionWithOutput<typeof input, typeof output>` →
  `// after: satisfies RuntimeToolDefinitionWithOutput<typeof input, typeof output, undefined, RuntimeMcpToolPresenters<z.output<typeof output>>>`
  **Who must act:** code that names a removed type, and code that annotates a definition with
  presenters as `RuntimeToolDefinitionWithOutput<I, O>` from `stitchkit/tools` (use `defineRuntimeTool`
  or pass the presenter type as the fourth argument). Values returned by `defineRuntimeTool` and
  `createRuntimeToolFactory` need no change.
  See [migration](docs/guide/upgrading.md#one-runtime-tool-declaration).
  → ADR 0236, ADR 0238
  **Affects:** `stitchkit/cli` RuntimeToolExecution, RuntimeToolExecutionWithOutput; `stitchkit/tools/mcp` RuntimeMcpToolDefinition, RuntimeMcpToolDefinitionWithOutput; `stitchkit/tools` ToolSurfaceDefinition, RuntimeToolDefinitionWithOutput
- `stitchkit/tools`, `stitchkit/tools/mcp` — **a flattened union keeps declaration order.**
  With `flattenUnionInput: true`, properties, enum values and branch labels are advertised in the
  order of their first appearance across the variants instead of alphabetically, so the bytes of
  every flattened tool listing (and any provider prompt cache keyed on them) change once.
  Alternatives of different kinds (`anyOf`) keep their one canonical order.
  `// before: union([{ kind: 'b', z: 1 }, { kind: 'a', a: 1 }])  → properties kind, a, z; kind enum a|b` →
  `// after: the same union → properties kind, z, a; kind enum b|a`
  **Who must act:** consumers with snapshot tests or caches of flattened tool schemas, and
  anyone using `flattenUnionInput: true`: regenerate the snapshots.
  See [migration](docs/guide/upgrading.md#flattened-unions-keep-declaration-order).
  → ADR 0238
  **Affects:** `stitchkit/tools`, `stitchkit/tools/mcp` behaviour
- `stitchkit/tools`, `stitchkit/cli` — **a list written as text is refused in every
  string-or-array field.** `coerceJsonArgs`, and so every tool surface, throws a validation error
  naming the field when a union that keeps a string member receives a string that parses to an
  array the union's array member accepts. Before, `'["a","b"]'` in `z.union([z.string(),
  z.array(z.string())])` was read as one plain string. The `view_file`-only refusal is this rule;
  a list written as text as an *element* of the array is no longer refused by name.
  `// before: { paths: '["a.png"]' }  (the string "[\"a.png\"]" reached the handler)` →
  `// after: { paths: ['a.png'] }  (the text form is VALIDATION_ERROR: "paths is a list written as text")`
  **Who must act:** callers that send a JSON array as text to a string-or-array field; a plain
  string, including one that is not a list the array member accepts, is unchanged.
  → ADR 0218, ADR 0239, ADR 0238
  **Affects:** `stitchkit/tools`, `stitchkit/cli` behaviour
- `stitchkit/agent-runtime` — **the `stitchkit/agent-runtime/harness-tools` leaf is removed.** It
  was one `mountAgent` call with the run's fence composed in; no consumer imported it.
  `// before: tools: createAgentHarnessTools(({ context }) => ({ services: [svc], context }))` →
  `// after: tools: ({ context, toolFenceLifecycle }) => mountAgent([svc], { context, lifecycle: composeToolLifecycle(undefined, toolFenceLifecycle) })`
  **Who must act:** imports of `stitchkit/agent-runtime/harness-tools`. See
  [migration](docs/guide/upgrading.md#one-runtime-tool-declaration).
  **Affects:** `stitchkit/agent-runtime/harness-tools` *
- `stitchkit/agent-runtime/realtime`, `stitchkit/agent-runtime/browser` — **control errors use one
  vocabulary, and the binding authorizes requests, not events.** `ACCESS_DENIED` is `FORBIDDEN`, and
  a closed connection answers `CONNECTION_CLOSED` instead of a denial. `AgentControlErrorCode`
  (`AgentControlErrorCodeSchema`) is the closed set every response and `AgentControllerState.error`
  carries. `authorize` receives `source: 'request' | 'delivery'` and runs once per request; the
  events of an attached conversation flow under the grant that request created until
  `binding.revoke(conversationId, matches?)` drops it, and a refusal then reaches the browser as an
  `access-denied` delivery that puts the controller in `error` (`FORBIDDEN`). A reconnect rejects
  the previous connection's requests so a small `maxPendingRequests` cannot leave the controller in
  `connecting`. Both leaves are evolving and experimental.
  `// before: if (state.error?.code === 'ACCESS_DENIED') …` →
  `// after: if (state.error?.code === 'FORBIDDEN') …`
  **Who must act:** code that compares control error codes, and applications that revoke access while
  a stream is open (call `binding.revoke`; before, every event re-asked `authorize`).
  **Affects:** `stitchkit/agent-runtime/browser` AgentControlErrorCode, AgentControlErrorCodeSchema, AgentControllerState(error); `stitchkit/agent-runtime/realtime` bindAgentHarnessRealtime(authorize), AgentHarnessRealtimeBinding(revoke)
- `stitchkit/contract`, `stitchkit/server`, `stitchkit/node` — **`AppError` takes its fields by
  name.** The constructor had seven positions, so a call that set only `retryable` read
  `new AppError(code, message, 409, undefined, undefined, undefined, true)`. The code stays first;
  everything else is one options object, and `new AppError(code)` still works:
  `// before: new AppError('CONFLICT', 'stale', 409, { revision: 7 }, 'reload', undefined, false)` →
  `// after: new AppError('CONFLICT', { message: 'stale', status: 409, details: { revision: 7 }, hint: 'reload', retryable: false })`
  The options are `message`, `status` (default 500), `details`, `hint`, `traceId`, `retryable` and
  the standard `cause`. A subclass calls `super(code, { message, status })` the same way.
  **Who must act:** code that constructs an `AppError` or extends it with more than the code.
  The `notFound`, `badRequest`, `unauthorized`, `forbidden`, `conflict` and `rateLimited` helpers
  are unchanged. See [migration](docs/guide/upgrading.md#error-constructors-take-named-options).
  → ADR 0238
  **Affects:** `stitchkit/contract`, `stitchkit/server`, `stitchkit/node` AppError
- `stitchkit` — **`ApiError` takes its fields by name.** The constructor had eight positions
  and call sites ended in `undefined, undefined, retryable`. The code stays first and the rest
  is one options object; `new ApiError(code)` still works:
  `// before: new ApiError('RATE_LIMITED', 429, undefined, 'slow down', 'wait', 'trace-1', { cause }, true)` →
  `// after: new ApiError('RATE_LIMITED', { status: 429, message: 'slow down', hint: 'wait', traceId: 'trace-1', retryable: true, cause })`
  The options are `status` (default 0), `details`, `message`, `hint`, `traceId`, `retryable` and
  `cause`. **Who must act:** code that constructs an `ApiError`, which is mostly tests and
  custom transports; code that only reads `code`, `status`, `details`, `hint`, `traceId`,
  `retryable` or `cause` is unaffected. See
  [migration](docs/guide/upgrading.md#error-constructors-take-named-options).
  → ADR 0238
  **Affects:** `stitchkit` ApiError

### Added

- `stitchkit/files` — `isAtomicStagingName(name)` and `sweepAtomicStaging({ directory,
  olderThanMs, signal })` recognise and remove the staging files that an atomic write killed
  before publication leaves beside its target. The staging name `.stitchkit-<24 lowercase
  hex>.tmp` is now a **stable public contract**: one module produces it for `writeFileAtomic`,
  `writeFileAtomicSync`, the managed writer, the chunk spool and the agent runtime's contained
  write, and changing it is a breaking change. The sweep removes only regular files older than
  the required `olderThanMs`, never follows a symlink and never enters a subdirectory; sweeping
  abandoned staging is the caller's responsibility. The files surface ceiling grows by three
  names. → ADR 0242
- `stitchkit/primitives` — `canonicalJson` refuses with a `CanonicalJsonError` (a `TypeError`)
  whose `reason` is `'cycle' | 'negative-zero' | 'depth' | 'nodes' | 'bytes' | 'not-json'`
  (`CanonicalJsonRefusal`), so an exceeded limit is told apart from a value that is not JSON.
  The primitives surface ceiling grows by two names and the testing ceiling shrinks by one.
- `stitchkit/application` — `FileStateStoreOptions.maxBytes` bounds the state read (default
  64 MiB); a larger file is refused before it is parsed and is not reported as corruption.
  `DiagnosticJournalConfig.startupScan: 'tails' | 'full'` chooses what opening reads.

### Documentation

- `stitchkit/observability`: request rows, `runUnitOfWork` rows and schedule status carry no
  per-operation CPU, by decision (ADR 0244). A `process.cpuUsage()` delta across an operation's
  wall-clock interval absorbs every interleaved operation and timer, and Bun gives no async
  segment boundary to measure correctly. The guide
  ([CPU is not attributed to work](docs/guide/observability.md#cpu-is-not-attributed-to-work))
  states the process-CPU window you can observe and the rule for building attribution yourself.
- 0.103.13 shipped two breaking changes as a patch: the Darwin native-asset delivery and the
  refusal of repeated non-array CLI options. The upgrade guide now carries a migration for each
  ([native assets](docs/guide/upgrading.md#released-migration-010313),
  [repeated options](docs/guide/upgrading.md#cli-repeated-options-are-refused)). `release:check`
  refuses a patch whose notes carry any breaking marker.

### Fixed

- `stitchkit/agent-runtime`: `probeAgentProcessSandbox` never rejects. A `probe()` that throws
  synchronously, rejects or returns something that is not a grade resolves to
  `{ grade: 'unavailable', reason }` with a fixed reason (`'sandbox probe failed'` or
  `'sandbox probe returned no valid grade'`), cached like any grade until `refresh: true`. The
  cause (an adapter error may carry absolute paths) stays out of the grade and is emitted as a
  process warning. A synchronous throw used to escape raw and was not cached. The probe cache is
  keyed by the sandbox object, so a sandbox is expected to be long-lived.
- `stitchkit/agent-runtime/coding-tools`: a sandbox `prepare()` that throws refuses the command
  with `SANDBOX_UNAVAILABLE` and the fixed reason `'sandbox prepare failed'`; the adapter's error
  message no longer reaches the agent. The original error of a failed `prepare()` or `probe()`
  rides on the refusal as its `cause`, which the mount's `hooks.onToolError` (and
  `afterToolCall`'s `error`) receives, so an application with a structured log records it
  there; the tool envelope carries only the code and the fixed reason, and the coding tools emit
  no process warning. `probeAgentProcessSandbox` called directly still warns, because it
  returns only the grade.
- `stitchkit/process`: a group that reported `ESRCH` is not sent SIGKILL afterwards, so a
  recycled group id is never signalled.
- `stitchkit/agent-runtime`: a stopped coding command is classified by a typed stop reason
  instead of its message text; the sandbox terminates a direct child's group without wrapping it
  in a placeholder command, and a slot whose cleanup was not proven stays occupied (documented).
- `stitchkit/application`: a `DirectoryInbox` entry whose name is already in `rejected/` no
  longer stops the pass with `EEXIST`. Identical bytes are the entry already set aside and the
  new file is only removed; different bytes are kept under `<name>.<first 16 hex of SHA-256>`.
  A failure of one entry's own file is reported through `onError` and the pass continues with the
  next entry, and an entry that changes during its read or is not a regular file is released
  for a later attempt instead of throwing out of the pass.
- `stitchkit/application`: `createFileStateStore` commits nothing for a transition whose
  resulting state encodes to the bytes it started from (the directory inbox passes over
  already-receipted files without a single write), and reads and fences the lock fewer times per update. Every update still reads and
  rewrites the whole state, so keep `retain` of the directory inbox as small as duplicate
  detection needs.
- `stitchkit/cli/publish`: `publishCli` removes `.publish-*` staging directories left by a publisher that
  died mid-build, under its publication lock, so they no longer fill the directory entry cap.
  Each stored version is decompressed once per publication instead of up to five times.
- `stitchkit/files`: one descriptor open and one atomic staging sequence serve every managed
  read and write. `rejectSymlinks` alone decides whether a symlink leaf is followed, a
  too-large file reports its observation whatever its link count, and the managed writer stages
  through a hidden `.stitchkit-<random>.tmp` file whose length does not depend on the target name. The synchronous atomic write has the same
  fault controls as the asynchronous one.
- `stitchkit/remote`: `implementRemote` keeps the status and the retryability of a remote failure
  that carries no stitchkit error envelope. A `503` page, a `429` or a `404` becomes `HTTP_ERROR`
  with that status and a fixed message, and a refused connection becomes `CONNECTION_REQUEST_FAILED`
  (`502`); neither carries `details`, so the upstream body, URL and credentials stay in the raw cause.
  Before, both became `INTERNAL_SERVER_ERROR` `500`, which says `retryable: false`. One rule decides
  `retryable` for every origin: the declared value, else the status (`408` included, so a deadline the
  remote client hit is retryable like a local `408`; a cancelled call stays `false`).
- `stitchkit/cli`: command help prints only the bounds a schema declares. An integer prints
  `<integer>` instead of `[>=-9007199254740991, <=9007199254740991]`; `.min(1)` prints `>=1` and
  `.positive()` prints `>0`. Repeating `-h` or `--help` in any spelling shows help instead of an
  argument error.
- `stitchkit/telegram`: a broadcast caps its own backoff between transient failures at
  `maxRetryDelayMs` (computed by the shared backoff formula) and halts only when the provider's
  `retry-after` exceeds that limit. With `maxRetryDelayMs: 5000` the fourth transient failure used
  to halt the whole broadcast.
- `stitchkit/agent-runtime`: the realtime binding's `authorize` hook gets one deadline shared
  with every other bounded wait, and deliveries that arrive while it is deciding share its one
  answer instead of asking again.
- Limit options that are not positive safe integers are refused with one message that ends in the
  value received, in `stitchkit/application`, `stitchkit/files`, `stitchkit/server`,
  `stitchkit/agent-runtime`, `stitchkit/primitives` and `stitchkit/process`.

## [0.104.2] — 2026-10-04

### Added

- `stitchkit/files/packaging`: one multi-target companion plugin packages both Darwin addons into a universal JS artifact; explicit per-architecture output paths preserve single-target and embedded recipes.

### Fixed

- Native qualification waits for the helper’s actual first write instead of inferring readiness from startup timing.

## [0.104.1] — 2026-10-04

### Added

- `stitchkit/files/packaging` — evolving build-only `createNativePackaging` resolves the
  installed target addon, original SHA256 and a Bun-compatible plugin for custom companion
  placement or embedded standalone delivery. Runtime leaves keep the same native owner;
  archives, signing and installation policy remain application-owned. → ADR 0233

### Documentation

- The JS native-asset delivery migration first affected in 0.103.13 is explicit in the
  [upgrade guide](docs/guide/upgrading.md#released-migration-010313), including single-file
  packaging, complete output graphs and the distinct npm/JS/compiled delivery paths.

## [0.104.0] — 2026-10-04

### ⚠️ Breaking changes

**Who must act:** consumers constructing schema-dependent CLI/MCP tools inline,
custom state-store adapters, callers using retired file-lock options or broadcast
halt fields, consumers validating closed HTTP error schemas, and applications
collecting raw tool causes from protocol stderr. Follow the 0.104.0 migration guide;
native CLI commands and ordinary one-argument state transitions remain valid.

- `stitchkit/cli` — **construct schema-aware managed runtime tools before registration.**
  The CLI registry no longer contextually types raw inline handlers or SDK-specific `present`.
  This keeps strict NodeNext declarations independent of optional MCP/AI peers while preserving
  the canonical schema-validating runner and strictly typed construction.
  `// before: runtimeTools: [{ input, output, handler: ({ input }) => …, present }]` →
  `// after: const tool = { … } satisfies RuntimeToolExecutionWithOutput<typeof input, typeof output>; runtimeTools: [tool]`
  Keep SDK presenters on a definition constructed with `defineRuntimeTool` instead.
  **Who must act:** callers constructing schema-dependent handlers or transport presenters inline
  in `CliConfig.runtimeTools` / `CliInvokerConfig.runtimeTools`. Existing typed definitions and
  native `commands` need no change. See [migration](docs/guide/upgrading.md#released-migration-01040).
  → ADR 0227
  **Affects:** `stitchkit/cli` CliConfig(runtimeTools), CliInvokerConfig(runtimeTools)
- `stitchkit/application` — custom state adapters must supply an active, fenced
  `StateStoreUpdateContext`: `transition(current)` → `transition(current, context)` inside
  their protected transaction. Remove file-store `staleLockMs` / `retryMs`:
  `{ staleLockMs, retryMs, lockTimeoutMs }` → `{ lockTimeoutMs }`. Live and unknown owners
  cannot be reclaimed by age; legacy lock recovery requires proof that the owner stopped.
  Ordinary one-argument transition callbacks still work. → ADR 0228
  **Affects:** `stitchkit/application` StateStore, StateStoreUpdate, StateStoreUpdateContext; `stitchkit/server` createFileStateStore(staleLockMs), FileStateStoreOptions(retryMs)
- `stitchkit/telegram` — broadcast halt uses `TelegramBroadcastFailure`:
  `report.halt.reason` → `report.halt.kind`. An unknown send outcome becomes durable
  `uncertain` and halts without replay; explicit retry classifiers certify that the failed
  attempt did not apply its effect. → ADR 0228
  **Affects:** `stitchkit/telegram` runTelegramBroadcast(halt), TelegramBroadcastReport(halt)
- `stitchkit/tools`, `stitchkit/tools/mcp` — construct schema-dependent MCP tools before
  heterogeneous registration: `runtimeTools: [{ input, output, handler, present }]` →
  `const tool = { … } satisfies RuntimeMcpToolDefinitionWithOutput<typeof input, typeof output>; runtimeTools: [tool]`.
  Existing valid `defineRuntimeTool` values remain accepted. MCP presenters now retain the
  official SDK's required content and metadata types: `present: { mcp: () => ({}) }` →
  `present: { mcp: () => ({ content: [] }) }`. **Who must act:** inline MCP constructors
  and presenters returning malformed content or metadata. → ADR 0231
  **Affects:** `stitchkit/tools` createMcpHandler(runtimeTools), mountMcp(runtimeTools); `stitchkit/tools/mcp` buildMcpServer(runtimeTools), RuntimeMcpToolPresenters
- `stitchkit/contract`, `stitchkit/remote` — error envelopes and framed errors admit an
  optional boolean `retryable`. A closed error schema must add
  `retryable: z.boolean().optional()` before upgrading producers that declare it; envelopes
  without a declaration remain unchanged. See [migrations](docs/guide/upgrading.md).
  These migrations require a minor release. → ADR 0232
  **Affects:** `stitchkit/contract`, `stitchkit/remote` behaviour
- `stitchkit/tools`, `stitchkit/cli` — raw unexpected tool errors are observed through
  `hooks.onToolError` / `hooks.afterToolCall` instead of being printed on protocol stderr.
  **Who must act:** applications collecting raw tool causes from `console.error`; configure
  an internal hook sink instead. MCP resolver failures reach the same observing hooks without
  rerunning the handler or its lifecycle. → ADR 0229
  **Affects:** `stitchkit/tools`, `stitchkit/cli` behaviour

### Fixed

- `stitchkit/cli` runtime and declarations require no optional MCP/AI peers. Packed installed
  proofs check strict NodeNext with `skipLibCheck: false` and execute native/managed commands
  in Bun and Node. Post-publication proofs install neutral and SDK consumers as siblings so
  transport peers cannot hide a declaration leak. Three CLI type exports name the neutral
  construction and registration contracts; the shared void definition retains one owner.

- `implementRemote` forwards caller cancellation through the typed HTTP client for endpoints
  with and without arguments. Aborts are safe `REQUEST_ABORTED` failures (CLI exit 130),
  with no automatic replay. Cooperative origins receive request cancellation; applications
  still own cancellation of external work. Explicit error `retryable: false` / `true`
  survives HTTP, CLI, MCP, AI tools and framed contract streams; an omitted field keeps
  the existing defaults and transport retry policy.
- Connection failures expose safe codes and phase/operation budgets through the existing
  CLI/MCP/AI error boundary. Raw URLs, credentials, bodies and unknown exceptions remain
  available to local observers while tool output and stderr contain safe errors.
- State stores and broadcasts verify the actual exclusive lock generation before committing.
  A readable legacy or live owner is never reclaimed merely because its lock is old.
- Numeric SemVer prereleases retain their ordering during CLI updates and publication:
  `1.0.0-rc.10` follows `1.0.0-rc.2`.
- Native Bun HTTP requests keep the framework request deadline and caller cancellation
  as their timeout policy, disabling only Bun's independent socket idle timer. Both HTTP
  client paths share one native adapter; explicit/custom fetch, Node/browser/Next request
  identity, retry policy and existing raw/stream lifetime semantics stay compatible.

### Added

- `DirectoryInbox.accept({ source, key, entry })` durably admits programmatic work to the
  existing directory inbox. The first payload wins; capacity, encoded bytes and completed
  receipt retention are finite. Renewable claims fence stale completion and cleanup.
- An injected Telegram broadcast classifier supports known retry waits, transient failures,
  permanent refusals and ambiguous send outcomes. Provider waits are never shortened.
- `publishCli` builds a bounded target set with one immutable stamp, verifies source admission,
  commits assets before the public manifest, recovers completed versions and retains verified
  history. Existing signatures, installer and updater keep one implementation.
- `stitchkit/tools/mcp` serves the existing HTTP/stdin-stdout MCP implementation with Zod
  and the MCP SDK as its feature peers. Installing the AI SDK is unnecessary for this leaf.
- MCP discovery and calls have independent `limits.discovery` / `limits.call` deadlines and
  raw byte ceilings; omitted fields inherit the existing shared limits.
- A managed stateful-client recipe covers startup, dependent resources, partial failure,
  forced shutdown and restart with the existing application lifecycle.
- Reviewed surface growth: application +6 intake/context names, Telegram +2 classifier
  names, CLI +4 publisher names; connection diagnostics and policy gain named public types.
  The MCP leaf shares existing owners and gives strict MCP construction its own contracts.

## [0.103.13] — 2026-10-04

### ⚠️ Delivery migration

- `stitchkit/process`, `stitchkit/files` and contained-file tools in Bun JS distributions:
  the static Darwin addon graph adds companion assets. This delivery change was published
  as a patch, although packagers assuming one output must migrate:
  `--outfile=dist/native.js` → `--outdir=dist --entry-naming=native.js` and retain all outputs.
  Ordinary npm imports keep their package assets; Bun compiled executables embed them.
  **Who must act:** custom JS packagers and installers, including single-archive delivery.
  [Migration](docs/guide/upgrading.md#released-migration-010313).

### Fixed

- Darwin native process and contained-file backends retain a static addon dependency through
  Node-compatible package builds, minified Bun/Node bundles and Bun standalone executables.
  Bundlers emit native assets automatically; Bun compile embeds the target architecture addon.
  Backend load failures keep their original internal cause and serialize safe stage/code
  diagnostics instead of an empty object. Installed Darwin proofs exercise relocated artifacts,
  exact process ownership, lock recovery, contained-file races and missing/corrupt backends.

- `stitchkit/cli`: repeated non-array options are refused before scalar coercion, including
  mixed boolean presence, separate values, inline values, negation and short aliases. The same
  rule covers framework and application globals. For example, `--check=false --check` is an
  argument error instead of silently selecting `false`. Single options, array repetition,
  untyped passthrough lists and command help retain their grammar.

## [0.103.12] — 2026-10-03

### Fixed

- `stitchkit/primitives`: bounded canonical JSON serializes one admitted snapshot, preserving
  historical key order and undefined handling while refusing unstable Proxy reads and oversized
  escaped UTF-8 output before unbounded encoding. Durable JSON predicates avoid copying or encoding.
- `stitchkit/process`: post-spawn launch failures retain cleanup ownership; process-group cleanup
  uses proven ownership and monotonic deadlines. Exclusive-lock stale guards have bounded depth.
- Direct sandbox launchers retain process-group cleanup through leader settlement.
- Release tooling requires every selected evidence job and remote exact-SHA push CI before tags;
  CI covers the complete affected tree independently of which packages are published, preserving
  package paths across renames and Unicode or control characters in filenames.
- Gate reuse includes tracked inputs matched by ignore rules, fingerprints only selected external
  inputs, rechecks them after execution and serializes memo mutations. Memory admission reads exact
  v1/v2 controller paths, including colons and trailing spaces; registry polling
  bounds requests, bodies and waits with one elapsed deadline.


## [0.103.11] — 2026-10-02

### Added

- `stitchkit/process`: native command limit errors expose a typed `reason` (`deadline` or `output-budget`) independent of their message; existing codes, causes, cancellation and cleanup guarantees are preserved.

### Fixed

- `stitchkit/files`: cancellation after acquiring an exclusive lock refuses the callback and releases ownership. Lock and reclaim-guard records use bounded descriptor reads and refuse FIFO, nonregular, linked, oversized or changing records.
- `stitchkit/process`: synchronous native launch failures settle external resources once before rejecting, with bounded cleanup and the original syscall cause.
- `stitchkit/agent-runtime`: coding commands share the native execution owner while retaining forced descendant cleanup, structural sandbox launchers, bounded artifacts and UTF-8 previews.
- Local gate evidence is saved only for stable inputs, including content changed and restored during a run. PostgreSQL fingerprint probes have finite budgets and distinguish URI connection overrides; unknown external inputs cannot authorize heavy memo reuse. Heavy concurrency accounts for visible cgroup memory limits.

## [0.103.10] — 2026-10-01

### Added

- `stitchkit/process`: `onLeaderSettled` observes launcher exit before inherited-pipe drain and settles resource scopes once on terminal failure; callbacks have bounded cancellation and preserve initial causes. Public process identity observation/probing preserves unavailable evidence and its cause from the existing Linux/Darwin owner.
- `stitchkit/files`: `ownerlessGraceMs: null` explicitly refuses age-based reclaim of unknown locks and guards; exact requested lock permissions survive restrictive umask, and failed descriptor setup cannot remove a replacement inode.
- Document and qualify neutral library bundling from public imports and published declarations with Zod as its only runtime peer; full-kernel install remains a build-time choice.

## [0.103.9] — 2026-10-01

### Added

- `stitchkit/files`: atomic create without replacement, explicit file/directory durability, publication-aware errors and opt-in strict descriptor reads with observed metadata.
- `stitchkit/primitives`: bounded production `canonicalJson` preserving historical UTF-16 sorted bytes. Public surface ceiling grows by two names for the serializer and inferred options; files grows by the publication error and metadata type.
- `stitchkit/process`: evolving POSIX Node/Bun one-shot command leaf with binary sinks, bounded capture, explicit environment policy and cancellation independent of the agent runtime (four public names; ADR 0224).

### Fixed

- Effect reconciliation releases caller waits on cancellation and ignores late results, including independently cancelled coalesced observers; document the external execution lease required across processes. Historical sticky uncertain remains unchanged; automatic absence-based retries require recipient authority.
- Managed reads preserve the primary error when descriptor cleanup also fails. Native command and reconciliation deadlines refuse timer overflow instead of silently firing after 1 ms.

## [0.103.8] — 2026-10-01

### Fixed

- Clarify core prepack build ownership in release assembly to prevent restoring a duplicate build.

## [0.103.7] — 2026-10-01

### Fixed

- Release candidates run structural preflight locally; every unit test and selected evidence lane still must pass in exact-SHA push CI before publication. Ordinary pushes retain fast checks.

## [0.103.6] — 2026-10-01

### Fixed

- Document fast-gate attestation boundaries and retained lane-environment checks for release verification.

## [0.103.5] — 2026-10-01

### Fixed

- Clarify release delivery checks: ordinary registry visibility, matching artifact bytes and fresh installed Bun/Node consumers.

## [0.103.4] — 2026-10-01

### Fixed

- Release tooling certifies completed fast checks separately, retains full exact-SHA CI before publication, and builds the core publication artifact once.

## [0.103.3] — 2026-10-01

### Fixed

- CLI help displays schema numeric bounds, string lengths and array item counts for
  contract, runtime and native commands, and application options. Alternative schemas
  keep their bounds in separate branches; argument validation is unchanged.

## [0.103.2] — 2026-10-01

### Fixed

- Flattened tool schemas retain distinct field descriptions with their discriminator
  labels, and advertise both availability and conditional requiredness. Structural
  deduplication keeps explanations separate from validation constraints; MCP, agent
  tools and manifests share the same projection. Runtime Zod validation is unchanged.

## [0.103.1] — 2026-09-30

### Added

- Agent composition over existing owners: `createAgentHarnessTools` in the optional
  `stitchkit/agent-runtime/harness-tools` leaf keeps the full mount
  configuration and adds the run fence; `createAgentController` handles one conversation
  over the existing realtime client. `useAgent` observes that controller from the optional
  `stitchkit/agent-runtime/react` leaf. `bindAgentHarnessRealtime` in the optional
  `stitchkit/agent-runtime/realtime` leaf derives context from server authorization and
  refuses forged tool evidence. Custom callbacks and resource allowlists remain intact.
- `inspectAgentRun` in `stitchkit/agent-runtime/testing` checks exact-run calls, successful
  tool results and successful terminal output. Policy stops and pending approvals fail
  completion assertions. Public surface budgets grow only for these composition owners.
  See ADR 0220 and the [composition guide](docs/guide/agent-composition.md).

### Fixed

- Detaching while an agent-control attachment snapshot is pending cancels the attachment
  and releases its lease, so closing a browser view cannot retain conversation control.

## [0.103.0] — 2026-09-30

### ⚠️ Breaking changes

- `stitchkit/application/diagnostic-journal` — **torn startup with `maxFiles: 1`
  now throws `DiagnosticJournalRecoveryError` before deleting any evidence**.
  Previously startup discarded the active file and continued. To preserve it,
  `limits: { ...limits, maxFiles: 1 }` → `limits: { ...limits, maxFiles: 2 }`.
  The acquired lock is released on refusal. → ADR 0219.
- `stitchkit/application/diagnostic-journal` — **startup inspects retained files
  and throws on inspection I/O failures**, instead of accepting unreadable
  archives unchecked. Unreadable archive + successful startup → explicit
  startup failure; restore the writer's read access before opening the journal.
  Corrupt rows themselves are reported through recovery status. → ADR 0219.

**Who must act:** operators using single-file retention with a potentially torn
active file, or retaining archives the writer cannot read. Configure at least two
slots for tail recovery and ensure read access to retained generations.

### Added

- `stitchkit/application/diagnostic-journal` — `readDiagnosticJournal` streams
  finite file snapshots through an owner `eventSchema`, retaining at most
  `maxLineBytes` of a row plus a fixed read chunk. It yields valid frames and
  explicit anomalies with file, byte offset, line, reason and skipped-byte count;
  filesystem errors throw separately. Complete frames without a final LF remain
  readable with a tail warning. Symlinks and non-regular paths are refused.
- `stitchkit/application` — schema-backed anomaly/read-result/recovery contracts
  and `DiagnosticJournalRecoveryError`. Reviewed surface budgets increase by
  seven pure exports here and two reader exports in the filesystem leaf. → ADR 0219.

### Fixed

- Diagnostic journal startup inspects active and retained generations under the
  exclusive lock. `getStatus().recovery` reports bounded startup observations of
  damaged rows; another start reconstructs them from the preserved files. A torn
  active file still rotates intact under the configured retention policy.
  With `maxFiles: 1`, startup throws `DiagnosticJournalRecoveryError` before
  deleting active or archived evidence and releases the lock. Configure at least
  two files to retain the torn file during recovery.
- Diagnostic journal integer schemas use Zod's `.int()` without deprecated
  `.safe()`; values outside the safe integer range remain rejected.

## [0.102.0] — 2026-09-30

### ⚠️ Breaking changes

- `stitchkit/tools`, `stitchkit/tools/contract`, `stitchkit/cli` — **`view_file`
  rejects JSON arrays encoded inside a `paths` string during input validation**,
  before file or network access, with a hint to pass an array or one path.
  Previously the text was accepted as one filename and failed with a misleading
  media-extension refusal. `paths: '["image.png"]'` → `paths: ['image.png']`.
  An encoded array inside an array element is refused too. Managed surfaces
  return `VALIDATION_ERROR`; raw MCP reports an input-validation error. → ADR 0218.

**Who must act:** callers that serialize the `paths` array into a string, or
branch on the former media-extension error for that input. Pass a real array
(or a single path string) and handle the validation error.

### Fixed

- `stitchkit/tools` — a local non-media extension refusal identifies the
  caller's path and the extension it saw, without reading the file.

## [0.101.3] — 2026-09-29

### Fixed

- **`stitchkit/tools/connections`** — a discovered MCP command whose tool
  answers with no content parts (a tool without an output contract) prints
  `null` on the CLI and exits `0`. It printed the whole envelope — the
  server's `_meta` and an empty `content` — as if that were the answer; a
  failed call with no parts now fails as `UPSTREAM_TOOL_ERROR` without
  relaying that envelope either.

## [0.101.2] — 2026-09-29

### Added

- **`stitchkit`** — `onUploadProgress` in React Native and Expo: the body goes
  to the platform's `XMLHttpRequest` as the client built it — the `FormData`
  itself, so a `{ uri, name, type }` file still streams from disk — and its
  upload events are the count. An injected `fetch` there is refused with a
  `TypeError` at the call. → ADR 0217.
- **`stitchkit`** — `uploadInChunks` takes any `ChunkSource` (`size` and
  `slice(start, end)`), not only a DOM `Blob`: an Expo `File` passes without a
  cast, and a part's `bytes` is what its `slice` returns. New type
  `ChunkSource`. → ADR 0217.
- **`stitchkit/files`** — `CHUNK_SPOOL_ERROR_CODES` and
  `isChunkSpoolErrorCode`, so an application that maps error codes onto its
  own recognises a spool refusal without its own list.

### Changed

- **`stitchkit/files`** — `ChunkSpoolAssembly.chunkPaths` is a `string[]`, a
  fresh array per `assemble`, so it passes to an API that takes one.

## [0.101.1] — 2026-09-29

### Added

- **`stitchkit`, `stitchkit/contract`** — `onUploadProgress` on
  `withOptions` for every call with a body: `{ sentBytes, totalBytes, attempt }`,
  first `0`, last `totalBytes`, counted again on a transport retry. Bun, Node,
  an injected `fetch` and a unix socket count a streamed body as the transport
  pulls it; a browser on its own fetch counts `XMLHttpRequest` upload events.
  Without the option a request takes the path it always did. New type
  `UploadProgress`. → ADR 0215.
- **`stitchkit`** — `uploadInChunks`: a file larger than one request as
  `init` → parts → `finalize` over three calls the application owns, with a
  client-minted id, repeats of a part on a failure that may pass, `finalize`
  never repeated, cancellation between parts and progress in file bytes.
  → ADR 0216.
- **`stitchkit/files`** — `createChunkSpool`: the server half — parts on disk
  under an owner and upload id with size+sha256 receipts, idempotent `open` and
  `put`, the first writer of a part winning across processes, ordered
  `assemble`, `sweep`; refusals are 4xx `AppError`s. → ADR 0216.

### Fixed

- **`stitchkit`** — `createHttpClient`'s `retry.statusCodes` fires against a
  stitchkit server. The error envelope was turned into an `ApiError` in
  `afterResponse`, before Ky saw the status, so a configured `503` retry never
  ran for any response carrying an envelope; it is now raised after the
  retries.

## [0.101.0] — 2026-09-29

### ⚠️ Breaking changes

- **`stitchkit/telegram`** — `TelegramInitDataUser` is `TelegramUser`. The same
  camelCase record now also comes out of `parseTelegramUser(ctx.from)`, so its
  name says any Telegram user. `import type { TelegramInitDataUser }` →
  `import type { TelegramUser }`.
- **`stitchkit/telegram`** — `TELEGRAM_BOT_TOKEN_PATTERN` matches the secret
  half of a token only, after `<bot id>:`, so masking with it keeps the bot's id
  (`123456:[redacted]`) — the only thing in a masked line that says which bot
  failed. Masking no longer needs it at all: `redact` masks bot tokens by shape.
  `sensitiveUrlPatterns: [TELEGRAM_BOT_TOKEN_PATTERN]` → nothing;
  `text.replace(new RegExp(TELEGRAM_BOT_TOKEN_PATTERN.source, 'g'), …)` →
  `redactTelegramBotToken(text)`. See ADR 0214 and the 0.101.0 migration in
  `docs/guide/upgrading.md`.

**Who must act:** code that names the type `TelegramInitDataUser` (rename the
import), and code that uses `TELEGRAM_BOT_TOKEN_PATTERN` to find or cut a whole
token. Code that only passes the pattern to a logger keeps working — and can
drop it, since tokens are masked by shape.

### Added

- `stitchkit/telegram` — `postgresTelegramUpdateStore`: the webhook update store
  in Postgres over one `query(text, parameters)` the application already has —
  Bun `sql.unsafe`, Prisma `$queryRawUnsafe`, `pg` `pool.query` — each rule one
  conditional statement with explicit casts, so a claim is atomic across
  processes and a driver returning `bigint` as a string or a `bigint` reads the
  same. `postgresTelegramUpdateStoreSchema(table)` is the table for a migration;
  `createTable: false` leaves the schema to it.
- `stitchkit/telegram` — `checkTelegramUpdateStore(make)`: every rule of
  `TelegramUpdateStore` on a fresh store, eight claims raced against each other,
  resolving with the violations. A store of one's own over an ORM is checked by
  the rules the shipped memory, SQLite and Postgres stores pass.
- `stitchkit/telegram` — `createTelegramOperatorDedupe`: the operator channel's
  dedupe window alone, for a bot that sends alerts itself — `(text, topic?)` is
  `{ send: true, text }` with the held-back counts, or `{ send: false, reason }`.
- `stitchkit/telegram` — `parseTelegramUser`: grammY's `ctx.from`, a Bot API
  `User` or a Mini App `user` as the one `TelegramUser` initData returns.
- `stitchkit/telegram` — `TELEGRAM_SEND_FAILURE_REASONS`, every reason as a
  list; the reasons' traits are one table, so a new reason without its traits
  does not compile.
- `stitchkit/telegram` — `redactTelegramBotToken(text)`.

### Changed

- `stitchkit/observability` — `redact`, and so every logger and audit sink,
  masks secrets by shape in every string: the secret half of a bot token, the
  password in `scheme://user:password@host`, and the value of a query parameter
  named as a secret (`token`, `access_token`, `api-key`, `key`, `sig`, …). A URL
  in an error message is the usual way a token reaches a journal, and no key
  name marks it.
- `stitchkit/observability` — an error keeps its own fields: a
  `TelegramBotApiError`'s `error_code` and `parameters`, a provider's `status`,
  written beside `name`, `message`, `stack` and `cause` and masked by the same
  rules. A field holding a class instance other than an error — grammY's
  `BotError.ctx` — is written as its class name, so one error cannot push its
  line past the bound and lose the stack.

### Fixed

- `stitchkit/telegram` — the update intake unwraps grammY's `BotError`: a
  `retry`, an `onFailure` and the error stored with the update saw the wrapper
  ("Error in middleware: …") instead of what the middleware threw, so a retry
  policy could not recognise the bot's own terminal error and retried it.

## [0.100.3] — 2026-09-29

### Added

- `stitchkit/react/keyboard` (new, evolving) — which part of a React screen
  gets a key. `useKeyLayer` puts a layer on one window-wide stack asked
  `overlay` → `local` → `route` → `zone` → `global`, innermost first within a
  kind (by element containment, so a panel outranks the page it mounted with);
  a live overlay is a barrier, keys typed in fields pass layers by except
  Escape, and the listener sits in the bubbling phase so widgets and fields keep
  what they handle. `useEscapeLayer` closes one level per press, and a held
  Escape closes one. `useNavZone` makes a list the arrows move through with real
  focus — roving `tabIndex`, `listbox`/`tablist` roles or `aria-current`,
  `select` and `highlight` modes, `onEnter`/`onExit` on the cross axis,
  `onBoundary` or `loop` at the ends, and `onReveal` for a virtualized list
  whose next row is not rendered yet — focus lands on it when it mounts. Hooks
  only; `react` is the only peer.
  → ADR 0212, [keyboard guide](docs/guide/keyboard.md)
- `stitchkit/telegram/html` (new, evolving; browser and server, no peer) —
  Telegram's HTML parse mode as a tree. `parseTelegramHtml` turns any markup
  into nodes Telegram accepts — synonyms renamed, block tags into line breaks, a
  link only with an `href` Telegram opens, an entity where Telegram forbids it
  (formatting inside `code`, a quote in a quote) kept as its words — and
  `renderTelegramHtml` / `sanitizeTelegramHtml` write it back.
  `splitTelegramHtml` cuts by what the reader sees, not the markup's length, at
  a paragraph, a line, a space, never inside a character or a custom emoji, and
  reopens every element across a cut with its attributes; `truncateTelegramHtml`,
  `telegramHtmlText`, `checkTelegramHtml` (what Telegram would refuse, without
  repairing), `escapeTelegramHtml`, `TELEGRAM_TEXT_LIMIT` /
  `TELEGRAM_CAPTION_LIMIT`. → ADR 0213, [guide](docs/guide/telegram.md#message-markup)
- `stitchkit/telegram` — a bot on a webhook. `claimTelegramWebhook` sets the
  webhook only where it already points to this address with this secret, or
  where `takeoverFrom` names the current owner's host (`'none'` for no webhook);
  the address carries an `owner` tag of the secret, so a copy of the production
  address with another secret is refused (`TelegramWebhookClaimError`:
  `owned-elsewhere`, `other-secret`, `not-confirmed`, hosts only).
  `checkTelegramWebhook` notices a webhook that moved; `receiveTelegramWebhook`
  answers a request — 403 without the secret, 200 once the update is recorded.
  `createTelegramUpdateIntake` records an update before Telegram is answered and
  handles it after: chat order kept, other chats alongside, a renewed lease per
  attempt, a sweep that takes over what a restart or a dead process left,
  retries, `maxAttempts`, repeats refused for `retainMs`; at least once. The
  store is an interface of atomic steps, with `memoryTelegramUpdateStore` and
  `sqliteTelegramUpdateStore` over a `bun:sqlite` or `node:sqlite` handle.
  → ADR 0213, [guide](docs/guide/telegram.md#a-bot-on-a-webhook)
- `stitchkit/telegram` — `dedupe` on `createTelegramOperatorChannel`: one
  message per fingerprint per window, the next one sent carries how many were
  held back, and a budget per window turns a storm into one count; held-back
  messages reach `onDropped` as `repeated` / `over-budget`. `sensitiveValues`
  masks exact secrets.
- `stitchkit/observability` — `sensitiveValues` on `createJsonLogger`,
  `createBoundedLogger` and `SanitizeOptions` masks exact secret values in every
  string; `secretValuesFromEnv(env)` collects them from variables named as a
  token, secret, key, password or credential and from inside URL variables,
  URL-encoded too.
- `stitchkit/telegram/screens` (new, evolving) — a bot's menus as declared
  screens over grammY. `telegramScreens<Ctx>()` declares screens and groups by
  path (`tg.screen('/project/:id').load(…).action(…).on(…).view(…)`), with params
  typed from the path literal, typed action buttons (`act.name(label, input)`)
  and a group `load` that checks access for every screen under it. A view is
  reconciled against what the chat shows by message key — only the part that
  changed is edited, order holds, "not modified" and a deleted message are
  absorbed — and the chat's record lives in any grammY `StorageAdapter`, so
  navigation and waiting for input survive a restart. Outcomes `stay`, `go`,
  `back`, `toast` and `notice` (a receipt, or a remark with `expiresInMs`);
  input deleted before any load or handler unless `keepMessage`; a params
  schema must accept its own output (a compile error otherwise); a refusal
  halfway leaves the record on the screen the chat was on; `screens.open`,
  `screens.button(link(…))` for notifications, `onStale`, `onError`, `onEvent`;
  a forged `callback_data` never reaches a handler. `createScreenTestChat(bot)`
  drives the application's own `Bot` against an in-memory Bot API. grammY is
  named in the declarations only. → ADR 0211, [guide](docs/guide/telegram-screens.md)

### Fixed

- `stitchkit/cli` — `--flag true` and `--flag false` after a boolean flag are
  its value. The word used to be read as a positional argument: it filled the
  first non-boolean field, so the refusal named a field nobody had touched, and
  `--flag false` turned the flag on. The same for a short alias, a framework
  flag (`--json false`) and an application option; any other word stays a
  positional, and command help says so.
- `stitchkit/telegram` — `telegramOperatorSender({ parseMode: 'HTML' })` sends
  markup Telegram accepts. The channel cuts a long text by characters, and the
  cut could end inside a tag, so Telegram refused the message and it was dropped
  as `refused`; the sender now cleans the markup and cuts it by what it shows.

## [0.100.2] — 2026-09-28

### Added

- `stitchkit/application` — `versionChangeOverlap: 'abnormal'` on
  `createProcessLifecycleLedger` (and `TransitionStartInput`) declares that
  builds never overlap: one process per deployment, the old one stopped before
  the new one starts. An open predecessor of another build is then a crash —
  `previousExit: 'abnormal'` (or `startup-failed`), closed at the new start,
  `ReadyFact.downtimeMs: null` instead of `0` — while `previousVersion` and
  `versionChanged` still describe the release. The default stays `handoff`;
  the type is `VersionChangeOverlap`.

## [0.100.1] — 2026-09-28

### Fixed

- `stitchkit/application` — an outbox action that succeeded is never sent again.
  A `send` result that is not JSON (a `Date`, a `bigint`) or does not fit
  `maxStateBytes` failed the checkpoint after the send, and the error was
  classified and retried: the same message went out up to `maxAttempts` times.
  The action is now confirmed with `receipt: null` and
  `unrecorded: 'not-json' | 'too-large'`, and the cause goes to `onError`; any
  other store failure while recording propagates as before.
- `stitchkit/application` — `delivery.retiredVersions` drains items queued under
  an earlier plan version through that version's projection. A plan version with
  no executor is no longer dropped: it is reported to `onError` as
  `NotificationPlanVersionError` and waits, spending no attempt, for a process that
  knows it — the other side of a rolling deploy or a rollback.
- `stitchkit/agent-runtime` — a schedule `dispatch` that returns a value other
  than a `retry`/`terminal` outcome (e.g. `jobs.push(...)`'s length) delivered;
  it was parsed as a failure and retried without end. Failed attempts of one
  occurrence now stop at `maxAttempts` (default 1000): a one-off schedule becomes
  `failed`, a recurring one skips to its next slot and keeps its cadence. A
  recorded reason is kept to 1000 characters.
- `stitchkit/agent-runtime` — once-only admission (`appendEventOnce`, used by every
  `complete()` and audited run) finds its event by identity instead of reading the
  whole conversation log, payloads included, inside the write transaction. Measured
  before on 1500 events of 100 KB: 223 ms and 770 MB RSS per admission. Drivers gain
  an optional `events.find`, the store an optional `findEventOnce`; invocation payload
  artifacts are keyed by artifact id, and ones written by 0.100.0 are still found.
- `stitchkit/files`, `stitchkit/application` — on a Linux kernel without time
  namespaces (before 5.6) an exclusive lock records its owner's PID namespace
  alone; since 0.100.0 it recorded no identity at all, so a lock left by a crashed
  owner was never recovered there. A timeout now names the attribution, liveness
  and identity evidence behind the refusal.
- `stitchkit/application` — a watch hub over `maxSubscribers` refuses through
  `open` instead of throwing from `attach`, where the throw landed in a connection
  handler. `bindRealtimeServer` catches a connection handler's failure, sync or
  async: that connection is closed and the error logged, and the server goes on.
- `stitchkit/application` — an invalidation that arrived during `holdMs`, while
  nobody watched, is read for the next subscriber; it received the old value as
  `live`.
- `stitchkit/application` — one admission scope shares one source and one read
  across client instances, as ADR 0208 states; each session-scoped tab opened its
  own source and read.
- `stitchkit/live` — a watch handle takes its key on `subscribe`, not when it is
  made, so handles that are never subscribed no longer hold keys or count against
  `maxKeys`.
- `stitchkit/application` — a change subscription whose lost connection fails to
  `close()` reconnects; it reported the failure and stayed disconnected for good.
- `stitchkit/agent-runtime` — audited streaming evidence no longer cuts the answer:
  past half of `maxPayloadBytes` the evidence is truncated and fingerprinted
  (`truncated: { parts, sha256 }`), where a fixed 1 MiB cap failed the run as
  `provider_failure`.
- `stitchkit/agent-runtime` — `complete()` returns a paid answer when its
  `invocation/finished` record cannot be written, with `receiptError`; it recorded
  the answer as failed and dropped the text. A failure payload that cannot be
  written — an error whose `cause` loops, which also no longer throws — keeps the
  `invocation/finished` record and the outcome.
- `stitchkit/agent-runtime` — the summary projection's `lastModelId` follows audited
  requests, which record the model under `sent`.
- `stitchkit` — `createSessionCredentials` bounds each storage call by
  `storageTimeoutMs` (default 30 s): a hung `storage.write` held the queue, so
  `logout()` never cleared persisted credentials. A call that lands after its
  deadline, when memory has moved on, is followed by a write of the current
  credentials or a clear. A refresh keeps the credentials the server issued in
  memory even when storing them fails, so a slow store cannot restore a spent
  pair. `SessionExpiredError` keeps the failure that stopped the work as `cause`.
- `stitchkit/application` — a failed watched read sends the browser the code and
  message of an `AppError` only; any other error's code and message — a driver's,
  with an address or a path in it — stay in the server log, and the frame says
  `The watched read failed`.

## [0.100.0] — 2026-09-28

### ⚠️ Breaking changes

- `stitchkit/application`, `stitchkit/live` — watched reads now enforce finite
  capacity by default: 1024 hub sources, 1024 hub subscribers, 1024 client keys
  and 128 listeners per key. Excess admission is refused instead of retaining
  unbounded state. Before: `createWatchHub({ read, watchable })` admitted an
  unlimited number of hub sources/subscribers. After, for a larger workload:
  `createWatchHub({ read, watchable, maxSources: 4096, maxSubscribers: 4096 })`.
  Set `maxKeys` and `maxListenersPerKey` on `createWatchClient` when needed.
  See ADR 0208 and the 0.100.0 migration in `docs/guide/upgrading.md`.

**Who must act:** watch consumers whose hub or client exceeds these defaults.
Choose explicit finite limits for the expected workload. Other consumers may
keep their existing configuration; new session and delivery APIs are opt-in.

### Added

- `stitchkit` — `createSessionScope` fences requests and final delivery by login
  lifetime; `createSessionCredentials` coordinates refresh and credential writes.
- `stitchkit/application` — managed change subscriptions with bounded keys,
  reconnect and periodic reconciliation; watch admission scopes and capacity limits;
  optional outbox action checkpoints and a separate projection receipt.
- `stitchkit/live`, `stitchkit/react` — session-scoped watch instances and explicit
  watched-handle/cache bindings. Hub reconciliation can repair lost hints without
  reconnect. Existing non-session watches and single-send outboxes remain supported.

- `stitchkit/agent-runtime` — public `createModelInvocationLedger` for plain text
  completions and shared agent provider receipts, with atomic idempotent admission,
  verified caller context, explicit fallback attempts, transport correlation IDs,
  provenance-aware usage and encrypted payload artifacts in the existing store.
  Opt in with the runtime `invocations` option. See ADR 0206 and the
  [migration example](docs/guide/agent-runtime.md#plain-completions-and-shared-invocation-receipts).

### Fixed

- `stitchkit/files`, `stitchkit/application` — exclusive locks and journal reclaim
  guards identify the owning boot and process lifetime, so a PID reused after a
  crash or reboot no longer impersonates an abandoned owner. Linux uses proc
  start ticks and namespaces; macOS uses the packaged native kernel probe.
  Unknown identity refuses takeover. Legacy records retain conservative PID
  checks and require operator recovery when a live PID has been reused. See ADR 0210.

## [0.99.0] — 2026-09-27

### ⚠️ Breaking changes

- `stitchkit/tools` — `flattenUnionInput` preserves object properties and typed
  array items when discriminated-union variants share a field with different
  structures. Flat mode no longer guarantees the absence of nested `anyOf`.
  Before: a collided object/array field was `{ type: ['object', 'array'] }`.
  After: `{ anyOf: [{ type: 'array', items: ... }, { type: 'object', properties: ... }] }`
  — alternatives in kind order, whatever the variant order. Every collision of
  different kinds takes this shape, a scalar one too (`string` / `string[]` →
  `{ anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] }`);
  nullable kinds keep `null` in each alternative's `type`, and differing nested
  object unions stay nested `anyOf` inside the alternatives.
  The containing union stays an object and the original contract still validates
  execution. Schema consumers must traverse these nested alternatives; no
  contract changes or global flatten opt-out are needed. This avoids provider
  rejection of array schemas with missing `items`. See
  [ADR 0205](docs/decisions/0205-flat-tool-collisions-retain-structural-alternatives.md).

**Who must act:** users of `flattenUnionInput: true` whose schema walkers,
snapshots or provider restrictions assume no nested `anyOf`. Other consumers
only update the dependency; runtime input validation is unchanged.

## [0.98.2] — 2026-09-27

The tag `v0.98.1` exists but was never published to npm: its publication failed.
Everything it carried is in this release.

### Fixed

- `stitchkit/live` — prepending to a watched array preserves future copy bases,
  so a sliding window sends the new head plus one copy run instead of rewriting
  the window. Duplicate lookup advances through each signature bucket once;
  full-value fallback and the delta wire format are unchanged.
- Package-scoped release commits now produce the same validated publication
  artifacts as release trains; a green CI run no longer omits their npm tarball.

## [0.98.0] — 2026-09-26

### ⚠️ Breaking changes

- `stitchkit/cli` — automatic stdin routing waits only 250 ms for its first byte.
  A producer that starts later now reaches required-field validation instead of
  waiting indefinitely. Before: `slow-producer | myapp generate`. After:
  `myapp generate --prompt "$(slow-producer)"`, or supply an explicit
  `CliConfig.stdin` reader. Once input starts, it is still read fully to EOF.
  → ADR 0203

**Who must act:** CLI consumers whose piped producer may take more than 250 ms
before writing its first byte. See the 0.98.0 migration in `docs/guide/upgrading.md`.

### Fixed

- `stitchkit/cli` — a missing required argument on an empty, open stdin pipe
  reaches validation after a 250 ms first-byte probe instead of hanging for EOF.
  Once data starts, the full stream is read to EOF without truncating delayed
  chunks. TTYs, explicit arguments, custom stdin readers and streaming commands
  retain their separate input behavior; see the CLI guide for delayed producers.

### Changed

- Release validation no longer limits stable-breaking releases by calendar cadence.
  Named entrypoints, stable ADR citations, minor versioning, dated changelogs,
  migrations and exact-SHA CI remain mandatory. See ADR 0204.

## [0.97.0] — 2026-09-26

### ⚠️ Breaking changes

- `stitchkit/agent-runtime` — schedule delivery has a 30-second deadline and durable
  retry pacing; `AgentSchedule.state` includes `failed`. Before: dispatch throws could
  retry immediately and callbacks could run indefinitely. After: return
  `{ status: 'terminal', reason: 'destination closed' }` to stop a schedule, or
  `{ status: 'retry', reason: 'temporarily unavailable' }` (or throw) for retries
  after 1–60 seconds; return `void` on success and honor the supplied `signal`.
  SQLite migrates to v4; stop old schedulers before opening the store with this version.
  See ADR 0202 and the 0.97.0 schedule migration in `docs/guide/upgrading.md`.

**Who must act:** schedule service consumers and operators of existing SQLite stores.

### Fixed

- Schedule selection uses indexed eligibility in batches of 32. Unique attempt tokens
  fence late results, cancellation produces no false firing, and recurring schedules
  coalesce missed slots in constant time. Retry identity and lateness survive restart;
  storage failures retain a bounded recovery timer instead of spinning or stopping.

## [0.96.1] — 2026-09-24

### Fixed

- `stitchkit/telegram` — **the operator channel no longer posts a bot token.**
  Bots post their errors to the operators' chat, and an error about a local
  Bot API file carries `<root>/<token>/…` in its path; the journal masked it,
  the chat did not. `createTelegramOperatorChannel` now masks a bot token in
  every message before it is queued — so a dropped message is reported masked
  too — plus any `sensitivePatterns` given, and `telegramOperatorSender` masks
  its own exact token whatever its shape.

## [0.96.0] — 2026-09-24

### ⚠️ Breaking changes

**Who must act:** only a project whose tests call a managed resource's phase
with a context object they wrote by hand — it adds `admission`. Every other
project raises its range; grammY polling admits updates by batch with no edit.

- `stitchkit/application` — **`ManagedResourceContext` carries the
  application's admission.** A resource that *fetches* work — a poller, a queue
  consumer — should not fetch while the application is starting or degraded,
  and until now reached the handle through a closure over a variable assigned
  after the graph that contained it. `context.admission`
  (`ManagedResourceAdmission`) offers `acquire()` and
  `acquireWhenAccepting(signal)`, which waits and then holds one operation,
  rejecting on abort and once the application can no longer admit. The kernel
  supplies it to every phase; a context built by hand in a test must add it:

  ```ts
  // before
  resource.close?.({ applicationId, signal, now, reportHealth, use })
  // after
  resource.close?.({ applicationId, signal, now, reportHealth, use,
    admission: { acquire: () => null, acquireWhenAccepting: () => new Promise(() => {}) } })
  ```

### Added

- `stitchkit/application/grammy` — **`grammyBotResources`**: a long-polling bot
  as `telegram-configuration` (the application's `configure`, e.g.
  `setMyCommands`, run before polling on every start) and `telegram-polling`,
  both after the bot's `dependsOn`, with those stable ids
  (`TELEGRAM_CONFIGURATION_RESOURCE_ID`, `TELEGRAM_POLLING_RESOURCE_ID`).
  Three consuming bots each assembled this pair by hand under their own names.
- `stitchkit/application/grammy` — `onEnded` on `grammyPollingResource` and
  `grammyBotResources`: called once when polling that was ready ends on its own
  (401, 409, a rethrowing `bot.catch`), never for a requested stop. grammY's
  poller does not recover in-process and the framework does not exit processes,
  so this is the one place an application turns that end into its shutdown.
- `stitchkit/observability` — **`createJsonLogger`**: the process journal for a
  bot or worker. One JSON line per call in pino's shape (numeric `level`,
  epoch `time`, `msg`) on standard output, through `createBoundedLogger`, so an
  `Error` under any key keeps name, message, stack and cause — a consuming
  bot's startup failure had reached its journal as `"error":{}` — and secrets
  are masked. `level`, static `fields`, injectable `write`; `JSON_LOG_LEVELS`
  names the numbers a line reader matches on (`error` is 50).
- `stitchkit/telegram` — **`runTelegramBroadcast`**: a broadcast resumable by
  name. The audience is written once, progress is an append-only journal; a
  send in flight at a crash is `uncertain` and not repeated; blocked, gone and
  never-started recipients are `unreachable` and never addressed again; a 429
  waits Telegram's `retry_after`; a server error is retried up to
  `maxAttempts`; a message Telegram cannot parse, or Telegram unreachable,
  halts the run without charging the recipient. Pacing at `ratePerSecond` (25),
  `dryRun`, one runner per name. `telegramBroadcastSender` is the standard
  `send` (`sendMessage` or `copyMessage`). Two consuming bots carried the same
  five-file subsystem with its own refusal phrases.
- `stitchkit/telegram` — **`createTelegramOperatorChannel`**: the operator's
  chat, apart from the journal. `post` returns at once and never throws; paced
  sends into forum topics, 429 honoured, the oldest message dropped on
  overflow and every drop reported with why; `drain` and `close` for the way
  down. `telegramOperatorSender` is the standard `send`.
- `stitchkit/telegram` — **`createTelegramLocalFiles`**: a file the local Bot
  API server wrote under `<root>/<token>/`. `resolve` and `remove` stay inside
  the bot's directory — `../`, an absolute path elsewhere and a link pointing
  out are refused on real paths — and a refusal names a reason, never the path
  or the token. `check()` for readiness. The recommended root variable is
  `BOT_API_FILES_ROOT`.
- `stitchkit/telegram` — `callTelegramBotApi` / `TelegramBotApiError`: one Bot
  API call over `fetch` whose refusal keeps `error_code`, `description` and
  `parameters` for `classifyTelegramSendFailure`, and
  `TELEGRAM_BOT_TOKEN_PATTERN` for a logger's `sensitiveUrlPatterns`.
- Public-surface ceilings raised for these: `stitchkit/telegram` 9 → 37,
  `stitchkit/application/grammy` 7 → 13, `stitchkit/observability` 61 → 65,
  `stitchkit/application` 277 → 278.

### Changed

- `stitchkit/application/grammy` — **`grammyPollingResource` admits updates by
  batch.** grammY confirms a batch by asking for the next one, whatever its
  middleware did, so an update that arrived while the application was
  starting, degraded or stopping was refused and then confirmed as handled —
  lost on every restart of two consuming bots. The resource now waits for
  admission before each long poll, returns a batch to grammY only while holding
  one admission lease for it, and on shutdown finishes that batch before
  `bot.stop()` confirms the offset. A batch the application will not admit is
  never returned; Telegram keeps it for the next process.
- `stitchkit/application/grammy` — `dependsOn` on both grammY resources takes
  resource objects as well as ids, like every other resource.

### Fixed

- `stitchkit/application/grammy` — a poller that ended on its own is one
  failure, not two. Its `drain` awaited the ended completion again and failed
  with the same error, so the shutdown that followed was `forced` and the
  journal carried a `drain` failure for an end that had already happened. The
  ended completion is now drained quietly, and `onEnded` runs a macrotask later
  so the kernel records it as `completion` before an observer's shutdown can
  mark the application stopping.

## [0.95.3] — 2026-09-23

### Fixed

- `stitchkit/live` — the watch client took a revision as a floor across two
  lives of the hub. Revisions count one hub's life of a key, so after an API
  restart the new hub answered the reopen with a `full` value at revision 1
  and the client dropped it, and every later one, as "no newer" until the new
  counter passed the old — while showing the key live. The first answer to
  each `open` is now taken whatever its revision; within one open the
  counter orders frames as before.
- `stitchkit/agent-runtime` — a turn total no longer knows more than its
  steps. `mergeModelTotals` took each field from the SDK aggregate, which the
  OpenRouter adapter had already summed with `cached_tokens ?? 0`, so a turn
  whose every request reported no cache figure ended as
  `{ value: 0, provenance: 'computed' }`. A field every step reported as
  `unavailable` now stays `unavailable` in the total; an explicit zero and a
  positive count are kept.

## [0.95.2] — 2026-09-23

### Added

- `stitchkit/voice` (new, browser **and** server, evolving, no dependencies) — the
  mechanics of a live voice conversation with an agent that applications were each
  carrying a copy of:
  - **`SentenceCutter`** — `next(text, final)` cuts a reply into finished sentences
    while it streams, so a voice starts on the first one; not at `3.5`, `т. е.` or an
    ellipsis before lowercase, never inside a fenced code block; `reset()` starts a
    new turn.
  - **`speakableText(markdown)`** — what a reader sees, without Markdown delimiters,
    link and image addresses, bare addresses, fenced code blocks or tables.
  - **`SpeechQueue<Prepared>({ prepare, play, lookahead, onError, discard })`** —
    speaks sentences in order and synthesises up to `lookahead` (default 1) while one
    plays, so a synthesiser that returns whole clips leaves no gap between sentences;
    `close()` finishes what is queued, `cancel()` aborts the playing sentence and every
    synthesis in flight and settles `done` at once; a failed sentence is reported and
    skipped.
  - **`LIVE_VOICE_PHASES` / `LiveVoicePhase`** — `opening`, `idle`, `hearing`,
    `thinking`, `speaking`.

  Migration for an application with its own copy: import these four from
  `stitchkit/voice` and delete the copy. A sequential queue over a streaming
  synthesiser is `lookahead: 0`.

## [0.95.1] — 2026-09-23

### Added

- `stitchkit/application/directory-inbox` (new, server, evolving) —
  **`createDirectoryInbox({ id, directory, schema, handle })`**, with its
  contract (`DirectoryInboxConfig`, `DirectoryInboxStateSchema`, …) in
  `stitchkit/application`: a managed resource that delivers each `<name>.json` entry
  another program drops into a directory to the application at least once,
  after readiness. Taken and done are separate durable records — a claim with a
  lease before `handle`, a receipt after it and only then the file removed — so
  a restart neither loses an entry nor repeats a finished one. A throwing
  handler is retried with a backoff; an entry that fails its schema, is too
  large or used up `maxAttempts` is moved to `rejected/` with its reason and
  the queue keeps flowing. `stopAdmission` stops taking entries, `force` aborts
  the delivery in flight. A consuming project wrote this receiver by hand.

## [0.95.0] — 2026-09-23

### ⚠️ Breaking changes

**Who must act:** a project that reads `downtimeMs` from a lifecycle start fact,
switches exhaustively over `LifecycleTermination`, `PreviousExit` or
`ProcessLifecycleFact`, imports `TransitionReadyInput`, or drives
`createProcessLifecycleLedger` by hand without `recordReady`. A project that uses `lifecycleLedgerResource` and only
stores the ledger raises its version range; a ledger file written by an earlier
version loads unchanged.

- `stitchkit/application` — **the lifecycle ledger measures the window nobody
  answered in.** `downtimeMs` was `startedAt` of the new process minus
  `stoppedAt` of the old one, so a 110 s forced drain read as the same ~4 s
  before and after it was fixed. A run now records `unavailableAt` when its
  admission stops (`lifecycleLedgerResource` does it at `stopAdmission`; by
  hand, `ledger.recordDraining()`) and passes an open `draining` phase.
  `ReadyFact.downtimeMs` is `readyAt` of the new run minus `unavailableAt` of
  the last run that served, with `unavailableSince` naming that moment; the old
  number stays on `StartFact` as `processGapMs`. A run that stops before it was
  ever ready ends `startup-failed` — recorded by itself on a rolled-back
  startup, or by the successor that finds it open — and `PreviousExit` gains
  the same value. A start closes every abandoned open run it finds, not only
  the newest. New names: `DrainingFact`, `transitionProcessDraining`.
  `TransitionReadyInput` is `TransitionRunInput`: one shape — which run, and
  when — taken by readiness and draining alike, and extended by
  `TransitionShutdownInput`; a second name for it would be an alias.
  `// before: ledger.subscribe((fact) => fact.type === 'started' && report(fact.downtimeMs))` →
  `// after:  ledger.subscribe((fact) => fact.type === 'ready' && report(fact.downtimeMs))`

### Fixed

- `stitchkit/agent-runtime` — **a provider stream cut mid-answer is a
  `provider_failure` on Bun 1.4 too.** Only a throw out of `doStream()` was
  marked as the provider's; Bun 1.4 delivers a cut connection as a rejected
  read of the stream `doStream()` already returned (`AI_APICallError: Failed to
  process successful response`), and that unmarked error ended the run as
  `runtime_failure`. Every failed read of the provider's stream is now marked;
  the runtime's own failures while consuming it keep their classes.

## [0.94.1] — 2026-09-23

### Added

- `stitchkit/files` — **`writeFileAtomic` and `writeFileAtomicSync`**, the
  framework's own atomic replace made public, in an asynchronous form that keeps
  the event loop running (a synchronous rename was measured holding a daemon's
  main thread for ~15 s). A random staging name created exclusively, the mode
  set on the descriptor before the file is visible (default `0o600`, not masked
  by the umask), `fsync`, rename. A consuming project kept its own copy for want
  of it.
- `stitchkit/files` — **`withExclusiveLock(path, run, options)`**, the
  diagnostic journal's owner-recording lock as one public primitive: waits up to
  `timeoutMs` (default 10 s) and stops the moment `signal` aborts; a refusal
  (`ExclusiveLockError`, `LOCK_TIMEOUT` / `LOCK_ABORTED`) names the resource and
  its holder. A dead owner on this machine is taken over; a live, slow or
  foreign one never is, by age or otherwise; a lock with no owner at all only
  after `ownerlessGraceMs`. The journal's lock now sits on it.
- `stitchkit/tools` — **`durability.effect(name, { run, reconcile })`**: an
  effect in another system at most once. The intent is recorded before `run`;
  an intent found without an outcome is settled by `reconcile` and never run
  again — `accepted` with the recipient's proof, or a recorded, final
  `uncertain`. `EffectUnresolvedError` when this call could not settle it;
  `reconcile` is bounded by `reconcileTimeoutMs`, a proof by 64 KiB. New ledger
  event kind `durability/effect`. → ADR 0200
- `stitchkit`, `stitchkit/contract` — **a tool view may declare only
  `defaults`.** `withToolView(endpoint, { defaults: { include: [] } })` changes
  what a tool call is given and keeps the full `output` as the tool answer, its
  validation and its advertised schema — the most common view, which had to
  repeat the endpoint's own `output` to be accepted. A view with no `defaults`,
  `output` or `project` is still refused; defaults are still checked against
  the input.
- `stitchkit/cli` — **`applyCliUpdate({ verify, verifyTimeoutMs })`** runs the
  new build before it replaces anything: the digest-checked bytes are written
  beside the target as an executable candidate, and a `verify` that throws or
  overruns leaves the target and any backup untouched and removes the candidate.

### Changed

- `stitchkit/cli` — **a leading dash is data unless it is an option.** A token
  is an option only as a long form or `-` plus a letter, so `note a "- item"`
  fills a positional instead of failing as an unknown option, and the token
  after an option that expects a value is that value — `--grep -foo` — unless it
  is itself an option (`--grep --json` still requires a value). A value that
  cannot be read as its field's type is refused as a usage error naming the flag
  and the text typed, `--tail expects a whole number, got "abc"`, where it was a
  validation error saying only "expected number, received string".
- `stitchkit/application` — **a repeated health report is not a new revision.**
  `reportHealth` with the value a resource already reported publishes nothing:
  no revision, no `changedAt`, no subscriber call. A resource confirming its
  health every second produced a snapshot per confirmation, and a subscriber
  that logs snapshots wrote ~1.7 GB a day of identical lines.

### Fixed

- `stitchkit/files` — the atomic write the CLI updater and checkpoint use wrote
  its bytes with one `writeSync`, which may write fewer bytes than asked, and
  left its staging file beside the target when the write or the rename failed.
- `stitchkit/application` — the diagnostic journal's `reclaim-stale` lock could
  be reclaimed twice at once: two processes that saw the same dead owner both
  unlinked, and the second removed the lock the first had just created.
  Reclaiming is now serialised, and releasing never removes a lock that is no
  longer this holder's.

## [0.94.0] — 2026-09-23

### ⚠️ Breaking changes

**Who must act:** every project that names a tool on an endpoint (`toolName`,
`ui`, `annotations`, `mcp`) — run the codemod once, and `defineContract` names
any endpoint it missed at startup; every project that imports one of the moved
names below — change the import path, nothing else. A project that does
neither only raises its version range.

- `stitchkit`, `stitchkit/contract` — **an endpoint's tool options are one
  `tool` group.** `toolName`, `ui`, `annotations` and `mcp` move into `tool: {
  name, ui, annotations, mcp }`, next to the new `tool.view`. Everything in the
  group is read by a tool surface and never by HTTP, so an endpoint that can
  never be a tool refuses all of it with one key, and `mcp` is no longer
  accepted on HTTP-only endpoint kinds where it meant nothing. `expose` stays
  where it is: it chooses transports, HTTP included. The old top-level keys are
  refused at definition time by name — the types cannot catch them, because
  `defineContract` infers its endpoints and inference admits extra properties,
  and an ignored `toolName` would rename a tool silently. A key inside the group
  that is not a tool option (a half-migrated `tool: { toolName }`) is refused the
  same way. `MethodDef` stays flat.
  A codemod moves the keys: `bun packages/core/scripts/codemod-tool-group.ts
  <dir>` from a checkout of this repository.
  `// before: { method: 'GET', path: '/', desc: 'List', toolName: 'user_list', annotations: { readOnlyHint: true } }` →
  `// after:  { method: 'GET', path: '/', desc: 'List', tool: { name: 'user_list', annotations: { readOnlyHint: true } } }`
  → ADR 0196
- `stitchkit`, `stitchkit/contract`, `stitchkit/tools`, `stitchkit/tools/invoker`,
  `stitchkit/tools/connections` — **one name for a tool transport.**
  `ToolTransport` and `TOOL_TRANSPORTS` (`['MCP', 'AGENT', 'CLI']`) are exported
  from `stitchkit/contract` beside `Transport` and `ALL_TRANSPORTS`;
  `RuntimeToolTransport`, `ToolSurfaceTransport` and `ToolInvokerTransport` are
  gone. The type is the same union.
  `// before: import type { RuntimeToolTransport } from 'stitchkit/tools'` →
  `// after:  import type { ToolTransport } from 'stitchkit/contract'` → ADR 0199
- `stitchkit/tools` — **the CLI is exported from `stitchkit/cli` only.**
  `createCli`, `defineCliCommand`, `CliConfig`, `CliSurfaceSource`,
  `CliPresentationPolicyConfig`, `CliWaitConfig`, `ExitCodeMap` and the
  `CliCommand*` types left `stitchkit/tools`, which also spared a CLI binary the
  MCP and AI peers that barrel pulls in.
  `// before: import { createCli } from 'stitchkit/tools'` →
  `// after:  import { createCli } from 'stitchkit/cli'` → ADR 0199
- `stitchkit/server` — **`parseSSE` is exported from `stitchkit` only.** It is a
  client parser and lived in both; `ParseSSEOptions` moved with it.
  `// before: import { parseSSE } from 'stitchkit/server'` →
  `// after:  import { parseSSE } from 'stitchkit'` → ADR 0199
- `stitchkit/testing` — **agent testing tools moved to
  `stitchkit/agent-runtime/testing`.** `runAgentStoreConformance`, its config
  and context types, and the race driver (`createAgentRaceBarrier`,
  `createAgentRaceDriver`, `createAgentRaceTrace` and their types) are exported
  there only; `stitchkit/testing` no longer imports the agent runtime.
  `// before: import { runAgentStoreConformance } from 'stitchkit/testing'` →
  `// after:  import { runAgentStoreConformance } from 'stitchkit/agent-runtime/testing'`
  → ADR 0197, ADR 0199
- `stitchkit/agent-runtime` — **the durability engine is exported from
  `stitchkit/tools` only.** `createLocalStepDurability`, `LocalStepDurability`,
  `LocalStepDurabilityOptions` and `StepDurabilityLedger` left
  `stitchkit/agent-runtime`; the engine and the event-log vocabulary it speaks
  now live in a neutral part of the source both products import.
  `// before: import { createLocalStepDurability } from 'stitchkit/agent-runtime'` →
  `// after:  import { createLocalStepDurability } from 'stitchkit/tools'`

### Added

- **An endpoint can answer tools with a declared view of its HTTP answer —
  `withToolView`.** A UI wants the full record and a model wants a card; a
  consuming project measured one list tool at 140 KB full and 14 KB as a card,
  and expressed the difference with seven pairs of endpoints on the same path.
  `withToolView(endpoint, { defaults, output, project })` declares it once, in
  `tool.view`: `defaults` join a tool call's arguments before the contract's one
  parse, so the single handler receives `include: []` from a model and loads
  less; the full result is validated, then projected (or sliced by `output`) and
  validated against the view's schema. MCP, the agent mount and the CLI answer
  with the view, and `outputSchema`, the advertised input `default`, the catalog
  stamp and the surface snapshot follow it; HTTP, OpenAPI, the typed client and
  `createToolInvoker` keep the full answer byte for byte. `project` is typed
  against the endpoint's own schemas, a slice whose schema does not accept the
  full result is refused at compile time, and `defineContract` refuses a view
  that cannot mean anything, or one not declared through `withToolView`. A
  surface-snapshot operation row gains `toolView` only where one is declared,
  so an application without views sees no snapshot change. `createToolInvoker`
  keeps the full answer unless given `toolSurface: true`, for an invoker that
  backs a transport a model reads. → ADR 0196
  `// before: list: {…, expose: ['HTTP']}, listAgent: {…, expose: ['MCP', 'AGENT'], toolName: 'user_list'}` →
  `// after:  list: withToolView({…, tool: { name: 'user_list' }}, { defaults: { include: [] }, output: UserCardList, project })`
- **`EndpointToolOptions`, `DeclaredToolView` and `WithToolView` types** on
  `stitchkit` and `stitchkit/contract` — the `tool` group, the view
  `withToolView` produces and the endpoint it returns.
- **`SqliteAgentChildManagerConfig` type** on `stitchkit/agent-runtime` — the
  options `createSqliteAgentChildManager` takes, which could not be named.
- **Documentation for agents in slices.** The package ships `llms/`, one slice
  per entrypoint (each under 50 KB) plus the upgrade guide by version range;
  `llms.txt` indexes them with their sizes. `llms-full.txt` still ships, but no
  instruction asks an agent to read it whole.
- **`docs/PRINCIPLES.md`** — what stitchkit is and is not: fifteen invariants
  every ADR now names in the index, and the list of what new work does not add.
- **A breaking budget.** `release:check` prints how many minors broke a stable
  entrypoint in the last 30 and 7 days and refuses a second one within 7 days,
  a stable break without an ADR, and a breaking entry that does not lead with
  the entrypoints it breaks. Counted from 0.94.0. → ADR 0198

### Changed

- **The agent runtime is behind a one-way boundary.** Nothing outside
  `agent-runtime/` imports it except entrypoint files, and a test holds every
  direction between the parts of the source. No public change beyond the moves
  above. → ADR 0197
- **One implementation per job inside the package:** one canonical JSON
  serialisation behind every digest, one MCP tool registration for contract
  endpoints and runtime tools, and one tool executor signature. → ADR 0199
- **Canonical key order is the agent store's, for every digest.** Keys are
  sorted by UTF-16 code unit at every depth, now pinned by a test. Agent-store
  hashes and archives do not move. Surface snapshots, the MCP catalog stamp, CLI
  manifest signatures and argument digests (watched reads, MCP rounds, CLI checkpoints) used to list
  integer-like keys (`"9"`, `"10"`) first, in numeric order — an engine does that
  to any object — and now sort them like every other key, so only a value with
  such keys changes: a committed snapshot that has one reports drift once.
- **A runtime tool's failure outside its handler is a tool error.** An exception
  from a runtime tool's elicitation round or presenter on MCP now answers
  `isError` with the framework's error code and hint, as a contract endpoint
  always did; before, it reached the MCP SDK as a raw exception.

### Fixed

- **`implementRemote` never mounts a proxied stream as a tool.** Its `MethodDef`
  was a hand-written copy of `implement`'s and had drifted: a streaming endpoint
  without `expose` kept the default tool exposure, so a gateway listed a tool
  that answered every call with `INTERNAL_SERVER_ERROR` (its handler returned a
  stream the tool had no output for). Both now come from one builder, and such an endpoint is
  HTTP-only on the proxy as it is on the origin — its name leaves a gateway's
  tool list. A proxied endpoint still declares no elicitation rounds, now
  deliberately: the forwarded call carries only `params` and `input`, so answers
  asked for on the proxy would never reach the origin.

## [0.93.0] — 2026-09-22

### ⚠️ Breaking changes

- **The surface snapshot records what an operation asks before it runs, and
  `manifestVersion` is `3`.** `mcp.inputRequired` changes the contract a host is
  coded against — an operation gains or loses a question — and the snapshot did
  not move a byte for it. Measured on 0.92.0: the same operation with and
  without a declared round produced byte-identical manifests, so a consumer was
  holding the link "declared → state key configured" with a test of their own.
  An operation row now carries `mcp`: `null`, a list of `{key, message, schema}`,
  or `'resolved-per-call'` when a resolver decides them. A committed snapshot on
  an older version is refused by name, with the remedy in the message.
  `// before: manifest.operations[0]  // no trace of a declared round` →
  `// after:  manifest.operations[0].mcp  // null | [{ key, message, schema }] | { inputRequired: 'resolved-per-call' }`
  → ADR 0195

**Who must act:** anyone with a committed surface snapshot — regenerate it once
and review the diff, which is large because the field is added to every
operation row, most of them `null`; and anyone whose own test held the link
between a declared `inputRequired` and its configured state key, who can now
drop it.

### Added

- **A native command that returns a result is invokable in process.**
  `createCliInvoker` excluded `config.commands` wholesale, on the reasoning that
  a native command prints by construction. That is true of the half declaring
  `output?: never` and was applied to both halves; a consumer measured six of
  their eight native commands declaring `output`, and a `describe` line that had
  worked in their stream began answering `NOT_FOUND`. The invoker now admits a
  native command if and only if it declares `output`. `present` is not called —
  it is stdout formatting and there is no stdout — while `exitCode` is applied
  through the same function the command line uses. Whatever a handler writes
  comes back as `CliInvocationResult.written` instead of interleaving with the
  caller's own output. A printing command is still outside, now for its own
  reason. → ADR 0194

- **`SURFACE_MANIFEST_VERSION`, `SurfaceManifestOperationMcp` and
  `SurfaceManifestOperationMcpSchema`** from `stitchkit/testing`, for reading
  and asserting the new row.

### Changed

- **`CliConfig.commands` moved to `CliInvokerConfig`.** One declaration for both
  surfaces; `createCli` keeps the field it always had.

- **An update check refused by the SSRF boundary names the field that lifts it.**
  A self-hosted deployment serves its manifest from its own network, the check
  has `allowPrivateHosts` for exactly that, and the refusal relayed the guard's
  own sentence — which reads like a timeout, so the deployment goes quietly
  stale. The reason now says the endpoint is not public, names the field, and
  says why `applyCliUpdate` keeps its own setting: a manifest URL is
  configuration you wrote, an asset URL arrives inside a document. Only
  address-privacy refusals get this; a refusal the field cannot lift keeps its
  own reason.

## [0.92.0] — 2026-09-22

### ⚠️ Breaking changes

- **`RequestEvent.method`, `path` and `statusCode` are optional, and every event
  carries `kind`.** Work that never arrived over a transport — an agent loop
  started fire-and-forget, a scheduled broadcast — had to invent them, and what
  it invented was `method: 'AGENT'`: not a verb, but the absence of one written
  into the field for verbs. Their absence is now the record. `statusCode` went
  with them deliberately: dropping the fabricated verb while still demanding an
  HTTP status would have left a second invented transport field in the same row
  for the same reason.

**Who must act:** anyone whose `RequestEventSinkConfig.write` writes
`method` / `path` / `statusCode` into NOT NULL columns, or whose sink filter
reads `event.method`; anyone adopting signature verification, who now passes the
manifest to `applyCliUpdate`; and nobody for the continuation refusal, which
resolves itself on the host's retry.

  `// before: { method: event.method, path: event.path, status: event.statusCode }` →
  `// after:  { kind: event.kind, method: event.method ?? null, path: event.path ?? null, status: event.statusCode ?? null }`
  → ADR 0191

- **`applyCliUpdate` requires the manifest when given a trust root.** The
  signature covers the manifest's identity and every asset digest together, so
  an asset on its own carries nothing to verify.
  `// before: applyCliUpdate({ asset })` →
  `// after:  applyCliUpdate({ asset, manifest: check.manifest, trust })`
  → ADR 0193

- **An MCP continuation minted before this release is refused once.** The signed
  round state now carries a fingerprint of the question plan, checked every
  round. A conversation in flight at deploy time has no fingerprint and gets
  `INVALID_REQUEST_STATE`; the host re-asks and the retry succeeds. → ADR 0190

### Added

- **`ctx.reportProgress` — a tool call can tell the host what it is doing.**
  The protocol's channel existed and the framework read neither end, so ten
  minutes of work and a hang looked identical, including to the model deciding
  whether to call again. Present on every tool call and a no-op where nobody is
  listening; never throws. An omitted `progress` sends the ordinal of the update
  rather than a synthesised percentage. The framework still sends nothing on its
  own — except `mountWait`, which already polls and relays the phase and the
  snapshot's own measured number. → ADR 0189
- **`mcp.inputRequired` may be a function of the parsed call.** A tool whose
  questions depend on its arguments — one model takes `aspect_ratio`, another
  `duration` — could previously declare none, and taught the model to work
  around the gap in its own description. Returning an empty list runs the call
  as usual. → ADR 0190
- **`runUnitOfWork`** — work with no transport gets one context and the same
  completion record a request gets, with `kind: 'job'`, a `name`, its duration
  and its outcome, and none of the transport fields it does not have.
  `setRequestDimensions` inside it is no longer a silent no-op. → ADR 0191
- **`createCliInvoker`, `cliExitCode`, `defineCliStreamCommand`,
  `defineCliBatchCommand`** — run an already-parsed call in process and get the
  typed output with the exit code the printed path would give, from the same
  table. The stream answers each line as it arrives rather than after EOF, and
  the batch resumes from a checkpoint written by atomic rename after every
  successful line. Both are factories: the framework does not take `jsonl` or
  `batch` out of the application's own namespace. → ADR 0192
- **Signed build manifests.** `signature` is part of the schema (it used to be
  stripped, so a signed install fetched the document twice), Ed25519 over
  everything that acts before the digest can disagree — including
  `compression`, whose expansion is now bounded by the signed `size`. Five
  verdicts, `unenforced` among them so an unpinned build keeps updating while
  the absence of a check stays visible. `applyCliUpdate({ backupPath })` keeps
  the replaced binary with its own file mode and `rollbackCliUpdate` puts it
  back against its digest. `assertCliPublishable` takes every manifest already
  published, because one version published to two channels from two commits is
  invisible to a check that sees one. → ADR 0193

### Fixed

- **`writeFileAtomic` stages under a random name and creates exclusively.** The
  previous scheme built the staging name from pid and clock, and an ordinary
  write follows a symlink — anyone able to write to the target's directory could
  redirect a binary replacement, a backup or a checkpoint through a planted
  link.

## [0.91.2] — 2026-09-22

### Fixed

- **A refused union now presents the field it already collected.** 0.90.8 made
  the real path available — and then `formatZodError` printed the first five
  entries of a tree walk, which for a union over primitives (`z.json()`, or any
  recursive schema) are the branches that failed on the type of the whole value:
  all at the union's own path, all saying the same thing. A consuming session
  read `(root)` five times and `...and 14 more issues` while the line naming
  `nodes.0.streams` sat eighteenth of nineteen, and spent an hour on it. Three
  changes, each measured on that payload: a branch is described by the **deepest
  named field it reached** rather than by its first issue (which for a nested
  union is that nested `invalid_union` at the parent's own path, saying nothing
  new); a truncated summary keeps the branches that got **furthest** rather than
  the first few; and the text projection prints one line per path, since the
  union's own line already quotes the repeats and each one spends a slot. The
  depth limit now bounds how many *issues* a nested union contributes and no
  longer silences its own line, which used to read `nodes.0.streams: Invalid
  input` on exactly the line that mattered. `zodIssues` and `details.issues` are
  unchanged in shape and still carry every branch, repeats included — a machine
  addresses them by branch number. An error with no unions prints exactly what
  it printed before. → ADR 0188

## [0.91.1] — 2026-09-22

### Fixed

- **A refusal relayed from a discovered MCP tool no longer says "retryable" for
  everything.** `mcpToolFailure` rebuilt the remote's refusal with a constant
  502 and read neither `retryable` nor `_hint` off the envelope it had just
  parsed. 502 is a retryable class, so the status-derived answer was `true` for
  every relayed failure there has ever been — `NOT_FOUND` included, and a model
  reading it calls the missing thing again. That is the exact opposite of what
  the field was added for in 0.91.0. Both fields are now carried as the remote
  sent them: `retryable` only when it is a boolean, `_hint` only when it is a
  string, so `0` or `'false'` stays undeclared rather than being coerced into a
  decision. The status stays 502 in both branches — the failure did happen
  upstream, and a declared `retryable` wins over it anyway. A remote that
  declares nothing is unchanged, and the unstructured branch
  (`UPSTREAM_TOOL_ERROR`) has nothing to declare and keeps the 502 default.

## [0.91.0] — 2026-09-22

### ⚠️ Breaking changes

- **`STITCH_ERROR_STATUS` gained `NOT_IMPLEMENTED` (501).** An exhaustive error
  vocabulary must name it; without the row `defineErrors({ mapping: { exhaustive:
  true } })` stops compiling and then throws at startup. The code is thrown only
  by the new dev-only `onMissingHandler: 'stub'` policy, and it is registered
  rather than thrown ad hoc on purpose: the framework must not emit a code its
  own registry does not know, or the code travels in stitchkit's spelling past
  every consumer `codeMap`.
  `// before: map: { …, WAIT_TIMEOUT: 'timeout' }` →
  `// after:  map: { …, NOT_IMPLEMENTED: 'not_implemented', WAIT_TIMEOUT: 'timeout' }`

**Who must act:** any consumer declaring an exhaustive error vocabulary. Nobody
else: every other change in this release is additive.

### Added

- **`beforeToolCall` may return replacement arguments.** The pipeline was
  asymmetric: `lifecycle.afterHandle` could already transform the output, while
  the only way to affect the input was to throw — so expanding a reference into a
  value *before* validation had nowhere to stand. A returned record replaces the
  arguments and is validated by the contract schema like any other input. Only a
  plain object is read as a replacement: `undefined`, `null`, a `Map` from a
  one-line `audit.set(...)`, the number a `push` returns — everything an existing
  hook already returns — keeps today's behaviour byte for byte. `afterToolCall` reports
  the caller's arguments as `args` and the replacement as `effectiveArgs`, so a
  rewrite is visible as a rewrite rather than by overwriting the evidence.
- **The model-facing tool refusal carries `retryable`.** One bit decides the
  model's next move — wait and retry, fix the input, or stop — and until now it
  was read off the code NAME. It is resolved on the failure itself, declared or
  derived from the status of the normalized error, so an application's own
  `status: 429` is retryable exactly like the framework's and the answer survives
  a process hop; `ErrorDefinition` may declare `retryable` where the status class
  is wrong in either direction. The rule is deliberately not "any `5xx`":
  `REALTIME_CONTRACT_VIOLATION` and `STREAM_ITEM_INVALID` are 500 and
  deterministic. `isRetryableStatus` is exported. The field is on **every**
  failed tool envelope — the CLI's JSON error and the MCP error text block gained
  a key; the HTTP envelope did not.
- **`toolCallId` travels as ordinary tool-call context.** A consumer running its
  own agent loop already received the outcome of every call through
  `afterToolCall` — with no way to say which call it belonged to, so it
  reconstructed the answer from serialized text instead. One consumer measured
  five places asking "did this call fail" and getting five different answers.
  `AgentToolError` and `isAgentToolError` are now exported too, so the failure can
  be brand-checked instead of parsed.
- **`mountAgent({ durability })` — restartable tool bodies without
  `agent-runtime`, engine included.** `step` / `sleep` / `waitFor` appear in the
  handler context. The `ToolDurability` port is what a body sees; the engine,
  `createLocalStepDurability`, now ships from `stitchkit/tools` beside it, with
  `StepDurabilityLedger` and the ledger's row types — an application supplies two
  methods over storage it already has and gets replay, absolute deadlines,
  park/deliver and decode refusal instead of writing them. The engine is
  self-contained, and a build check over the real chunk graph holds that the
  runtime proper never follows it into `stitchkit/tools`.
- **`onMissingHandler: 'stub'` for every binding form.** A contract endpoint with
  no handler is mounted as a `501` refusal instead of taking the whole application
  down. For one measured situation: a dev stand under a file watcher, where adding
  an endpoint is two edits by construction and the editor saves one file at a
  time, so the stand is down between them for everyone using it. Both save orders
  are covered — a contract ahead of its handler and a handler ahead of its
  contract. `'throw'` remains the default and the only production answer, and the
  compile-time exactness check is untouched.

- **A string bound for one key, wherever it sits.** `redact` / `sanitizePayload`
  take `maxStringLengthByKey` and `createBoundedLogger` takes
  `bounds.stringLengthByKey`. One bound for the whole record cut an error's
  stack from the bottom — where the consumer's own frames are; now the ceiling
  for `stack` alone can be raised. Keyed by name, not path, because the same
  field sits at the top of one record and under `errorDetail` in the next. The
  byte ceiling keeps the last word.

→ ADR 0187.

## [0.90.8] — 2026-09-21

### Added

- **Every advertised MCP tool and every tool result now carries a catalog
  stamp** — `_meta["stitchkit/catalog"] = { digest, tools }`, the fingerprint of
  the exact advertised surface. A long-lived consumer stores it when it lists the
  tools and compares it on responses it was already receiving, so it learns its
  own copy of the contract is stale **without making a request to find out** —
  including on the refusal that a stale copy causes, which is when the question
  actually gets asked. `mcpCatalogStamp`, `readMcpCatalogStamp`,
  `mcpCatalogMeta`, `MCP_CATALOG_META_KEY` and `McpCatalogStamp` are exported
  from `stitchkit/tools`. `notifications/tools/list_changed` is the push-shaped
  answer to the same problem and `createMcpHandler` cannot send it — it is
  stateless by construction, so there is no retained session to notify; that
  boundary is stated in `docs/architecture/mcp-semantics.md` rather than papered
  over.

### Fixed

- **A refused union now names the branch and the field instead of only
  `(root)`.** Zod reports a failed `z.union` as one issue — code
  `invalid_union`, path `(root)`, message `Invalid input` — and every per-branch
  reason it computed was discarded on the way to the wire. The refusal therefore
  said that a request was wrong and nothing about what would have been right, so
  whoever hit it blamed the source. `zodIssues` now descends into the branches:
  the union's own issue carries a message naming each branch and where it
  failed, and each branch failure arrives as its own issue with a full path and
  a `branch` number. `formatZodError` and realtime rejection reports carry the
  same detail. Additive — the issue shape gained an optional field and lost
  nothing.

## [0.90.7] — 2026-09-21

### Fixed

- Release workflows now remain safely rerunnable after another package in the
  same train reaches npm, candidate registration stays repeatable after
  publication, and registry polling tolerates normal multi-minute processing.
- **A release train may no longer publish the framework together with the
  starter that has to pin it.** The starter's lockfile is written by an install,
  so it can only resolve a version npm already serves; a train doing both at
  once states two things that cannot both hold, and the starter it publishes is
  a version behind from its first minute. `create-stitchkit@0.6.1` shipped that
  way. The refusal is narrow — a starter deliberately targeting an older minor
  still rides along with a new one — and it reads the train file rather than the
  registry, so every attempt at the same commit gets the same answer.
- **The starter lockfile gate now also refuses a pin npm does not serve.** Its
  staleness comparison only ever looked downward, so a lockfile naming a version
  above the newest published one passed every check and left the scaffold to die
  at `bun install` on the consumer's machine.

## [0.90.6] — 2026-09-20

### Added

- **Browser Authorization Code + PKCE transactions in `stitchkit/oauth`.** The new
  browser-safe entrypoint creates authorization URLs, stores one-time state and
  verifier records, and consumes callbacks with bounded expiry, replay protection,
  safe return paths and provider errors that do not expose credentials.
- **A Google OpenID Connect server adapter in `stitchkit/google`.** It exchanges an
  authorization code through the official optional `google-auth-library` peer,
  requires an exact redirect allowlist, validates issuer, audience, expiry and nonce,
  and returns a small stable identity without leaking tokens into application state.

### Fixed

- **Unix-socket servers no longer forward Bun's TCP-only `http2` option.** The Unix
  variant now strips it beside the other transport-specific settings.
- **grammY startup accepts the native application abort signal on its Node typing
  boundary.** Runtime cancellation was already compatible; the adapter now makes that
  compatibility explicit instead of failing consumer type-checks.
- **The lane temporary-directory test is isolated from concurrent lanes.** Its real
  default-path proof runs in a child process with a private system temp root, removing
  the full-suite timeout caused by scanning unrelated live descriptors.
- **Concurrent packed lanes serialize the shared core build.** Two release lanes can no
  longer clean `dist` underneath each other's `prepack`, which previously produced a
  JavaScript-only tarball during a parallel full gate.

### Changed

- **Supported dependencies and consumer fixtures track current stable releases.** The
  MCP Apps peer accepts both the existing 1.x line and current 2.x, while development
  and optional-peer lanes exercise 2.x; the `srvx` peer likewise keeps its supported
  0.12 line while adding 1.x.

## [0.90.5] — 2026-09-16

Three gaps a consuming project found on the first live surface after adopting
0.90.4 — each one a place where the framework handed over parts of the job and
kept the composition for itself.

### Fixed

- **A connection-mounted command on the CLI prints the answer, not the MCP
  envelope.** `tools/call` returns `{ content: [...], structuredContent? }`, and
  an agent mount needs exactly that — the parts are what a model is shown. The
  CLI is different in kind, because the handler's value is what gets printed,
  piped and aggregated. Handed the envelope, the first real command answered
  `no record carries the field "status" — available: text, type`: it was
  grouping the content parts. `--json` had the same defect one layer down, with
  the answer a JSON *string* inside `content[0].text`, so every consumer
  unwrapped before anything else worked. The CLI transport now unwraps, and only
  it: `structuredContent` when the server sent one, a lone text part when it
  parses as JSON, its text when it does not. Several parts, an image or audio
  pass through whole — picking one of many would be inventing an answer.

- **A remote tool's refusal keeps its code and details.** `mountConnections` ended
  a failed `tools/call` by throwing a one-sentence `Error` and discarding the
  result. Three things went with it: the code, so `exitCodes` had nothing to map
  and "not found" and "no rights" both exited `1` — the per-class exit codes the
  CLI surface exists to provide could not work over a connection at all; the
  message the operator needed; and the error's own class, because a plain `Error`
  is an *unexpected* error to the runner, which printed a code frame of the
  minified framework bundle before the JSON failure and then scrubbed the whole
  thing to `INTERNAL_SERVER_ERROR`. A structured `{ error, details }` body is now
  relayed as the contract error it is, on every transport — losing a code is
  missing information, not a presentation choice. A refusal without one fails as
  `UPSTREAM_TOOL_ERROR` carrying what the server did send; the status is 502
  either way, because whatever the code says the failure happened upstream.

### Added

- **`--sort <field>` and `--ascending` — the n largest *records*.** 0.90.4 gave
  `--top` to groups and left "the five biggest, as a table" with no expression,
  because `--table` took neither `--by` nor `--top`. Two readings of `--top`
  would have been exactly the ambiguity that release removed from `--by`, so
  ordering gets its own word: **`--by` groups, `--sort` orders**, and `--top`
  keeps one meaning throughout — the n leading entries of the view that was
  asked for. `--table` and `--sort` describe the same view and therefore
  compose: `--top 5 --sort messages --table id,messages`. `--sort` without
  `--table` returns the ordered records as JSON. A record carrying no value for
  the sort field stays **last in both directions**: it is not the smallest, it
  is not on the scale. `--sort` together with `--by`, `--count-by` or `--sum` is
  refused rather than given a second meaning.
- **`--help <substring>` — a narrower question than "all of them".** On a
  discovered surface `--help` is the only way to learn what exists, and that can
  be two hundred commands and 230 lines: at that size the list stops being an
  answer, scrolling past a person and costing an agent the same context an
  unfiltered result would. The filter matches a command's name *or* its
  description — the word someone knows is often in the sentence rather than the
  name — and the heading says how many of the total matched. No match exits with
  whatever `NOT_FOUND` maps to rather than succeeding over an empty list, because
  `0` there reads as "there are none", a different statement from "none of
  these". `-h <text>`, `help <text>` and `--help=<text>` are the same question;
  bare `--help` is byte-for-byte unchanged, and `--help=false` keeps its meaning
  as the reserved boolean's negation.
- **`renderCliInstaller` renders every published target in one script.** Omit
  `asset` and the script selects by `uname` at run time, mapping `x86_64` →
  `x64` and `aarch64` → `arm64` itself, and naming an unpublished combination
  with what *is* published beside it. Passing one `asset` still pins one target.
  That dispatch was the last hand-written piece of the install path, and it is
  the same table every publisher writes from memory. It still parses no JSON.

## [0.90.4] — 2026-09-16

### Added

- **Aggregate views on the CLI: `--count-by`, `--sum`, `--top`, `--table`.** The
  CLI's audience is agents and scripts, which is why output is JSON — but
  answering "how many per status" by shipping the whole collection is a separate
  decision, and an expensive one. Measured on a live server: a 98-record listing
  is 34 750 characters of an agent's context window; `--count-by status` is about
  ninety. `| jq` cannot recover that, because the bytes have already been read
  into the conversation by the time the pipe sees them. `--by` names the grouping
  field in every form it appears in; groups come back largest first, so `--top`
  is a defined slice. A field no record carries is an argument error naming the
  fields that exist, never a silent empty group, and an aggregate needs a
  collection — over a scalar it is refused rather than guessed. Without a view
  flag the emitted bytes are unchanged, and the flags never reach a tool
  argument.
- **`createCliProfileStore` — named credential profiles that are never
  substituted.** A CLI that talks to more than one deployment picks an
  environment by name, and the convenient implementation of that is the unsafe
  one: *the named profile does not exist, but exactly one is configured — use
  it.* It is correct while a single profile exists and a wrong-environment
  command the day a second appears. So a name given and not found is a refusal
  that names the path and how to create it; substitution survives only where no
  name was given and exactly one profile exists, and it is announced on stderr.
  Files are `0600` in a `0700` directory, and a profile other users can read is
  refused with the `chmod` that fixes it.
- **CLI distribution and self-update.** A build manifest schema
  (`CliBuildManifestSchema`), an installer generated from it
  (`renderCliInstaller`), a bounded update check (`checkCliUpdate`) and a
  verified atomic replace (`applyCliUpdate`). The installer parses no JSON — a
  `curl … | sh` machine has no `jq`, so the URL and digest are substituted
  server-side. The digest covers the **decompressed** bytes, because those are
  what will be executed. The replace is a rename inside the target's own
  directory, so an interrupted download can never leave a half-written
  executable on a PATH. `assertCliPublishable` refuses republishing one version
  from a different commit, and the check has four answers — `skipped`,
  `current`, `outdated`, `unknown` — because "could not ask" is not "up to
  date". Checking never replaces anything by itself. → ADR 0186
- **`transports` on a connection — discovered tools as CLI commands.**
  `mountConnections` and `createCli` already composed into a CLI whose surface is
  the one the server has right now rather than the one the binary was compiled
  against, except that discovered tools were filtered out of the CLI projection
  with no declarative way in. Naming `transports: ['CLI']` on a connection makes
  that server's tools commands; a connection without it still contributes
  nothing, so exposure stays explicit.
- **`coerceJsonArgs`, `routeCliArgv`, `extractCliGlobalOptions` and
  `CliArgumentError` are exported from `stitchkit/cli`.** `parseCliArgs`
  deliberately leaves array and object values as strings for the pass that runs
  next; a consumer that parses argv and sends the call itself needs both halves,
  and reaching for the `stitchkit/tools` barrel to get one function pulls the MCP
  and AI peers into a binary this entrypoint is careful to avoid.

### Fixed

- **A stitchkit MCP surface is readable by the stitchkit MCP client again.**
  `mountConnections` threw `Reference not found:
  #/definitions/input/definitions/__schema0` against a server that is itself
  built on stitchkit, and on one real surface of 205 tools five carried such a
  reference — enough to lose the whole connection, because the mount was
  all-or-nothing. Two defects underneath. The served document declared the
  2020-12 dialect (the SDK stamps it) while using draft-07's `definitions`
  keyword, so any reader that registers subschemas from the keyword its dialect
  names found nothing to resolve against; MCP metadata now moves to `$defs` and
  carries its pointers with it. And definitions were nested one level deeper than
  a reader looks, because namespacing wrapped each schema instead of prefixing
  its definition names; they are hoisted to the document root now, `allOf`
  merges included. The client also no longer believes a contradicted stamp, which
  is how it reaches every stitchkit server published before this release. → ADR 0185
- **One unconvertible discovered tool no longer takes the connection down.**
  `mountConnections` builds per tool, skips what it cannot build and names it —
  through `onSkippedTool`, or a stderr line naming the connection, the tool and
  the reason.

## [0.90.3] — 2026-09-15

### Added

- **A trailing positional may be a list.** When the last field of a command's
  declared `positionals` is an array, it takes every remaining argv token,
  coerced by the element type: `myapp handoff proj a.md b.md` instead of
  `--files '["a.md","b.md"]'`. One token is a one-element list, so the parsed
  shape never depends on how many a caller happened to pass, and command help
  says which field is the list (`<to> <files...>`). The flag form still works;
  passing both forms in one call is an argument error rather than a silent
  merge. Only the trailing position is variadic — an array declared earlier
  keeps taking exactly one JSON token, unchanged.
- **`globalOptions` — the application's own invocation context.** A CLI's
  globals were only ever the framework's (`--json`, `--wait`, …), so an app that
  needed `--caller <key>` or `--root <dir>` had to read an environment variable
  or parse argv itself, next to the parser it already had. Declare them as a Zod
  object and `createCli` lifts them out of argv wherever they stand — before or
  after the command name — validates them, keeps them out of every operation's
  arguments, and hands them to `resolveAuth(globals)`, `context(auth, globals)`
  and a native command's `globals`. A name that collides with a framework option
  or with a field of any command is refused at startup instead of shadowing it
  silently, and both help levels list them under `Application options:`.

### Fixed

- **Output past the pipe buffer is no longer lost to a slow reader.** The
  default writer called `writeSync` and ignored the byte count it returns. Once
  anything in the process has touched `process.stdout` the descriptor is
  non-blocking, so a write into a pipe whose reader has not started yet stores
  what the 64 KB buffer takes, returns that count and throws nothing: the tail
  vanished with exit code `0`, at exactly 65536 bytes — the same number as the
  truncation the synchronous writer had been introduced to fix, which is why it
  read as already fixed for so long. A consuming CLI saw `… | jq` fail with
  "Unfinished string at column 65536" while the same command redirected to a
  file wrote the whole result. The writer now loops on the returned count and
  treats a full buffer (`EAGAIN`) as a wait rather than a failure, which is what
  a blocking write into an undrained pipe is supposed to do; where an exotic
  descriptor still forces the async fallback, the default `exit` waits for that
  write instead of cutting it off, and output that could not be delivered at all
  now exits non-zero.
- **Help survives a managed surface that cannot resolve.** A CLI whose commands
  come from a running server declares them with a factory, and the factory needs
  an identity. When `resolveAuth` failed — server down, key file missing — the
  rejection escaped `createCli` and `--help` printed *nothing*: not the native
  commands, which never depended on identity, and not the reason. Calling such a
  name was worse than silence, because the surface never resolved and the answer
  would have been `Unknown command` — a claim that the name does not exist when
  the truth is that it could not be looked up. Top-level help now lists the
  native commands and one line naming the refusal (`Managed commands are
  unavailable: UNREACHABLE: socket closed`), and an unresolvable name answers
  with that refusal and the exit code its error class declares through
  `exitCodes`. Identity is still resolved at most once per invocation, failure
  included.

## [0.90.2] — 2026-09-15

### Fixed

- **The guide's list of stitchkit's own error codes is held against the
  registry.** `docs/guide/auth-and-errors.md` enumerates `STITCH_ERROR_STATUS`
  in prose so it can be read, and the guide warns about itself that the
  enumeration is what goes stale — naming one drift that stopped a consumer's
  map compiling. Nothing stood behind the warning, and the list had gone stale
  again: five of thirty-one codes were missing (`STREAM_ITEM_INVALID`,
  `STREAM_FRAME_TOO_LARGE`, `STREAM_TERMINAL_MISSING`,
  `STREAM_LIFETIME_EXCEEDED`, `GRAMMY_WEBHOOK_NOT_ACCEPTING`) while every gate
  in the repository, `error-registry-completeness` included, stayed green. The
  list is now complete and checked for set equality in both directions: a
  missing code sends a reader hunting for a vocabulary that is already
  published, an invented one sends them to map a code the framework never
  throws.

## [0.90.1] — 2026-09-15

### Fixed

- **An unknown spilled-output reference is a refusal, not a server fault.** The
  SQLite spill store threw a bare `TypeError('Unknown spill reference')`, which
  is not an `AppError`, so `toolResultFromError` scrubbed it to
  `{"error":"INTERNAL_SERVER_ERROR","details":{"message":"Internal server
  error"}}`. A model that passed the wrong identifier — a background terminal
  session id where a spill reference was wanted — could not tell "fix the
  argument" from "the store is broken"; in the run this was reported from, it
  retried the same call three times and declared the tool broken. It now refuses
  with `SPILL_REFERENCE_UNKNOWN` / 404, naming the reference and hinting at the
  one the spilling command returned. Authorization, `read` and `search` shared
  three copies of the lookup and its refusal; they now share one, so the answer
  cannot differ by path. The lookup is scoped by conversation, so a reference
  held by another conversation refuses identically and discloses nothing.

- **A coding-tool refusal keeps its declared status across a process boundary.**
  Those refusals carried their own private `code → status` map, while
  `toolErrorFromResult` — which rebuilds an envelope that reached another
  process through MCP or the CLI — resolves the status from
  `STITCH_ERROR_STATUS`. Every refusal code missing from that map came back
  `500`: measured, `SANDBOX_UNAVAILABLE` → 500 against its declared 503, with
  `NOT_FOUND` → 404 and `WAIT_TIMEOUT` → 408 as controls. `SANDBOX_UNAVAILABLE`,
  `SANDBOX_INSUFFICIENT` and `SPILL_REFERENCE_UNKNOWN` join the framework
  vocabulary, and the refusal list is now an allowlist of names typed against
  it — a refusal code absent from the framework map is a compile error rather
  than a 500 on the wire.

- **The mechanical refusal gate can see the artifact tools.** It enumerates
  mounted coding tools and refuses one with no registered refusal, and
  `read_output` / `search_output` are mounted only when an artifact store is —
  which the gate's own profile did not do. "Every tool has a refusal" was
  vacuously true for exactly the two tools that had none.
  `packages/core/tests/coding-tool-refusals.test.ts` now mounts a real spill
  store.

- **Heavy release lanes no longer count memory that swap cannot back.**
  `verify --release` sized its lane concurrency from `MemAvailable` alone. On a
  host whose swap was 97% consumed that read 9.2 GiB and chose two lanes, and
  the pair was killed; with swap exhausted the reclaimable half of that figure
  is not reclaimable. It now falls back to `MemFree` when free swap is under 5%
  of swap total — 0.97 GiB and one lane on the host that prompted this — and
  says `GiB affordable` rather than `GiB available`.

## [0.90.0] — 2026-09-15

### ⚠️ Breaking changes

**Who must act:** applications that bind the watch protocol themselves or read
`WatchValueFrame.value` directly — a hand-written subscriber, a test double, a custom
server binding. Applications using `createWatchClient` and the starter's binding need
no code change. **Both ends must come from the same major:** a client older than 0.90.0
reads a `delta` frame as a value of `undefined`, silently.

- **`stitchkit.watch.value` is a discriminated union on `kind`.** `full` carries the value,
  `delta` carries a structural difference against a `base` revision, `unchanged` says the
  value held is still current. Every frame carries `fingerprint`, the order-independent
  digest of the value the receiver holds after applying it.

  ```ts
  // before: frame.value
  // after:
  if (frame.kind === 'full') hold(frame.value);
  else if (frame.kind === 'delta') hold(applyWatchDelta(held, frame.delta));
  // 'unchanged' leaves what you hold standing
  ```

- **`AttachedWatcher.open` takes an optional third argument, `have`.** A custom server
  binding forwarding `stitchkit.watch.open` should pass the payload's `have` through;
  omitting it costs a whole value on every reconnection and is otherwise harmless.

### Added

- **Watched reads cross as differences.** The hub chooses per subscriber, from the revision
  it last delivered to that subscriber, and sends a difference only when it is strictly
  smaller than the value. Measured: a ~75 KB list answer with one field changed crosses as a
  frame under 1 KB. `deltaMemoryBytes` (default 262144, `0` disables) bounds the superseded
  values kept per key. → ADR 0183.
- **A reconnection offers what it holds.** `stitchkit.watch.open` may carry
  `have: { revision, fingerprint }`; a subscriber returning to an answer that has not moved
  is told `unchanged` instead of being sent the value again. Requires the key to still exist
  on the hub — set `holdMs` past your reconnect delay.
- **Reassembly is checked.** The client verifies the rebuilt value against the server's
  fingerprint on every frame and resynchronises **that one key** on any mismatch, publishing
  `resync-required`. Other keys on the same socket are untouched.
- **`watchDiff` / `applyWatchDelta` / `watchDeltaWins`** and the `WatchDelta` shapes are
  exported from `stitchkit/live` for applications building their own binding.
- **`auditChanges`** — the sink `filter` most projects were writing themselves: drops `GET`,
  `HEAD` and `OPTIONS`, keeps `401` and `403` whatever the verb was, keeps an unrecognised
  verb. One predicate across HTTP, MCP and agent calls. → ADR 0184.
- **`createSpooledSink`** — writes the audit row to a local append-only file before offering
  it to the store and replays what a previous process left undelivered. At least once; the
  store must be idempotent on the record key (`spanId` by default).

### Unchanged on purpose

- **Auditing stays opt-in.** `createHandler` and the tool mounts are untouched. Making a
  decision about audit mandatory at startup was considered and rejected — the measurement it
  rested on counted projects without an HTTP surface as projects that had forgotten. → ADR 0184.

## [0.89.0] — 2026-09-12

### ⚠️ Breaking changes

**Who must act:** applications implementing `AgentRuntimeStore` or `AgentRuntimeStoreDriver`,
and applications normalizing OpenRouter usage. Custom stores add ordered once-seeding;
OpenRouter callers pass raw per-step usage. New durability users return lossless JSON.
See the 0.89.0 migration in the upgrading guide.

- **OpenRouter token provenance requires raw step usage.** `normalizeOpenRouterUsage` and the
  runtime read original counters rather than SDK defaults. Pass `step.usage` from each
  completed SDK step; normalized-only or aggregate records without `raw` yield unavailable
  token counts. Missing cache/reasoning counts no longer become provider-reported zero.

- **Durability results must be lossless JSON.** `step<T>` accepts JSON-compatible types and
  rejects non-finite numbers, negative zero, Date/class instances, undefined, sparse arrays
  and accessors at runtime. First execution and replay return detached JSON snapshots.
  Effect-only bodies must return `null`: `step('send', async () => { await send(); return null; })`.
  Convert dates explicitly with `toISOString()` before returning them. Rejected results do not
  undo external effects; idempotency remains the host's responsibility.
- **`AgentRuntimeStore` gains `seedConversationInput`.** A custom store adapter must implement it;
  the memory and SQLite drivers already do. The SQLite schema moves to version 3 with an automatic
  migration. The method writes user-role prompt instructions into a conversation's durable history
  exactly once, ahead of the conversation, so they can be summarized by compaction and removed by a
  history replacement instead of being re-injected on every call. → ADR 0178

  ```ts
  // before: an adapter implemented the existing store members only
  // after:  add
  async seedConversationInput({ conversationId, seedKey, inputs }) { /* … */ }
  ```

- **A custom store driver gains a required `seeds` member.** `AgentRuntimeStoreDriver` now needs
  `seeds: { load, create }` in addition to its history mutation, so a driver that only implemented
  the previous members must add it. Memory, SQLite and the Prisma example implement it;
  the public conformance kit verifies ordered once-seeding and compaction survival.

### Fixed

- Parallel verification no longer reaps a live supervised build before its isolated
  PM2 home has been created; abandonment requires the lane directory to be gone.
- Provider silence deadlines exclude resource preparation, local tool execution and approval
  waiting. Provider calls still time out before the first chunk and between chunks; caller
  cancellation remains active during tools and child waits.
- Connection calls isolate credentials, refuse redirects, bound SSE reads and retain typed
  authorization causes through the standard mount. Lifecycle executes once.
- Instruction seed budgets are counted once; partial imports fail explicitly. Coding reads
  obey EOF byte limits, report invalid UTF-8, preserve literal replacement text and bound denied lists.

### Added

- `createSandboxCodingTools` connects the maintained coding profile to a sandbox workspace.
  File authorization, UTF-8, shell deadlines/output/artifacts are shared with the host profile;
  sandbox stop and command admission cover both session and coding launches.
- **Optional Linux process sandbox.** `stitchkit/agent-runtime/sandbox` supplies a Bubblewrap
  backend, reusable byte-file templates, durable workspace reconnect and bounded command execution.
  Network namespaces deny direct egress; an explicit HTTP Unix-socket gateway brokers configured
  origin headers on the host. Existing coding tools remain unchanged. See the sandbox guide for
  platform requirements, trusted-upstream and resource-isolation limits. → ADR 0181
- **Durable once-seeding of user-role instructions.** `composeAgentPrompt` reports user-role
  sections separately and the runtime seeds them into durable history once; a retry or replay writes
  one copy, and a history replacement does not resurrect them. → ADR 0178
- **The parent owns a child's blocking events.** `AgentChildManager` presents a child's approval or
  input request on the parent once (child-local ids rewritten to parent-scoped ids, unanswered
  siblings retained) and routes approval decisions or JSON input values back. A child harness uses
  `blockingPresentation: 'parent'` to keep requests out of its presentation stream. The
  `subagent` tool result and `list_agents` are proven to read one source. → ADR 0179
- **A local durability port for tool bodies.** `createLocalStepDurability` over the store: `step(name,
  fn)` replays recorded JSON results. `createAgentRuntime({ durability: true })` exposes
  `step/sleep/waitFor` in mounted handler context; a factory can replace the port. Timers and
  event waits preserve ledger facts across host-driven recovery, with optional external-write
  notifications. In-flight maps are store-scoped; undecodable records fail closed. → ADR 0182
- **External MCP and OpenAPI servers are consumable as typed tools.** The new server-only entrypoint
  `stitchkit/tools/connections` provides `defineMcpClientConnection`, `defineOpenApiConnection` and
  `mountConnections`: MCP over Streamable HTTP with an SSE fallback only on `400/404/405`,
  per-call credential resolution, a typed `401` reauthorization cause while `403` passes through, OpenAPI
  operations with bounded local references and qualified names, redirect refusal and a host guard
  that remote specs cannot expand. Unsupported OpenAPI semantics are refused at mount. No peer
  dependency enters `stitchkit/tools`. → ADR 0180
- **Prompt sections declare their authority.** `AgentPromptSection.role` (default `system`) splits
  framework policy from caller-supplied context; `composeAgentPrompt` reports user-role sections
  separately and the runtime carries them into provider history ahead of the durable conversation,
  so retrieved or tenant context can no longer sit at system authority. → ADR 0178
- **Approval responses are authorized separately from the request.**
  `createHeadlessAgentHarness` accepts `authorizeApprovalResponse`, a response-time policy that
  judges the responder rather than the signature; a refusal is recorded as a durable
  `approval/response-rejected` event with its reason and leaves the request pending for another
  responder. Absent the policy, behaviour is unchanged. → ADR 0177
- **Tool compositions replace and disable built-ins by name.** `defineToolRegistry({ defaults })`
  declares the runtime surface once and refuses a `replace`/`disable` name outside those defaults
  instead of leaving a default silently in place; `mountAgent` accepts a `registry` in place of
  `runtimeTools`. → ADR 0176
- **Coding discovery names the paths the host refuses.** `list_directory`, `glob` and
  `search_files` gained an optional `denied` list of `{ path, kind }` — with
  `deniedTruncated` when the list is cut — present only when there is something to report.
  A path rejected by `authorizePath` used to vanish exactly like an absent one, so a model
  read "the host hid this" as "this is not here". Only the name and kind travel, never
  content, and `search_files` keeps the host's refusals apart from the include pattern's own.

### Fixed

- **`read_file` resumes on a UTF-8 boundary.** A byte window whose end fell inside a
  multi-byte character made the fatal decoder throw, surfacing as `INTERNAL_SERVER_ERROR`
  on some offsets and succeeding on others for the same file. The window is now aligned to a
  character boundary — extended to the whole character when the window is smaller than one —
  and `nextOffset` names the start of the next character, so successive windows stitch back
  to the original file. A caller-supplied `offset` inside a character now resumes at the next
  character boundary instead of throwing the same unnamed refusal. A file that is genuinely
  not UTF-8 is still refused. `run_command`'s retained output is aligned the same way, on the
  artifact path and without artifacts, so a byte budget no longer leaves a replacement glyph.
- **Connections enforce their declared network bounds.** `defineMcpClientConnection`'s
  `allowHosts` is now honoured on every MCP request, and a legacy-SSE server's discovered
  `endpoint` is host-fenced before the client POSTs a bearer token to it; requests carry a
  default timeout and responses are size-bounded, with `ConnectionBudget.maxSchemaBytes`
  enforced over the mounted foreign schemas. SSE framing also accepts CRLF, and a non-2xx SSE
  POST no longer leaves an orphaned pending response.
- **Coding discovery scopes what it reports.** `glob` now scopes its `denied` entries to the
  requested path, and a re-seeded conversation whose compacted seed survived without a receipt
  resolves idempotently instead of failing a `UNIQUE` constraint.
- **Journal event search treats a multi-word query as all words, not one phrase.**
  `createSqliteAgentEventSearch` quoted the whole query, so a query of two or more words
  matched only the adjacent phrase and returned `[]` when the words merely occurred — a
  silent zero read as "the journal never said this". Terms are now quoted individually and
  joined with `AND`, still escaped as literal text, and a query that reduces to no terms is
  an error rather than an empty result.

## [0.88.0] — 2026-09-10

### ⚠️ Breaking changes

**Who must act:** applications that construct an `AgentStepFinishedEvent` themselves — a test
double, a replay fixture, a pipeline that re-validates persisted operator events — and
applications that implement or mock the `AgentRuntime` interface rather than only calling the
one `createAgentRuntime` returns.

- **A completed step event carries its provider response identity.**
  `AgentStepFinishedEventSchema` gains a required `response`, so an event built or re-parsed
  without one is now refused. A step the runtime emits always has it; a persisted event from an
  earlier version does not.

  ```ts
  // before
  { type: 'step-finished', step: 0, usage }

  // after
  { type: 'step-finished', step: 0, usage, response: { id: generationId } }
  ```

- **`AgentRuntime` gains `abandon`.** Anything typed as the whole interface must supply it.

  ```ts
  // before
  const fake: AgentRuntime = { submit, interrupt, recover, close }

  // after
  const fake: AgentRuntime = { submit, interrupt, abandon, recover, close }
  ```

### Added

- **Completed agent steps expose their provider response identity.** `step-finished.response`
  carries the provider-assigned response ID and, when the model's adapter can name it, the selected
  upstream provider — `AgentLanguageModelProvider.resolveResponseProvider`, which
  `openRouterProvider` implements, so the neutral runtime never reads one gateway's metadata key.
  The same object is retained in one `provider/response` ledger event with run, retry attempt and
  step identity; run totals remain computed aggregates.
- **A zero-coverage coding search explains its filter.** `search_files.include` now publishes its
  anchored workspace-relative glob semantics, `scannedFiles` names the post-filter count, and a
  filter that rejected every file the scan reached returns a recovery hint without turning a valid
  empty result into an error. An empty tree and a host-refused path produce the same empty result
  with no hint: the number that would have blamed the pattern has three causes, and only one of
  them is the pattern.
- **A known orphan run can be closed without editing its storage adapter.**
  `runtime.abandon({ conversationId, runId, expectedRevision, staleOwner: true })`
  applies the existing canonical abandonment transition, atomically fails the
  assistant projection, removes the run from recovery scans and publishes its
  state. The expected revision refuses stale operator evidence. Store
  conformance now verifies that the canonical record and recovery index agree
  after abandonment.

### Fixed

- **An absolute coding-tool path no longer suggests deleting one slash.** If it is inside the
  configured workspace, the refusal carries the exact `recoveryPath`; an external absolute path
  remains refused without a misleading replacement.
- **A storage failure releases the provider stream before runtime recovery I/O.** Every model
  attempt owns a private abort signal. Abrupt consumer exit aborts that attempt before bounded
  iterator cleanup, so a retained AI SDK tee branch cannot keep generation or the next queue lane
  alive; cleanup failure remains secondary to the original runtime/storage failure.

## [0.87.1] — 2026-09-08

### Fixed

- **A compaction summary reads after the block it stands for.** It was written
  at the position of the first message it replaced, which the model's history
  cannot tell from the last — every replaced message is gone from it either
  way. A page that includes the compacted messages can: the summary landed
  between the first message and the rest of the block, so a person read one
  message, then a retelling of the next ten, then those ten. The summary now
  takes the position of the last message it replaces. The model's history and
  its order are unchanged, and so is every existing row: this places new
  summaries, it does not rewrite old ones.

## [0.87.0] — 2026-09-08

### ⚠️ Breaking changes

**Who must act:** applications that implement `AgentConversationReader`
themselves. Applications that only call the reader returned by the SQLite store
need no change.

- **A message page says which of its messages compaction removed.**
  `AgentConversationMessagePage` gains a required `compacted: string[]`, so a
  reader that builds the page itself now names the ids in `items` that are no
  longer part of the model's history — an empty array when it does not page
  them at all.

  ```ts
  // before
  return { items, ...(nextCursor && { nextCursor }) }

  // after
  return { items, compacted: [], ...(nextCursor && { nextCursor }) }
  ```

### Added

- **The history compaction removed can be read.** `conversations.messages`
  takes `includeCompacted`, off by default. With it the page carries the whole
  conversation in the order it happened, and `compacted` names the ids the
  model no longer sees. Those rows were always in the store and no public read
  reached them — every path filtered the active history — so an application
  that shows a person their own long conversation had to keep a second copy of
  it beside the store, which is the copy the event ledger exists to make
  unnecessary. Paging is exact across a compaction boundary: a summary is
  written at the position of the first message it replaced, so position alone
  stopped identifying a row, and the page cursor now carries the row identity
  beside it. A cursor issued by an earlier version still means what it meant.

### Fixed

- **The v1 → v2 baseline carries the compacted history.** The migration built
  each conversation's `runtime/baseline` from the active messages only, so for
  exactly the conversations long enough to have been compacted the ledger could
  not reconstruct what the person had said, while the normalized table still
  held it. The baseline now records the whole sequence with `compacted` naming
  what had been folded away. A file already migrated by 0.86.0 keeps the
  baseline it got — one event cannot be rewritten after the fact — and its
  compacted messages remain readable through `includeCompacted`.
- **A conversation that has a turn in it can be imported again.**
  `importConversation` refused every archive whose snapshot carried a run —
  that is, every conversation anyone actually had — with `Conversation archive
  snapshot target is not empty`, into a target it had just reported empty. The
  SQLite head compare-and-swap read its outcome from the driver's `changes`
  count, and `bun:sqlite` counts what the event table's `AFTER INSERT` trigger
  and FTS5's deferred index flush wrote during the same statement: an import
  appends the whole archived ledger before it writes the head, so a swap that
  moved one row reported five and was read as a conflict. The swap now reads
  the version, compares it, and writes unconditionally inside the store's
  `BEGIN IMMEDIATE` transaction. Export was never affected, and the memory
  store never had the defect. Reported from a real consumer against published
  0.86.0.
- **A first head write is a compare-and-swap.** The same conditional upsert
  guarded only its update branch, so a swap against a conversation with no head
  row applied whatever `expectedVersion` it was given instead of conflicting.
  No path in the runtime reaches it — a version above zero implies the row —
  but the shipped Prisma example adapter carried the same shape and is fixed
  with it.

### Changed

- **`SqliteStatement.run`'s `changes` is documented as advisory.** The boundary
  is satisfied structurally by a raw driver handle, so the number is that
  driver's, and it may count trigger and virtual-table writes. Nothing in the
  runtime decides correctness by it any more: the schedule claim, the firing
  finalize and the cancellation each read their row and then write, the way the
  head swap does. No input reached those three — each wrote before it appended
  its event — and their observable behaviour is unchanged.
- **`runAgentStoreConformance` imports a conversation that has a run.** The kit
  now announces an eighth conversation identity and carries a reference archive
  with one accepted turn into the adapter under test, then compares the
  restored snapshot and ledger against it. Adapters that provision from
  `context.conversationIds`, as the kit has always required, need no change; an
  adapter that cannot import a run-bearing archive now fails the kit instead of
  passing it.

## [0.86.0] — 2026-09-08

### ⚠️ Breaking changes

**Who must act:** applications that branch on `AgentTerminalReason` or show it
to a person; applications implementing `AgentRuntimeStore` or an
`AgentRuntimeStoreDriver` (Prisma, Postgres, anything not built in); operators
of SQLite store files; subscribers that switch exhaustively over
`AgentRuntimeEvent` (including browser reducers).

- **A failure this runtime owns no longer reports `provider_failure`.** Three
  values join the enum — `storage_conflict` (an owned mutation lost its
  compare-and-set or the store refused it), `output_rejected` (the
  application's own `protocol.acceptTerminal` refused the finished message) and
  `runtime_failure` (this runtime, or a check the SDK runs on what this runtime
  handed it, failed). Runs that ended `provider_failure` for these reasons now
  end with the matching one, so a branch keyed on `provider_failure` stops
  seeing them. `// before: reason === 'provider_failure'` → `// after:
  reason === 'provider_failure' || reason === 'storage_conflict' ||
  reason === 'output_rejected' || reason === 'runtime_failure'` for "did it
  fail", and the specific value for what to tell a person. See the 0.86.0
  migration in the upgrading guide.
- **Direct stores add the canonical event-ledger methods, and drivers add the
  table behind them.** `AgentRuntimeStore` gains `appendEvent`, bounded
  `readEvents`, `exportConversation` and `importConversation`.
  `AgentRuntimeStoreDriver` gains a **required** `events: { append, list }` —
  a driver passed to `createAgentRuntimeStore` implements the ledger table
  itself; the store composes the methods over it. The Prisma example shows the
  table and both operations
  (`examples/agent-store-prisma/schema.prisma`, `adapter.ts`). See the 0.86.0
  migration in the upgrading guide for the driver section.
- **The built-in SQLite stores migrate schema 1 → 2 on open, once, forward
  only.** The first open of a version-1 file writes one `runtime/baseline`
  event per conversation and sets the version to 2 in one transaction; a
  0.85.x package then refuses the file (`Unsupported … schema version 2`).
  Back the file up before upgrading. Version 2 requires SQLite built with FTS5
  (`SELECT sqlite_compileoption_used('ENABLE_FTS5')`); a build without it is
  refused at open with `requires FTS5 support`.
- **Every run operation and every provider request now write to the ledger.**
  Each store mutation appends a `runtime/transition`, and each model step
  appends a `provider/request` before the provider is called. Bodies are
  content-addressed: a message is written once per conversation as
  `provider/message` (`{ sha256, message }`, binary parts as
  `{ binary: true, sha256, bytes }` references) and a request names its instructions and messages by hash
  (`{ runId, attempt, stepNumber, modelId, instructionsSha256, messageShas,
  bodySha256 }`), so the ledger grows with new messages rather than with every
  step's copy of the history. A checkpoint transition carries the draft's hash
  and size, not the draft; the terminal commit carries the message. For an
  external driver that is one more row per operation and per step, plus one
  per new message, on the hot path; there is no opt-out, because the ledger is
  the history.- **`AgentRuntimeEvent` gains the transient `attempt-reset` event.** Published
  before a retried attempt's first delta, with `runtimeEpoch`, `sequence` and
  `attempt`; `reduceAgentControlEvent` drops the run's transient text on it.
  A reducer that switches exhaustively over `event.type` stops compiling until
  it handles the case; a reducer that ignores unknown events keeps the failed
  attempt's partial text on screen. `// before: switch (event.type) { … }` →
  `// after: case 'attempt-reset': transient = { text: '', reasoning: '' }`.
  Exported as `AgentAttemptResetEventSchema` from `stitchkit/agent-runtime` and
  `stitchkit/agent-runtime/browser`.

### Added

- **Agent runtime history is reconstructable from one versioned event ledger.**
  SQLite schema 2 migrates version 1 conversations through a baseline event,
  keeps normalized operational tables, adds deterministic projection
  checkpoints and FTS5 event search, and supports canonical byte-stable
  conversation export/import. Unknown event versions are skippable only when
  their envelope explicitly opts in. Direct `AgentRuntimeStore`
  implementations add `appendEvent`, `readEvents`, `exportConversation` and
  `importConversation`. → ADR 0175. A conversation export is one read transaction over events, companions and the snapshot. The store conformance suite appends twenty events concurrently and reads them back; the Prisma example passes it by re-running a transaction on a ledger key collision — under `SERIALIZABLE` a unique violation is a serialization conflict — and maps `ignorable` only when set.
- **Projections fold events with a persisted checkpoint.**
  `defineAgentProjection`, `createAgentProjectionRegistry` and
  `createSqliteAgentProjectionStore` keep one row per conversation and
  projection with the `uptoSeq` it was folded to — stale is possible, wrong is
  not, and a reader always sees how far behind it is. Built-in:
  `agentConversationCardProjection`, `agentSummaryProjection`,
  `agentUsageProjection`, `agentOutlineProjection`, `agentStateSlotsProjection`,
  `agentScheduleSummaryProjection`.
- **Typed state slots survive compaction.** `defineStateSlot`,
  `createAgentStateSlotStore` and `renderAgentStateSlots` keep goal, plan and
  choices as `state/set` events and render them into every provider request
  from the ledger, not from the history compaction rewrites; `agentGoalStateSlot`
  and `agentTodoStateSlot` ship with `createAgentStateTools`.
- **Events are searchable in the SQLite store.** `createSqliteAgentEventSearch`
  over an FTS5 index answers with the exact `conversationId` and `seq`, denies
  another conversation's events unless `authorizeConversation` says otherwise,
  and `createAgentEventSearchTools` exposes `session_search`, `session_trace`
  and `session_event`. Without an authorizer the query is bound to the requester's conversation in SQL; with one, foreign candidates are refused page by page until the requester's limit is met, so a louder neighbour cannot starve a match.
- **Oversized tool output spills whole instead of being cut.**
  `createSqliteAgentSpillStore` is an `AgentCodingArtifactStore`: a shell
  result over `limits.maxShellOutputBytes` is kept in full as a conversation
  artifact, the model receives head, tail, omitted byte count and an
  `artifact.reference`, and `read_output`/`search_output` re-check the
  originating authorization before returning any of it. Retention cleanup
  writes `spill/deleted` with the size; export carries the bytes.
- **A conversation can schedule its own input.** `createAgentScheduleService`
  keeps `after`, `at` and `every` durably, delivers through the caller's
  `dispatch` with `idempotencyKey: schedule:<id>:<occurrence>`, marks a firing missed across a
  restart `late` with `lateByMs`, and requires an explicit IANA `timeZone` for
  `every`; `schedule_*` tools for the agent. A row is claimed under compare-and-set before `dispatch`, one tick runs at a time, a `dispatch` that throws is recorded as `schedule/failed` with the row left due and the timer armed, and `every` fires once after an idle stretch. Delivery identity is `idempotencyKey: schedule:<id>:<occurrence>`.
- **Child runs inherit a bounded seed and a budget.**
  `createSqliteAgentChildManager` spawns a child from the parent's ledger up to
  `seedUptoSeq`, stops it at the next step boundary when `usd`, `tokens` or
  `milliseconds` run out (`child-budget` policy, overrun recorded), records
  `spawned → running → finished | stopped | lost`, and — given to
  `createAgentRuntime` as `children` — stops the parent's children after the
  parent's terminal is durable. `createAgentChildTools` exposes `subagent`,
  `subagent_fork`, `list_agents`. `agentChildBudgetStopPolicy` is the child
  runtime's own stop policy — `recordStepUsage` at every step boundary,
  `policy_stop` as `child-budget` when the budget is spent; `recordStepUsage`
  reports `enforced: false` when the deciding process holds no handle. The cascade runs once, from the executor that committed the parent's terminal, on an explicit stop — interrupted, cancelled, timed out, shut down — and not on success, supersession or failure, where the conversation goes on and the children with it; a child this process holds no handle for is `lost`, not `stopped`; a late result never rewrites `stopped` or `lost`; a spawn that throws leaves no row; the host's stop and reachability calls are bounded.
- **The shell tool reports its sandbox grade.** `probeAgentProcessSandbox`
  probes once per process, `recordAgentSandboxProbe` writes `sandbox/probed`
  with the grade and the required restrictions it lacks, and a missing required
  restriction refuses `run_command` with `SANDBOX_UNAVAILABLE` — a different
  code from a policy refusal — without running anything.
- **Provider stream failures retry only at a durable step boundary.**
  `loop.retry` (`AgentRetryPolicy`) retries a `stream-cut` or other retryable
  provider failure before any tool call in that attempt, drops the attempt's
  partial output, and records `retry/scheduled` then `retry/started`; a failure
  after a tool has executed is never retried. Off unless configured. The runtime publishes `attempt-reset` before the next attempt's first delta, checkpoints the draft after the partial output is discarded, hands an input injected into the failed attempt back so the retry sees it and the terminal absorbs only what was answered, and keeps the failed attempt's `finish-step` usage in the run's spend.
- **The tool catalog is inspectable and collision-checked.** `describeToolCatalog`
  lists every tool with its origin, final name and schema size; two sources
  producing one final name refuse at start naming both, and a schema-byte
  budget is a warning unless made a refusal.
- **The SQLite handle shares its connection and its transaction.**
  `createBunSqliteAgentRuntimeStore` / `createNodeSqliteAgentRuntimeStore`
  return `{ store, conversations, database, transaction, close }`. The SQLite
  companions — `createSqliteAgentProjectionStore`, `createSqliteAgentSpillStore`,
  `createSqliteAgentChildManager`, `createAgentScheduleService` — take
  `{ sqlite }` and write their rows and events through `transaction`
  (`SqliteStoreTransaction`), in the store's own serialization, so a row and its
  event land together or not at all. A store call from inside a scope is refused
  with an error rather than queued behind the transaction it is in.
- **Provider failure fixtures have their own packed test entrypoint.**
  `stitchkit/agent-runtime/testing` exposes a credential-free OpenAI-compatible
  fault server, replay provider and deterministic race controls. Runtime
  `loop.retry` records scheduled/started attempts and never automatically
  repeats an attempt that already invoked a tool.

### Fixed

- **A subscriber can accumulate a run's text again.** The transient
  `sequence` advanced on every stream part, published or not, so a run's first
  delta reached subscribers as sequence 4 behind an unpublished `text-start`:
  every cursor saw a gap on the first delta of every run, the control view
  flagged a resync and never accumulated the text it exists for. The sequence
  now counts published transient events only. Older than this release.
- **A durable record no longer blames an upstream that was never contacted.**
  `context_overflow` was carved out of `provider_failure` for exactly this
  reason in an earlier release; the same misclassification remained at three
  other sites. A store conflict — including the one 0.85.2 fixed, which ended
  runs with zero provider calls — an acceptance refusal after a perfectly good
  answer, and this runtime's own callback failing before any provider call all
  said the provider failed. Provider origin is now marked where it is known,
  at the `doStream` boundary, rather than assumed by elimination. The runtime
  claims only failures it can identify as its own: an error part it cannot
  identify is still the provider's, which is what an error part overwhelmingly
  is.

## [0.85.2] — 2026-09-08

### Fixed

- **An asynchronous store no longer fails a run before the provider is
  called.** The assistant checkpoint and the model-request admission are two
  owned mutations of one run, written by two independent schedules — the stream
  consumer and the SDK's model middleware — and each named the revision it read
  before its own `await`. Where the store answered on a later tick (a worker, a
  socket, a real database) the second write named a spent revision, the losing
  compare-and-set threw out of `wrapStream`, and the run ended
  `provider_failure` with zero provider calls; frequent checkpoints
  (`checkpointEveryEvents: 1`) made it reliable. Owned mutations of a run now
  take their turn in one per-run queue and read the revision inside that turn.
  Independent runs are unaffected — the queue is per run — and fencing,
  cancellation and checkpoint durability are unchanged. Proven on the packed
  tarball by a consumer-lane fixture, not only in-repo. → ADR 0174 (amended).

## [0.85.1] — 2026-09-07

### Fixed

- **A later model step cannot outrun its durable lifecycle or the previous
  structural checkpoint.** AI SDK lifecycle callbacks deliberately suppress
  callback failures, so the 0.85.0 request-start write could lose a revision
  race with stream persistence while the provider request still executed. The
  runtime now uses the callback only for concrete-model call identity; awaited
  step preparation and model middleware record request admission before `doStream`, and every step
  after the first waits for the prior step's structural checkpoint. A rejected
  lifecycle write therefore prevents the provider call instead of producing an
  unrecorded inference. Deferred-store and failed-admission tests cover both
  sides of the guarantee. → ADR 0174 (amended).

## [0.85.0] — 2026-09-07

### ⚠️ Breaking changes

**Who must act:** applications implementing `AgentRuntimeStore` directly.
Normalized drivers passed to `createAgentRuntimeStore` need no new method.

- **Direct stores add `recordRunOperation`.** The mutation durably replaces
  `AgentRun.lastOperation` under the existing revision, owner and fencing-token
  contract. `// before: { checkpointRunAssistant, commitRunTerminal }` →
  `// after: { checkpointRunAssistant, recordRunOperation, commitRunTerminal }`.
  See the 0.85.0 migration in the upgrading guide.

### Added

- **Agent model requests and compaction expose one truthful durable lifecycle.**
  `AgentRun.lastOperation` and the post-CAS `run-operation` event carry
  `model-request`/`compaction`, operation and step identity, phases from
  `started` through `first-output` to a terminal outcome, and original
  timestamps. Request start is measured immediately before provider
  `doStream`; first output requires a non-empty text/reasoning/tool-argument
  delta or complete tool call. Reconnect reads the same fact from the snapshot,
  and public terminal phases contain no raw provider error. The browser control
  schema and cursors accept the durable event. `compaction` means the configured
  callback is running, including a `not_needed` budget check; it does not claim
  a summary was written. Wall-clock timestamps are observations, not ordered
  durations, so a clock correction cannot fail a run. → ADR 0174.

### Changed

- **Tool, approval and step boundaries checkpoint independently from delta
  batching.** `checkpointEveryEvents` still bounds ordinary stream persistence
  and every live delta still publishes, while tool call/result/error/denial,
  approval request/response and step finish force one checkpoint. The guarantee
  begins when the managed loop observes the normalized boundary; it does not
  claim persistence before a tool side effect. → ADR 0174.

## [0.84.1] — 2026-09-07

### Added

- **`defineAsyncOperationContract` accepts `expose` per capability.** This
  contract is built inside the framework, so an application that made tools
  opt-in with `createContractFactory({ toolExposure: 'explicit' })` set that
  default on its own factory and these endpoints never passed through it: it
  was handed `start` and `cancel` — both effectful — as agent tools with no way
  to say otherwise short of rebuilding the contract by hand. The same shape
  that handed a project a `track_<prefix>` tool in 0.82.0. The default is
  unchanged: unlike a browser event ingest, an async operation is a plausible
  thing for an agent to start and follow, so this says who decides rather than
  deciding for everyone.

### Fixed

- **Agent-runtime reads no longer reserve SQLite's WAL writer slot.**
  `loadSnapshot`, `loadRun`, `listActiveRuns`, recovery scans and conversation
  reads now use a deferred read transaction, so they see one committed snapshot
  while an independent `BEGIN IMMEDIATE` writer is active. Mutations retain
  `BEGIN IMMEDIATE`, fail promptly on contention and are never retried by the
  store. Custom `AgentRuntimeStoreDriver` implementations remain source
  compatible: `transaction(work, { access: 'read' })` is additive and absent
  options still mean write access.

- **The deferred tool catalog answers a multi-word query.** The whole query was
  one substring needle, so a catalog holding `resource_clock: Current server
  time and timezone.` returned `NO_MATCH` for `resource_clock time timezone` —
  the tool's own name plus the words a model expects to find — while the bare
  name selected it. Adding a true word could only ever subtract. The phrase pass
  is unchanged and still wins, so every query that selected something selects
  the same things in the same order; only when it finds nothing are the words
  matched, ranked by how many an entry carries.

  The rule now also reaches the model, which is the half that made the empty
  answer a dead end: the generated `tool_search` description and the `query`
  schema both state that the query is matched as a phrase first and word by word
  after, and that an exact name always wins. An empty answer with no stated rule
  is indistinguishable from "no such tool" and from "not allowed".

## [0.84.0] — 2026-09-07

### ⚠️ Breaking changes

**Who must act:** anyone using `createAgentCodingTools`. The separator fix
below reaches BOTH callbacks — the required `authorize({ operation, path })`
and the optional `authorizePath`. The recursion fix reaches `authorizePath`
only. Anyone passing a non-canonical `cwd` to `run_command` is affected by the
separator fix even if they implement neither policy shape.

- **A backslash in a requested path is refused instead of silently becoming a
  separator.** `contained-files` splits a relative path on `[\/]`, so
  `credentials\token.txt` reached `openat` as two segments while every
  authorization callback was handed the string whole and read it as one name.
  A rule denying `credentials/token.txt` refused that spelling and served — then
  overwrote — the same file spelled with a backslash. This bypassed the
  **required** `authorize` callback, not only the `authorizePath` added in
  0.83.2, and it has been reachable since 0.70.0. Requests carrying `\` now get
  a typed `FORBIDDEN`; `run_command`'s `cwd` goes through the same segment and
  separator validation as every file tool.
  `// before: read_file('a\b.txt') → served past a rule denying 'a/b.txt'` →
  `// after: read_file('a\b.txt') → FORBIDDEN, use 'a/b.txt'`

- **`authorizePath` denies a directory on every surface it governs.** Direct
  read, write and edit asked the path policy only about the leaf, so `authorizePath: p => p !== 'credentials'`
  hid the directory from `glob` and served `credentials/token.txt` to
  `read_file`, created files under it through `write_file` and rewrote it
  through `edit_file`; `list_directory` and `glob` given a base path *inside* a
  denied directory disclosed its contents and disagreed about the refusal shape.
  Direct access and discovery base paths now ask about `.` and each ancestor,
  outermost first, short-circuiting on the first refusal — segment-wise, so
  denying `credentials` does not deny `credentials-backup`.
  `// before: authorizePath asked once, about the leaf` →
  `// after: asked about '.', then each ancestor, then the leaf`

  **The policy must now admit every directory on the way to a file**, the way
  POSIX needs `+x` on each directory in a path. A DENY-list is unaffected:
  refusing `credentials` now refuses everything under it, which is what the rule
  always read as. An ALLOW-list must be widened to name the directories it
  leads through — `p => p.startsWith('src/')` refuses `src` itself and so loses
  `src/index.ts`; write `p => p === 'src' || p.startsWith('src/')`. The
  workspace root is not asked about: it is the boundary the tools already own.
  A path of depth N costs N questions, and a policy keeping an audit no longer
  sees the leaf once an ancestor refused.

  This recursion is `authorizePath` only. The required `authorize({ operation,
  path })` is still asked once, about the operation's own path, and a broad
  `search` or `glob` is still one decision covering every file the walk opens —
  which is the reason `authorizePath` exists at all. → ADR 0172 (amended).

## [0.83.2] — 2026-09-07

### Added

- **Agent coding tools can enforce one path policy before disclosure or content reads.**
  `createAgentCodingTools({ authorizePath })` accepts an async or synchronous callback shared by
  direct read/write/edit, `list_directory`, `glob` and both `search_files` modes. Direct access to a
  denied path returns `FORBIDDEN`; discovery omits it. The contained walker applies the decision
  before descending into a directory or opening a file, and `search_files.include` now filters
  before reading instead of after the whole scan. This lets a host protect `.env` or credential
  paths without copying the framework scanner. Shell remains explicitly outside the guarantee: an
  executable requires process isolation, not path filtering. → ADR 0172.

## [0.83.1] — 2026-09-07

### Fixed

- **The drain bound could not fire when it was the only thing left to fire.**
  0.83.0 unref'd the bound's timer, which reads like hygiene — a drain bound
  should not keep a process alive while it is shutting down — and silently
  destroyed the feature. A pending write holds nothing, so when the stuck write
  is the last work in the process, an unref'd timer lets the event loop empty
  and `close({ timeoutMs })` never settles at all. That is not an edge case, it
  is the case the bound exists for; under Node the process exits 13 on the
  unsettled await. The timer cannot outlive the deadline the caller asked for,
  so it is ref'd again.

  Every in-process test passed against the broken build, because a test runner
  keeps the loop alive by itself. The consumer lane now runs the real failure
  from the packed tarball under each runtime (`node: drain bound`), which is the
  only place it was ever visible.

## [0.83.0] — 2026-09-07

### ⚠️ Breaking changes

**Who must act:** anyone who builds an `ObservabilityDrainReport` by hand (a
test double, a persisted report re-parsed through
`ObservabilityDrainReportSchema`), and anyone who types an observability
`flush()` as `Promise<void>`.

- **`ObservabilityDrainReport` gained a required `drained` field.** Returned by
  the framework, so reading code is unaffected; a hand-built object stops
  compiling, and `ObservabilityDrainReportSchema.parse` rejects a stored report
  written by an older version until it carries the field.
  `// before: { request, tools, total, durationMs }` →
  `// after: { request, tools, total, durationMs, drained }`

- **Every observability `flush()` returns `Promise<boolean>` instead of
  `Promise<void>`** — `true` when the generation admitted before the call
  settled inside the bound. This is not only the audit sink: it redefines
  `stitchkit/application` (`createApplicationEventSink`, and
  `ApplicationSnapshot` delivery through `createApplicationSnapshotSink`, whose
  `close` gained the same bound) and `stitchkit/agent-runtime`
  (`createAgentRuntimeEventSink`, `createAgentObservability`). `await
  sink.flush()` is unchanged; a declared `Promise<void>` is not. The outcome
  could not be left to `getStatus()`: flush waits on a generation, the status
  counts everything alive right now, so a complete flush and an expired one are
  indistinguishable there.
  `// before: const f: () => Promise<void> = sink.flush` →
  `// after: const f: () => Promise<boolean> = sink.flush`

### Added

- **Every observability drain takes a bound.** `flush(bound?)` and
  `close(bound?)` accept `{ timeoutMs?, signal? }` on `createObservability`,
  `createApplicationEventSink`, `createApplicationSnapshotSink`,
  `createAgentRuntimeEventSink` and `createAgentObservability`. Unbounded, a
  drain waits for every accepted event however long the sink takes: one write
  that never settled held `close()` forever, and an application whose shutdown
  graph gives every other step a deadline spent its entire budget here and
  exited by force — measured by a consumer as five forced shutdowns in a week,
  each burning 110 seconds with every application operation already completed
  and the transport closed in 26 ms. A drain that cannot be bounded cannot take
  part in a shutdown budget: it either fits, or it cancels the budget. New
  export `ObservabilityDrainBound`.

- **`ObservabilityDrainReport.drained`** says whether every accepted event
  settled. It is read from the counters rather than from which side of the race
  won, so a bound that expires on a sink that has in fact finished — a shutdown
  signal already aborted by an earlier step — reports `true` rather than a false
  audit-loss alarm.

### Fixed

- **Sink counters were readable mid-update.** `completed` was incremented one
  microtask before the write left `pending`, and an id left `preparing` two
  microtasks after `admit` had already put it in `writes` — so a status read
  landing in either gap counted one event twice, or reported `accepted` below
  `completed + pending`. Harmless while nothing read the counters at speed; a
  caller-supplied abort signal fires synchronously and lands a bounded drain's
  report exactly there. Each counter now moves in the same tick as its map.

## [0.82.0] — 2026-09-06

### ⚠️ Breaking changes

**Who must act:** anyone mounting MCP or agent tools from a contract built by
`createTrackingContract`.

- **The tracking event ingest is HTTP-only, as its sibling always was.**
  `bootstrap` declared `expose: ['HTTP']`; `track` declared nothing, and an
  endpoint with no `expose` is a tool on MCP and AGENT by default. Because this
  contract is built inside the framework rather than by the application's own
  contract factory, a project that had made every tool opt-in for the endpoints
  it authors was still handed a `track_<prefix>` tool — one an agent has nothing
  to gain from and can use to write into the application's visitor data under
  its own name, indistinguishable afterwards from a real visitor's.

  ```ts
  // before: the mounted tool surface carried `track_tracking`
  // after:  it carries neither tracking operation
  ```

  If a tool-surface digest is pinned, it moves by one. If something really did
  call that tool, it was calling a browser ingest: declare your own endpoint
  for it rather than un-declaring this one.

### Added

- **`stitchkit upgrade` — the migration plan, from the install.** The package now
  installs a binary and ships its own `CHANGELOG.md`, so a consuming project
  recovers the full list of breaking changes between the version it has and the
  version it is moving to without cloning this repository and without being sent
  the range by anybody:

  ```bash
  bunx stitchkit@latest upgrade    # or: npx stitchkit@latest upgrade
  ```

  Run inside the project, it reads the installed version from `node_modules`,
  the target from the package it runs as, and prints every `### ⚠️ Breaking
  changes` section the range crosses, oldest first, each with its **Who must
  act** line. `--from`, `--to`, `--cwd` and `--changelog` override each input.
  The plan itself is unchanged — the same parser that used to live in a
  repository-only script, which is now gone in favour of the shipped one.

## [0.81.0] — 2026-09-06

### ⚠️ Breaking changes

**Who must act:** consumers with a path literal containing `:name` or terminal
`*name` that omitted `params`, or supplied an explicit params schema that does
not cover every path field. Measured before release across three consuming
applications — 373 endpoints with path segments, every one carrying an explicit
schema that covers its path — the runtime change reaches none of them; what
changes is the type of a client call that omitted a segment, which now fails to
compile instead of building a URL with a literal `:id` in it. Two declaration
shapes moved with it: `ErrorHookConfig` is now a type (a union of the
`vocabulary` and `codeMap` branches), so an `interface … extends
ErrorHookConfig` becomes `type … = ErrorHookConfig & …`; and `DefinedErrors`
carries a required `codeMap`, so a hand-built stand-in for `defineErrors`'
result must add it. Request bodies are now matched by media-type essence —
`application/JSON` is JSON, `application/json-patch+json` and every other
`+json` suffix are not (the substring test accepted them); declare
`application/json`. `setRequestDimensions` throws on a `__proto__` key instead
of merging it. Surface-manifest fingerprints of endpoints with path segments
change once, because the materialized params schema is now part of them.

- **Path params are inferred and materialized from the path literal.** A route
  such as `/projects/:projectId/*filePath` now gives the handler and client
  `{ projectId: string; filePath: string }` without a duplicate Zod schema, and
  the same generated schema reaches HTTP, OpenAPI, MCP, Agent, CLI and the
  surface manifest. Keep an explicit schema for coercion or validation; add any
  missing path fields to it. Coverage is checked by property *names* only — a
  `z.coerce.date()` or `z.custom()` field is a fine path param — and a
  **required** field the path never supplies is refused at `defineContract`,
  since every request would fail its validation; optional extras are left
  alone. A malformed percent-escape in a request path (`%E0%A4%A`, `%ZZ`) now
  fails to match and answers the ordinary 404 envelope instead of escaping the
  router as a bare `URIError`. See the [migration](docs/guide/upgrading.md#released-migration-0810).

### Added

- **Raw routes can declare stable observability identity.** Optional
  `serviceName` and `action` fields populate the same request context as a
  matched contract operation, so service-level audit, sampling and logging
  policies no longer need to parse a path. An action without a service, or an
  empty identity field, is rejected at startup.

- **Application error vocabularies now include their framework wire map.**
  `defineErrors(definitions, mapping)` resolves explicit status fallbacks and
  per-code overrides into `codeMap`; exhaustive mode requires every
  `StitchErrorCode` at compile time. A `map` target must be declared under the
  framework code's own status — the wire keeps the framework status and
  carries the application code, so a mismatch would name one thing and carry
  another — and is refused at definition like a `fallback` is.
  `createErrorHook({ vocabulary })` consumes that same declaration, with no
  second error class or mapping factory, and refuses `codeMap` / `unmappedCode`
  beside it at runtime as the type already does.

- **Typed request dimensions without magic endpoint metadata.**
  `createDimensionsProjector` maps request, result and error phases through the
  existing request context under an explicit collision policy.

- **Authenticated realtime room registry.** `bindSocketRegistry` composes over
  the existing handshake and realtime validator, owns multi-tab room membership
  and cleanup, and buffers revisioned live frames across a consistent replay.
  `room(name)` mints the token for any name — a room with no member is an
  ordinary `emitTo` target reporting zero recipients — and the hold-back buffer
  is bounded by `maxBufferedFrames` (default 1000): past it the replay attempt
  is retried, and once the attempts are spent `onResyncRequired` fires with
  nothing half-delivered. The disconnect listener is attached before `rooms()`
  is awaited, so a socket that drops during its permission lookup never becomes
  a member; an adapter whose `leave` rejects on disconnect is swallowed rather
  than surfacing as an unhandled rejection; and tokens are recognised by a weak
  set, not retained by name.

- **Durable process lifecycle and notification primitives.** A shared atomic
  `StateStore`, `createProcessLifecycleLedger`, `createNotificationOutbox` and
  server `createFileStateStore` cover runId+pid lifecycle facts and bounded
  at-least-once delivery with persistent claims, leases and retries. A run a
  successor found dead is closed as `termination: 'abnormal'`, distinct from a
  `forced` stop the process acknowledged; a version of `unknown` on either side
  is never a version change, so a dev build after a crashed release reads
  `abnormal`, not `handoff`; and `sameVersionOverlap: 'handoff'` declares a
  deployment where two processes of one build overlap on purpose (a cluster, a
  same-build reload) — the default reads that overlap as a crash. The outbox
  default `maxAttempts` is 100 (the 99 waits between them sum to about 94
  minutes under the default backoff, which is `backoffDelay` from the client's
  resumable streams with jitter 0) so an owner notification outlives a
  transport outage, `state()` is a read that never fails on the bounds a
  transition enforces, and `stop()` finishes the send in flight and claims
  nothing more. The run list keeps write order (the causal one under atomic
  updates) rather than re-sorting by a clock that may step, retention drops
  finished runs before a live handoff predecessor, and a restarted
  `lifecycleLedgerResource` records its second shutdown. The file store's
  defaults now let a contender outlive a crashed holder (`staleLockMs` 3 s
  inside `lockTimeoutMs` 10 s — the constructor refuses the reverse), an
  orphaned reclaim guard ages out, a lock whose heartbeat is ten stale bounds
  old — never fewer than thirty missed heartbeats — is abandoned whatever its
  pid says, and a crashed writer's temporary files are swept.

- **`stitchkit/geo` — server-only managed GeoIP generations.** The resolver
  keeps a last-known-good reader on a failed reload, rejects non-public IPs via
  the canonical policy and exposes a lazy optional MaxMind City+ASN adapter.

- **Bounded structured logging over any `StitchLogger`.**
  `createBoundedLogger` extends the existing sanitizer with path/URL/Error
  redaction, request context and per-value/total limits; malformed data and sink
  failures never escape into application code. The sanitizer also bounds the
  *work* of one entry (`maxNodes`, default 20 000): a shared acyclic subtree
  reached from many parents — a diamond of a few hundred keys — can otherwise
  mean billions of visits on the request path.

- **React Query policy shared with the starter.** `apiErrorRetry` classifies
  cross-bundle `ApiError` values; `createQueryClientFactory` composes a supplied
  request cache with one factory-local browser singleton, pending dehydration
  and mutation retry disabled by default.

- **Mechanical consumer upgrade plans.** `bun scripts/upgrade-plan.ts <from>
  <to>` prints every crossed breaking section and its `Who must act` scope in
  ascending release order, including legacy sections that predate that field.

- **`safelistedBody: true` — a `POST` may accept its JSON body as `text/plain`,
  from an allow-listed `Origin` only.** A page that is being unloaded gets no
  CORS preflight, so a JSON beacon to another origin reports success and never
  arrives; a string body is a simple request and does. The flag admits that
  body through the same parser, schema and `maxJsonBodyBytes`, and the server
  honours it only when the request's `Origin` is on the explicit `cors.origin`
  list — `'*'`, `null` and an absent header are refused with `403` before the
  text is read, because a simple request carries cookies from any site and the
  refusal is the only thing standing between the flag and CSRF. `POST` only,
  transport-neutral, listed in OpenAPI as a second media type. → ADR 0165

- **`defineCookie` says what it does with two cookies of one name.** `get`
  always returned the last occurrence — a fact of the record it read, not a
  rule, and the browser chooses that order, so a session cookie on a parent
  domain beside a same-named one validated in one browser and not in another.
  `duplicates: 'last' | 'first' | 'reject'` names the policy (`reject` yields
  `undefined` for two *different* values and the value when they agree),
  `getAll(req)` returns every candidate in header order, and
  `parseCookieHeader(header)` is the list the record was always built from.
  The default is unchanged.

- **`stitchkit/tracking` and `stitchkit/tracking/server` — visitor-tracking
  mechanics as two evolving entrypoints.** Two consuming applications carried
  the same browser code — outbox, visit lease, page-leave beacon, visible time,
  scroll, clicks, attribution — and fixed the same defects one copy at a time.
  The browser entry owns those mechanics behind a `TrackingHost` interface (no
  React, no DOM at import) and a contract factory whose `track` is
  `safelistedBody`; the server entry owns the decisions — `dispositionTrackingBatch`,
  `issueVisitLease` over an application-implemented `TrackingVisitStore`,
  `activeIntervalOf`, presence — and no database. Event types, the referrer
  map and the `data-track` attribute names are parameters, not built-ins.
  `fake-indexeddb` joins the devDependencies so the IndexedDB adapter is the
  one the suite runs. → ADR 0166

- **`stitchkit/release` — a page follows the release it was built for.** A
  consuming application kept "reload when the frontend is redeployed" in three
  places of its own code, with a baseline taken from the first id the tab
  happened to hear, an immediate reload mid-form, a deploy signal nobody in
  any repository sends, and a socket as the only channel. The evolving entry
  owns the comparison and the channels: `createReleaseMarker` on the server
  (an application `read`, `refresh`, subscribers), `HandlerConfig.release`
  naming the build as `X-Build-Id` on every response (exposed through CORS by
  default), `bindReleaseToSocketServer` / `observeReleaseFromSocket` for the
  socket event, `createReleaseWatcher` in the browser comparing against the
  bundle's **own** id under `immediate` / `when-hidden` / `on-navigation`
  with a cap, `HttpClientConfig.release` feeding it from every response, and
  `bindReleaseRefreshSignal` in `stitchkit/server` for the deploy signal.
  → ADR 0167

- **The consumer lane executes every `stitchkit/application` factory.** Six of
  the thirteen were reached by no fixture — `createDecisionPipeline`,
  `createApplicationEventSink`, `createApplicationHealthHandler`,
  `createApplicationOperationalHandlers`, `createRevisionSignal` and
  `createWatchHub`. Their declarations are checked and the in-repo suite
  exercises them from `src`; nothing ran them out of the packed tarball, which
  is the only thing this lane is for. They run in the peer-free fixture, so the
  absence of an optional peer is asserted along with them.

### Fixed

- **The publication-privacy scan can no longer be skipped by the gate memo.**
  `verify` remembers a green run under a tree hash taken with `git add --all .`,
  which counts untracked files; the scan reads the real index, which does not.
  A new file is therefore inside the key and outside the scan at once, `git add`
  changes no content and so no hash, and the push skips the suite that would
  have looked. Measured on a clone: the same hash yields 30 findings before
  `git add` and 31 after. The scan now runs on every push beside the release
  metadata gate, outside the memo — 367 ms, always. Widening the key instead
  would make `git add` re-spend thirteen minutes of heavy lanes on a check that
  takes a third of a second. → ADR 0164

- **`STITCHKIT_EXEMPTIONS` is exported from `scripts/publication-privacy.ts`.**
  The allowance list lived in the test, which was fine while the test was its
  only caller. Of two copies, the one that drifted would be the one deciding
  what reaches a public repository.


## [0.80.1] — 2026-09-04

### Added

- **Bounded revision broadcasts for process-local change waits.**
  `createRevisionSignal` advances one monotonic revision and wakes every waiter
  behind it without turning the signal into a consumed queue item. `wait(after)`
  closes the read/register race by answering an already-newer revision
  immediately; timeout, abort, close and capacity are distinct outcomes carrying
  the revision they observed. A required `maxWaiters` bounds retained waits, and
  the snapshot exposes pending and lifetime outcome counts. → ADR 0163

- **`build` typechecks every emitted declaration the way a strict consumer
  reads it.** `check-declarations-strict.mjs` re-exports all 29 entrypoints into
  one module, compiles it with `skipLibCheck: false`, and fails on any
  diagnostic whose file resolves inside `dist`. The consumer lane already caught
  this class — it is what found the five `TS2344` errors in
  `tools/async-operation-contract.d.ts` — but it runs at release time, after
  packing and installing. This is the same question seven seconds into a build,
  where the fix is an edit instead of a second release commit. → ADR 0161

### Fixed

- **The release gate no longer reddens from memory pressure.** Two heavy lanes
  hold ~6.6 GiB between them — measured, `MemAvailable` sampled through each:
  `starter-head-lane` 3.24, `supervised-lane` 3.33, `consumer-lane` 0.82 — and
  the profile started the pair regardless. On a host with less it did not run
  slowly, it timed out, in different Playwright tests every run, three failures
  and thirty passes where the same lane alone passes forty-two in a sixth of the
  wall clock. `verify --release` now asks the host and prints what it chose;
  `VERIFY_HEAVY_CONCURRENCY` still wins outright, and a host that cannot be
  measured keeps the old default and says so. → ADR 0162

- **A heavy lane that fails now names itself.** The first lane to throw takes its
  siblings' child processes down with it, so a backgrounded run showed a cluster
  of `terminated by signal SIGTERM` lines and nothing else — three release runs
  were read as external interference on that evidence. `runBounded` prints the
  lane and its exit code before anything else reacts.


## [0.80.0] — 2026-09-03

One defect, found by reading 0.79.0 back against the promise of the entrypoint
it shipped — and the reason no gate had said so.

### ⚠️ Breaking changes

**Who must act:** anyone who reads `progress` off a snapshot parsed by
`createAsyncOperationSnapshotSchema`, and anyone who passes it explicit type
arguments.

- **The snapshot's `progress` is now typed instead of `unknown`.** The factory
  built its object shapes with a conditional spread, and the narrowing inside it
  widened the configured schema back to a bare `ZodType` — so the emitted
  declaration erased the type argument, and `z.output<typeof schema>['progress']`
  was `unknown` in every published copy. It is now the output of the schema you
  configured.

  ```ts
  const schema = createAsyncOperationSnapshotSchema({
    progress: z.object({ done: z.number() }),
    failure: z.object({ code: z.string() }),
  })
  type Snap = z.output<typeof schema>

  // before: compiled — `progress` was `unknown`
  // after:  Type 'string' is not assignable to type '{ done: number; }'
  const s: Snap = { phase: 'running', progress: 'anything at all' }
  ```

  A reader that narrowed or cast `progress` before is unaffected and can now
  drop the cast. A writer that put something else there was writing a value the
  schema rejects at run time; the compiler says so now.

- **`createAsyncOperationSnapshotSchema<undefined, TFailure>(…)` no longer
  compiles.** The factory is two overloads, so the no-progress form takes one
  type argument rather than two. Pass none and let the overload be chosen, as
  every call in this repository and in the guide already does.

  ```ts
  // before: createAsyncOperationSnapshotSchema<undefined, typeof Failure>({ failure: Failure })
  // after:  createAsyncOperationSnapshotSchema({ failure: Failure })
  ```

### Fixed

- **`createAsyncOperationSnapshotSchema` now produces a declaration a strict
  consumer can compile.** It built its object shapes with a conditional spread,
  which TypeScript infers as a *union* of "has `progress`" and
  "has `progress?: undefined`" — and zod constrains a shape to
  `Record<string, $ZodType>`, which the second half does not satisfy. Checking
  source never showed it; writing a declaration did, five times, once per phase.
  A consumer with `skipLibCheck: false` compiling against
  `stitchkit/tools/contract` read five `TS2344` errors, in the one entrypoint
  that exists specifically for consumers. Present since 0.78.0.

  It is two overloads now, each returning a written-out union, and the
  conditional spread stays in the implementation where it is a value and
  correct. The runtime is unchanged on purpose: normalising the absent key to
  `z.never().optional()` would have made one uniform shape and turned a snapshot
  that *strips* an unexpected `progress` into one that rejects it.

  ```ts
  // before: 5 × error TS2344 in dist/tools/async-operation-contract.d.ts
  // after:
  const snapshot = createAsyncOperationSnapshotSchema({ failure: Failure })
  //    → AsyncOperationSnapshotSchema<typeof Failure>
  const withProgress = createAsyncOperationSnapshotSchema({ progress: Progress, failure: Failure })
  //    → AsyncOperationSnapshotSchemaWithProgress<typeof Progress, typeof Failure>
  ```

- **The consumer lane no longer discards a diagnostic it does not recognise.**
  It ran `tsc --skipLibCheck false` against the packed tarball for every fixture
  the whole time, and had been printing those five errors for two releases: its
  parser matched `Cannot find module|namespace|name` and dropped every other
  line, so a run with five defects in it printed exactly what a clean run
  printed. The filter is inverted — an accepted unresolved peer is subtracted,
  and whatever remains fails the lane. → ADR 0161

- **`stitchkit/tools/contract` is now checked by a consumer that installs no
  optional peer.** Those five errors surfaced in the fixture that installs
  *every* peer, and only because it imports `stitchkit/tools`, whose declaration
  re-exports the contract module. No fixture named the entry, so
  `dist/tools-contract.d.ts` itself was never in any program and the coverage
  would have disappeared the day that unrelated import moved. The peer-free
  fixture now imports it by name, names both return types and runs the parses.

### Added

- **`AsyncOperationSnapshotSchema`** and
  **`AsyncOperationSnapshotSchemaWithProgress`** — the two return types of
  `createAsyncOperationSnapshotSchema`, now nameable by a consumer that stores
  or passes one. Exported from `stitchkit/tools/contract` and `stitchkit/tools`.


## [0.79.0] — 2026-09-03

Four things 0.78.0 left named but not done, and one defect found while doing them.

### ⚠️ Breaking changes

**Who must act:** anyone who reads `getSnapshot()` or the status projection with
an exact-shape assertion, and anyone importing `createDiagnosticJournal`'s
neighbours from `stitchkit/tools` — nothing moved there, but a new entrypoint
now offers the node-free half.

- **`ApplicationSnapshot` and `ApplicationStatusProjection` gained a field.**
  `restarting` — the resources a restart is replacing at this instant, as ids in
  the snapshot and as a count in the projection. Additive to a reader that names
  the fields it wants, breaking to one that compares the whole object.

  ```ts
  // before: a snapshot taken mid-restart looked exactly like a resource that broke
  // after:
  snapshot.restarting            // ['database', 'repository']
  projection.restarting          // 2
  ```

  It is a field and not a `lifecycle` member for a mechanical reason:
  `acquire()` refuses a lease unless the lifecycle is exactly `ready`, so a
  `restarting` lifecycle would have closed admission for the whole graph while
  one leaf was replaced — contradicting the single thing a subtree restart
  promises.

### Added

- **`stitchkit/tools/contract`** — the shapes a tool surface speaks, without the
  runtime that serves them: the async-operation contract helpers, its snapshot
  and cancel schemas, `coerceJsonArgs`, and a view-file tool's input and output.
  `stitchkit/tools` reaches `node:` through five of its first-hop imports, so a
  browser bundler cannot initialise it at all — and a client that has to *call*
  an async operation could not import its schema. The same contract-first
  failure `stitchkit/application/schemas` was created for, one entrypoint over.
  `stitchkit/tools` re-exports it, so there is one list of names rather than two.

- **`packages/core/entrypoints.mjs`** — one declaration of every entrypoint and
  whether a browser may import it, read by the build, both browser gates, the
  reference walk, and the tests that hold the guide and the consumer lane to it.

### Fixed

- **A closing watch hub dropped its subscribers in silence.** Every one kept the
  last value it was sent, at phase `live`, forever — a stale value standing as
  current, which is the state ADR 0153 exists to prevent. It survived only
  because the hub used to close when the process did, so the socket died with it;
  a subtree restart closes it while the connections are up. `close()` now
  announces `unavailable` / `source-unavailable`, the pair a client already knows.

- **A subscriber that threw took the hub down with it.** Four call sites handed
  frames to subscribers directly, so one throwing subscriber aborted the
  broadcast: every subscriber after it was never told, and on the teardown path
  its `unsubscribes` never ran either. All four now go through one isolating
  helper, as the kernel already does for its own snapshot listeners.

- **`stitchkit/remote` and `stitchkit/declaration` disagreed with themselves.**
  `remote` is documented "browser **and** server" and was built on the server
  lane, so no gate ever bundled it for a browser; `declaration` was built for the
  browser and exercised for Bun. Both now have a browser row in the consumer
  lane, and a test refuses the next such drift in either direction.

### Changed

- **One build pass instead of two lanes.** They carried identical flags and
  differed only in their entry lists, which made those lists a second place to
  declare browser-safety — and two `--splitting` runs into one `--outdir` produce
  two chunk graphs, so `dist` shipped the contract layer more than once. Measured
  on the same tree, the whole `dist` is **115 KB smaller** — `defineContract` lived
  in two chunks and now lives in one. A single browser entry graph is *larger*,
  by about 8%: one pass gives the bundler more entries to split across. The claim
  is deduplication of the published package, not a smaller download.

- **`bun run dev` watches, which it never did.** `bun run build:js -- --watch`
  appends the flag to the tail of the expanded chain, so `--watch` landed on a
  post-processing script that does not read argv. `bun build --watch` had never
  run.


## [0.78.0] — 2026-09-03

Everything 0.77.0 shipped, made true. The subtree restart it introduced could not
restart any of the three resources this framework itself ships, and the decision
pipeline documented a guarantee the code did not implement. Both were found by
reading 0.77.0 back against its own claims, and by a consuming project that took
the restart into a live application.

### ⚠️ Breaking changes

**Who must act:** anyone calling `createDecisionPipeline` (one new required
argument), and anyone importing `createDiagnosticJournal` (one new import path).
Both are mechanical. Nothing else in `stitchkit/application` moved — and rather
more of it arrived, because the barrel is now importable from a browser at all.

- **`createDecisionPipeline` now requires a deadline.** A policy that never
  settled hung every caller of the operation it guarded, with nothing in any log
  to say which policy — and ADR 0155, the guide and the 0.77.0 changelog all
  described a timeout that did not exist. It exists now, and it is required with
  no default, for the reason `defineEvents` requires `listenerTimeoutMs`: a
  default here is a number nobody chose, applied to consumer code the framework
  has never seen.

  ```ts
  // before
  createDecisionPipeline([policyA, policyB])
  // after
  createDecisionPipeline([policyA, policyB], { policyTimeoutMs: 2_000 })
  ```

- **`createDiagnosticJournal` moved to `stitchkit/application/diagnostic-journal`.**
  It was the *only* import making `stitchkit/application` reach `node:` — one
  line, against 208 exported names — and a bundler stubs Node built-ins rather
  than omitting them, so `promisify(execFile)` at module scope killed the page
  during initialisation. With it moved, the whole barrel is browser-safe,
  including 39 schemas and 8 error classes that were stranded behind it.

  ```ts
  // before
  import { createDiagnosticJournal } from 'stitchkit/application'
  // after
  import { createDiagnosticJournal } from 'stitchkit/application/diagnostic-journal'
  ```

  Its schemas — every `DiagnosticJournal*Schema`, the states, the refusal
  reasons — stay in `stitchkit/application` and are now reachable from a client.

### Fixed

- **A managed schedule could not be restarted at all.** `close()` set an internal
  `stopped`, and the next `start()` threw `schedule "…" is stopped` — so
  `restart({ resourceId })` naming a schedule, or naming anything a schedule
  depends on, closed the old generation and permanently failed the new one.
  Schedules are required by default, leaving the application `unhealthy` with no
  way back short of restarting the process. `start()` now begins a generation.
  Refusing a start after the application is *finished* is still right, but it is
  the kernel's call — it alone knows whether a `close` was a restart or the way
  down, and it already refuses `restart` unless the application is `ready`.

- **A restarted keyspace came back healthy and refused every write.** The worst
  available shape: `outcome: 'restarted'`, snapshot `ready` / `healthy`, and
  every `put` rejected with "is shutting down", because `admitting` was never
  reset and the previous generation's records were still in memory. `start` now
  opens a generation — fresh backend if one is constructible, empty map, open
  door, then load.

- **A restarted managed server was never shut down.** Its shutdown promise is
  memoised so three lifecycle calls are one shutdown; carried across a restart
  that memo answered for a server already gone, so `close` returned without
  asking the new one to stop and the restarted server outlived the application
  holding its port. Given a server *instance* rather than a factory, a restart is
  now refused by name instead of republishing a handle that has been shut down.

- **`restart` could report `restarted` over a failed subtree.** `startEach`
  re-throws only for a *required* resource, so an optional one that would not
  start again was recorded, skipped, and reported as success — a result
  contradicting the snapshot it arrived with. The records decide now.

- **`restart` had no deadline.** `closeOne` was the one stopping path that
  passed no budget, and its `AbortController` was constructed, threaded through
  every phase, and never fired. One `drain()` awaiting work that never finished
  hung the restart for the life of the process — and, because restarts are
  serialised, every restart queued behind it. It now takes the application's
  shutdown budget, or one this call names.

- **Six entrypoints killed the page on import.** `stitchkit/observability`,
  `/server`, `/cli`, `/tools/invoker`, `/agent-runtime` and `/files` each
  evaluated a Node construction at module scope — `new AsyncLocalStorage()` and
  `constants.O_NOFOLLOW` — which a browser bundler turns into a throw during
  initialisation. Both are now built on first use. They remain server
  entrypoints; they simply no longer take the whole application down with them
  when something pulls one into a client graph.

- **`stitchkit/remote` is documented "browser and server" and is now built that
  way.** It sat in the server lane, so nothing checked the promise; it happened
  to be clean.

### Added

- **`stitchkit/application` is browser-safe**, and gated as such.
- **A keyspace backend may be a factory** — `backend: () => KeyspaceBackend` —
  called once per generation, so a restarted keyspace gets a backend that was
  never closed. A plain value still works where `close()` then `load()` is fine,
  which is what `memoryKeyspaceBackend` does.
- **`restart({ gracePeriodMs, forceTimeoutMs })`** to bound one restart
  differently from the process.

### Changed

- **The browser gate now executes what it checks.** `check-browser-executes.mjs`
  bundles every promised entry for the browser and runs it, because the static
  scan is a proxy and proxies miss things: all six page-killers above passed
  every check the package had. It also catches the bare spelling of a built-in
  (`from 'fs'`) and follows dynamic relative imports, neither of which the
  regex saw.
- **The gate's derived entry list is now checked against the build lane token by
  token.** It asked "did I read *anything*", which is the same silently
  narrowing filter the derivation exists to prevent: one entry written
  `./src/x.ts` dropped out of the list while the guard stayed happy, and was
  then scanned by nothing.


## [0.77.0] — 2026-09-03

### ⚠️ Breaking changes

**Who must act:** anyone who imported `EventDecision` or `EventUndecided` from `stitchkit/live`.
Both are type-only renames — the shapes are identical and no runtime value moved — so a project
that only *returns* decisions from listeners has nothing to change.

- **`EventDecision` is now `PolicyDecision`, and `EventUndecided` is now `UndecidedOutcome`.**
  The decision pipeline added below votes with exactly the same three outcomes, and shipping a
  second identical type beside the first is the failure this repository refuses everywhere else:
  a reader searching for one finds half the truth, and the next contributor honestly adds a third.
  One definition now lives in `internal/decision.ts` and both entrypoints re-export it.

  ```ts
  // before
  import type { EventDecision, EventUndecided } from 'stitchkit/live'
  // after
  import type { PolicyDecision, UndecidedOutcome } from 'stitchkit/live'
  ```

### Added

- **`stitchkit/application/schemas`** — the canonical application records with no server runtime
  behind them. `stitchkit/application` reaches `node:child_process`, `node:fs` and
  `node:crypto`, and one of those modules runs `promisify(execFile)` at top level; a browser
  bundler substitutes a stub rather than omitting the module, so a client that merely *named* an
  application schema threw during module initialisation and the application did not mount — on
  every route, not the one that wanted the schema. A contract's `output` may naturally be an
  application snapshot, and a schema the contract can return but the typed client cannot import is
  the framework failing at the thing it exists for. The same names remain reachable from
  `stitchkit/application`, which re-exports the module. Reported by a consuming project with the
  bundler error and a reproduction.

  ```ts
  // browser and server alike
  import { ApplicationSnapshotSchema } from 'stitchkit/application/schemas'
  ```

- **`ApplicationHandle.restart({ resourceId })`** — replace one resource and everything that
  transitively depends on it, leaving the rest of the graph running and the process epoch
  unchanged. The dependants come down with it because they hold what the resource published: a
  repository that survived a database replacement holds a pool that has been closed, which still
  typechecks and fails at whatever moment the first call happens. Returns the subtree it actually
  touched, in start order. Restarts of overlapping subtrees queue behind each other; an unknown
  id, a restart during shutdown and a restart before readiness are **refused** without touching
  anything, which is not the same as failing.

- **`createDecisionPipeline`** in `stitchkit/application` — an ordered policy set where each
  policy votes `allow`, `deny` (with a reason, by schema) or `defer`, the first terminal verdict
  short-circuits the rest, and the trace records what actually **ran**. Every policy deferring
  raises `DecisionUndecidedError` rather than defaulting: defaulting to `allow` turns an
  incomplete policy set into an open door, and defaulting to `deny` turns it into an outage whose
  cause reads as a legitimate refusal. A policy that throws or times out denies with the policy
  named — broken must not mean skipped.

### Changed

- **The browser gate now refuses an entry no `exports` path reaches**, and reads its entry list
  out of the `build:browser` script instead of restating it. `dist/application/schemas.js` had
  existed, node-free, for as long as the module has — with nothing published pointing at it, which
  is precisely the defect above and precisely what the gate had nothing to say about. A hand-kept
  copy of the entry list is a second source of truth whose failure mode is silence, so the list is
  derived; a derivation that reads nothing is a hard failure rather than a green run over an empty
  set.


## [0.76.2] — 2026-09-03

### Fixed

- **Every watched read failed on a page that was not a secure context.** The argument digest went
  through `crypto.subtle`, which browsers expose **only** in a secure context, so an application
  opened over plain HTTP by a LAN name — `http://app.internal`, a hostname on a phone — threw
  `Cannot read properties of undefined (reading 'digest')` on the first subscription and showed
  nothing at all. `localhost` is secure by definition, which is exactly why a laptop, the test
  suite and CI all agreed there was no problem.

  The digest is now a 128-bit hash computed in plain JavaScript. That is not a fallback, it is
  the honest shape: this key **identifies a question, it does not protect one**, and an attacker
  who can choose the arguments can already ask the question directly. What it has to be is
  well-distributed, deterministic, and agreed by both ends — a cryptographic hash bought none of
  those and cost the entire non-secure web. Reported by a consuming project with the browser
  measurements.

  Being synchronous is the second thing it buys, and it removed machinery rather than adding it:
  the client's first subscription to a question was asynchronous because its key was a promise,
  which forced a cache beside it so that at least the *second* subscription could hand back a
  retained value in the same turn. The promise, the cache and the difference between the first
  subscription and every later one are all gone.

  `watchKey` and `argumentsDigest` are synchronous now; a caller that awaited them is unaffected,
  since awaiting a value is not an error.

## [0.76.1] — 2026-09-02

### Added

- **`openKeyspace` — a keyspace for an application that owns its own lifecycle.** Until now
  `keyspaceResource` was the only way to open one, and it can only be opened by the application
  kernel: a server that binds its own signals and closes what it holds in an order it wrote had to
  fabricate a resource context to get a handle. Found by using it — the packaged starter has
  exactly that shape.

  `openKeyspace(declaration, config)` loads the store and returns the handle plus the same four
  phases the resource has (`stopAdmission` / `drain` / `close`). The resource is now a thin
  wrapper over it, so there is one implementation and two lifecycles rather than two keyspaces.

### Fixed

- **A bound realtime client could not be handed to `createWatchClient`.** The guide said to pass
  one and the types refused it — an instruction that reads as supported and fails at the call
  site. The cause is not a wrong annotation: a bound client's `on` is generic over the events of
  the contract it was bound to, and TypeScript will not relate that signature to any concrete one
  a transport interface can declare (measured with a payload parameter and with the tuple form the
  realtime handler actually has). `watchTransport(client)` is that conversion, once, in the
  framework rather than copied into every application that follows the guide. Found by building
  the packaged starter's first end-to-end feature from the guide.

## [0.76.0] — 2026-09-02

Three defects, all reported by a consuming project adopting 0.75.0 with reproductions, all fixed
at the root. Two are additive; the third could not be.

### ⚠️ Breaking changes

**Who must act:** anyone who wrote their own `WatchTransport`. A transport built from
`bindRealtimeClient` / `createRealtimeClient` already satisfies this — those carry
`onConnectionChange` — so passing one of those is unchanged. Nothing else about `watch` moves.

- **`WatchTransport` now requires `onConnectionChange`.** The watch client had no way to learn
  that a socket dropped or came back, so every question stayed "open" on the client while the hub
  remembered none of them — it releases a subscriber's keys when that subscriber detaches. The
  face froze, silently, with no `unavailable` to show. The client holds every key and every
  listener, so recovering is its job and nobody else's, and it cannot do that job without being
  told.

  Optional would have been the softer choice and the wrong one: an absent hook makes recovery
  something that silently did not happen, which is the defect rather than a lesser version of it.

  ```ts
  // before: createWatchClient(contract, { transport: { on, emit, request } })
  // after:  createWatchClient(contract, { transport: { on, emit, request, onConnectionChange } })
  // — or pass a bound realtime client, which already has all four.
  ```

### Fixed

- **A watch client did not survive a reconnect.** On a drop it now tells subscribers the source is
  gone (`unavailable` / `source-unavailable`) and forgets that anything was opened; on a fresh
  connection it re-opens every key that still has a listener. Opening over a broken socket was
  also an **unhandled rejection** and told the subscriber nothing at all — every way an open can
  fail is now a state carrying the error's own code and message, and the next connection retries
  it. Two handles on one question open it once, not twice.


- **The trust fence refused a second origin of the same application, and there was nowhere to
  declare one.** A UI dev server on one port calling an API on the next is the most ordinary
  arrangement there is, and both lanes answered 403 — `trustedHosts` is compared against `Host`,
  never against `Origin`. `TrustFenceConfig` gains `trustedOrigins`, the same entry format,
  compared against the `Origin`'s authority; absent, the behaviour is what it was.

  The reasoning behind fixing it this way rather than dropping the check: the `Origin` comparison
  is **not** the DNS-rebinding defence. That attack is same-origin by construction — the page
  believes it *is* the target authority — so it sends a matching `Origin` or none, and
  `trustedHosts` is what refuses it. What the `Origin` check stops is a cross-origin request from
  a page that never needs to read the reply, which CORS does not prevent. So the answer is a
  declared list, not a removed guard. Reported by a consuming project with a reproduction.

- **A watched read could not narrow its invalidation to its arguments.** `invalidatedBy` was
  given only the operation, so every key of that operation subscribed to the same topics: one
  conversation changing re-read all twenty that were open. Nineteen published nothing — `same`
  saw no change — and the read was paid regardless. It now receives `(operation, args)`, so a
  topic can be `chat.transcript:<address>`, and the hub subscribes each key to the topics
  computed for **its** arguments. Additive: a callback that ignores the second parameter is
  unchanged. Reported by a consuming project with a reproduction.

## [0.75.1] — 2026-09-02

### Docs

- **A watched read says what keeps one caller's answer from reaching another.** The share key is
  `(service, action, digest of arguments)`, so everyone on that key gets one read — and the thing
  that separates callers was structural but unstated: `WatchHubConfig.read` is handed **no
  subscriber**, so an answer depending on who is asking has to carry the asker in its arguments,
  and the arguments are what the digest covers. Two callers who differ therefore get two keys and
  two reads by construction rather than by discipline.

  Written where it is read — on the field it constrains, so it travels in the published
  declarations, and in the guide beside the key. The one way to defeat it is named too: resolving
  an identity from ambient state *inside* `read` gives every subscriber on that key whatever the
  first read happened to resolve.

## [0.75.0] — 2026-09-02

### ⚠️ Breaking changes

**Who must act:** anyone who declared `onRequest` on a **route group** (it was never dispatched —
the change makes that visible instead of silent), and anyone who names the SQLite boundary type
from `stitchkit/agent-runtime/sqlite/bun` or `/node` in their own annotations. Nothing about a
passing request, a running agent store or a successful call moves.

- **A route group can no longer declare `onRequest`.** `RouteGroup.hooks` is now
  `RouteGroupHooks` — `LifecycleHooks` without `onRequest` — and a group that declares one is
  refused at startup. It was accepted, typechecked and **dispatched nowhere**: the only
  `onRequest` the framework ever ran is the server-level one. It cannot be repaired by
  dispatching it, because `onRequest` runs before routing and a group is only known after
  routing; honouring it would mean matching group prefixes a second time, in a second router,
  ahead of the real one. An option that cannot be honoured must not be expressible.

  ```ts
  // before: groups: [{ pathPrefix: '/admin', services, hooks: { onRequest: gate } }]
  // after:  hooks: { onRequest: gate }                       // server-level, before routing
  // or:     groups: [{ pathPrefix: '/admin', services, hooks: { authorize: gate } }]
  ```

- **`AgentRuntimeSqliteDatabase` / `AgentRuntimeSqliteStatement` / `AgentRuntimeSqliteValue` are
  now `SqliteDatabase` / `SqliteStatement` / `SqliteValue`.** The boundary stopped belonging to
  the agent runtime the moment a second thing used it — a keyspace typed against an
  `AgentRuntime*` boundary reads as a dependency on the agent runtime, which it is not. Same
  three methods, same structural compatibility with `bun:sqlite` and a `node:sqlite` wrapper, same
  two entrypoints. There is no alias under the old name.

  ```ts
  // before: import type { AgentRuntimeSqliteDatabase } from 'stitchkit/agent-runtime/sqlite/bun';
  // after:  import type { SqliteDatabase } from 'stitchkit/agent-runtime/sqlite/bun';
  ```

### Added

- **`stitchkit/live` — an event declaration beside the operation contract.** `defineEvents`
  declares topics: a wire name, one payload schema, and how the topic reaches listeners in this
  process. `toRealtimeContract` projects it onto the realtime contract, so the existing validated
  socket carries it — there is no second transport, no second validator and no second `on()`.
  Subscribing is `bindRealtimeClient`; announcing is `bindRealtimeServer`.

  Delivery modes are `emit` (announce and continue), `serial` (one listener at a time, awaited)
  and `decision` (listeners vote `allow`/`deny`/`defer`). `createEventBus` gains `emitSerial`
  and `decide` to match, and passing `topics` from the declaration closes the bus: an undeclared
  topic is refused, and a topic is delivered only by the verb its declaration chose.
  `whenAllDefer` and `listenerTimeoutMs` are required rather than defaulted — either default
  would be a standing decision made silently. → ADR 0150.

- **Watched reads — `createWatchHub` (`stitchkit/application`) and `createWatchClient`
  (`stitchkit/live`).** A GET the server re-runs when a declared topic announces a change,
  shared by every subscriber asking the same question: eight panels on one conversation are eight
  subscriptions and one read. One read is in flight per key, and an invalidation arriving during
  it marks the key dirty rather than starting a second — which is what makes the answer ordered,
  not merely cheaper. Failure arrives in the read's own code and message, retried on the existing
  `createBackoff`; the state vocabulary is `LiveStatePhase`, so `opening` is distinguishable
  from `unavailable`. → ADR 0153.

- **`defineKeyspace` / `keyspaceResource` (`stitchkit/application`).** Authoritative memory in
  front of a durable backend: `get`/`list` synchronous, `put`/`delete` through one serialised
  chain, and the order is backend → memory → change event. The backend port is four methods and
  no SQL; `memoryKeyspaceBackend` and `sqliteKeyspaceBackend` ship, the latter over a
  caller-owned database it does not close. Opened as a `ManagedResource`, because the kernel
  resolves its graph in the constructor and cannot register one later. The SQLite boundary types
  are exported from this entrypoint too, so a keyspace backend needs no agent-runtime import.
  → ADR 0152.

- **`createTrustFence` (`stitchkit/server`).** Refuses a request whose `Host` is not a declared
  authority, with WHATWG normalisation, an `Origin`/`Host` agreement check and a
  `sec-fetch-site: cross-site` refusal — as `hooks` for HTTP **and** `allowRequest` for the
  Socket.IO lane, which never reaches the hooks on either runtime. `isLoopbackAddress` ships
  beside it for the auth rule a privileged operation belongs in. → ADR 0151.

### Fixed

- **A bus listener that unsubscribed during a dispatch is no longer called.** `createEventBus`
  snapshotted its subscription set and called everything in it, so a listener removed by an
  earlier listener still ran. Harmless-looking for `emit`; on a `decision` topic it is a vote
  cast by a listener that had said it was no longer listening.

## [0.74.1] — 2026-09-02

### Fixed

- **A journal lock whose owner is a zombie can be reclaimed.** `process.kill(pid, 0)`
  reports an entry in the process table, not a running process: a child that has
  exited and whose parent has not reaped it keeps its entry, so the probe that
  exists to prove absence reported the clearest possible absence as presence. The
  lock could then never be reclaimed, and the refusal called the owner "a live
  process" — the same unreclaimable-lock restart loop 0.73.0 ended for renamed
  hosts, reached by a different door, and this one needs no unusual deployment:
  a supervisor running as PID 1 in a container is a parent that does not reap.
  `reclaim-stale` now reads the owner's state beside the signal —
  `/proc/<pid>/stat` where it exists, `ps -o state=` where it does not — and a
  zombie is `gone`.

  `liveness` gains no value, because `gone` is the truthful answer: a zombie has
  exited and holds nothing. It is also the *safer* half of `gone` rather than a
  weakening of it — a pid cannot be reused until it is reaped, so a zombie entry
  is provably the owner the lock recorded, while the doubt about reuse belongs to
  the live branch. Where neither source answers, the owner is still treated as
  present. Reported by a consuming application that measured `Z` and a successful
  signal on both platforms of its fleet. → ADR 0149.


## [0.74.0] — 2026-09-02

### Added

- **`zodIssues`, `ZodIssueSummary` and `formatZodError` are reachable from the
  browser entry.** They are the exact projection a `VALIDATION_ERROR` already
  travels in — `ApiError.details.issues` is `ZodIssueSummary[]` — and the only
  entry that exported them was `stitchkit/server`, which a browser must not
  import. So every consumer rendering a validation failure hand-wrote the shape,
  which is the one thing a contract-first framework exists to prevent. No new
  name and no second definition: the same three names on a second barrel, as
  `AppError` and `defineContract` already are. `packages/core/tests/errors.test.ts`
  pins it by comparing what the barrel projects locally against what a live server
  actually sends, so an export that agreed with nothing would not pass.

### Fixed

- **The client guide no longer tells you to build a pre-flight check that refuses
  working calls.** 0.73.0 documented which direction validation runs — responses
  are checked against `output`, arguments are not checked before being sent — and
  then suggested closing the gap with
  `contract.endpoints.<name>.input.safeParse(args)`. That suggestion is wrong, and
  wrong in the direction that breaks working code. A call's arguments are typed as
  the intersection of `params`, `input` and any multipart fields, so `input` covers
  one factor: parsed over the whole object it strips the keys it does not own, or,
  being `.strict()`, refuses them — measured, a contract with `params: { id }` and a
  strict `input` refuses `{ id, text }` with `unrecognized_keys: ["id"]` while the
  server accepts the same call. Independently, a query string and a multipart body
  carry strings while the caller holds live values, so `z.coerce.boolean()` called
  with `false` parses locally to `false` and reaches the handler as `true`. And a
  plain JSON body is not the safe exception it looks like: it still crosses
  `JSON.stringify`, so a schema holding `z.date()`, `z.map()`, `z.set()`,
  `z.bigint()`, `z.instanceof(...)` or `NaN` accepts locally and is refused by the
  server — that one fails in the safe direction, but it passes traffic the server
  will reject, which is the opposite of the point. One schema, one call, opposite
  answers, with no version skew involved. The guide now states why argument
  validation stays on the server and shows the measurements instead of the check.

- **The client guide no longer claims the client drops undeclared arguments.** It
  said `createClient` "serializes only the declared arguments", in the paragraph
  about what a caller payload cannot do — so it read as a guarantee. It is not
  one: `api.list({ q: 'hello', note: 'internal' })` puts `?q=hello&note=internal`
  on the wire, and the server ignores `note` only because its schema is not
  `.strict()`. Nothing is filtered on the caller's side, which matters when the
  object handed to a call is wider than the contract.


### ⚠️ Breaking changes

**Who must act:** anyone matching the message text of a refusal the client raised itself — a missing
path param, a missing scoped prefix key, a non-flat field in a `GET` input, a missing or invalid
multipart file — and anyone on `createHttpClient` whose call site relied on those refusals being
thrown **synchronously**. Both now arrive as a rejected `ApiError`. A server refusal is unchanged,
and nothing about a successful call moves.

- **Every refusal the client raises itself is now `ApiError('VALIDATION_ERROR', 0, { issues })`, and
  always a rejection.** Eight sites used to answer in three shapes across two timings: a plain
  `Error` rejected on the bare-fetch path, the same plain `Error` thrown synchronously on the
  Ky-backed path — so `api.upload({}).catch(handler)` never reached the handler — and a missing
  multipart file as `UNKNOWN_ERROR`, the code whose whole meaning is *this client cannot tell you
  what happened*, on the one refusal where dispatch provably never happened, while the client guide
  instructs the reader never to conclude anything from that code.

  `status: 0` already means "this never reached the server", so the two worlds separate with no new
  field and no new name, and `details.issues` names the offending field in the same
  `{ path, code, message }` a `400` carries:

  `// before: catch (e) { if (/Missing path param/.test(e.message)) … }  // and on the ky client, never reached` →
  `// after: catch (e) { if (e.code === 'VALIDATION_ERROR' && e.status === 0) … }  // e.details.issues[0].path === 'id'`

  The divergence survived because the assertions that appeared to pin it could not fail:
  `expect(fn).toThrow()` passes for a function that merely **returns** a rejected promise, measured
  as `expect(() => Promise.reject(new Error('boom'))).toThrow('boom')`. The new gate in
  `packages/core/tests/client-parity.test.ts` captures the call instead, and also asserts the server
  was never contacted — without which every other assertion would pass on a change that refuses and
  sends anyway. → ADR 0148.

## [0.73.0] — 2026-09-02

### Fixed

- **A machine that renames itself can reclaim its own abandoned journal lock.**
  `reclaim-stale` compared `os.hostname()` by string before probing the pid, so a
  host name change — a Tailscale or VPN transition, DHCP handing out a different
  name, a container or pod restart — made a machine foreign to itself and its own
  lock unreclaimable. Observed as a supervisor restarting a service 127 times in
  1h47m against a pid that had not existed for hours, recovered only by a human
  deleting the file: the precise outcome the policy was added to remove. The lock
  now records a stable machine identity (`/etc/machine-id` and its dbus fallback,
  the macOS platform UUID, or a declared `machineIdentity`) and the host name is
  no longer identity. The guarantee is unchanged: a live owner still refuses, and
  a genuinely different machine still refuses even when that pid is absent here.

- **`createHttpClient` no longer hides why a request failed, and `ApiError.cause`
  now reaches it.** An error raised by the transport — a refused connection, a
  DNS failure, an injected `ClientFetch` adapter's own rejection — arrived as
  `message: "API Error: UNKNOWN_ERROR"` with no `cause` at all, its real text
  filed under `details.message` alone. The bare-fetch client
  (`createClient(contract, { baseUrl })`) answered the same failure with the
  transport's own words and the original error as `cause`: one client, one
  failure, two stories — and the divergent one is the documented transport.

  The missing `cause` is the graver half. `docs/guide/client.md` builds a
  dispatch-safety rule on it — never replay an effect from `UNKNOWN_ERROR` alone,
  inspect the owned adapter's `cause`, retry only when it proves dispatch did not
  happen — and on this path `cause` was `undefined`, so that procedure could
  never reach its own conclusion. The guide was describing a client only the
  other path was.

  Both paths now pass the message and the cause alike, and `details.message` is
  unchanged, so nothing that already read it moves.
  `packages/core/tests/client-parity.test.ts` compares the two against each other
  rather than pinning either one's wording — a future divergence reddens even
  when the runtime rewords the text — and pins the adapter's own error object,
  not a copy of its text, as the `cause` the guide's decision reads a field off.

### Added

- **`readDiagnosticJournalLockDiagnosis`** reads why a `reclaim-stale`
  acquisition refused off the `EEXIST` it threw: `owner alive`, `another
  machine`, or `unattributable` — a lock this host cannot place, which is what a
  pre-identity lock under a different name now reports. The three used to be one
  silence, and a consumer that met the last one printed "another process is
  running against this state", a sentence it had no evidence for. The error keeps
  its shape; the diagnosis rides on it.

- **`DiagnosticJournalConfig.machineIdentity`** states this machine's identity
  where the platform offers none or the deployment knows better. It must be
  stable across restarts and distinct per machine — a value shared by two
  machines is the one mistake the guard exists to prevent.

### ⚠️ Breaking changes

**Who must act:** anyone calling `withOptions` from a call site that is not typed
— a `Record<string, …>` view of the client, a hand-written double, a dynamic
dispatch — where the wrong arity used to be dropped in silence and now throws;
and anyone matching the exact text of `ApiError.message`, which should have been
`err.code` all along. A typed `withOptions` call is unaffected, an error carrying
a real message is unchanged, and no export was removed or renamed.

- **`withOptions` now refuses an argument it would have to drop.** Its arity
  depends on the endpoint: `withOptions(options)` when the endpoint declares no
  input, `withOptions(args, options)` when it does. Passing the two-argument
  shape to a no-input endpoint used to succeed silently — the options were
  discarded, so the request went out **uncancelled**, the caller still received
  `REQUEST_ABORTED` (the cancellation wrapper reads the signal it was handed,
  whatever the transport did), and the server ran the operation to its own
  deadline. Every symptom points at the transport, which is where it was
  reported and where two sessions looked before the measurements cleared all
  five layers. TypeScript already refuses the wrong arity at a typed call site;
  the reports come from call sites that are not typed.

  `// before: api.ping.withOptions({}, { signal })  // options dropped, request uncancelled` →
  `// after: api.ping.withOptions({ signal })`

  The call now throws a `TypeError` naming the endpoint
  and the correct shape instead of dropping the extra argument. A call that was
  already the right shape is unaffected. The guard counts arguments and never
  reads them, so a method handed a foreign callback context still behaves as
  before.

- **An `ApiError` nothing explained now says so, instead of restating its code.**
  Where no message reached the error — an origin that answered a code and no
  text, a body outside the stitchkit envelope, a throw that was not an `Error` —
  the message was synthesized as `API Error: ${code}`. That reads like an
  explanation and is not one: a caller could not tell an origin that explained a
  failure from one that said nothing, because `message` was a plausible non-empty
  string either way. Reported by a consuming application that read a bare code as
  a refusal of permission. It compounds one hop out, which is why the fix is in
  the text and not in a field beside it: `implementRemote` copies `message` into
  the `AppError` it re-throws, so a synthesized line crossed to the *next*
  consumer as though the origin had written it. An empty string now counts as
  unsupplied for the same reason `??` alone did not: it explains nothing either.

  `// before: err.message === 'API Error: INVALID_INPUT'` →
  `// after: err.message === 'INVALID_INPUT (no message supplied)'  // better: match err.code`

  Match `err.code` instead — it is the contract, and it did not change. An error carrying a real
  message is untouched, which `packages/core/tests/client-parity.test.ts` pins as
  its own case: a fallback that fired unconditionally would satisfy every other
  assertion in that file while destroying every explanation an origin sent.

## [0.72.5] — 2026-09-01

### Fixed

- **Importing `stitchkit/cli` no longer truncates the process's stdout.** A CLI
  emitting more than 64 KiB of `--json` lost everything past 65 536 bytes when
  the reader was slow — silently, exit code 0, empty stderr — and the module only
  had to be in the process's graph; nothing had to call a command. The cause is
  not ours: `import process from 'node:process'` switches Bun's stdout to the
  Node-compatible stream, and the truncation follows. Measured on two lines with
  no framework code in them, against a control in the same run: 200 001 bytes
  without the import, 65 536 with it. The import bought nothing — the global
  `process` is the same object — so it is gone, and
  `packages/core/tests/cli-stdout-integrity.test.ts` pins it through the same
  shell pipeline the defect was found with. Reported by a consuming application
  whose `--json` transcript was being cut mid-document, where the transport
  looked guilty and the real culprit was an import in a neighbouring command.

- **The client guide now names what a misplaced per-call option costs.**
  `api.thing(args, { signal })` is ignored in silence — the plain callable takes
  contract arguments only — and the request then runs to completion while the
  caller believes it was cancelled. A consuming application spent an
  investigation on a transport that was working, and this repository's own
  attempt to make the wrong form throw was rejected by its own test: an endpoint
  callable must stay safe to hand to `react-query-kit`, and probing the second
  argument would execute a foreign object's getter. So the answer is a sentence
  in the guide rather than a runtime check, and `withOptions` remains the only
  door for options.

## [0.72.4] — 2026-09-01

### Fixed

- **A graceful shutdown no longer reports `forced` for work that already
  drained**, on any server that has ever upgraded a connection. Bun's `stop()`
  Promise never settles after an upgrade — the adapter knew that and guarded the
  branch it takes when nothing is pending, while awaiting `stop(false)`
  unguarded on the branch it takes when something is. So a finite response still
  in flight beside a WebSocket turned every clean shutdown into a deadline
  force: `outcome: 'forced'`, `reason: 'deadline'`, and counters that
  contradicted it — `pendingRequests` 0, `abortedRequests` 0, nothing forced.

  A shutdown that lies about being forced is worse than a slow one: an operator
  reading it goes looking for work that does not exist. The stop is now driven
  by the work draining rather than by a Promise that cannot settle, and it stays
  bounded — the orchestrator races this phase against the caller's grace
  deadline, so work that genuinely does not finish still ends as a truthful
  force.

  Reported by a consuming application with an exact reproduction and a negative
  control; both are now `packages/core/tests/shutdown-upgraded-connection.test.ts`.

## [0.72.3] — 2026-09-01

### Added

- **`createRealtimeCacheBridge`** — the cache bridge fed by a validated realtime
  contract instead of a raw socket. A realtime registry maps an event name to
  its *definition* (`{ args, ack }`), while the bridge's event map wants the
  *handler function* at that position; a validated socket satisfies the looser
  type structurally, so the combination the guide prescribes compiled and
  inferred every payload as `never` — and the error then landed on the
  consumer's own property access rather than on the seam. The mapping type
  already existed (`InferRealtimeEventMap`) and nothing performed it, which is
  why the fix needs no cast: the types meet once the mapping is done.

  A separate function rather than an overload, deliberately: an overload would
  be resolved structurally, and an existing caller passing its event map
  explicitly (`createCacheBridge<Events>(…)`) would bind to whichever signature
  came first and stop compiling.
  `// before: createCacheBridge({ socket: realtimeClient, … })` →
  `// after: createRealtimeCacheBridge({ socket: realtimeClient, … })`

  Reported by a consumer who built a live page strictly by the documented
  doctrine and could not compile it.

## [0.72.2] — 2026-09-01

### Changed

- **A `perKey` policy mixing the flat ceiling with a resolver is now a type
  error, not a construction error.** The two forms were already exclusive and a
  mixed shape was already refused — but only by the schema, when the admission
  was built, because an excess-property check against a union admits any
  property some member declares. Each branch now declares the other's members as
  `never`, so `tsc` refuses the mixed shape wherever it is written, including
  through an intermediate variable. Runtime behaviour is unchanged.

  The distance between those two is the point, and it was named by a consuming
  application upgrading across this release: their tests happened to construct
  an admission, so a mistake here would have surfaced in the suite. On a path
  exercised only in production, it would have surfaced there.

## [0.72.1] — 2026-09-01

### Changed

- **The upgrade guide now says what a dependency range does and does not do for
  you.** It was written as though every consumer used a caret, where the range
  itself is the gate that makes crossing a minor a deliberate act. A consumer on
  an **exact** pin has a different arrangement that is easy to mistake for a
  safer version of the same one: it opts out not of breaking changes but of
  every change, patches included, and nothing will ever raise the version or say
  that a gap has opened. The guide now names that case, and the two things it
  makes the consumer's job — checking the registry deliberately, and applying
  every intermediate minor's breaking section when the gap is finally closed.
  Reported by a consumer pinned exactly across two minors, reading the 0.72.0
  migration section this shipped beside.

## [0.72.0] — 2026-09-01

Four requests from a consuming application, all of the same shape: a primitive
that ships the non-blocking, single-valued or default half of a problem, leaving
the other half to be hand-written beside it — and the hand-written half is where
the interesting defects live.

### ⚠️ Breaking changes

**Who must act:** anyone who *reads* `BoundedAdmissionPolicy['perKey']` off the
declared type rather than only passing one, and anyone who constructs a
`CreditWindowSnapshot` or `DiagnosticJournalStatus` by hand — a test double, most
likely. Both are compiler-visible: passing an existing policy still typechecks
unchanged, and no export was removed or renamed.

- **`perKey` is a union of two shapes.** It is either the flat ceiling it always
  was, or `{ maxKeys, limits }` — never both. Passing the flat form is unchanged;
  reading it now needs narrowing.
  `// before: const ceiling = policy.perKey?.maxConcurrent` →
  `// after: const ceiling = policy.perKey && !('limits' in policy.perKey) ? policy.perKey.maxConcurrent : undefined`

- **`CreditWindowSnapshot` gained `waiting`, `DiagnosticJournalStatus` gained
  `lock`.** Both are returned by the framework, so reading code is unaffected;
  a hand-built object stops compiling until it carries the new field.
  `// before: { state: 'open', capacityBytes: 100, /* … */ }` →
  `// after: { state: 'open', capacityBytes: 100, /* … */ waiting: 0 }`

### Added

- **`createDiagnosticJournal` accepts `lock: 'refuse' | 'reclaim-stale'`
  (default `refuse`, unchanged).** A journal whose process was killed abruptly
  leaves its `.lock` behind, and until now recovery meant a human deleting a
  file — a daemon that will not restart without a person. `reclaim-stale`
  reclaims the lock only when the recorded owner is **provably gone**: the lock
  now carries its owner's process identity and host, and the check is liveness,
  never age. A slow writer and a dead one are indistinguishable by time, which
  is exactly the case the lock exists for, so no timeout-based reclaim is
  offered. PID reuse can only make a dead owner look alive, so the residual risk
  is a refusal, never a reclaim over a live writer. `getStatus().lock` reports
  the policy and whether this journal started by reclaiming.

- **`perKey` admission can resolve the ceiling from the key.** Where each key
  carries its own limit — a per-tenant quota, a per-plan rate, a per-operation
  budget read from configuration — `perKey: { maxKeys, limits: (key) => … }`
  replaces the `Map<key, BoundedAdmission>` an application had to hand-roll,
  and keeps the aggregate snapshot, the per-reason refusal counters, `maxKeys`
  eviction and `drain`/`force` across keys. The ceiling is resolved on a key's
  first admission and cached with its record; eviction drops both, which is also
  how a changed configuration is adopted.

- **`createCreditWindow().acquire` has a waiting form.**
  `acquire(bytes, { signal, timeoutMs })` returns a promise that resolves when
  the consumer replenishes, matching `BoundedAdmission.run`'s option names. Its
  refusals are `closed`, `larger-than-window`, `timed-out` and `aborted` —
  `insufficient-credit` is absent by construction, since waiting is what the
  caller asked for instead of that answer. Waiters are served in arrival order,
  `close()` resolves every pending waiter rather than parking it, and one wait
  is exactly one refusal in the snapshot however it ends. The new `waiting`
  counter makes a stalled consumer visible.

- **`resumableIterator` and `createBackoff`** on the browser-safe entrypoint.
  Re-opening a long-lived stream is what every consumer of one writes next, and
  backoff already existed in the package but only inside `createHttpClient`'s
  `retry` and the polling helper, neither reachable from an
  `AsyncIterableIterator`. The caller keeps every domain decision — `open`,
  `advance`, `isTerminal` — and the framework keeps the part that is the same
  everywhere: jittered delay within a real ceiling, resume from the last
  delivered cursor, reset on delivery, prompt abort, and an `onAttempt` observer
  because a silent reconnect loop is the shape this defect always takes. A
  source that ends without a terminal item is treated as a dropped connection,
  not as completion.

- **`stitchkit/primitives` declares reusable application facts without importing a domain.** It
  includes immutable lifecycle transitions and events, identity-derived owner scope, exhaustive
  permission matrices, exact money and quantities, timezone-aware deadline projections, explicit
  audit decisions, application-owned domain-event delivery and managed-file export results. The
  leaf is browser-safe; storage, transactions, transports, schedules and document generation stay
  with the application.

### Changed

- **Developed and tested against `zod@4.5.4`.** The peer range is unchanged
  (`^4.4.3` already allowed it), so nothing about installing Stitchkit changes —
  but two things about 4.5 are worth knowing before a consumer's own `install`
  picks it up. `z.iso.datetime()` now requires seconds, so an endpoint that
  accepted `2026-08-08T00:15Z` refuses it; and `z.toJSONSchema` writes a
  nullable as `type: ["string","null"]` where 4.4 wrote `anyOf`, which moves
  any fingerprint taken over that document. Neither is Stitchkit's change, and
  both arrive through a range Stitchkit declares — so they are recorded here
  rather than left to be discovered.

## [0.71.0] — 2026-09-01

Five defects in the Agent coding tools, all found by watching nine models of
different classes work one task. The theme is the same in every one: the tools
were correct and the model could not tell.

### ⚠️ Breaking changes

**Who must act:** anyone implementing `AgentCodingToolConfig.authorize`, and the
worst case is the one the compiler does not catch. An exhaustive matcher fails to
compile and is easy; a matcher with a default branch does not — with default-allow
it silently authorizes `edit`, `list` and `glob`, which the host never approved,
and with default-deny it silently kills `edit_file`. Handle the three new
operations explicitly; the `patch` branch is dead. Anyone calling `apply_patch`
renames it and may delete the two-call protocol around it. Anyone keying policy
on the string `apply_patch` — an approval list, a UI label — updates the key.
Everyone else re-reads two values: `write_file` now returns `createdDirectories`,
and refusals now carry codes other than `INTERNAL_SERVER_ERROR`.

- **`apply_patch` is now `edit_file`, and one call.** `baseSha256` was mandatory
  and `dryRun` defaulted to `true`, so an edit was two calls carrying a 64-hex
  digest between them — a protocol the schema never showed, and half of the
  observed models never completed one. The digest is now the optional
  `expectedSha256` (`oldText` is itself a freshness guard for the region being
  changed), `dryRun` defaults to `false`, and the result returns the new
  `sha256` so the next edit chains without re-reading.
  `// before: apply_patch({ path, baseSha256, oldText, newText, dryRun: false })` →
  `// after: edit_file({ path, oldText, newText })`

- **`AgentCodingToolAuthorization` gains `edit`, `list` and `glob`, and loses
  `patch`.** The `edit` payload is the old `patch` payload unchanged, so a host
  keeps every lever it had. `write` gains `createsDirectories`, naming what the
  call would create before it creates anything.
  `// before: if (request.operation === 'patch') …` →
  `// after: if (request.operation === 'edit') …  // plus 'list' and 'glob'`

### Added

- **`list_directory` and `glob`.** The two questions a model asks every turn and
  could only answer through a shell, where one existed. Listings mark excluded
  directories rather than hiding them — hiding is a lie about the disk — and
  `glob` reports `skippedDirectories` beside its results, because an empty list
  from a tree whose files all live under `dist/` is not "no files". Both bound
  their output and say when they cut it; `glob` distinguishes a result that was
  truncated from a tree that was not fully walked. → ADR 0139

- **`search_files` takes `regex`, `context` and `include`.** Context lines end
  the read-after-every-match round trip. Regex is bounded by refusing
  backreferences and lookaround and capping line length, not by a timeout: a
  JavaScript `RegExp` cannot be interrupted, and catastrophic backtracking on one
  line hangs the thread no matter what clock watches it.

- **A step can see how full the context is.** `AgentRuntimeRunContext.contextUsage`
  carries the **last completed step's** prompt size with its provenance beside the
  model's window. Not the cumulative total, which counts every step's prompt
  again and reads as overflow while the model has room; and `unavailable` before
  the first step lands, which is a different fact from zero. In the observed run
  a model went to a hard overflow without changing behaviour once — it had no way
  to know. No fraction is exposed: dividing is one line where it is rendered.
  → ADR 0140

- **A provider refusal has a name, and says what the name rests on.**
  `classifyProviderFailure` returns the reason — `insufficient-credits`,
  `rate-limited`, `model-unavailable`, `context-overflow`, `timeout`,
  `cancelled`, `unknown` — with the provider's status when it gave one, whether
  the same request is retryable unchanged, and the evidence: a status is the
  provider stating its own answer, a message match is us reading its prose, and
  `none` refuses to guess. The core does not phrase: the sentence a user reads is
  the application's, and an unrecognised failure is never retryable, because a
  retry loop built on a guess is how one broken request becomes a bill.
  `isToolResultFailure` recognises a failure carried inside a *successful* tool
  result. Both are plain functions and need no runtime. → ADR 0141

- **`normalizeOpenRouterUsage` is exported.** It always ran inside
  `openRouterProvider`, which meant it was reachable only by adopting the whole
  runtime — durable store and execution protocol included. An application that
  calls the SDK directly and wants an honest number for its own ledger now uses
  the same implementation instead of deriving the provenance rules again.

- **`selectCompactableHistory`, and a rule for what else leaves the runtime.**
  Compaction shipped months ago as `structuredCompaction`, which takes a store
  and writes back under a version check — so an application driving the model
  itself could not reach it, and wrote its own. The *selection* inside it needs
  neither: given a message list it returns the oldest whole complete turns that
  may be summarised away, the summary already at the head, and everything the
  model must still hear. A turn holding a tool call whose result never arrived
  is never eligible — half a turn is a call with no result, which most providers
  refuse. `structuredCompaction` now calls it rather than repeating it, so the
  two cannot drift. The rule deciding this and the two primitives it **refuses**
  to publish are in → ADR 0142.

- **`stitchkit/telegram` — Mini App verification and Bot API failure
  classification, peer-free.** `verifyTelegramInitData` checks the signature in
  constant time and *before* reading anything out of the string, including its
  expiry: a timestamp inside an unverified payload is a number the sender chose.
  It refuses with a reason — `missing-hash`, `signature-mismatch`, `malformed`,
  `expired` — because an application answers a stale string differently from a
  forged one. `classifyTelegramSendFailure` answers two questions that a list of
  substrings cannot answer at once: whether to retry *this send*
  (`retryable`) and whether to stop addressing *this recipient*
  (`recipientUnreachable`). A message Telegram could not parse is our payload's
  fault and implicates nobody; an unrecognised refusal never marks a recipient
  unreachable, because dropping a working subscriber forever costs more than one
  wasted send. Importing it resolves no bot library — `stitchkit/application/grammy`
  stays the lifecycle adapter. → ADR 0143

- **`isPublicIp` beside `extractIp`.** Whether an address belongs to the public
  internet, over the full IANA special-purpose set rather than the three blocks
  everyone remembers — carrier-grade NAT (`100.64/10`) is a real client address
  nothing routes back to, and `169.254/16` is what a host answers with when DHCP
  failed. IPv6 is judged by the one rule that cannot age: global unicast is
  `2000::/3` and everything else is outside it. Anything unparseable is **not**
  public, so a malformed header is refused rather than trusted by accident.

### Fixed

- **`write_file` creates missing parent directories.** Writing
  `packages/shared/src/schemas/currency.ts` into a fresh project failed, and the
  model could not see why; after two such answers it concluded writing was
  unavailable, wrote everything into the root, then stopped writing code. The
  walk that finds the missing directories runs **before** authorization and
  reports them to the host, so no mutation precedes approval, and
  `createdDirectories` names what appeared — auto-creation turns a typo from an
  error into a successful write into a tree nobody meant, and that is the only
  signal by which a model catches its own.

- **An ordinary coding-tool outcome no longer looks like a server fault.** A
  missing file, an ambiguous snippet, an existing file, a path outside the root,
  a symlink, a directory where a file was asked for: each now carries a typed
  code and an instructive hint the model can act on. Host-level causes — a root
  that vanished, a broken native backend, an artifact store breaking its
  contract — are still scrubbed to `INTERNAL_SERVER_ERROR` and still name
  nothing outside the workspace. `packages/core/tests/coding-tool-refusals.test.ts`
  enumerates the tools mechanically and asserts the serialized envelope, because
  a gate checking only the code passes on a refusal whose sentence was displaced
  by its own structured details. → ADR 0139

- **A concurrent `edit_file` cannot erase another's work.** The read, the
  occurrence count and the construction of the new content happen inside one
  lock, so two edits of different snippets in one file no longer both build a
  file from the same base. The lock is process-local: nine agents in one process
  are covered, two processes over one workspace are not.

## [0.70.6] — 2026-08-31

### Added

- **Atomic conversation purge** through `purgeAgentConversation` and optional
  `AgentRuntimeStore.purgeConversation`, with input/result schemas, types and
  `AgentConversationPurgedError`. Memory and Bun/Node SQLite stores refuse active/queued runs,
  support expected-version checks, remove all runtime-owned payloads and reserve purged IDs against
  stale admissions, checkpoints and recovery. SQLite initialization adds transactional tombstones
  and guards for older writers without changing application tables. Custom stores remain valid
  and explicitly return `unsupported` through the helper; normalized drivers can opt in via
  `AgentConversationPurgeDriver`. External files, metadata and secure backup erasure remain host-owned.

### Fixed

- Runtime admission refusal can be observed through either admission or result without leaving
  the accepted ticket projection as an unhandled rejection in a controller host.

## [0.70.5] — 2026-08-31

### Fixed

- **Managed shutdown cancels and drains owned HTTP stream sources.** Contract NDJSON/SSE and
  `streamingRoute` sources receive their existing cancellation signal when admission closes;
  source iteration and `finally` cleanup settle before the runtime and dependent resources close.
  Finite HTTP work retains its grace budget. Uncooperative sources remain visibly pending and
  bounded force rejects instead of claiming clean cleanup; cleanup errors are retained.
  Bun TCP/Unix and Node share the same Fetch-clean ownership boundary, without consumer wiring.

## [0.70.4] — 2026-08-31

### Fixed

- **Bun Socket.IO enforces the configured transport allowlist.** Its Engine.IO request-policy
  boundary refuses disallowed polling and WebSocket handshakes/upgrades before consumer
  authorization. Allowed transports, acknowledgements, CORS, shutdown admission and the existing
  runtime defaults remain intact; Node retains its native transport enforcement.
- **Realtime request observation works on non-localhost HTTP browser origins.** Opaque local
  request IDs share the browser-compatible random-byte generator used by trace context, without
  requiring `crypto.randomUUID`. Client-wide and per-request hooks retain independent identities,
  terminal cleanup and unchanged success/timeout/disconnect semantics; unobserved calls allocate
  no diagnostic identity. No credential or public payload changes.

## [0.70.3] — 2026-08-31

### Fixed

- **Matched route groups now dispatch their declared `onError` hook.** Group policy runs before
  global policy and the standard envelope, retaining the original error, context and endpoint on
  fallback. The first response wins; absent, declining or failed hooks continue to the next level.
  Hook failures reach the internal diagnostic sink without replacing the client error. Authorization,
  validation, lifecycle and handler errors share the same path; CORS, request tracing, cancellation
  and single-completion observability retain their semantics. Packed Bun and Node HTTP consumers
  verify custom group responses (including `Cache-Control: no-store`) and failure fallback.

## [0.70.2] — 2026-08-30

### Added

- **Browser-safe live state can install one snapshot and its continuous following events without
  an attach race.** `createLiveStateController` accepts a host-owned typed source and reducer,
  finitely buffers events emitted while the snapshot opens, rejects gaps and overflow, fences late
  generations and exposes headless `getSnapshot` / `subscribe` / explicit `resync`. Socket.IO
  reconnect, HTTP framing, opaque cursor policy, replay, storage and rendering remain outside the
  controller. Real source and packed-consumer fixtures cover Socket.IO and single-generation
  NDJSON boundaries, ordered records, replaceable progress, gap/resync, scope isolation, managed
  shutdown and React Query projection; the unsafe separate snapshot-then-subscribe shape is
  retained as a negative proof. Pending source open/close work is bounded and exposes
  `controller-capacity` without adding a retry loop. → ADR 0137.

### Fixed

- **Multipart uploads preserve Unicode filenames in both buffered and streaming delivery.**
  Bounded MIME metadata no longer passes through ByteString-only HTTP `Headers`. UTF-8 extended
  filenames take precedence, while malformed/duplicate headers, invalid encoding, control-character
  injection and ambiguous declared sizes fail with a typed bad request before receivers run.
- **Declaration identity is explicitly repository/artifact-local.** Product membership is an external,
  explicit many-to-many relation, not implied by dependencies, checkouts or harness workspaces.
  The optional schema and its exports are unchanged and require no private companion metadata.
- **Sequential Agent approvals retain their exact history across runs and SQLite reopen.**
  Automatic approval is a suspension/decision, not a completed tool result. Projection and
  complete-turn selection share call/request/response/result validation across canonical records,
  preserving the next signed request after a previous result. Unknown or duplicate responses,
  mismatched results and invalid active continuations fail closed; SDK signing and tool fencing
  remain intact. Packed Bun and Node fixtures exercise real coding effects without replay.
- **Realtime conformance can normalize a refusal sent by the actual peer.** The observation schema
  now accepts canonical `rejected-by-peer` events and the explicit `peer_rejection` scenario runs
  through the existing driver without weakening local invalid-argument or acknowledgement cases.
- **Agent control attachment no longer leaves a snapshot-before-listener gap.** The server installs
  observer/controller attachment before awaiting its authoritative snapshot and rolls that state
  back if snapshot acquisition fails, so a host can buffer concurrent deliveries behind the same
  live-state boundary instead of silently missing them. Concurrent attachment snapshots are
  bounded across the control server by `maxPendingAttachments`.

## [0.70.1] — 2026-08-30

### Fixed

- **Contained Agent file, search and harness-resource operations work safely on macOS.** The package
  now carries arm64 and x64 Node-API leaves for descriptor-relative `openat` traversal and atomic
  replacement, used by both Bun and Node behind the existing collector. Parent/file identity stays
  pinned through asynchronous authorization; no mutable absolute-path fallback returns. Real macOS
  packed-consumer jobs exercise root/nested read, create/overwrite, guarded patch, search, lazy and
  eager resources plus parent-swap races on both runtimes. Linux retains `/proc/self/fd`; FreeBSD
  was incorrectly inferred from its `/dev/fd` spelling in 0.70.0 and is explicitly unsupported
  until separately qualified. → ADR 0135.
- **A non-cooperative WebSocket can no longer consume the whole application grace period.**
  `ShutdownOptions.realtimeCloseTimeoutMs` (default `1_000`) bounds the close handshake. Bun and
  Node terminate only upgraded sockets still open at that boundary, then continue graceful runtime
  shutdown. `forcedWebSockets` reports those bounded terminations even when the overall outcome is
  clean; `pendingWebSocketsAtForce` remains reserved for the outer deadline/signal snapshot. HTTP
  work still owns the full `gracePeriodMs`, while external abort and `forceTimeoutMs` remain
  authoritative. `managedServerResource({ realtimeCloseTimeoutMs })` exposes the same policy inside
  `createApplication`.

## [0.70.0] — 2026-08-30

### ⚠️ Breaking changes

**Who must act:** consumers invoking Agent coding file/search tools or harness file-resource
discovery on Windows or another host without `/proc/self/fd` or `/dev/fd` descriptor paths.

- **Contained Agent filesystem operations now require descriptor-relative path resolution.** This
  binds every opened ancestor through authorization and the actual read/write/patch/search or
  resource-discovery effect; a host that cannot expose an opened directory as a path fails closed
  instead of making a path-spelling-only containment claim. Move those filesystem operations to a
  supported Linux, macOS or FreeBSD runtime, or supply application-owned tools with an equivalent
  native handle boundary: `// before: createAgentCodingTools({ root, authorize }) // file tools ran on Windows` →
  `// after: run built-in file tools on Linux/macOS/FreeBSD; run_command remains host-authorized separately`.

### Fixed

- **Mounted Agent tool failures remain failures across the whole durable loop.** `mountAgent`
  now rejects failed executions through the AI SDK error channel instead of returning a
  successful-looking `{ error }` value. AgentRuntime records and publishes the same safe typed
  envelope, replays it as an error result and still treats legitimate successful output that has
  an `error` field as success. Expected coding authorization and stale-patch refusals now retain
  `FORBIDDEN` and `CONFLICT`; unknown causes remain generic and private.
- **Coding file containment survives mutable ancestor directories.** Reads pin the target file;
  writes and patches pin their parent directory; search and harness resource traversal open each
  directory before descending. After asynchronous authorization, changed file/parent identity is
  refused, and same-directory temporary replacement stays attached to the authorized directory
  even if its visible path is renamed or replaced by an outside symlink.
- **Finite coding commands own and bound descendant cleanup.** On POSIX, `run_command` starts one
  process group and kills that group on timeout, caller cancellation, output overflow or normal
  parent exit, so a descendant cannot retain stdout/stderr and keep the tool open. The explicit
  `shellTerminationGraceMs` ceiling bounds stream settlement after termination; a pre-aborted call
  never spawns. Windows cannot provide the same process-group guarantee through Node's portable
  child-process API, but still destroys retained pipes and settles after the configured grace.

## [0.69.0] — 2026-08-30

### ⚠️ Breaking changes

**Who must act:** consumers that exhaustively switch over `AgentMessage.role` or
`AgentMessagePart.type` from an Agent-runtime entrypoint, and consumers of the evolving
`createAgentCodingTools` names.

- **Durable approvals add the `tool` role and `tool-approval-request` /
  `tool-approval-response` parts.** These records preserve the provider's signed approval
  continuation without flattening it into text. Extend exhaustive branches for the new variants:
  `// before: type Role = 'user' | 'assistant' | 'system' | 'summary'` →
  `// after: type Role = AgentMessage['role'] // includes 'tool'`; likewise, handle or deliberately
  ignore both `tool-approval-*` part types in exhaustive renderers. Existing stored records remain
  valid; this changes only the public union a compiler asks consumers to cover.
- **Direct coding tools now use operation names and the unguarded edit tool is removed.** This
  avoids leaking one example profile into durable tool identity and leaves one guarded mutation
  path: `// before: coding_read_file / coding_search / coding_patch_file / coding_shell` →
  `// after: read_file / search_files / apply_patch / run_command`. Replace `coding_edit_file`
  with `apply_patch` using the SHA-256 returned by `read_file`; artifact and resource readers are
  now `read_output` and `read_resource`.

### Added

- **Acknowledged realtime phases can be correlated at the invoking call site.**
  `RealtimeRequestOptions.onPhase` observes only that invocation, so callers keep their own local
  operation identity in a closure while Stitchkit retains its opaque native-ACK identity. The
  client-wide hook still observes all requests; identical hooks are deduplicated. No caller key,
  payload, acknowledgement or transport metadata is retained or added to the wire.
- **The official Agent TUI starts fresh and makes durable resume explicit.** Normal launches and
  `/clear` create new conversation identities; `/resume` and `/sessions` select retained history.
  A bounded per-session diagnostic journal records only lifecycle, conversation and run metadata,
  discarding prompt/reasoning text, tool inputs, provider causes and credentials before disk.
- **The Agent TUI command palette and status line are host-composable.** Enter executes the
  highlighted exact slash command instead of admitting partial command text as a model run;
  Up/Down, Tab and Escape share that selection state. The terminal-native default shell removes
  raw identifiers and permanent key hints from the main frame, while typed status rows expose
  model context capacity and only usage present in the durable snapshot. Hosts may replace or
  disable those rows without replacing the runtime controller.

### Fixed

- **Clean workspace installs prepare every package used by root gates.** Root `prepare` now builds
  core and TUI public exports in dependency order, then installs both independently locked starter
  trees. TUI and Agent-starter checks can no longer depend on ignored `dist` or nested
  `node_modules` output from an earlier local build.
- **Core publication verification selects only the core archive.** The release artifact check uses
  a version-leading filename pattern, so the new `stitchkit-tui-*.tgz` package cannot be expanded
  as a second argument to the core `tar` command.

- **A bounded ordered diagnostic journal captures finite local metadata evidence.**
  `createDiagnosticJournal` validates an owner-supplied Zod schema synchronously, admits complete
  JSONL frames within item/byte limits, preserves one process epoch and contiguous accepted
  sequence, and serializes append/rotation through one exclusive local writer. Explicit status and
  refusals distinguish accepted memory from completed writes, terminal failures and caller
  timeout/cancellation; finite mode-`0600` generations and partial-tail rotation bound local files.
  It deliberately promises no `fsync`, durable delivery, replay, remote receipt or exactly-once
  execution. Packed Bun and Node consumers execute the public entrypoint. → ADR 0134.

- **A published headless Agent harness composes the durable runtime for externally supervised
  sessions.** `createHeadlessAgentHarness` accepts caller-owned model adapters, bounded
  instruction/skill/resource inputs, direct tools and prompt policy while retaining the canonical
  queue, interruption, recovery, SQLite store and terminal semantics. Applied profiles report the
  actual model, resource provenance and direct tool names. The isolated
  `stitchkit/agent-runtime/coding-tools` leaf adds host-authorized bounded file and shell tools;
  workspace isolation, executable policy, credentials, process placement and restart remain host
  responsibilities. Packed Bun and Node consumers execute the public surface. → ADR 0130.
- **Composable harness leaves add lazy skills, signed durable approvals, reconnectable control and
  referenced coding output without a second loop.** Explicit filesystem roots produce
  `rootId:relative/path` provenance; skill bodies remain behind the direct
  `read_resource` tool. Approval requests/responses survive SQLite reopen and execute the
  original direct tool only through the canonical fence. Browser-safe multi-session cursors and a
  pure view reducer resync on gaps, while controller leases detach without shutting down the
  harness. Coding tools add bounded search, SHA-256-guarded single-file patch and optional opaque
  artifacts for output larger than its inline preview. Failed-run evidence is an explicit shared
  projection/budget/compaction policy and remains omitted by default. → ADR 0131.
- **Provider-neutral model catalogs and durable selections support real terminal hosts.** Catalog
  entries retain descriptor, price, popularity and benchmark observations with independent source
  and timestamp. The OpenRouter adapter loads the complete tool-capable text catalog, weekly usage
  rank and available benchmark feeds without treating rank as quality. Model resolution receives
  the durable run and snapshot so a host can reconstruct the model pinned to the input.
- **SQLite exposes optional bounded conversation discovery without widening the store contract.**
  `conversations.list()` and `conversations.messages()` page summaries and history for terminal or
  administrative views; custom stores remain valid without implementing the reader.
- **Coding search tolerates normal dependency trees.** Symlinks and declared dependency/build
  directories are skipped with bounded counters, while direct reads and writes still fail closed
  on symlink targets. `run_command` is omitted when the host declares no executable aliases, and
  otherwise its schema enumerates only those aliases. → ADR 0133.

Harness leaves remain opt-in and evolving. Consumers that do not exhaustively inspect canonical
Agent messages need no call-site change; exhaustive message readers follow the migration above.

## [0.68.11] — 2026-08-29

### Added

- **Acknowledged realtime requests expose their local transport and settlement phases.** Opt in
  with `createRealtimeClient({ onRequestPhase })` to receive a Kit-owned opaque identity, event
  name and monotonic elapsed time for Engine.IO handoff, Engine.IO acknowledgement receipt,
  validated Promise settlement, timeout or disconnect. Records are metadata-only, concurrent
  native acknowledgements stay directly correlated through reordering, and observer failures are
  isolated from request truth.

No call-site migration is required. The hook is absent by default; the request API, error classes,
timeouts and low-level or non-owning transport composition remain unchanged.

## [0.68.10] — 2026-08-29

### Added

- **Large Agent catalogs can be searched before their real tools enter provider context.**
  `createDeferredAgentToolSurface` composes the canonical mixed surface, bounded search, finite
  identity-specific registries, dynamic pins and schema/tool ceilings. Versioned search receipts
  reconstruct the latest same-run selection from durable history after recovery; queued successors
  and other surfaces inherit nothing. Selected calls remain direct `mountAgent` tools with their
  original lifecycle, fencing, observability, errors and multimodal presenters. Known inactive
  calls return through a recoverable `SEARCH_REQUIRED` search round; unknown names remain failures.
  → ADR 0129.

No call-site migration is required. Raw `mountAgent`, MCP mounts and application-owned
`activeTools` loops are unchanged; deferred search is an opt-in evolving Agent-runtime primitive.

## [0.68.9] — 2026-08-29

### Added

- **Executable recipes prove crash-safe durable operations and external agent channels without
  framework-owned infrastructure.** The operation harness composes canonical async-operation,
  application admission/shutdown and agent fencing around injected CAS storage and provider
  reconciliation. The channel harness composes restart-safe ingress deduplication, stable runtime
  event identities and an application-owned ordered outbox whose terminal and delivery receipts
  remain distinct. Generic adapters are primary; grammY stays an isolated optional composition.
  Packed consumer checks execute the shared public primitives on Bun and Node.

No call-site migration is required. Durable queues, provider retry policy, channel databases,
identity mapping and domain state remain application-owned.

## [0.68.8] — 2026-08-28

### Added

- **The public agent runtime has durable built-in SQLite adapters for Bun and Node.** Import
  `createBunSqliteAgentRuntimeStore` from `stitchkit/agent-runtime/sqlite/bun` or
  `createNodeSqliteAgentRuntimeStore` from `stitchkit/agent-runtime/sqlite/node`. Both use one
  namespaced schema and the existing normalized reducer/conformance contract, survive reopen,
  retain terminal and compaction evidence, roll back atomically and drain accepted work on close.
  Same-thread competing writers fail immediately instead of blocking on a busy timeout. → ADR 0128.
- **A tested headless harness recipe composes the existing runtime without a second loop.** The
  executable example injects typed resources with provenance and diagnostics, model/tool/store
  ports and prompt budgets while preserving the runtime's durable queue, interruption, recovery,
  fencing, event and terminal semantics.

No call-site migration is required. SQLite is opt-in; Bun uses `bun:sqlite`, while the Node leaf
requires Node 22.5 or newer for `node:sqlite`. Existing application-owned drivers remain unchanged.

## [0.68.7] — 2026-08-28

### Fixed

- **Terminal agent usage retains model calls made by history compaction.** The AI SDK's final
  token total now reconciles only the model steps it covers, then joins compaction and recovered-
  attempt spend. Successful, interrupted and failed runs therefore agree across terminal metrics,
  observability and durable memory/PostgreSQL records, including reasoning and cache token fields.

No call-site migration is required. `AgentCompactionResult.usage` keeps its existing contract: it
is the cumulative usage of the compaction operation, including paid compare-and-swap retries.

## [0.68.6] — 2026-08-28

### Added

- **Urgent interrupt input can run before ordinary pending work without deleting it.** Choose
  `runs.inputPolicy: 'interrupt-next'` (or return it from the policy callback) for the explicit
  `A → urgent C → pending B` behavior. The coordinator waits for A's real settlement; C retains its
  own durable admission and runs next; B keeps its identity, idempotency and eventual execution.
  FIFO remains intact inside urgent and ordinary classes.
- **Effective execution order survives restart.** Optional `AgentRun.queuePriority` records pending
  urgency and framework-assigned `AgentRun.executionSequence` records first acquisition. Canonical
  snapshots, prompts, active-run reads and paged recovery therefore agree across equal timestamps.
  The public store conformance kit proves this order for memory, PostgreSQL and packed consumers.
  → ADR 0127.

No call-site migration is required. Existing `queue`, `inject`, `interrupt` and `supersede`
semantics are unchanged; priority is opt-in and remains product policy rather than inferred data.

## [0.68.5] — 2026-08-28

### Added

- **Agent records and delivery cursors have a browser-safe entrypoint.** Import canonical message,
  run, usage and terminal schemas plus agent event schemas and cursor helpers from
  `stitchkit/agent-runtime/browser`. It shares the runtime's source schemas but contains no model,
  execution, sink or Node context graph, and is proven in a packed Next 16.3.0 Webpack client build.

### Fixed

- **Recovery schedules queued runs by durable causal order, not identifier order.** A bounded
  scan is reordered with the store's canonical active-run order before acquisition, including
  equal timestamps and page boundaries. `recover()` now waits for each reported handoff to reach
  durable acquisition and exposes its terminal `result`, so an acquisition conflict is a `failed`
  outcome instead of a swallowed rejection beside a stranded queued run. The reusable store
  conformance kit requires history-based active ordering from memory and PostgreSQL adapters.
- **Configured HTTP clients keep caller cancellation after response headers.** Header deadlines
  remain bounded and are cleared when headers arrive, while contract streams and raw response
  bodies retain their caller signal through body completion or cancellation. Quiet pending reads,
  iterator return, post-header errors and normal completion release server work and reusable Unix
  connection capacity on both configured-adapter and Fetch-config clients.

No call-site migration is required. Existing `AbortSignal` and owned contract-stream cancellation
now reach the transport for the complete response-body lifetime. Recovery callers may await the
optional `outcome.result` when they need terminal completion or failure; `resumed` / `requeued`
still mean that the run was acquired and handed to the local coordinator, not that it completed.

## [0.68.4] — 2026-08-28

### Added

- **Contract streams can preserve a schema-owned NDJSON wire.**
  `framing: 'item'` with `completion: 'terminal'` writes and reads validated items without the
  Stitchkit data/error/end envelope. A matching terminal stops producer and reader work, releases
  the owned request before the terminal item is yielded, and makes early EOF an explicit
  `STREAM_TERMINAL_MISSING`. Existing envelope framing remains the default. → ADR 0126.
- **NDJSON can require its final newline.** `finalLine: 'require-newline'` is available on contract
  streams and `parseNDJSON`; the default remains permissive for existing callers.
- **Per-step context budgeting can refuse a provider call without blaming it.** Throw
  `AgentContextOverflowError` from `loop.prepareStep` before any step whose assembled context is
  known to exceed the selected model budget. The durable run, delivery event and observability
  terminal all report `context_overflow`; unrelated callback and provider errors remain
  `provider_failure` with their internal diagnostics.

No call-site migration is required. Choose item framing only for a protocol whose terminal item
already proves successful completion. Use the typed context refusal only for a deliberate budget
decision — never to classify an arbitrary error by its message.

## [0.68.3] — 2026-08-28

### Fixed

- **Queued successor inputs stay out of predecessor prompts.** Durable admission may finish
  while an earlier run is still acquiring ownership. The executor now projects only the inputs
  assigned through its own causal run boundary, and framework-owned snapshots order run records
  as input(s) → assistant before the queued successor. Custom prompt construction, default or
  custom history projection and structured compaction therefore observe the same turn order.
  The reusable store conformance kit now requires this ordering from memory and durable drivers.

No call-site migration is required. A consumer blocked on `runs.inputPolicy: 'queue'` can remove
its hold after upgrading; no consumer-side prompt filter or replacement queue is needed.

## [0.68.2] — 2026-08-28

### Added

- **Unix subscriptions can stream beyond the unary response total.**
  `createUnixClientTransport({ responseBodyMode: 'streaming' })` removes the
  cumulative lifetime response cap while preserving pull-driven socket
  backpressure, finite headers/requests/connections, strict framing and
  cancellation. The default remains a 16 MiB bounded unary response, and the
  streaming mode cannot be combined with `maxResponseBytes`. → ADR 0125.

No call-site migration is required. Use a dedicated streaming transport for a
long-lived NDJSON/SSE client; finite clients retain the existing defaults.

## [0.68.1] — 2026-08-28

### Added

- **Managed server factories receive their resource context.** A sync or async
  `managedServerResource({ server })` factory can read typed declared dependency
  values with `context.use(resource)` and receives the startup signal. Existing
  zero-argument factories and already-created handles remain valid. → ADR 0121.
- **Peer-free in-process tool dispatch has a dedicated entrypoint.** Import
  `createToolInvoker` from `stitchkit/tools/invoker` when no MCP or AI adapter is
  mounted. It remains the canonical validation/lifecycle/output runner and is
  proven from a packed minimal install on Bun and Node. → ADR 0122.
- **Agent protocols can require a real terminal output before commit.**
  `terminalAcceptance: 'require-output'` accepts non-blank text, generated
  files, structured provider parts and explicit tool-only policy stops; a
  callback can define a product-specific rule. Rejection happens before the
  terminal CAS and cannot rewrite a committed result. → ADR 0123.
- **Entity cache handlers can maintain filtered cursor lists declaratively.**
  An optional per-query membership policy includes, excludes or invalidates on
  unknown evidence; an optional paginated total policy applies proven integer
  deltas or invalidates when unseen IDs make the delta unknowable. Existing
  envelope-preserving behavior remains the default. → ADR 0124.

### Fixed

- **Published ESM declarations resolve under NodeNext.** Relative declaration
  imports now name explicit `.js` or `/index.js` targets, and the packed gate
  compiles an HTTP-only NodeNext consumer with `skipLibCheck: false`. → ADR 0120.
- **The root HTTP client no longer requires Socket.IO declarations.** Stitchkit
  owns the generic event-map constraint used by its root surface, so a consumer
  installing only `stitchkit` and `zod` does not need
  `@socket.io/component-emitter` to typecheck.
- **Injected transport failures keep their concrete cause.** Bare-fetch
  `createClient` still reports `ApiError('UNKNOWN_ERROR', 0)` for an unknown
  delivery failure, while `error.cause` preserves a transport's dispatch
  certainty and stable error type. Received domain failures remain ordinary
  response `ApiError`s without a transport cause.
- **Bun Unix response framing survives backpressure resume.** Parser state is
  committed before a stream enqueue can re-enter `pull`, preserving the exact
  chunked body while malformed delimiters still fail closed.
- **Node enforces `maxHeaderBytes`.** The configured ceiling reaches Node's HTTP
  parser and refuses with `UNIX_HEADERS_TOO_LARGE` and
  `delivery: 'response-received'`, matching Bun.
- **Webpack accepts the supported Socket.IO loader without a critical dynamic-
  dependency warning.** The published root preserves the bundler directive on
  its runtime-selected fallback while literal `peers.client` loading remains
  lazy and bundleable. → ADR 0122.
- **Prompt reservations cannot fit by clamping a deficit to zero.**
  `composeAgentPrompt` retains a negative `availableHistoryTokens` deficit and
  reports irreducible instruction/output/tool/attachment/provider reservation
  overflow as `oversized`, even with empty history and `compact` policy.
- **Projected agent history preserves causal tool rounds.** Sequential
  `call → result → dependent call → result → final` records now remain separate
  assistant/tool rounds, while genuinely parallel calls and results stay
  grouped. A later run therefore receives the same order the earlier run
  actually executed. → ADR 0123.

No call-site migration is required. A project with a mutable dependency handoff
inside a managed server factory may delete it and read the declared resource from
the new context argument.

## [0.68.0] — 2026-08-28

Four bounded process-local primitives: a portable fail-closed Unix client,
schema-derived contract streams, operation admission leases and explicit
ordered/latest delivery channels.

### ⚠️ Breaking changes

**Who must act:** a caller using the legacy `createHttpClient({ unix })` outside
Bun must move to the explicit adapter; a caller relying on `parseNDJSON` or
`parseSSE` to silently skip malformed input must supply `onParseError`; and a
caller matching exhaustively on `StitchErrorCode` adds the four stream codes.
Migration steps: [`docs/guide/upgrading.md`](docs/guide/upgrading.md).

- **A selected legacy Unix socket no longer becomes TCP on a non-Bun runtime.**
  The runtime-specific option used to be passed through to whichever `fetch`
  existed, so an unsupported runtime could ignore it and dial `baseUrl`. It now
  refuses before dispatch. The portable path is an explicit owned transport,
  and `unix` is mutually exclusive with `fetch`.
  `// before: createHttpClient({ baseUrl, unix: '/run/service.sock' })` →
  `// after:  const transport = createUnixClientTransport({ socketPath: '/run/service.sock' }); createHttpClient({ baseUrl, fetch: transport.fetch })`

- **The low-level NDJSON/SSE parsers fail closed by default.** Malformed JSON or
  invalid UTF-8 used to disappear when no parse callback was installed, leaving
  the consumer with a plausible partial stream. Lines are now bounded to 1 MiB
  by default and malformed input throws. A deliberately lossy feed opts back
  into skip-and-report explicitly.
  `// before: parseNDJSON(response) // malformed records silently skipped` →
  `// after:  parseNDJSON(response, { onParseError: report }) // explicit tolerant policy`

- **`StitchErrorCode` gains four contract-stream failures:**
  `STREAM_ITEM_INVALID`, `STREAM_FRAME_TOO_LARGE`,
  `STREAM_TERMINAL_MISSING` and `STREAM_LIFETIME_EXCEEDED`. The framework code
  map is intentionally partial (ADR 0105), but an exhaustive switch over the
  union must add the new arms.
  `// before: const unreachable: never = code` →
  `// after:  case 'STREAM_ITEM_INVALID': case 'STREAM_FRAME_TOO_LARGE': case 'STREAM_TERMINAL_MISSING': case 'STREAM_LIFETIME_EXCEEDED': …`

### Added

- **Portable fail-closed Unix client transport.**
  `createUnixClientTransport` is exported from `stitchkit/server` and
  `stitchkit/node`; it enforces an absolute path, keeps redirects on that socket,
  bounds request/response/header bytes, header wait, connections and redirects,
  and owns active work through `close()`. `UnixClientTransportError.delivery`
  distinguishes `not-dispatched`, `possibly-dispatched` and
  `response-received`, so retry policy never guesses. Bun uses a backpressure-
  aware raw socket path; Node uses its native HTTP Unix transport. → ADR 0116.

- **Contract-first bounded response streams.** An HTTP endpoint's `stream`
  descriptor declares the Zod item, NDJSON/SSE format, encoded-frame ceiling,
  heartbeat/idle/lifetime policy and optional terminal predicate. Handlers yield
  schema-derived items; typed clients consume validated owned iterators. The
  wire has explicit data/error/end frames, safe post-header failures and one
  cancellation lifetime. → ADR 0117.

- **Composable bounded operation admission.** `createBoundedAdmission` combines
  atomic global/per-key concurrency and rate budgets with the existing
  application gate. It has no hidden queue, bounds the key registry, computes
  retry time only from a timed rate budget and keeps capacity leased until the
  underlying work—not merely a timed-out caller—settles. → ADR 0118.

- **Bounded delivery channels and byte credit.** `createBoundedChannel` exposes
  exact `ordered` retention or one-pending `latest` coalescing with count/byte
  bounds and explicit offer outcomes. `createCreditWindow` supplies idempotent
  exact byte leases. `createApplicationSnapshotSink` now shares the latest-value
  channel mechanics while preserving its public revision/status semantics. →
  ADR 0119.

### Fixed

- **Stream parsing is physically bounded before JSON decoding.** Unterminated
  lines and invalid UTF-8 no longer accumulate or turn into replacement text.
- **Unix response backpressure on Bun reaches the socket.** A stalled iterator
  pauses a fast producer instead of allowing the Node compatibility response
  wrapper to consume the whole body eagerly.

## [0.67.0] — 2026-08-26

Three defects in the application kernel, all found by one consuming project
putting fifteen subsystems on it. Two of them were silent: an application that
reported `healthy` with nothing listening on its port, and a declared shutdown
budget that never applied on the one path production actually stops through.

### ⚠️ Breaking changes

**Who must act:** nobody changes code to keep compiling unless they **read**
`resource.dependsOn` — declaring it is unchanged, and that read is a one-line
`.map(managedResourceDependencyId)`. The work is in what changes *without* a
compile error: an application that gave `managedServerResource` a thunk was
never listening and now is, and an application that declared `shutdown` on
`createApplication` has been stopping on 30 s / 5 s and will now stop on what it
declared — check that against the supervisor timeout watching it. Everyone whose
budgets already matched the defaults, and everyone passing an already-created
server, re-reads two values and moves on.

- **`ManagedResource.dependsOn` accepts the resource itself, not only its id** —
  its type widens from `readonly string[]` to
  `readonly ManagedResourceDependency[]`, where a dependency is `string |
  ManagedResource`. Declaring by reference is what makes `context.use(...)`
  typeable, and it stops the declaration and the read from drifting apart. Every
  existing string declaration keeps working; what breaks is *reading*
  `resource.dependsOn` and expecting `string`.
  `// before: const ids: readonly string[] = resource.dependsOn ?? []` →
  `// after: const ids = (resource.dependsOn ?? []).map(managedResourceDependencyId)`

- **`managedServerResource` creates the server during `start`** when it is given
  a thunk. It used to call the thunk on the way *down* — from `stopAdmission` /
  `drain` / `close` / `force` — so a graph that delegated server creation to it
  started clean, reported `health: 'healthy'` and `ready: true`, and had nothing
  bound to the port. The failure surfaced outside the process, as a request that
  never arrived. An already-created handle is adopted exactly as before, and the
  spread-over-your-own-`start` workaround the old behaviour forced on consumers
  keeps working — but it is no longer needed.
  `// before: const shutdown = managedServerResource({ id: 'http', server: () => handle! })`
  `//         const http = defineManagedResource({ ...shutdown, start: () => { handle = createServer(config) } })` →
  `// after:  const http = managedServerResource({ id: 'http', dependsOn: [database], server: () => createServer(config) })`

- **`bindProcessSignals` no longer substitutes a budget nobody asked for.** It
  parsed its `shutdown` option through a schema carrying defaults, so an omitted
  budget arrived at `shutdown()` as three concrete numbers. Against a managed
  server that was invisible — the server applies the same defaults itself. But
  `createApplication({ shutdown })` falls back to the declared budget only where
  the caller passed nothing, so the filled object made that branch unreachable:
  an application declaring five seconds took thirty-five, and the operator's
  supervisor timeout, calculated from the declaration, sent `SIGKILL` in the
  middle of its own drain. Behaviour changes for any application that declared a
  budget and did not repeat it on the binding — toward what it declared.
  `// before: bindProcessSignals(app, { shutdown: SHUTDOWN_BUDGET })  // the same numbers, twice`
  `// after:  bindProcessSignals(app)                                  // declared once, on the application`

### Added

- **A resource hands its handle to the resources that depend on it.** `start`
  may return a `value`, and a dependant reads it with `context.use(resource)`,
  typed from the publisher's own `start` — no `let handle: T | null`, no null
  guard the graph makes unreachable, no half of the invariant living in the
  order of assignments. The value is published when `start` resolves and stays
  readable from `activate` and from the shutdown phases, where a dependant may
  still need the handle it was given. `use` refuses a resource that was not
  declared in `dependsOn` (it only ever worked by luck of declaration order) and
  refuses a resource that published nothing — the second refusal is also a
  compile error, because a value-less resource yields the unassignable
  `ManagedResourcePublishesNoValue` rather than `never`. → ADR 0114

- **`managedServerResource` publishes its `ManagedServerHandle`** and accepts an
  asynchronous thunk, so "bind the port after the database is up" is expressed
  in the graph. New exports: `ManagedServerResource`,
  `ManagedResourceDependency`, `ManagedResourcePublished`,
  `ManagedResourcePublishesNoValue`, `managedResourceDependencyId`. → ADR 0115

- **Two migration recipes**: handing a handle to dependants, and the managed
  HTTP server — the main resource of any web backend, and the one case the
  recipes did not cover even though its ownership rule is the counter-intuitive
  one. Both are executable in the packed consumer lane; the HTTP one binds a
  real port, proves a request reaches it once `start()` resolves and proves the
  port is closed after `shutdown()`.

### Fixed

- **A thunk that throws now fails the startup with its own error.** The rollback
  no longer calls the thunk a second time, which would have turned one honest
  startup failure into `[stitchkit] application startup and rollback failed`.

- **The shutdown call stays synchronous when the handle is already in hand.**
  `stopAdmission` closes the admission gate by making that call; deferring it by
  a microtask would admit requests after the application decided to stop
  accepting them.

## [0.66.1] — 2026-08-26

### Added

- **The agent-store conformance kit takes a fixture lifecycle.** It picked its
  conversation identities *after* `createStore()` returned, which locked out
  exactly the adapters it exists to certify: a durable store whose runtime rows
  hang off an application-owned conversation row cannot serve the first
  admission, because nobody ever told it which parent to provision — so such an
  adapter could only be "certified" by running the kit against the memory
  reference store, which proves the reducer rather than the adapter.
  `createStore(context)` now receives an `AgentStoreConformanceContext` naming
  every conversation the scenario will mutate, and an optional
  `cleanup(context)` removes what it provisioned.
  `cleanup` runs **exactly once, after the scenario, whether it passed or
  failed** — a kit that only tears down on success leaks a row per red run — and
  a failure in it never replaces the scenario's own.
  Additive: a zero-argument factory (`createStore: () => yourStore`) stays valid
  with no wrapper.

### Fixed

- **The documented conformance invocation now typechecks.** `docs/guide/upgrading.md`
  showed `runAgentStoreConformance({ store, conversationId })`, a shape the
  released package has never accepted — so the one check the upgrade path tells
  an adapter author to run could not compile against the package documenting it.
  Corrected, and the packed Bun and Node consumer fixtures now compile and run
  the exact documented form, so it cannot drift again quietly.
- **The kit no longer asserts absence against a hardcoded identity.** It probed
  `'no-such-conversation'`; a consumer database may legitimately contain that
  string, and then a conforming adapter failed for a reason unrelated to the
  contract. The absent identity is derived from the run's own generated prefix
  and is deliberately not among `conversationIds`.

## [0.66.0] — 2026-08-26

### ⚠️ Breaking changes

**Who must act:** anyone who implements `AgentRuntimeStore` **by hand** adds two
members — an adapter built on `AgentRuntimeStoreDriver` needs no change at all.
Anyone matching exhaustively on `AgentTerminalReason` adds an `'absorbed'` arm
the compiler will point at.
Anyone reading `provenance` off a prompt budget, or reading
`ComposedAgentPrompt.instructionTokens` / `AgentHistoryBudgetResult.totalTokens`
and matching on `'measured'`. Anyone producing a token count from a callback the
runtime calls — `estimateTokens`, `estimateFallback`, an `AgentPromptBudget`
field — now has it validated.

Migration steps: [`docs/guide/upgrading.md`](docs/guide/upgrading.md).

- **`inputPolicy: 'inject'` returns, with the ordering that made it wrong
  corrected.** A run in flight takes a newly arrived input into its prompt at a
  step boundary and answers it too — but **nothing durable happens until the run
  settles.** The absorption is a field on `commitRunTerminal` and is applied in
  the same transaction as the terminal record, so a run that crashes, is closed
  or is interrupted after taking an input on leaves an ordinary queued
  successor. There is no ordering in which an accepted input becomes
  unanswerable (→ ADR 0113). The withdrawn 0.63.0 version committed the
  absorption at the boundary, before the answer existed.
  New surface: `AgentTerminalReason` gains `'absorbed'` (state `'superseded'`),
  `AgentRun` gains `absorbedIntoRunId`, and `CommitRunTerminal` gains `absorb`.
  An absorbed run has **no assistant message of its own**; the store follows
  `absorbedIntoRunId` when a submission arrives on its idempotency key, so a
  retry after a restart returns the answer. It publishes one final `run-state`
  event carrying `'superseded'` — it never enters the run executor, so that is
  the only thing telling a delivery surface it is no longer queued.
- **`AgentRuntimeStore` gains `loadRun` and `listActiveRuns`.** `loadSnapshot`
  was its only read, and it returns every message and every run — so the
  runtime loaded whole conversations to answer questions about one record.
  Seven of its eight `loadSnapshot` calls never touched a message, and one of
  them, the fencing check, runs **before every tool call**: twenty tool calls in
  a five-thousand-message conversation read a hundred thousand messages to
  compare two numbers. Both new members read run records and the head only, and
  **neither needs anything new from `AgentRuntimeStoreDriver`** — `runs.load`,
  `runs.listActive` and `head.load` were already there and nothing had asked
  them (→ ADR 0112).
  `loadRun({ conversationId, runId })` also answers what nothing answered
  before: how to resolve the `runId` `submit().admission` hands back.
- **One vocabulary for how a number came to be known.** Two enums in one
  entrypoint described the same kind of fact about the same request in different
  words: `AgentUsageValue` said `provider-reported | computed | estimated |
  unavailable`, `AgentTokenCount` said `measured | estimated | unavailable`, and
  neither accepted the other's terms. The words are now defined once as
  `AgentProvenanceSchema`, and each surface declares the subset it can produce.
  No surface widened — an exhaustive switch still sees exactly what that surface
  emits — but `AgentTokenCount` gains `'computed'`, and a **total is now
  `computed` rather than `measured`**, because it is arithmetic this code
  performed, not a count it took:
  `// before: totalTokens.provenance === 'measured'` →
  `// after: totalTokens.provenance === 'computed'` (unchanged when any part was
  estimated: an estimate survives arithmetic).
  `measured` and `provider-reported` survive as separate words because they are
  separate facts: `measured` is this process counting a string exactly before
  any request; `provider-reported` is the provider stating a figure about a
  request it served. Neither surface can produce the other's.
- **A token count is an integer.** `AgentUsageValue.value` was `z.number()` and
  accepted `3.5`. Both token schemas now use `z.int()`, and the callbacks that
  feed them are validated where they were not: `AgentPromptSection.estimateTokens`,
  `ComposeAgentPromptOptions.estimateFallback` / `.historyTokens`, and the three
  `AgentPromptBudget` counts — plus `contextWindow` and `reservedOutput`, which
  went into the window arithmetic unchecked. `AgentCostValue.value` stays
  fractional, because money is. A **provider** figure that is not a whole number
  normalises to `{ provenance: 'unavailable' }` rather than throwing, so a run
  that already produced its answer is not failed over a number nobody reads
  until the invoice arrives.

### Fixed

- **A terminal commit that can never win no longer spins forever.** The retry
  after a lost compare-and-swap was unbounded, so a store that conflicts while
  still reporting a run this executor may commit became a hot loop that never
  returned and never reported — on the path that persists what a run produced.
  It is bounded at 32 attempts now and refuses with the ordinary terminal-commit
  conflict; every legitimate outcome still ends it in one or two rounds.

### Changed

- **`loadSnapshot`'s cost is written down.** The agent-runtime guide gains a
  *Reading a conversation* section: which reads are bounded, which are not, and
  that compaction is what bounds the one that is not. No behaviour change —
  history is still read whole by `loadSnapshot` and by every mutation, and ADR
  0112 records why paging it is a separate decision.

## [0.65.1] — 2026-08-26

### Fixed

- **`ACTIVE_AGENT_RUN_STATES` is reachable.** 0.65.0 added it and documented it
  as exported "because a driver author needs it" — and left it out of the
  entrypoint, so the one reader it exists for could not import it. Caught by
  probing the published package rather than the source tree, which is the only
  place the difference shows.

## [0.65.0] — 2026-08-26

### ⚠️ Breaking changes

**Who must act:** anyone using `inputPolicy: 'inject'` moves back to `queue` —
it is withdrawn. Anyone reading `AgentRunEvent`/`AgentRunMetrics` fields, or
building `AgentRun` records by hand, adds arms and required fields the compiler
points at. Everyone else re-reads two values and gets a timeout default they did
not have.

Migration steps: [`docs/guide/upgrading.md`](docs/guide/upgrading.md).

- **A compacted conversation could not run.** `ai` refuses a system-role entry
  inside `messages` — *"System messages are not allowed in the prompt or messages
  fields. Use the instructions option instead."* — and the history projection put
  `system` and `summary` records there. So **every run after a compaction failed
  with `provider_failure`**, and `interruptedAssistant: 'system-note'` did the
  same. Both shipped in 0.62.0 and were live through 0.64.0.

  `AgentHistoryProjectionResult` gains `system: readonly string[]`, and those
  records no longer appear in `messages`. If you pass a projection to a provider
  yourself, pass `system` to the instructions channel:

  ```ts
  // before — rejected by the provider
  streamText({ model, messages: projected.messages })
  // after
  streamText({
    model,
    instructions: projected.system.map((content) => ({ role: 'system', content })),
    messages: projected.messages,
  })
  ```

  The suite was green throughout because the projection tests asserted shape and
  never handed the result to a provider. `agent-runtime-provider-valid.test.ts`
  now does exactly that, including a case pinning the refusal itself.

- **`inputPolicy: 'inject'` is withdrawn**, with `AgentRunState`'s `'absorbed'`,
  `AgentRun.absorbedIntoRunId`, and `AgentRuntimeStore.absorbQueuedRun`. It
  committed the absorption durably before the answer existed, so an accepted
  input could land in a state that was neither active, recoverable nor terminal:
  `close()` reported `settled: true` while leaving it permanently unanswerable,
  and a duplicate submission of the same idempotency key was refused forever.
  Use `queue`; the redesign is tracked in the backlog.

- **`recoverRun` no longer destroys the run's spend and fencing token.** It
  rebuilt the record from a hand-written field list, so the one path that exists
  to recover from a crash deleted `AgentRun.usage` — the figure added in 0.63.0
  to survive exactly that — and reset `fencingToken`, which let a stale owner
  mint the same token again and overwrite a live answer.

- **A run record must agree with itself.** `AgentRunSchema` accepted
  `state: 'completed'` beside `terminalReason: 'interrupted'`, a terminal state
  with no reason, a queued run carrying one, and `policy_stop` with no policy.
  All four are now refused. `runStateForTerminalReason` is exported so a caller
  building a terminal record derives the state instead of guessing it.

- **`AgentRunMetrics.usage` is required**, on the delivery events as it already
  was on the operator one. The invariant was held on one of two channels.

- **`loop.idleTimeoutMs` defaults to 60 000.** There was no default, so a hung
  provider stream held the conversation's lane forever. Pass `null` to disable.

- **`'tool_failure'` is gone and `'context_overflow'` replaces it** in
  `AgentTerminalReason`. `tool_failure` appeared exactly once in the repository —
  its own declaration — and was never produced. `context_overflow` is this
  runtime's own refusal when the prompt does not fit, which used to commit
  `provider_failure` and blame an upstream that was never contacted.

- **`advanceAgentRuntimeEventCursor` no longer reports `gap` for durable
  events.** `snapshotVersion` is the conversation's version and advances on
  mutations that publish nothing, so adjacency reported a gap after essentially
  every run — and the guide says a gap means reload the conversation. `gap` is
  still reported for transient events, where `sequence` is a real per-run
  counter.

- **The token budget stops protecting records the model never hears.** The fix
  shipped in 0.62.0 named `superseded` alone; `interrupted` and `failed` turns
  were still classified as incomplete, which is the one class eviction refuses to
  touch, so every provider failure in a long conversation permanently reserved
  budget. The decision reason `'superseded'` becomes `'unspeakable'`.

- **Compaction may not replace a live run's assistant message.**
  `replaceCompactedRange` allowed it, and the run's next checkpoint then
  re-appended the same message after the summary that claimed to contain it.

### Added

- **`ACTIVE_AGENT_RUN_STATES`** — the run states an active listing and a
  recovery scan consider. Driver authors had to guess and hardcode it; the
  reference adapter repeats the literal three times.
- **The store conformance kit covers what it was certifying blind**: that a
  fencing token round-trips, that a stale token and a foreign owner are both
  refused, that `scanRecoverable` reports a running run, and that a durable
  interrupt neither loses the run's spend nor skips the state change.

### Fixed

- **`scanRecoverable`'s reference cursor no longer restarts at the beginning**
  when the run it names stops being recoverable — which is the normal outcome of
  a recovery pass, since recovering a run is what removes it from the set.
- **A terminal commit racing a durable interrupt keeps the run's spend** and no
  longer carries a `policyName` past the reason change, which had a run ending
  `interrupted` durably naming a stop policy that had not stopped it.

## [0.64.0] — 2026-08-26

### ⚠️ Breaking changes

**Who must act:** an operator sink that reads `AgentRunEvent` fields narrows on
`type` first — a few lines, and the compiler points at every one. An application
that implements `AgentRuntimeStore` directly should move to the driver; nothing
is removed and its tests keep working.

Migration steps: [`docs/guide/upgrading.md`](docs/guide/upgrading.md).

- **`AgentRunEvent` is a discriminated union by `type`.** It was one flat object
  for `run-started`, `step-finished` and `run-terminal`, with every distinguishing
  field optional — so nothing could say that a step has a step number, that only
  a terminal has a terminal reason, or that a terminal always states what it
  spent. "A terminal event always carries `usage`" was a guarantee the type could
  not express, and the migration snippet published for it did not typecheck.

  ```ts
  // before — every field optional, narrowing impossible
  const spent = event.usage?.cost?.value

  // after — say which kind of event you are holding, and the fields are certain
  if (event.type === 'run-terminal') {
    const spent = event.usage.cost   // present, always; `unavailable` when unknown
  }
  ```

  `AgentRunStartedEventSchema`, `AgentStepFinishedEventSchema` and
  `AgentRunTerminalEventSchema` are exported for narrowing and construction.

- **`AgentRuntimeStore` is no longer a supported implementation target**
  (→ ADR 0111). It stays exported and stays implementable — it is the type of
  `AgentRuntimeConfig.store`, and an in-process double is a fine reason to write
  one. What changes is what its growth means: **adding a member to the aggregate
  is no longer a breaking change.** The supported way to obtain one is
  `createAgentRuntimeStore(driver)`, and the stability promise moves to
  `AgentRuntimeStoreDriver` — six storage primitives rather than nine operations.

  Three members were added in three releases and cost the driver population
  nothing. Announcing them as breaking told adopters they owed three migrations
  when they owed none.

### Added

- **`scripts/surface-cadence.ts`** — derives, from the changelog, how often an
  evolving entrypoint has actually been redefined. The entrypoint table now
  carries that figure beside "evolving", and a test fails when the two drift.
  A permission to redefine is not a plan, and the question a reader is really
  asking is how often it happens.
- **A release gate on breaking notes.** A `### ⚠️ Breaking changes` section must
  open with a `**Who must act:**` line, so a reader planning an upgrade across
  several minors can see which entry costs a day without reading the change.

## [0.63.0] — 2026-08-25

### ⚠️ Breaking changes

**Who must act:** an application that implements `AgentRuntimeStore` **directly**
adds one member; everyone else re-reads three values. An adapter built on
`AgentRuntimeStoreDriver` needs no code change at all.

Migration steps: [`docs/guide/upgrading.md`](docs/guide/upgrading.md).

- **`AgentRuntimeStore` gained a ninth member, `absorbQueuedRun`.** An
  application that implements the aggregate directly must add it; one built on
  `AgentRuntimeStoreDriver` gets it for free. It moves a queued successor's
  inputs into the run already answering, atomically, and is what
  `inputPolicy: 'inject'` runs on.

  ```ts
  // before: eight members
  // after:  absorbQueuedRun({ conversationId, runningRunId, runningExpectedRevision,
  //                           ownerId, fencingToken?, queuedRunId, queuedExpectedRevision })
  ```

  The store conformance kit covers it, so an adapter that passes the kit is done.

- **A provider failure no longer reports itself as a policy stop.** A stream that
  errors mid-run still delivers a `finish`, and the branch that read it
  overwrote the `provider_failure` just recorded — naming a stop policy that did
  not exist, with no `policyName`, for a provider outage.

  ```ts
  // before
  terminal.reason === 'policy_stop'   // …for an upstream error, with no policyName
  // after
  terminal.reason === 'provider_failure'
  // and a cap the provider hit — length, content filter — is its own reason:
  terminal.reason === 'provider_stop'
  ```

  **`policy_stop` now always arrives with the `policyName` that caused it.**
  `'provider_stop'` and `'absorbed'` join `AgentTerminalReasonSchema` and
  `AgentRunStateSchema` respectively, so an exhaustive switch needs the arms.

- **`AgentRunMetrics.partial` says something about the run.** It used to be a
  constant per event kind — `true` on every checkpoint, `false` on every
  terminal including runs abandoned mid-stream. It now means "the provider never
  reported this run finished, so this figure is not a confirmed total", which
  makes it `true` on terminal events it used to be `false` on.

- **`assistant-checkpoint` metrics always carry `usage`**, and it is a running
  total. **Read the latest checkpoint; never sum them.**

### Added

- **`inputPolicy: 'inject'`** — a fourth admission policy. It ends nothing: a run
  already in flight takes the new input at its next step boundary and keeps
  going. It queues first and is absorbed opportunistically, so a run that
  finishes before the boundary simply answers it next and no input is ever
  recorded as answered by a turn that never saw it.
- **`AgentRun.usage`** — what a run cost, persisted at every checkpoint and with
  the terminal record. The figure used to exist only on two bounded,
  drop-on-overflow event sinks with no durable counterpart, so a dropped event
  was a lost number and a process that died mid-stream lost everything it had
  counted.
- **`AgentRun.absorbedIntoRunId`** — the run that answered this one's inputs.
- **`AgentCompactionResult.usage`** — what summarising cost. Compaction calls a
  model inside the turn and produces no step and no event of its own, so its
  spend was invisible; returned here, it becomes part of the run's.

### Fixed

- **A dropped observability event is no longer a lost spend figure** — it is
  readable back from the run record.

## [0.62.0] — 2026-08-25

### ⚠️ Breaking changes

Migration steps: [`docs/guide/upgrading.md`](docs/guide/upgrading.md).

- **A multi-step run's reported cost changes, and so does its provenance.** The
  step loop assigned usage instead of accumulating it, and the `finish` branch
  grafted the surviving `cost` onto the SDK's token aggregate — which carries no
  cost of its own. A successful three-step run costing $0.50, $1.00 and $1.50
  reported **$1.50** beside all 6 000 of its input tokens, labelled
  `provider-reported`. It now reports **$3.00**, labelled `computed`.

  ```ts
  // before
  terminal.usage?.cost        // { value: 1.5, provenance: 'provider-reported' }  ← one step
  // after
  terminal.usage?.cost        // { value: 3.0, provenance: 'computed' }           ← the run
  ```

  **If you filter on `provenance === 'provider-reported'` to decide what to bill
  against, that filter now drops every run total — and used to accept a number
  that was wrong.** Accept `'computed'`: it means the figure was added up, not
  that anyone estimated it.

  Token totals moved the same way, for the same reason. The AI SDK's
  `totalUsage` is a sum *it* performed over per-step provider figures, not a
  total a provider handed over, so it no longer wears the provider's word
  either. **A run total on a terminal event is always `computed`; the provider's
  own figure lives on `step-finished`, per step.**

  A token total missing a step is a floor, still labelled `computed`. A **cost**
  missing a step is `unavailable`, not a floor: "at least $1.00" reported as
  `$1.00` is the same defect one level down. Two costs in different currencies —
  or one with no currency at all — also report `unavailable`; the core records a
  currency and never converts one.

  `assistant-checkpoint` metrics changed meaning with this: they used to
  republish the last finished step and now carry a running total. **Read the
  latest checkpoint; never sum them.**

- **A terminal event always carries `usage`.** It used to be omitted entirely
  when a run ended before the provider's `finish`, so a run that spent nothing
  and a run that burned a minute of an expensive model looked identical.

  ```ts
  // before: `usage` absent on an aborted run — indistinguishable from no spend
  if (event.usage) { … }
  // after: present, with every field stated, unreported ones `unavailable`
  if (event.usage?.cost?.provenance !== 'unavailable') { … }
  ```

  The optional chaining stays necessary: one `AgentRunEventSchema` covers
  `run-started`, `step-finished` and `run-terminal`, and `usage` is rightly
  optional for the first. The guarantee is per event kind and the type cannot
  narrow it.

- **An executor that loses the terminal CAS now emits an operator
  `run-terminal` event.** It ran and it spent; only the *delivery* `terminal`
  event stays gated on `committedByCaller`, because that one carries the
  assistant message and would deliver the turn twice. A sink that counted
  operator terminal events as "runs I committed" now counts runs someone else
  committed too — read `AgentRuntimeResult.metrics`, which is still `undefined`
  for a losing executor.

- **An interrupted assistant turn now tells the model it was cut off.** The
  history projection sent a partial answer upstream as an ordinary assistant
  turn and dropped its `control` marker on the way, so the model received a
  confident half-sentence with nothing to mark it as unfinished — and continued
  a thought the user had already redirected. The partial is still projected;
  it now carries a marker, and the form is a choice.

  ```ts
  // before: an interrupted turn reached the provider as
  //   { role: 'assistant', content: [{ type: 'text', text: 'We are the team, where' }] }
  // after:  the same turn, plus
  //   { type: 'text', text: '[interrupted: this turn was cut off before it finished]' }
  // to render it as context instead of a commitment:
  createAgentRuntime({ history: { interruptedAssistant: 'system-note' } })
  // to keep it out of the request entirely:
  createAgentRuntime({ history: { interruptedAssistant: 'omit' } })
  ```

  There is deliberately no setting that restores the previous output. A silent
  drop is the defect, not a behaviour to stay compatible with.

- **`'superseded'` joins three enums.** `AgentTerminalReasonSchema`,
  `AgentRunStateSchema` and `AgentMessageStatusSchema` each gain a member. Code
  that exhaustively switches on any of them, or that persists them through a
  narrower column, must handle it.

  ```ts
  // before: an ended-by-newer-input run was indistinguishable from a stopped one
  if (run.terminalReason === 'interrupted') { … }
  // after: the two are separate outcomes
  if (run.terminalReason === 'interrupted') { … }   // the user pressed stop
  if (run.terminalReason === 'superseded') { … }    // a newer input ended it
  ```

- **Two decision unions widened.** `AgentHistoryProjectionDecision['reason']`
  gained `'interrupted'` and `'superseded'`; `AgentHistoryBudgetDecision['reason']`
  gained `'superseded'`. Both are output-position unions on exported types, so an
  exhaustive switch over either stops compiling — the same reason the three
  schema enums above are listed here.

  ```ts
  // before: five projection reasons, six budget reasons
  // after:  add the arms, or fall through a default
  switch (decision.reason) { case 'superseded': /* never sent to the model */ break }
  ```

### Added

- **`inputPolicy: 'supersede'`** — a third admission policy. Like `interrupt` it
  ends the run in flight; unlike `interrupt` it discards what that run produced,
  so the partial answer never reaches the model again. The durable record
  survives and is inspectable; only the projection excludes it.
- **`history.interruptedAssistant`** — `'assistant-marked'` (default),
  `'system-note'` or `'omit'`.
- **`AgentHistoryProjectionDecision.omittedParts`** — part types on a projected
  record that no content in the projection stands for, so an application can
  assert what actually reached the provider.
- **`AgentStopReason` gained `'supersede'`** — `runtime.stop(key, 'supersede')`
  ends a run and discards its output by hand, without a newer input arriving.

### Fixed

- **A discarded fragment can no longer come back.** Three readers walked history
  asking whether a record may still reach the model, and each answered with its
  own inline list; two were blacklists, so a superseded record was speakable by
  default in both. A durable interrupt landing on the terminal commit rewrote
  `superseded` back to `interrupted` and republished the fragment; compaction
  summarised it into the conversation **and deleted its record**; and the token
  budget read it as an incomplete turn — the one class eviction refuses to
  touch — so it was unevictable and pushed real turns out in its place. The
  question now has one home (`isSpeakableAssistantStatus`) and a test that
  enumerates the status enum.
- **The history projection no longer drops parts in silence.** `source`,
  `provider`, `control` and unresolved `file` parts were removed from a
  projected record with nothing recording it. Each is now named in that
  record's decision.

## [0.61.0] — 2026-08-25

### ⚠️ Breaking changes

The exported surface is strictly additive; these change what a **running**
system does between versions, which is what this heading exists for. Migration
steps: [`docs/guide/upgrading.md`](docs/guide/upgrading.md).

- **A failed `start()` can now take up to the shutdown budget to reject.** The
  rollback of a failed startup used to close every resource with a zero budget,
  so it returned almost at once — by severing requests the server had already
  accepted. It now spends the application's budget, which means a request that
  never finishes delays the rejection instead of being killed: with the default
  30s grace and 5s force, a `start()` that used to reject in milliseconds can
  take 35 seconds. Nothing else about the failure changed, and with nothing in
  flight it is still immediate.
  `// before: createApplication({ id, resources })` →
  `// after: createApplication({ id, resources, shutdown: { gracePeriodMs: 5_000, forceTimeoutMs: 1_000 } })`
  — declare a smaller budget if a fast failure matters more than draining. The
  same field is now also the default for `shutdown()` called with no options.

- **A refused realtime frame now answers its sender.** A frame failing the
  receiver's `args` schema was dropped where it landed; if the event carries an
  acknowledgement, the receiver now answers it and the sender's `request()`
  rejects with `RealtimeRequestRejectedError`. Against an older peer with a
  contract-first acknowledgement this is strictly better — an immediate
  `RealtimeRequestInvalidAcknowledgementError` instead of an expired deadline.
  Against an older peer whose acknowledgement schema validates nothing
  (`z.unknown()`, a loose object) the refusal is read **as a value**, silently.
  That last case is why this is marked rather than shipped as a patch: a caret
  is the only thing that makes upgrading one half of a distributed pair a
  decision instead of an accident.
  `// before: ack: z.unknown()` → `// after: ack: z.object({ … })`

- **`reportHealth` called inside `start` is kept instead of discarded.**
  Becoming ready assigned `healthy` unconditionally, so a resource that reported
  during `start` was silently reported as fine. Grep for **every** `reportHealth`
  in a `start` body, not just the `degraded` ones — the old assignment also
  repaired a pessimistic early `'unhealthy'` that was never corrected.
  `required` defaults to **`true`** and readiness requires every required
  resource to be healthy, so a required resource that starts non-healthy now
  refuses the startup: the invariant working as intended, newly reachable. An
  **optional** one moves the application aggregate to `degraded`, which can flip
  a readiness probe.
  `// before: defineManagedResource({ id, start })` →
  `// after: defineManagedResource({ id, required: false, start })` for a
  resource expected to start degraded; report the recovery instead if it was
  only temporarily unhealthy.

- **`streamSSE`'s `cancel` no longer awaits the generator**, so teardown is
  unordered relative to request completion. Named here rather than under
  *Fixed*: a generator releasing a resource in its `finally` used to be
  guaranteed to have finished before the response settled.

- **`RealtimeRejectedEvent['reason']` gained `'rejected-by-peer'`.** An
  exhaustive `switch` with an `assertNever` default stops compiling.

- **A `socket.io-client` peer that cannot load no longer kills the process** when
  `onConnectError` is configured. A handler that logs and moves on now leaves a
  live process with a client that will never connect, where a supervisor used to
  restart it.

### Added

- **`ApplicationConfig.shutdown` — the budget an application declares once.**
  A rollback happens inside `start()`, so there is no call site to pass options
  to; the budget had to be declared where the application is. It is also the
  default for `shutdown()` called with no options, so "how long may this
  application take to stop" is one number rather than two that can disagree.
  Exported as `ApplicationShutdownBudgetSchema` / `ApplicationShutdownBudget`
  from `stitchkit/application`.

- **`ndjsonRoute` / `sseRoute` / `streamingRoute` — a long-lived subscription
  route.** `RawRoute` + `ctx.server` already gave every capability needed to
  serve a continuing body; the problem was that each such route's author had to
  independently remember three unrelated things, each of which fails quietly: clear the generic HTTP idle timeout (Bun resets an
  idle connection after ten seconds, which for a subscription is a healthy
  connection severed on a schedule), send a heartbeat (proxies do not hold a
  connection carrying no bytes), and flush the headers at open (a runtime sends
  nothing until the body produces a byte, so the consumer's `fetch` never
  returns and "subscribed and silent" becomes indistinguishable from "not
  answering"). The route does all three, frames NDJSON or SSE from one code path,
  and cancels the source when the consumer leaves.

  Cancellation is a signal, not just `iterator.return()`: an async generator
  serialises its requests, so a `return()` issued while a `next()` is in flight
  is queued behind it — and a subscription is in `next()` almost always. The
  source is given `context.signal`, aborted the moment the consumer goes away
  through either route (request abort or stream cancel).

  ```ts
  ndjsonRoute({
    path: '/events/subscribe',
    heartbeatMs: 5_000,
    source: async function* (request, { signal }) {
      for await (const event of subscribe({ signal })) yield event
    },
  })
  ```

- **`parseNDJSON`** on the root entrypoint — the client half, in which **blank
  lines are skipped**. That is the contract rather than a convenience: the
  keep-alive frame for this framing is an empty line, so writing the rule on
  both sides stops it being a verbal agreement between two halves of one
  project.

- **`createSocketIOClient({ peers })` — the client half of peer injection.**
  0.60.0 gave the server a way to put `socket.io` inside a self-contained
  artifact; the client had none, and `socket.io-client` is resolved through a
  variable specifier that no bundler can follow *by construction*. A consumer
  shipping one file that **dials** a socket — a CLI, an agent, a worker — was
  left with the workaround that release closed: patching stitchkit's built
  `dist`. `peers: { client: () => import('socket.io-client') }` puts the literal
  in the consumer's own source. Omitting it changes nothing.

- **`RealtimeRequestRejectedError` — a schema rejection is now visible to the
  sender.** A frame that failed the receiver's contract was dropped where it
  landed: the receiver reported `onRejected` and the sender learned nothing,
  waiting out its deadline and reporting a timeout. A version skew therefore
  presented as *healthy machines, unexplained timeouts*, symmetrically and on
  every plane at once. When the refused event carries an acknowledgement, the
  refusal now travels back on it and `request()` rejects at once with the
  reason and the peer's already-flattened issues (`path: '0.v'`), which replaces
  the documented recipe of inspecting a `ZodError`'s internals. The back-channel
  is the callback that is on the wire, so a **sender-first rollout** — the
  sender's contract has gained an acknowledgement and the receiver's has not —
  is answered rather than timed out. The issue list is capped where the envelope
  is built, and `reason` is a string so a later release's reason still reads as a
  refusal. On a bare `emit(event, …, callback)` a refusal reaches `onRejected`
  and not the callback; `request()` is the path that rejects. → ADR 0106

  **Talking to a peer that predates this**: it parses the envelope with its own
  `ack` schema. A contract-first acknowledgement (a `z.object`) rejects it, so
  the older peer raises `RealtimeRequestInvalidAcknowledgementError` at once
  instead of timing out. An older peer whose acknowledgement schema validates
  nothing (`z.unknown()`, a loose object) would instead read the refusal as a
  value — the one pairing where this is a step sideways, named in ADR 0106.

### Fixed

- **`managedServerResource` could not shut a server down at all**, and
  `retryAfterSeconds` was the same defect one field over.
  `ManagedResourceContext.now()` is `performance.now()`, so every budget the
  adapter derived from it was fractional, and `ShutdownOptionsSchema` declares
  `gracePeriodMs`/`forceTimeoutMs` as integers and validates its input. The
  server therefore refused every call the adapter made, in every phase: the
  application always finished `forced` without once stopping the server
  properly, and the reason was visible only to a consumer who had wired
  `onResourceFailure`. Budgets are now whole milliseconds, rounded down —
  a budget is a promise about time that remains.

- **Rolling back a failed startup is a shutdown, not an abort.** The rollback
  called each resource's `close` with no deadlines at all, so an adapter's
  honest arithmetic produced `{ gracePeriodMs: 0, forceTimeoutMs: 0 }` — an
  immediate hard abort of requests already in flight, on a path nobody chose to
  be on. It cost three things, not one: the request died at the socket rather
  than being answered; the rollback itself then failed, because
  `withTimeout(forceStop(), 0)` cannot succeed; and that failure *replaced the
  diagnosis*, so `start()` rejected with an `AggregateError` reading "startup
  and rollback failed" and the resource that actually broke was one entry down.
  The rollback now spends the application's declared budget, and the startup
  cause is again what `start()` rejects with.

- **A rollback is now bounded, not merely budgeted.** `closeAttempted` awaited
  each `close` with nothing watching the clock, so a resource whose `close`
  never returned — a poller awaiting its own completion, a consumer resource
  with a hung upstream — kept a failed startup from ever reporting why it
  failed. The budget is now enforced: an unfinished `close` is abandoned when it
  runs out and reported as a `close` failure, with the startup error preserved
  as the `AggregateError`'s `cause`.

- **`managedServerResource` no longer reads an absent deadline as a spent one.**
  `ManagedResourceContext` declares `deadlineAt` and `forceDeadlineAt` optional,
  so absence is a legal input — the conformance kit builds such contexts, and so
  may a consumer. The adapter collapsed it into `now`, producing a zero budget;
  it now omits the field and lets `ShutdownOptionsSchema` apply the defaults it
  already carries.

- **The refusal when an application is not ready after startup names the
  resource.** It said "a required resource lost readiness during startup",
  which is a false lead for a resource that never had it.

- **A `socket.io-client` peer that cannot load no longer takes the process
  down.** The load failure was an unhandled rejection, so a missing peer killed
  the process at the first `connect()` — with no way for the caller to catch,
  retry or report it. It is now delivered to `onConnectError` with
  `terminal: true`, and the client resets its connection intent so a later
  `connect()` can start a fresh attempt. With no `onConnectError` the failure is
  still re-thrown, so nothing becomes silent. A load that fails while a
  `disconnect()`/`connect()` races it is now reported once rather than twice.

- **`streamSSE`'s `cancel` no longer waits on the generator it is cancelling.**
  An async generator serialises its requests, so a `return()` issued while a
  `next()` is in flight is queued behind it — awaiting it made cancellation wait
  for the very value the departed consumer was no longer there to receive. The
  generator is still asked to finish; the cancel no longer hangs on the answer.
  A source that *waits* rather than produces belongs in `streamingRoute`, which
  hands it an abort signal. (The ordering consequence is under **Breaking
  changes** above.)

## [0.60.1] — 2026-08-25

### Fixed

- **`close()` waits for the admissions already inside it.** The closed-check
  stopped what had not started, but a submission that had passed it and was
  inside `acceptInputAndAssignRun` owned no coordinator lane yet — so the close
  drained the coordinator, found nothing, answered `settled: true, remaining:
  0`, and the store then committed a queued run for it. Durable work with no
  executor, announced as a clean shutdown. `close()` now waits for every
  in-flight admission to either refuse before the durable write or hand off to
  the coordinator, inside the same budget the caller gave; an admission that
  never hands off is counted in `remaining` rather than lost.
- **An admission refusal reaches the caller as itself.**
  `ApplicationAdmissionError` and `GrammyWebhookUnavailableError` extended plain
  `Error` while carrying a `code` field, and `normalizeError` starts with
  `AppError.is(err)` — so both arrived as `INTERNAL_SERVER_ERROR` / 500, the
  declared 503 never left the process, and `createErrorHook`'s `codeMap` and
  `unmappedCode` never saw the code. Both are branded `AppError`s now, and
  `GRAMMY_WEBHOOK_NOT_ACCEPTING` joins the registry beside
  `APPLICATION_NOT_ACCEPTING` — a decision ADR 0105 now states for adapter codes
  in general, replacing a comment beside the class that claimed the opposite.
- **`recover()` writes nothing after `close()` has answered.** The closed-check
  ran on entry and again per page, and both are before `decide()` — the
  caller's own callback, which is where a close fits. A close arriving inside it
  found no coordinator lane and no in-flight admission, reported a settled
  shutdown, and `recoverRun` then committed. Recovery's mutating slice is inside
  the same admission barrier as `submit()` and `resume()` now: a close stops the
  scan mid-page, and it does not return while an item is still writing.
- **`close()` refuses an impossible budget without closing anything.**
  Validation lived in the coordinator, one await past the point where the
  runtime had already stopped admitting work — so `close({ forceTimeoutMs: NaN
  })` left a caller holding a `TypeError` *and* a closed runtime. The budgets
  are checked first, and what a close spends waiting is measured on a monotonic
  clock instead of the runtime's semantic `now`, which a caller may pin to a
  fixed instant.
- **A run's idle deadline is disposed on every path.** It was disposed after the
  `try/catch`, and the `catch` does its own I/O — a `loadSnapshot` that threw
  there left the timer armed for the life of the process.
- **A conversation snapshot orders its runs by history, not by a coin toss.**
  `runs` was sorted by `createdAt` and, on a tie, by the run identifier — but a
  successor coalescing behind an active run is created inside the same
  millisecond as it, and the identifier is random. Half the time the snapshot
  listed the successor first. Runs that share a timestamp are now separated by
  the position of the earliest message they own, so position carries meaning
  and a reader may rely on it.

## [0.60.0] — 2026-08-25

### ⚠️ Breaking changes

- **`AgentRuntime.close()` returns what it achieved instead of `void`.** Its
  documented contract held three claims that cannot all be true at once —
  "every combination is bounded", "omit `forceTimeoutMs` and it waits for
  settlement", and "`close()` never returns while a run is still in flight".
  Without a force budget the wait is unbounded; with one, returning while a run
  is in flight is exactly what the budget is for. The result now says which side
  of that trade the caller got: `{ settled, timedOut, remaining }`. Code that
  ignores the value is unaffected.
  `// before: await runtime.close({ forceTimeoutMs: 5_000 })  // "never returns while a run is in flight"` →
  `// after:  const { settled, remaining } = await runtime.close({ forceTimeoutMs: 5_000 })`
- **Application status and probe endpoints publish a projection, not the raw
  snapshot.** `createApplicationHealthHandler` and
  `createApplicationOperationalHandlers` returned the full `ApplicationSnapshot`,
  which names every resource, its `dependsOn` edges, the process `epoch` and live
  admission counters — on handlers the guide documents for public mounting. They
  now return `ApplicationStatusProjection`: `lifecycle`, `health`, `ready`,
  `id`, `capturedAt` and resource counts. The full snapshot stays available
  in-process.
  `// before: (await fetch('/status').then((r) => r.json())).resources[0].dependsOn` →
  `// after:  app.getSnapshot().resources[0].dependsOn`
- **`AgentRuntimeStore.scanRecoverable` is one bounded page, and it is the only
  scan.** The interface demanded a mandatory unbounded
  `scanRecoverable(): Promise<AgentSnapshot[]>` the runtime never called, while
  the bounded `scanRecoverablePage?` that `recover()` actually needs was
  optional — so a store written straight from the interface threw
  `'The configured agent store does not support bounded recovery scans'` at
  startup. One member now carries the bounded signature the driver already used.
  `// before: { scanRecoverable: () => allSnapshots(), scanRecoverablePage: (page) => …  }` →
  `// after:  { scanRecoverable: (page) => … }`
- **`unresolvedFile` defaults to `omit`, and `text` no longer sends the storage
  reference.** The default rendered `[attachment: <reference>]` into the message
  sent to the model provider, where `reference` is an address in the
  application's own storage — an object key or a path. The placeholder now
  describes the attachment by filename or media type.
  `// before: history: {} → provider sees "[attachment: s3://bucket/tenant/42/file.pdf]"` →
  `// after:  history: { unresolvedFile: 'text' } → provider sees "[attachment: file.pdf]"`
- **`runtime.close()` uses the shared shutdown vocabulary, and every combination
  of budgets is bounded.** `drainTimeoutMs` is now `gracePeriodMs` — on
  `AgentSessionCloseOptions` as well, so a consumer holding a coordinator
  directly gets the same rename — the name the
  server and the application kernel already use for the same budget. Two
  semantics were also wrong: `close({ drainTimeoutMs })` without a force budget
  aborted and returned *without* awaiting settlement — a weaker guarantee than
  passing nothing — and `close({ forceTimeoutMs })` without a drain budget never
  read the force budget at all. Both now behave as their names say. (**Superseded
  in this release:** the sentence that once stood here — "`close()` now never
  returns while a run is in flight" — was never true with a force budget, which
  exists precisely to stop waiting. `close()` reports what it achieved instead;
  see the breaking entry above.)
  `// before: runtime.close({ drainTimeoutMs: 30_000, forceTimeoutMs: 5_000 })` →
  `// after:  runtime.close({ gracePeriodMs: 30_000, forceTimeoutMs: 5_000 })`
- **`STITCH_ERROR_STATUS` gained `APPLICATION_NOT_ACCEPTING` (503).** The kernel
  emitted this code with no entry in the registry, so `isStitchErrorCode()`
  denied it and the `unmappedCode` resolver could not see it. Only an exhaustive
  `satisfies Record<StitchErrorCode, …>` map breaks.
  `// before: { …, INTERNAL_SERVER_ERROR: 'internal' } satisfies Record<StitchErrorCode, string>` →
  `// after:  { …, APPLICATION_NOT_ACCEPTING: 'unavailable' } satisfies Record<StitchErrorCode, string>`
- **`AgentModelDeclaration` is removed — use `AgentModelDescriptor`.** It was a
  bare alias of the same type, so one concept carried two exported names: the
  registry constraint said `AgentModelDeclaration` while `registry.descriptor()`
  returned `AgentModelDescriptor`.
  `// before: defineModelRegistry<Record<string, AgentModelDeclaration>>({ … })` →
  `// after:  defineModelRegistry<Record<string, AgentModelDescriptor>>({ … })`
- **`application.shutdown()` no longer accepts `retryAfterSeconds`.** It is an
  HTTP response concern owned by the managed server resource; the kernel typed,
  validated and then ignored it.
  `// before: app.shutdown({ gracePeriodMs: 0, retryAfterSeconds: 30 })` →
  `// after:  app.shutdown({ gracePeriodMs: 0 })  // managedServerResource({ retryAfterSeconds })`

### Added

- **`AgentRuntimeConflictError` is exported.** It is thrown from `submit()`,
  `resume()`, `recover()` and terminal commit, and could previously only be
  identified by comparing `error.name` to a string.
- **`ActivityTokenBrand` is exported**, so `ActivityProjection` can be
  implemented outside the module that declares it.
- **Every entrypoint declares its maturity.** The getting-started table now
  carries a `Maturity` column — `stable` or `evolving` — and a check refuses a
  published export that has no row or no level. `declaration`, `agent-runtime` and
  `application` are declared evolving (→ ADR 0103).
- **Agent event deduplication is bounded.** The set of already-emitted event ids
  never forgot, so a runtime executing indefinitely grew for the life of the
  process. It now keeps a fixed window.
- **`createApplication({ onResourceFailure })`.** Every failure of a resource's
  own code reports the value it actually threw — `start`, `ready`, `completion`,
  `admission`, `drain`, `close` including the close that runs while rolling a
  failed startup back, and `force` including a resource whose close was already
  invoked and never settled. Previously the kernel caught and discarded the
  cause on several of those, so an operator saw the phase label and nothing
  else. The kernel interrupting its own startup because a shutdown overtook it
  is deliberately NOT reported: nothing failed there, and reporting it buries
  the failure that did. The observer may be `async` — its return type is
  `void | Promise<void>` and a rejection is isolated, where before an `async`
  observer type-checked against `void` and its rejected promise escaped the
  synchronous `try/catch` around the call. A throwing observer cannot break the
  lifecycle it observes, and neither can a slow one: the kernel does not await
  it.
- **`STITCH_ERROR_STATUS` carries every code the framework throws** (→ ADR 0105).
  Five were missing — `WAIT_TIMEOUT`, `WAIT_FAILED`, `DOWNLOAD_NOT_FOUND`,
  `VIEW_HTTP_ERROR`, `OPERATION_NOT_SUCCEEDED` — so `isStitchErrorCode` answered
  `false` for them and `createErrorHook` skipped both the `codeMap` lookup and
  the `unmappedCode` fallback: the code reached the wire in stitchkit's spelling
  as though the project had thrown it, and a consumer who had mapped "every
  framework code" was silently missing five. Completeness is now held by a check
  over the source rather than by review, which is how the fifth was found. This
  widens `StitchErrorCode`; `codeMap` is `Partial`, so nothing has to move —
  unless you wrote `satisfies Record<StitchErrorCode, …>` yourself, which now
  asks you for five more entries.
- **`createSocketIOServer({ peers })` — ship the Socket.IO peers inside one
  artifact.** They are resolved through a variable so a consumer bundling an
  unrelated `stitchkit/server` export never has to resolve them, and no bundler
  can follow that. There was no way back: a consumer who uses this adapter and
  ships a single self-contained file to a machine with no `node_modules` got
  `needs the optional peer "socket.io"` at START-UP, and the only workaround was
  patching stitchkit's built `dist` — which broke whenever the internal layout
  moved. Passing `peers: { server: () => import('socket.io'), bunEngine: () =>
  import('@socket.io/bun-engine') }` puts the literal in the consumer's own
  source, where their bundler sees it. Omitting it changes nothing. Proved as a
  pair in the consumer lane: the injected artifact starts in a directory with no
  `node_modules` under Node and under Bun with auto-install off, and the same
  program without the loaders must fail there.
- **Declared build inputs — the third kind of thing a build reads.** The
  boundary rule separates code from the values of a place; data read while
  building is neither, and a build that reads it undeclared is a function of
  whichever machine happened to have the database. `build.inputs` names a frozen
  export inside the source and pins its bytes with a `sha256:` digest. Absent
  `inputs` means the build reads no data — an answer, not a gap. The other two
  legitimate answers need no field: render at runtime, or generate the bytes as
  a release step.
- **`stitchkit/declaration` — the project declaration schema** (→ ADR 0104). One
  versioned Zod schema for what a repository says about itself, shipped from the
  framework so the project, the scaffolder and whatever binds an artifact into a
  deployment cannot hold different copies of it. `parseProjectDeclaration` refuses
  an unrecognised `schemaVersion` **before** reading any field, so a reader that
  is too old fails closed instead of interpreting a declaration partially.

  It carries `kind`, `identity`, `roles`, `build`, `requires`, `release` and
  `env`. The boundary rule is held by **structure**: there is nowhere in the
  schema that a port, a host, an absolute URL, a machine path, a routing rule or
  a supervision policy must go. A binding is named by the variable that will
  carry it and never valued; a build artefact is a path inside the source; a
  command is argv, no part of which may be an absolute path or carry an inline
  value, and a listener's variables must exist in `env.variables` with matching
  shapes. Every remaining free string is filtered through `namesAMachine` — that
  half is hygiene for known shapes, not a proof: a secret or a hostname written
  as a plain argument is indistinguishable from any other argument, and this is
  not a secret scanner. A role may declare **no listener at all**
  (a queue consumer, a bot, a scheduler), readiness belongs to a role rather than
  to the application, and `drainFloorMs` states how long the *code* needs to
  drain so a supervisor can be checked against it rather than trusted. Migrations
  are declared as bytes — `engine`, `root`, `lockfile` — not as a command to run,
  leaving the admission decision with the side that can see the deployment.

  A project narrows the schema with `safeExtend`, which keeps those checks in
  force. Unknown keys are **refused**, not stripped: a key one reader does not
  recognise is a disagreement between programs that never meet, and discarding
  it silently is how a partially understood declaration becomes a running,
  wrong deployment. `namesAMachine` is exported so a consumer can apply the same
  test. The entrypoint is **evolving**.
- **`createSocketIOServer({ cors })` is optional.** Omitted, Socket.IO emits no
  CORS headers at all — same-origin only, the safe default and one a repository
  can hold without knowing where it will run. Requiring an allow-list forced
  every project to name a foreign origin, which is a value of the place, not of
  the code. A cross-origin browser still passes `cors` exactly as before.

## [0.59.4] — 2026-08-24

### Added

- **Packed-package optional-peer bundle matrix.** The consumer release lane now classifies every
  public export and mixed-barrel feature by runtime target, installed peers, JavaScript bundle and
  declaration budgets, execution policy and missing-peer proof. A new export or accidental
  runtime/type-only peer edge fails with its exact matrix case and package name.
- **Deterministic managed-resource conformance kit.** `stitchkit/testing` now runs a stable
  black-box lifecycle matrix against consumer-owned `ManagedResource` adapters, covering startup
  rollback, readiness/completion wiring, activation, shutdown races and forced cleanup with
  caller-controlled barriers, required disposal and normalized scenario traces.
- **Pull-only application operations integration.**
  `createApplicationOperationalHandlers` composes always-readable status and
  canonical readiness/liveness handlers. The isolated
  `stitchkit/application/opentelemetry` entrypoint maps current application,
  resource, admission, schedule and activity snapshots to fixed observable
  gauges on an injected Meter, without owning an SDK, exporter, polling loop or
  replay/delta state.
- **Executable managed-application migration recipes.** Database partial-start cleanup, observed
  poller completion, queue admission/drain and latest-value operational publishing now have one
  checked-in source that is typechecked and executed against the packed public package. The paired
  guide makes durable claims, transactions, retry/idempotency and provider policy explicitly
  application-owned.

## [0.59.3] — 2026-08-24

### Fixed

- **Bundling peer-free process signal handling no longer requires unused Socket.IO peers.** The
  optional `socket.io` and `@socket.io/bun-engine` modules remain runtime-lazy and are now opaque to
  consumer bundlers, so importing `bindProcessSignals` from `stitchkit/server` works without
  installing realtime dependencies. Explicit Socket.IO use retains its actionable missing-peer
  diagnostic.

## [0.59.2] — 2026-08-24

### Added

- **Provider-neutral managed application kernel.** The server-only
  `stitchkit/application` entrypoint composes a validated resource graph with
  attempted-start rollback, separate readiness and health, process-local
  admission, two-deadline shutdown, post-ready fixed-rate schedules and
  latest-value operational snapshots. `stitchkit/application/grammy` remains an
  isolated optional-peer adapter for injected polling and webhook bots; durable
  jobs, provider policy and deployment stay application-owned.

### Fixed

- **Node port-zero servers no longer expose a Fetch-blocked ephemeral URL.** When the operating
  system allocates a WHATWG-blocked port such as `4045`, `serveNode({ port: 0 })` closes it and
  rebinds before attaching provider lifecycles or returning the managed handle. Explicit ports
  remain application-owned configuration.

## [0.59.1] — 2026-08-23

### Fixed

- **Concurrent provider completion and durable interrupt no longer strand an active run.** The
  terminal path now reconciles after every losing CAS while ownership and fencing remain current:
  it settles from an already-terminal canonical snapshot, or terminalizes a still-owned
  `interrupt_requested` run as interrupted. Only the execution that applies the terminal mutation
  publishes terminal delivery and metrics; canonical winners settle losing tickets without a
  duplicate event. Coalesced successors therefore start after the predecessor settles instead of
  failing behind a stale revision.

### Added

- **Declarative CLI command presentation policy.** `createCli` now accepts a
  `defaultCommand`, exact command-local one-letter `optionAliases` and explicit
  per-command `positionals`. Routing, parsing and generated help share one
  resolved descriptor across native, contract and runtime commands; omitted
  policy retains the existing CLI grammar.
- **Typed native result presentation and successful exit classification.** A
  `defineCliCommand` with declared output may provide post-validation `present`
  and `exitCode` callbacks with the exact inferred Zod output type. Invalid or
  throwing policy becomes a normalized internal failure with no partial success
  output.

## [0.59.0] — 2026-08-23

### ⚠️ Breaking changes

- **Agent runtime drivers now persist a bounded head plus normalized run and admission records.**
  The lifetime `AgentStoredState` aggregate, `state` driver member, archived-message lookup and
  synchronized recoverable descriptors are removed. This keeps each CAS constant-size and lets a
  terminal run retain its canonical assistant independently of product-history compaction.
  `// before: { state: { load, compareAndSwap }, history: { load, loadById, apply }, scanRecoverable }` →
  `// after: { head: { load, compareAndSwap }, runs: { load, loadByAssistantMessageId, loadMany, listActive, save }, admissions: { load, loadByInputMessageId, create }, history: { load, apply }, scanRecoverable }`.
- **Duplicate store results now include the canonical run and optional terminal assistant.** Custom
  `AgentRuntimeStore` implementations must return the assigned run, and must retain its terminal
  assistant when the run is terminal.
  `// before: { outcome: 'duplicate', input, inputMessageId, runId, assistantMessageId, snapshot }` →
  `// after: { outcome: 'duplicate', input, inputMessageId, runId, assistantMessageId, run, assistant, snapshot }`.

### Fixed

- **Duplicate terminal submissions survive physical history compaction.** Durable receipts now
  return the canonical run and retained terminal assistant, so admission events and ticket results
  never fall back to a pending placeholder or fail because the product history deleted old rows.

## [0.58.0] — 2026-08-22

### ⚠️ Breaking changes

- **Default history projection now rejects invalid chronology.** Completed assistant records before
  the first user message and assistant records with unmatched tool calls/results are omitted with an
  inspectable decision instead of being forwarded to the provider. Opt into the former leading
  behavior only when the provider contract permits it.
  `// before: projectAgentHistory(messages)` →
  `// after: projectAgentHistory(messages, { leadingAssistant: 'allow' })`.
- **Operator events redact `internalCause` by default.** Raw provider/tool failures now require an
  explicit operator-only opt-in; product delivery remains redacted.
  `// before: createAgentObservability({ write })` →
  `// after: createAgentObservability({ write, includeInternalCause: true })`.

### Added

- **Complete context/model mechanics.** `selectAgentHistory()` performs explainable whole-turn
  budgeting; detailed history projection reports omissions; model registries expose availability,
  versioned discovery snapshots and freshness validation; optional runtime model preflight runs
  before durable input admission.
- **Bounded compaction, delivery and race contracts.** Compaction conflicts can recompute from a
  fresh snapshot within `maxAttempts`; durable events have stable IDs and cursor gap detection;
  bounded event sinks isolate transport failure; `stitchkit/testing` exports named bounded barriers
  and exact traces exercised by packed Bun/Node consumers.
- **Distributed fencing refinement.** Run acquisition increments an optional monotonic
  `fencingToken` carried through managed tool context and checkpoint/terminal CAS without moving
  lease ownership into core.

## [0.57.0] — 2026-08-22

### ⚠️ Breaking changes

- **Agent-store duplicate results persist the complete admission identity.** Durable
  `AgentRuntimeStore` implementations must return canonical `input`,
  `inputMessageId` and `assistantMessageId` beside `runId`; this lets duplicate
  and coalesced admission receipts project the actual records even after compaction,
  without rereading adapter internals.
  `// before: { outcome: 'duplicate', runId, snapshot }` →
  `// after: { outcome: 'duplicate', input, inputMessageId, runId, assistantMessageId, snapshot }`.
- **`AgentRuntimeEvent` adds an `admission` variant and its assistant projection may
  be terminal.** Exhaustive publisher switches must handle the post-commit event;
  duplicate submission projects the already persisted assistant message when one
  exists, rather than inventing a pending placeholder.
  `// before: switch (event.type) { case 'run-state': ... }` →
  `// after: switch (event.type) { case 'admission': persistProjection(event); ... }`.

### Added

- **Framework-owned agent persistence reducer.** `createAgentRuntimeStore()` accepts
  one coherent transaction driver for state load/CAS, canonical history mapping and
  paged recovery scan. Run transitions, revisions, collision checks, idempotency,
  coalescing, terminal mapping and compaction stay inside Stitchkit; the memory store
  uses the same reducer. `runAgentStoreConformance()` is available from
  `stitchkit/testing`, with an executable Prisma/PostgreSQL reference fixture outside
  the published package.
- **Projection-complete admission and recovery.** Admission receipts and post-commit
  events carry the canonical input, assigned run and pending assistant projection.
  Checkpoint/terminal events carry provenance-aware partial/final metrics, and
  `runtime.recover()` performs bounded startup scans with queued-resume/acquired-skip
  defaults and per-run outcomes.

- **`createErrorHook` can declaratively map unmapped framework codes.** Set
  `unmappedCode` to one wire-code or a `(code: StitchErrorCode) => wireCode`
  resolver; explicit `codeMap` entries still win, project-owned codes still
  pass through unchanged, and omitting the option preserves the prior behavior.

## [0.56.5] — 2026-08-22

### Added

- **Agent runtime publishers receive ordered live reasoning events.** The managed
  loop now emits transient `reasoning-start`, `reasoning-delta` and
  `reasoning-end` events with runtime epoch/sequence identity and an optional
  validated provider envelope. Applications can preserve live reasoning UI
  without owning a second stream loop; checkpoints remain the durable source.

## [0.56.4] — 2026-08-22

### Fixed

- **Agent runtime close now drains before forcing shutdown.**
  `runtime.close({ drainTimeoutMs, forceTimeoutMs })` first closes process-local
  admission and lets active runs settle naturally for the drain budget. Only an
  expired drain aborts them with reason `shutdown`; the additive force budget
  then bounds settlement of a non-cooperative model or tool. Calling `close()`
  without a drain budget retains immediate abort-and-settle behavior.

## [0.56.3] — 2026-08-22

### Added

- **Agent admission exposes stable application identity.** `runtime.submit({ recordIds })` accepts
  optional caller-provided input/run/assistant record IDs and its ticket adds an `admission` promise
  with the actually assigned run, assistant and snapshot identity. Accepted-response transports can
  return durable placeholders immediately, including the existing successor identity after
  pending-input coalescing, without observing store internals or predicting `generateId()` order.

### Fixed

- **Agent admission rejects canonical identity collisions.** The reference store refuses a new
  assistant ID that could overwrite an existing message or another run's assistant, while
  coalescing ignores the discarded proposal. Runtime ticket deduplication also uses nested identity
  maps, so arbitrary non-empty conversation and idempotency strings cannot alias each other; the
  new optional admission promise is internally observed so existing `accepted`/`result` consumers
  do not gain an unhandled rejection path.

## [0.56.2] — 2026-08-22

### Added

- **Optional server-only agent application runtime.**
  `stitchkit/agent-runtime` composes a Zod-first engine protocol, one aggregate
  CAS store boundary, provider-valid history, prompt budgets, typed model
  registry, stream-first AI SDK loop, strict keyed coordination, managed-tool
  fencing, stable delivery events and agent-run observability. The low-level
  `mountAgent` path remains independent. OpenRouter integration is isolated at
  `stitchkit/agent-runtime/openrouter`, so neutral imports do not resolve its
  optional peer.
- **Mature-consumer parity policies for the agent runtime.** Pending inputs can
  coalesce into one durable successor run; `prepareStep`, named custom stop
  conditions and inactivity timeout are managed by the loop; structured system
  instructions preserve provider cache metadata; history accepts an async
  multimodal file resolver; and stable tool events include JSON-safe input and
  result payloads without exposing internal failures.

## [0.56.1] — 2026-08-21

### Added

- **Opt-in structured HTTP cancellation events.**
  `createObservability({ request: { includeCancelled: true, ... } })` emits a
  `RequestEvent` with `outcome: 'cancelled'`, `ok: false` and status `499` for a
  confirmed client disconnect. The flag defaults to `false`, so existing sinks
  do not receive a new row class after upgrading.

### Fixed

- **A client-closed HTTP request is no longer an internal server error.** When
  the request signal is aborted and the thrown value is its `AbortError` or
  preserves the exact abort reason through a bounded, cycle-safe `cause` chain,
  Bun and Node/srvx now finish the access record as `499` at `info`, without
  `INTERNAL_SERVER_ERROR`, `console.error`, request-error audit fields or project
  `onError`. Framework JSON body reads also interrupt a pending bounded stream
  read on mid-upload disconnect instead of hanging or parsing partial JSON.
  Internal `AbortError` values on an active request remain 500s, and `499`
  remains a transport outcome absent from OpenAPI.
- **`createErrorHook` accepts a partial code map.** `codeMap` was
  `Record<StitchErrorCode, …>`, so every code a release adds broke compilation
  for every project that translates codes at all — 0.56.0's seven `FILE_*`
  codes being the most recent. It is now
  `Partial<Record<StitchErrorCode, …>>` and an unmapped code travels as itself,
  the same way a code the project threw on its own always has. Exhaustive maps
  are unaffected.

## [0.56.0] — 2026-08-21

### ⚠️ Breaking changes

- **Surface manifests are version 2 and model tool projections separately from
  canonical operations.** `operation.tools` could not represent role-selected
  MCP surfaces, different Agent/CLI selections or advertised `extend` schemas.
  `ConformanceTransport` also adds `REALTIME`, so exhaustive transport records
  must handle it. The old generic projection types are replaced by reachable
  transport-specific configuration: one global `SurfaceMcpPreparation`, named
  plain `SurfaceToolDefinition` selections, `SurfaceAgentProjection`, and a
  plain CLI selection. The peer-free `SurfaceRuntimeToolDefinition` remains the
  canonical manifest descriptor.
  `// before: manifest.operations[0].tools.MCP` →
  `// after: manifest.toolSurfaces.find((s) => s.transport === 'MCP' && s.surface === null)?.tools`;
  `// before: mcpSurfaces: { admin: { services, extend } }` →
  `// after: mcpSurfaces: { admin: { services } }, mcpPreparation: { extend }`.
- **The framework error-code registry includes safe managed-file failures.**
  Exhaustive `Record<StitchErrorCode, …>` maps must add `FILE_INVALID_PATH`,
  `FILE_OUTSIDE_ROOT`, `FILE_NOT_FOUND`, `FILE_NOT_REGULAR`,
  `FILE_INSPECTION_REJECTED`, `FILE_TOO_LARGE` and `FILE_EXISTS`. Raw managed
  download/upload failures now include a stable `[CODE]`; unexpected IO remains
  scrubbed as `INTERNAL_SERVER_ERROR`.
- **`ScopedAuthHook` is now a canonical, nominal capability.** Hand-written
  structural functions are no longer assignable; create hooks with
  `createAuthHook`, then combine domains with `composeAuthHooks` so runtime scope
  ownership and inferred context cannot drift.
- **Managed-file inspectors now run on reads and have a finite default
  deadline.** Existing write-only inspectors may now see reads without a
  `declaredMediaType`; make inspection read-aware and idempotent, and set
  `inspectionTimeoutMs` explicitly when 15 seconds is not the right budget.
  `// before: inspect: ({ declaredMediaType }) => inspectDeclaredType(declaredMediaType!)` →
  `// after: inspect: ({ prefix, declaredMediaType, signal }) => inspectBytes(prefix, { declaredMediaType, signal })`.
- **Direct contract-backed async-operation binding requires a wire-stable ID
  schema (`z.input` equals `z.output` and parsing has no transform, coercion,
  default or overwrite).** Even a same-type transform cannot be reused as the
  follow-up wire input because direct adapters would parse it twice. Use adapted
  binding with a canonical parsed `id` and explicit `inputFor` adapters.
  `// before: binding: 'direct' with z.string().transform(Number)` →
  `// after: binding: 'adapted', id, adapters: { idFromStart, inputFor }`.

### Added

- **Existing-transport realtime binding.** `bindRealtimeClient` adds the same
  Zod event/ack validation and typed `request()` API to an existing Stitchkit
  Socket.IO transport without opening or lifecycle-owning another connection.
  `createRealtimeClient` now composes that one binding path.
- **Transport-projected and realtime conformance.** Manifest v2 snapshots
  explicit HTTP/MCP/Agent/CLI topology, finite named MCP surfaces, mounted
  presentation digests and named realtime contracts. `REALTIME` probes carry
  structured rejection fields and share one absolute setup/invoke/teardown
  deadline; fixtures and observed topology remain application-owned.
- **Multiple auth-domain composition.** `composeAuthHooks` routes only to owners
  of the selected scope, stages contributions until every owner succeeds,
  rejects cross-owner field collisions and derives the combined handler context.
- **Managed-file ownership and read inspection.** `createRoot: true` can create
  one final owned root below an existing trusted parent. Bounded inspection now
  applies to reads and writes, receives cancellation plus a finite
  `inspectionTimeoutMs`, and cannot replace measured path/size.
- **Canonical async-operation contracts and adapters.**
  `defineAsyncOperationContract` declares the standard start/status/wait plus
  optional cancel/result/artifacts HTTP vocabulary from one Zod-first config.
  Existing contracts with start snapshots or distinct follow-up envelopes bind
  through typed `idFromStart` and `inputFor` adapters whose outputs are parsed at
  the named capability boundary.

## [0.55.0] — 2026-08-20

### ⚠️ Breaking changes

- **`implementRemote` moved from `stitchkit/tools` to the peer-free
  `stitchkit/remote` entrypoint.** The broad tools barrel eagerly owns MCP and
  Agent surfaces; importing it solely for an HTTP proxy pulled their optional
  SDKs into thin CLI bundles. There is one canonical export and no compatibility
  alias. `// before: import { implementRemote } from 'stitchkit/tools'` →
  `// after: import { implementRemote } from 'stitchkit/remote'`.
- **Managed local-file tools now require one bound `ManagedFileBoundary`; raw
  host roots and paths are gone.** Download results are canonical relative
  `ManagedFileRef` values (`mediaType`, not `mimeType`), upload callbacks receive
  bounded `{ ref, bytes }`, and view-file takes `files` instead of `baseDir`.
  This makes containment, streaming limits and atomic cleanup one framework
  invariant instead of consumer convention.
  `// before: defineDownloadTool({ defaultDir, dirFromInput, ... })` →
  `// after: defineDownloadTool({ files: await createManagedFileBoundary({ root }), pathFromInput, ... })`;
  `// before: defineUploadTool({ upload: (path) => upload(path), ... })` →
  `// after: defineUploadTool({ files, upload: ({ ref, bytes }) => upload(bytes), ... })`;
  `// before: defineViewFileTool({ baseDir, ... })` →
  `// after: defineViewFileTool({ files, ... })`. The same config cut applies to
  raw `mountDownload`, `mountUpload` and `mountViewFile`.
- **Auth predicate returns are now strict.** Only `false`, `true`, or a validated
  plain-object context contribution is accepted; legacy `undefined`, `null`,
  numeric/string falsy values and exotic objects now throw a stable framework
  error instead of being treated as authorization success.
  `// before: rule: async () => undefined // accidentally passed` →
  `// after: rule: async () => true // explicit pass, or false to deny`.
- **The low-level `SocketIOClient` structural contract gained required
  `emitWithAck`.** It is the native acknowledgement capability used by
  `RealtimeClient.request`; structural mocks/adapters that implement the whole
  low-level handle must provide it. Prefer narrow `Pick` mocks when only one
  capability is under test.
  `// before: const socket: SocketIOClient<S, C> = { connect, disconnect, on, emit, onConnectionChange, connected }` →
  `// after: const socket: SocketIOClient<S, C> = { connect, disconnect, on, emit, emitWithAck, onConnectionChange, connected }`.

### Added

- **Typed realtime request-response acknowledgements.** `RealtimeClient.request`
  is available only for events with an `ack` schema, infers the event tuple and
  validated response, uses Socket.IO's native `timeout().emitWithAck()`, rejects
  immediately while disconnected, and distinguishes stable timeout,
  disconnect, and invalid-ack classes. Invalid acks retain the existing
  `acknowledgement` / `onRejected` path. Long jobs and streaming remain separate
  correlated events, not an RPC layer.
- **CLI help now names accepted positional arguments.** Per-command usage and
  argument rows derive required/optional positional forms from the same schema
  order used by argv parsing, for both contract-derived and native commands;
  boolean fields remain flag-only.

- **Async auth context contributions.** Sync/async auth rules may return typed
  fields from their authorization lookup; `AuthScopes` derives required versus
  optional guarantees and one atomic safe merger protects runtime-owned keys.
- **Ordered lifecycle composers.** `composeLifecycleHooks` and
  `composeToolLifecycle` preserve existing short-circuit, fallthrough,
  transformation, error and cancellation semantics without a middleware engine.
- **Transport conformance kit.** `stitchkit/testing` now builds deterministic
  topology/schema manifests, compares real discovery and runs bounded explicit
  HTTP/MCP/Agent/CLI probes without owning application startup or credentials.
- **Managed file boundary.** Peer-free `stitchkit/files` provides opened-handle
  capped reads, abort-aware streaming writes, atomic reject/replace commits,
  bounded content inspection and transport-safe `ManagedFileRefSchema` values.
- **Composable async-operation protocol.** Runtime-only descriptors and
  contract-backed binders link start/status/wait with optional
  cancel/result/artifacts while application storage, queues, transitions and
  resource authorization remain explicit. Wait now uses one monotonic absolute
  deadline; HTTP, MCP and Agent forward cancellation, and CLI accepts an
  explicit caller signal.

### Fixed

- **Async-operation `wait` now honours its own capability identity.** A
  configured `scopes.wait` reaches authorization, and lifecycle/audit action is
  consistently suffixed as `<operation>.wait`, matching status/cancel/result.
- **Contract-backed async-operation keys are schema-compatible at compile
  time.** Follow-up inputs must match the start output type and wait output must
  match status; runtime identity checks remain a defence for untyped calls and
  now name the failing capability plus the shared-instance requirement.
- **Runtime-owned context names cannot be shadowed by route params.** The shared
  reserved set now also filters `files`, `signal` and `mcp`; routes using those
  parameter names must rename them because those fields belong to the transport
  context.

- **CLI `--wait` no longer reports a terminal domain failure as success.** An
  optional `CliWaitConfig.failed(result)` predicate stops polling, emits a
  structured `WAIT_FAILED` error with the terminal payload in `details.result`,
  and returns a non-zero exit. It is checked before `done`, including on the
  initial result; transport errors and `TIMEOUT` keep their existing codes.
- **Unix listener regular-file errors now name the safe next step.** Stitchkit
  still refuses to unlink a non-socket path, but the error explicitly suggests
  manual removal when the file is known debris.
- **`--json` now compacts structured failures as well as successes.** Success
  remains on stdout, failure remains on stderr, and either is one
  newline-terminated JSON record for line-oriented scripts. Default output
  remains pretty-printed; progress and CLI usage diagnostics remain plain text.

## [0.54.0] — 2026-08-20

### Added

- **Typed MCP call metadata on managed application context.** Contract and
  runtime-tool handlers, lifecycle, tool hooks and runtime-tool factories can
  read the same optional `context.mcp: McpCallContext` populated by the real
  HTTP/stdio SDK path. It includes the protocol era/method/tool, validated
  protocol/client information and multi-round fields. MCP `clientInfo` remains
  self-reported attribution — never auth, RBAC or tenant identity.
- **Managed generic native tool definitions.** `defineWaitTool`,
  `defineDownloadTool` and `defineUploadTool` produce ordinary typed
  `runtimeTools` for MCP and Agent, with stable identity, Zod validation,
  lifecycle/hooks, cancellation and unified introspection. Existing
  `mountWait` / `mountDownload` / `mountUpload` remain deliberate raw MCP
  adapters over the same neutral mechanics.
- **Managed multimodal view-file definition.** `defineViewFileTool` gives
  protected MCP and Agent surfaces one Zod-first operation with lifecycle,
  hooks, cancellation and default multimodal presenters. Managed and raw
  `mountViewFile` paths now share one SSRF/path-safe batch core, one total 20 MB
  budget and honest per-item failures; the raw mount keeps its content-only MCP
  envelope.
- **Pathless runtime tools on CLI.** `createCli({ runtimeTools })` executes
  definitions that explicitly include `'CLI'` through the same canonical tool
  runner, context, lifecycle/hooks, validation, collisions and introspection as
  contract commands. The undefined runtime exposure default remains MCP+Agent,
  and a runtime-only CLI needs neither MCP nor AI peers.
- **Typed CLI-only native commands.** `defineCliCommand` composes executable
  management commands with managed commands in one help/router/error boundary
  without inventing tool identity or exposing them to MCP/Agent. The new
  `resolveAuth` and dynamic surface factories keep version, selected native
  commands and static help credential-free and lazily construct managed state.
- **Explicit stdio MCP signal lifecycle.** `bindStdioProcessSignals` owns one
  close-only `SIGINT`/`SIGTERM` chain, listener cleanup, phased error reporting
  and truthful default-disposition escalation on a later signal. It installs
  nothing implicitly, invents no force/grace result and never calls
  `process.exit()`.

## [0.53.2] — 2026-08-19

### Fixed

- **`createCli` reads piped stdin only for a REQUIRED unset field.** It used
  to await stdin for the *first* unset non-boolean field even when that field
  was optional — and in an agent's shell stdin is routinely an open pipe with
  no EOF, so a plain `app cmd --json > file` on a command with optional
  arguments hung forever. Commands whose remaining unset fields are all
  optional now never touch stdin. Reported by a consuming project's CLI
  (reproduced with `< /dev/null` finishing in 0.7 s while the same call hung
  without it).
- **CLI output is written synchronously — no more 64 KB truncation.** The
  default stdout/stderr writers used the async `process.stdout.write`, and
  the `process.exit` right after a print cut anything past the pipe buffer at
  exactly 65536 bytes. The defaults now `writeSync` to the fd (with the async
  writer as a fallback), so a payload of any size survives exit.

## [0.53.1] — 2026-08-18

### Fixed

- **`ApiError.is` is brand-based — the `ApiError → AppError` conversion in
  `implementRemote` works across build chunks.** The published dist carries
  `ApiError` in both the browser and the server chunk; the old `instanceof`
  check never matched an instance from the other chunk, so the conversion
  branch was dead and **every remote failure flattened to
  `INTERNAL_SERVER_ERROR`** with a raw "unhandled error" log — differentiated
  consumer exit codes were unreachable. `ApiError.is` now checks
  `Symbol.for('stitchkit.ApiError')`, exactly as `AppError` has since ADR
  0032 (this also covers mixed-version graphs). Reported and diagnosed by a
  consuming project's CLI.
- **`transformArgs` errors are normalized too** — the hook now runs inside the
  same try as the forwarded call, so an `ApiError` thrown while transforming
  (e.g. an upload through the same client) converts instead of leaking raw.
- **`AppError` carries an optional `traceId`** (additive 6th constructor
  parameter) and the `implementRemote` conversion preserves the `ApiError`'s
  `x-request-id` trace — it no longer vanishes at the boundary. `toJSON()` is
  unchanged: the trace stays metadata, not envelope.

## [0.53.0] — 2026-08-18

### ⚠️ Breaking changes

- **Realtime `emit` reports acceptance: its declared return type is now
  `boolean`, not `void`** — `true` = handed to the transport (not a delivery
  guarantee), `false` = dropped because the browser client was disconnected.
  Every *call site* keeps compiling and behaving identically (a
  boolean-returning function is assignable wherever a void one was expected);
  what breaks is the reverse direction — **code that implements or mocks**
  `SocketIOClient`, `RealtimeClient`, `ValidatedRealtimeSocket` or the
  `RealtimeServer` emit surface with a void-returning `emit`. The previous
  signature let a caller wait out a full response deadline on a message that
  was silently never sent.
  `// before: emit: () => {}` → `// after: emit: () => true`
  Server-side emits always return `true` (an empty room is not a drop).

### Added

- **Unix domain sockets are a first-class transport.**
  `createServer({ unix: '/run/app.sock' })` (or `{ path, mode }` to tighten
  the socket file mode — `0o600` when access to the socket is the credential)
  listens on a socket file instead of TCP; `unix` is mutually exclusive with
  `port`/`hostname`. Stale-socket hygiene is built in: a socket file left by a
  killed process is probed and reclaimed, while a live listener, another
  user's socket, or a plain file at the path fail loudly instead of being
  unlinked. A clean shutdown removes the file. On the client,
  `createHttpClient({ unix })` dials the same door with the full typed client
  (Bun runtime; `baseUrl` stays the path/prefix source). The Socket.IO
  lifecycle cannot mount on a unix listener (socket.io clients dial TCP only),
  and `stitchkit/node` does not offer `unix` (srvx always resolves a numeric
  port — no half-support). New exported type: `UnixListenConfig`. The first
  consumer had to drop to `createHandler` + hand-rolled `Bun.serve({ unix })`
  and raw `fetch` for exactly this.
- **Typed handshake identity gate** —
  `createSocketIOServer({ handshake: { schema, verify? } })` Zod-validates
  `socket.handshake.auth`, runs an optional (async-safe) `verify`, and puts the
  result into `socket.data` typed end-to-end: through the handle,
  `bindRealtimeServer`, and into `connection.raw.data` at `onConnection`. A
  throwing/`null` verify rejects before the connection handler with
  `err.data.code === 'handshake_rejected'` (a thrown error's raw message is
  logged server-side and never crosses to the unauthenticated peer).
  Registered as the first
  middleware, so app `io.use(...)` gates see typed data. New exported type:
  `SocketIOHandshakeConfig`. The consumer that asked had `String(raw.data.x)`
  coercions scattered across five files. (ADR 0079)
- **`onConnectError` on the Socket.IO client** — handshake/connection failures
  (`connect_error`) are now observable, with `terminal: true` marking a
  rejection socket.io will not retry (a handshake-gate rejection is terminal —
  the previous wrapper left the client silently dead with `connect()`
  swallowed by the idempotence guard). On a terminal error the connection
  intent resets, so rotate-the-token → `connect()` recovers and re-reads a
  function-form `auth`.
- **`onDroppedEmit` on the Socket.IO client** — one central observer for every
  emit dropped while disconnected (including the lazy-load window right after
  `connect()`), complementing the new `boolean` return of `emit`.

## [0.52.0] — 2026-08-17

### Added

- **`createScopedImplement(...).declare(contract)(handlers)`** — contextually
  typed handlers WITHOUT binding, for the registry path where binding happens
  once in `createScopedImplementRegistry`. The first registry adopter had to
  hand-write this exact helper to keep its service files typed; a stray or
  missing handler now fails at the declaration, where the author is, not at the
  faraway registry bind.

### Fixed

- **Registries accept the same prefix under different scopes.** The fail-first
  duplicate check keyed on the prefix alone and rejected a legal,
  mounted-in-production shape — two contracts sharing a prefix whose group
  scopes are separated by `scopePrefixes` (an `activity` pair for `project` and
  `admin`). It now keys on (scope, prefix); a same-scope duplicate still fails
  at construction, and the error names the scope. A consumer's six services no
  longer have to live outside the registry in a hand-maintained block.

## [0.51.0] — 2026-08-17

### Added

- **The scope map derives from the auth hook.** A rule may take the form
  `{ rule, inject }` where `inject(identity, ctx)` returns the fields the scope
  contributes; the hook merges them into the context, and
  `createScopedImplement<AuthScopes<typeof hook>>()` consumes the derived map —
  one declaration fills the context and types the handlers, so the map cannot
  drift from the hook. A `'public'` rule's fields come out optional (public
  admits the anonymous caller; it still resolves and injects the logged-in one).
  A rule whose type merely ADMITS `'public'` (a union) also derives optional
  fields, and `inject` must be synchronous — a thenable is a compile error and a
  runtime throw, since merging a Promise would merge nothing. Requires the
  identity generic to be inferred; the hand-written map stays as the fallback.
  → ADR 0078
- **`listContractToolNames(contracts)`** (`stitchkit/tools`) — the tool-name
  baseline straight from contracts. Names, kinds and exposure are deterministic
  contract facts, so a surface snapshot no longer needs stub services — or the
  untyped `createImplement<RuntimeContext>()` escape factory a consumer kept
  around to build them. Entry-for-entry equal to `listToolNames` over the
  implemented services — structurally (both read only the mounted method
  definitions) and pinned by a deep-equality test.
- **Registry results carry their keys.** `implementRegistry`,
  `createImplementRegistry` and `createScopedImplementRegistry` still return the
  mount-ordered `ServiceDef[]`, and the same services now also ride under
  `.byKey`, typed by the registry's literal keys (`KeyedServices`). The property
  is **non-enumerable**, so `Object.keys` / `Object.values` / spread of the
  array are byte-identical to before. Keys are load-bearing where a consumer
  filters its tool surface per caller; dropping them forced a silent
  hand-rebuilt prefix lookup.

### Fixed

- **The deployment guide documents the composite `ShutdownTarget`.**
  `bindProcessSignals` always accepted any `Pick<ManagedServerHandle,
  'shutdown'>`, but the guide never showed a multi-domain shutdown composing its
  parallel drains under the binding's signal machine — the first consumer with
  one read the primitive as transport-only and kept a hand-written machine. The
  guide now shows the composite target, the application-side hard-exit timer
  (`process.exitCode` cannot fire while a stuck resource holds the event loop),
  and an explicit "when NOT to use" list.

## [0.50.0] — 2026-08-17

### ⚠️ Breaking changes

- **`createContractFactory<Scope>()` now holds the per-endpoint `scope` to the
  same union.** The contract-level scope was typed since the factory shipped,
  while a per-endpoint override stayed a free string — exactly where overrides
  are densest. A typo there minted a scope no auth rule matched, surfacing as a
  fail-closed runtime throw on the first request instead of a compile error.
  Plain `defineContract` is unchanged: its endpoint `scope` stays a free string.

  ```ts
  const { defineContract } = createContractFactory<'public' | 'user' | 'admin'>()
  // before: compiled, then threw `no rule for scope "admn"` at request time
  // after:  Type '"admn"' is not assignable to type
  //          '"admin" | "public" | "user" | undefined'. Did you mean '"admin"'?
  defineContract({ prefix: 'posts', scope: 'user' }, {
    purge: { method: 'DELETE', path: '/all', desc: 'Purge', scope: 'admn', output },
  })
  ```

- **A `defineErrors` registry that already declared a `message` now sends it.**
  The key was accepted before (excess-property checking does not fire through a
  `const` generic) and silently ignored, so such a code put its own name on the
  wire; it now puts the declared text there — on HTTP, and on the tool path for a
  code that declares no `details` schema (its model-facing `details` is filled
  with `{ message }`). Registries that declare no `message` are unaffected.

  ```ts
  const { errors } = defineErrors({ GONE: { status: 410, message: 'Long gone' } })
  // before: errors.GONE().message === 'GONE'      — the key was ignored
  // after:  errors.GONE().message === 'Long gone'
  // tool envelope, before: { error: 'GONE', details: { message: 'GONE' } }
  // tool envelope, after:  { error: 'GONE', details: { message: 'Long gone' } }
  ```

### Added

- **`defineErrors` definitions accept a `message`.** Declare a code's text once
  beside its status instead of repeating it at every `throw`; a per-call
  `message` still wins, and a code without one keeps falling back to the code
  itself. `definitions[code].message` is readable by a `code` variable. The text
  reaches HTTP and the typed client; the model-facing tool envelope gains no
  `message` field, but a code with no `details` schema still delivers it as
  `details.message` — the guide tabulates both halves and tests pin them. `hint`
  is intentionally not accepted: it would duplicate against a surface-wide
  `ErrorHintFn`. → ADR 0077
- **`createScopedImplement<Scopes>()`** (`stitchkit/server`) — one scope→context
  map for the application, and every handler is typed by its endpoint's
  **effective** scope (`endpoint.scope ?? contract scope`) instead of one
  superset context that promises a `userId` a `public` handler never receives.
  A contract may mix scopes across its endpoints; a scope outside the map is a
  compile error naming that scope. The map is type-only — there is no runtime
  argument and no cast at the call site. A field of another scope degrades to
  `unknown` rather than erroring on access (`RuntimeContext` keeps its index
  signature), so it can no longer pose as a typed value. → ADR 0075
- **`createScopedImplementRegistry<Scopes>()`** (`stitchkit/server`,
  `stitchkit/node`) — the registry form of the same map, so moving from a hand-written
  service list to one contract registry no longer costs per-scope typing. Missing,
  extra and endpoint-incompatible entries fail exactly as in `implementRegistry`.
- **`bindProcessSignals(handle, options)`** (`stitchkit/server`, `stitchkit/node`) —
  the signal state machine every application was rewriting, as one explicit opt-in
  call. The first signal runs `onShutdown` then one `shutdown()`; a later signal
  forces **that** chain (the only channel a running shutdown has, since its options
  are parsed once), while signals delivered in the same turn as the first are not
  counted so a supervisor sending two at once does not collapse the grace period.
  A signal during asynchronous preparation is no longer lost, and a failing
  preparation no longer cancels the shutdown. Failures are routed by phase through
  `onError('prepare' | 'shutdown' | 'complete', …)`, and nothing escapes into a
  signal handler. The signal after the force re-delivers itself so the default
  disposition applies — best-effort, since another listener in the process would
  swallow it, which is reported through `onEscalationBlocked`. The framework
  registers no listener of its own and never calls `process.exit` — set
  `process.exitCode` in `onComplete`. → ADR 0076
- **`createMultipartStream<Ctx>()`** and **`createScopedImplement(...).stream(scope, …)`**
  (`stitchkit/server`, `stitchkit/node`) — a streaming multipart handler can finally
  read the context its application injects. `defineMultipartStream` pinned the loose
  `RuntimeContext`, so `createImplement<Ctx>()` never reached a streaming handler
  either. The scoped form requires the endpoint to declare its own `scope` and
  accepts only that literal. Plain `defineMultipartStream` is unchanged.

## [0.49.2] — 2026-08-15

### Fixed

- Published guide and generated agent documentation no longer freeze a stale
  test count, and a regression guard rejects removed split-ownership server
  lifecycle snippets from current-facing docs. Historical before/after migration
  examples remain isolated in the upgrading guide.

## [0.49.1] — 2026-08-15

### Added

- Managed shutdown options now include `forceTimeoutMs` (default `5_000`) so a
  runtime that cannot confirm destructive transport closure rejects within an
  explicit bound instead of leaving the shared shutdown Promise pending.

### Fixed

- Forced Bun WebSocket shutdown now retains every tracked socket until Bun's
  server-side `close` callback. The result no longer manufactures a physical
  zero by clearing its tracker, and the stopped listener is verified separately
  from Bun 1.3.14's non-settling post-upgrade `stop(true)` Promise.
- Realtime or graceful-runtime close failures now run forced transport cleanup
  before rejection. If cleanup also fails, both errors remain available instead
  of masking the original phase failure.
- Exact-SHA GitHub CI now runs the real Next.js 16.3 production SSR retry smoke
  before packing release artifacts, and the managed-shutdown subprocess proves
  that a second real OS signal forces the existing lifecycle chain.
- The raw WebSocket composition example and canonical starter now pass the full
  managed Socket.IO handle without manually mounting its route or splitting
  shutdown ownership.

## [0.49.0] — 2026-08-15

### ⚠️ Breaking changes

- **Bun `createServer()` and Node `serveNode()` now return managed handles.**
  The server owns admission, accepted HTTP drain, Socket.IO/raw WebSocket
  closure and one deadline-bounded runtime stop. The runtime-specific instance
  remains under `.runtime`; shutdown uses the shared result-bearing method.
  `// before: server.stop(); await socket.io.close()` →
  `// after:  await server.shutdown({ gracePeriodMs: 30_000 })`
- **Socket.IO is mounted through the full `socket` handle.** This gives the
  server one owner for route, WebSocket/Node attachment and closure. For a raw
  Bun lane, keep the composed `websocket` handler and pass `socket` beside it.
  `// before: createServer({ websocket: socket.websocket, rawRoutes: [socket.route] })` →
  `// after:  createServer({ socket })`
- **Bun native `routes` are removed from `BunServerConfig`.** Native routes run
  before the Fetch handler and bypass managed admission. Move them to explicit
  framework routes.
  `// before: createServer({ routes: { '/health': () => Response.json({ ok: true }) } })` →
  `// after:  createServer({ rawRoutes: [{ method: 'GET', path: '/health', handler: () => Response.json({ ok: true }) }] })`
- **Socket.IO handshake policy moves out of the Node-shaped passthrough.** The
  shared policy now receives a Web `Request` and is composed with shutdown
  admission on both Bun and Node.
  `// before: createSocketIOServer({ serverOptions: { allowRequest: (req, done) => done(null, allowed(req)) }, ... })` →
  `// after:  createSocketIOServer({ allowRequest: (request) => allowed(request), ... })`

### Added

- Added Zod-first shutdown option/status/result schemas, live status counters,
  literal Promise idempotency, shared deadline/AbortSignal semantics and clean
  versus forced evidence for Bun and Node.

### Fixed

- Ky retries inside Next.js 16 SSR now bypass a memoized first-attempt rejection
  only from the second attempt onward. The first attempt keeps Next fetch
  memoization; retry calls preserve Ky's request fields and future `init`
  extensions while materializing URL + init so the current signal survives
  Next 16.3's Request-merge stage and reaches its dedupe boundary.
- Managed Node servers now force the `srvx/node` adapter, disable srvx's hidden
  process-signal lifecycle and destroy tracked upgraded TCP sockets on a forced
  shutdown. Socket.IO remains the sole graceful close owner when attached.

## [0.48.1] — 2026-08-14

### Added

- Added `implementRegistry` / `createImplementRegistry` so one literal contract
  registry type-checks the complete backend implementation registry.
- Added `stitchkit/testing` with in-process generated clients over a real Fetch
  handler, including scoped, multipart, cancellation and error-correlation paths.
- Added immutable observability status counters and a final drain report from
  `close()` for readiness, metrics and shutdown diagnostics.
- Added a one-argument `buildMcpServer(config)` form for no-auth MCP servers.

### Fixed

- Bun `ConnectionRefused` fetch failures now follow the configured safe HTTP
  retry budget for allowed methods; domain errors, HTTP responses,
  cancellation and timeouts retain their existing semantics.
- Raw-route construction now fails first on exact/shape duplicates and fully
  shadowed later routes while preserving legal specific-before-wildcard order.
- Strict MCP schema guidance now distinguishes arbitrary JSON (`z.json()`) from
  a genuinely unrepresentable unknown presentation value.

## [0.48.0] — 2026-08-14

### ⚠️ Breaking changes

- **Generated HTTP request options move to `.withOptions`.** The optional second
  positional parameter conflicted with callback contexts supplied by
  `react-query-kit` and TanStack Query. Ordinary methods now contain only
  contract variables and can again be passed directly as `mutationFn` or
  `fetcher`; imperative cancellation uses the callable's explicit method.
  `// before: api.create(args, { signal }); api.health({ signal })` →
  `// after: api.create.withOptions(args, { signal }); api.health.withOptions({ signal })`

### Fixed

- Restored compile-time and runtime-safe direct composition of plain, batch and
  scoped generated clients with `react-query-kit` query and mutation callbacks.

## [0.47.0] — 2026-08-14

### ⚠️ Breaking changes

- **HTTP authorization has its own pre-body lifecycle phase.** Wire
  `createAuthHook()` to `hooks.authorize`; `beforeHandle` remains the
  post-validation application-precondition phase. Tool transports still use the
  same hook through their `lifecycle.beforeHandle` because their input has
  already crossed the transport boundary.
  `// before: createServer({ hooks: { beforeHandle: auth } })` →
  `// after:  createServer({ hooks: { authorize: auth } })`
- **Multipart contracts use one typed descriptor.** The string field name,
  top-level `maxUploadBytes` and `ctx.file` are removed. Declare every file
  field, cardinality and byte policy under `multipart`, then read the inferred
  `ctx.files` map. The typed client uses the same scalar/array shape.

  ```ts
  // before
  upload: { method: 'POST', path: '/', multipart: 'file', maxUploadBytes: 10_000_000 }
  upload: ({ file }) => save(file)

  // after
  upload: {
    method: 'POST',
    path: '/',
    multipart: {
      maxRequestBytes: 10_000_000,
      files: { file: { maxBytes: 10_000_000 } },
    },
  }
  upload: ({ files }) => save(files.file)
  ```

### Added

- **Fetch-clean streaming multipart receivers.** `delivery: 'stream'` and
  `defineMultipartStream()` route each file part directly into a
  consumer-owned Web Stream receiver. Receiver handles are available only after
  complete text-field validation, and registered cleanups run exactly once in
  reverse order on parse, validation, receiver or handler failure.
- **Per-call typed-client cancellation.** Every generated HTTP method accepts
  `ClientRequestOptions` with an `AbortSignal`; caller cancellation and timeout
  are normalized as `REQUEST_ABORTED` and `REQUEST_TIMEOUT` in both the bare
  Fetch and Ky-backed clients.
- **Managed observability sink lifecycle.** Request and tool sinks support
  bounded `maxPending`, isolated `onSinkError`/`onDrop` diagnostics, generation
  aware `flush()` and idempotent draining `close()` without blocking observed
  business calls.

## [0.46.0] — 2026-08-10

### ⚠️ Breaking changes

- **`STITCH_ERROR_STATUS` gained `REALTIME_CONTRACT_VIOLATION`** — realtime
  contract failures use the framework error model instead of a bare `ZodError`.
  An exhaustive `satisfies Record<StitchErrorCode, …>` code map no longer
  compiles until the new code is added.
  `// before: { …, INTERNAL_SERVER_ERROR: 'internal' } satisfies Record<StitchErrorCode, string>` →
  `// after:  { …, INTERNAL_SERVER_ERROR: 'internal', REALTIME_CONTRACT_VIOLATION: 'internal' } satisfies Record<StitchErrorCode, string>`
- **`RealtimeRejectedEvent.error` is an `AppError`, not a `z.ZodError`** — the
  rejection envelope carries `reason` and `fault`, and the original `ZodError`
  (when one exists) moves to `error.cause`.
  `// before: onRejected: ({ error }) => error.issues` →
  `// after:  onRejected: ({ error }) => error.details?.issues (cause: error.cause)`
- **CLI construction is strict about reserved names.** A contract field or tool
  named `json`, `wait`, `quiet`, `dry-run`, `help`, `version`, `wait-timeout` or
  `output-dir` now **throws while building the CLI** instead of being silently
  shadowed; unknown flags, repeated scalar flags, a plain flag combined with a
  dotted flag over the same root, and `--json=<junk>` all exit non-zero instead
  of corrupting arguments.
  `// before: app schedule_job --wait 2h  → {"path":"2h"}, exit 0` →
  `// after:  building a CLI over a contract with a "wait" field throws`
- **`createToolLogger` writes to `console.error` by default** (stderr). stdout
  is the JSON-RPC channel of a stdio MCP server, and the old `console.info`
  default corrupted it. Pass `log` to redirect.
  `// before: createToolLogger() → stdout` → `// after: createToolLogger() → stderr`
- **An origin-less `cors` config is a construction error, not a wildcard.**
  `createServer({ cors: {} })` and `cors: { origin: undefined }` used to emit
  `Access-Control-Allow-Origin: *`; a missing security setting no longer picks
  the most permissive behaviour. Allowing every origin stays available as an
  explicit opt-in.
  `// before: cors: {}  → Access-Control-Allow-Origin: *` →
  `// after:  cors: { origin: '*' }  (explicit), cors: {} throws`
- **JSON coercion skips unions with any string member.** A tool argument
  declared `z.union([z.string()…, T])` (including constrained strings: `uuid`,
  `email`, `min`) receives the raw string; a double-serialized value is only
  repaired when NO union member accepts a string. Identifiers such as `"123"`
  or `"null"` can no longer silently change type.
  `// before: union[uuid, number] + "123" → 123` →
  `// after:  union[uuid, number] + "123" → validation error on the string`
- **Default audit masking matches whole words.** `sanitizePayload`/`redact`
  mask a key when one of its words is a secret term (`sessionToken`,
  `X-Api-Key`), and keep identifiers that merely contain one (`authorId`,
  `sessionCount`, `tokenizer`) — previously matching was substring-based and
  destroyed audit identifiers. Pass `sensitiveKeys` to restore any custom
  policy.
  `// before: authorId → "[redacted]"` → `// after: authorId survives, sessionToken → "[redacted]"`

### Added

- **Bounded in-memory state.** `createCache({ maxEntries })` and
  `createCacheBridge({ maxFreshKeys })` use deterministic oldest-first eviction;
  cache bridges expose `clearFresh()` and expire markers at the end of their
  freshness window.
- **Directly testable MCP preparation.** Immutable MCP descriptors are prepared
  by a dedicated module while the public `stitchkit/tools` surface remains
  unchanged.
- **Structured realtime contract failures.** Rejections identify event,
  direction, phase and local/peer fault through the registered
  `REALTIME_CONTRACT_VIOLATION` error code and `StitchLogger`.

### Fixed

- **Realtime rooms and reconnect recovery.** Server, connected-socket and
  emit-only room targets now resolve only the capabilities they use; manual
  `connect()` recovers after Socket.IO exhausts its automatic retry budget.
- **Fail-closed endpoint ownership.** MCP Host/Origin checks, implementation
  lookup, auth middleware and object registries reject prototype-chain and
  missing-handler fallthroughs.
- **Model-controlled I/O is bounded.** Guarded fetches enforce one header
  deadline across DNS and every redirect hop plus a separate body deadline
  (`ViewFileOptions.timeoutMs`, `DownloadToolConfig.timeoutMs`,
  `CliConfig.downloadTimeoutMs`); `view_file` caps the number of requested
  targets, charges its byte budget by what was actually read and never
  downloads a `video/*` body.
- **Observability cannot break observed work.** Audit projection, sanitization,
  size measurement and async sinks tolerate bigint, cycles, unreadable getters
  and sink failures; trace sampling flags are preserved exactly.
- **Browser response parity.** Blob failures follow the same `ApiError` and
  `network_error` normalization path as JSON and raw-response requests.
- **CLI parsing is strict.** Reserved-name collisions, misplaced positional
  arguments, unknown flags and unsupported options fail with direct diagnostics;
  stdio defaults never write logs into the JSON-RPC channel.
- **MCP/OAuth policy validation.** MRTR policy is validated while building the
  surface, audit rows carry round/outcome metadata, and CIMD resolution has
  strict HTTP caching plus two-level rate limits
  (`CimdCachePolicy.maxResolutionsPerClient` / `maxResolutions` per
  `resolutionWindowMs`) with separate positive/negative cache pools, so a flood
  cannot evict warmed clients and one client cannot lock out the rest.
- **Contract presentation correctness.** JSON coercion no longer corrupts
  string unions, query dehydration retains successful prefetched data, SSE
  cancellation is quiet while generator failures remain visible, and static
  routes reject symlinks escaping their declared root.

## [0.45.0] — 2026-08-10

### Added

- **Zod-first realtime contracts over Socket.IO.** `defineRealtimeContract`
  describes variadic event tuples and acknowledgements once;
  `bindRealtimeServer` and `createRealtimeClient` infer both event maps and
  validate inbound arguments, outbound payloads and acknowledgement values.
  Handshake auth, rooms and delivery policy remain application-owned, while
  durable subscriptions, retained events and the cache bridge keep their
  existing Socket.IO behavior.

## [0.44.1] — 2026-08-10

### Documentation

- **Clarified dual-era MCP output semantics.** The migration guide and 0.44.0
  release notes now distinguish exact JSON roots on protocol `2026-07-28` from
  the official legacy codec's `{ result: value }` adaptation, with a pinned
  consumer E2E example for both eras.

## [0.44.0] — 2026-08-10

### ⚠️ Breaking changes

- **MCP uses the split TypeScript SDK v2 packages and a closeable stateless
  handler.** Replace `@modelcontextprotocol/sdk` with
  `@modelcontextprotocol/server@^2` for server surfaces and
  `@modelcontextprotocol/client@^2` only for hosts/tests. `createMcpHandler`
  now returns `{ fetch, close }`; mount it through `createMcpHttpRoute` and
  close it during graceful shutdown. HTTP session modes, event stores and
  `Mcp-Session-Id` continuity are removed.

  ```ts
  // before
  const handleMcp = createMcpHandler({ ...config, sessionMode: 'stateless' })
  rawRoutes: [{ method: 'ALL', path: '/mcp', handler: handleMcp }]

  // after
  const mcp = createMcpHandler({ ...config, legacy: 'serve' })
  rawRoutes: [createMcpHttpRoute({ path: '/mcp', handler: mcp })]
  await mcp.close()
  ```

- **Stdio servers return an owned transport handle.** Keep and close the result;
  `legacy: 'serve' | 'reject'` controls official protocol-era negotiation.

  ```ts
  // before
  await createStdioMcpServer(config)

  // after
  const stdio = await createStdioMcpServer({ ...config, legacy: 'serve' })
  await stdio.close()
  ```

- **OAuth client registration is one explicit policy object with CIMD as the
  default.** Move application-owned clients under `clientRegistration`.
  Dynamic Client Registration is disabled unless `dcr` is supplied, and only
  then appears in discovery or mounts `/register`.

  ```ts
  // before
  mountOAuthProvider({ ...config, clients })

  // after
  mountOAuthProvider({
    ...config,
    clientRegistration: {
      preRegistered: { get: clients.get },
      // optional: dcr: { register: clients.register, get: clients.get }
    },
  })
  ```

- **OAuth consent returns the scopes it actually approved.** `authorizeUser`
  must return `approvedScopes`; token issuance no longer assumes that every
  requested scope was approved. Missing or malformed values fail loudly at the
  boundary.

  ```ts
  // before
  authorizeUser: async () => ({ userId })

  // after
  authorizeUser: async (_req, request) => ({
    userId,
    approvedScopes: request.scope?.split(' ') ?? [],
  })
  ```

- **MCP non-object outputs keep their declared JSON shape in the modern
  protocol.** MCP `2026-07-28` permits any JSON root value, so Stitchkit no
  longer adds an artificial `result` property on that wire path. When
  `legacy: 'serve'` negotiates a supported older era, the official SDK codec
  still adapts a non-object value to `{ result: value }`.

  ```ts
  // before: structuredContent === { result: ['a', 'b'] }
  // modern 2026-07-28: structuredContent === ['a', 'b']
  // supported legacy:  structuredContent === { result: ['a', 'b'] }
  ```

### Added

- **MCP `2026-07-28` transport semantics.** HTTP and stdio use official v2
  factories, support deterministic modern discovery, explicit cache hints,
  strict Host/Origin and protocol-header validation, cancellation and one
  optional legacy stateless boundary without a parallel framework transport.
- **Typed multi-round `input_required`.** Contract and runtime tools can declare
  a Zod input gate. Signed continuation state is bound to principal, operation
  and original arguments; accepted content reaches `ctx.mcpInput`, while every
  attempt retains isolated context, lifecycle and tool hooks.
- **Client ID Metadata Documents.** OAuth resolves pre-registered clients, then
  SSRF-safe HTTPS CIMD, then explicitly enabled DCR. Metadata fetching is
  DNS/IP-pinned, size/time/redirect bounded and backed by a bounded HTTP-aware
  cache.
- **Exact MCP JSON output schemas.** Object, array, string, number, boolean and
  nullable contract/runtime outputs are advertised and returned unchanged;
  tools without an output contract emit neither `outputSchema` nor
  `structuredContent`.
- **MCP OpenTelemetry propagation.** Framework-owned contract and runtime tools
  continue SDK v2 request `_meta.traceparent`, retain bounded `tracestate` and
  `baggage` in the isolated request context, and expose one consistent trace to
  handlers, hooks and audit on HTTP and stdio. MCP metadata wins over an
  ambient HTTP trace when present; malformed values start a fresh local trace
  without becoming authentication input.

## [0.43.1] — 2026-08-09

### Fixed

- **Browser `ApiError` preserves backend request correlation.** Both the bare
  contract client and the Ky-backed HTTP client now expose a response's
  `x-request-id` as readonly `error.traceId`, including their unstructured
  non-2xx fallbacks. Network and abort errors without an HTTP response leave
  the optional field undefined; the wire error envelope is unchanged.

## [0.43.0] — 2026-08-08

### ⚠️ Breaking changes

- **HTTP observability is framework-owned and wrapper-free.**
  `createObservability` replaces `createAuditHook`; request and tool sinks are
  configured independently. Pass the request projection directly to the server
  and the tool projection to mounts. HTTP payload capture is now off by default
  and explicit through `includePayload: true`.

  ```ts
  // before
  const audit = createAuditHook({ write })
  createServer({
    services,
    wrapFetch: (handler) => wrapInRequestContext(audit.http(handler)),
  })
  mountAgent(services, { hooks: audit.toolCall })

  // after
  const observability = createObservability({
    request: { write, includePayload: true },
    tools: { write },
  })
  createServer({ services, observability: observability.request })
  mountAgent(services, { hooks: observability.toolCall })
  ```

  There is no `createAuditHook` alias or HTTP audit wrapper. Keep
  `includePayload` false when the request row does not need a body.

### Fixed

- **Flattened divergent tool fields retain every known JSON kind.** When a
  discriminated union reuses a property as different visible kinds, the flat
  MCP/Agent presentation now emits a sound deterministic `type` array instead
  of `{}`. Nested union branches contribute their base kind, nullability is
  preserved, `integer | number` widens to `number`, and genuinely unknowable
  branches remain visible to `requireTypedProperties`. Runtime Zod validation
  and unflattened schemas are unchanged.

- **`createContractFactory` now exposes its guaranteed scope as required.** A
  factory-defined contract's `meta.scope` is the exact concrete literal rather
  than `TScope | undefined`; plain `defineContract` keeps its optional/default
  public model. The new `ScopedContractDef` type names the stronger shape.

### Added

- **Context-validated runtime-tool factories.**
  `createRuntimeToolFactory({ serviceName, scope, context })` binds stable
  identity once and parses the Zod context once per invocation, so each
  definition's handler receives typed context plus parsed input without local
  adapters. The result remains an ordinary `RuntimeToolDefinition` for every
  mount, manifest and invoker.

- **Opt-in explicit contract tool exposure.**
  `createContractFactory<Scope>({ toolExposure: 'explicit' })` materializes a
  missing endpoint `expose` as `['HTTP']`; MCP, Agent and CLI surfaces then
  require an explicit declaration. Plain factories retain the default-on tool
  policy.

## [0.42.0] — 2026-08-08

### ⚠️ Breaking changes

- **Tool introspection now takes one mixed surface object.**
  `buildToolManifest`, `listToolNames` and `summarizeTransports` resolve contract
  services plus pathless runtime definitions through the same canonical
  collector as the mounts. `ToolNameEntry` adds its origin; transport summaries
  expose explicit contract/runtime counts and a mixed `sources` breakdown.

  ```ts
  // before
  buildToolManifest(services.flatMap((service) => collectTools(service, 'AGENT')))
  listToolNames(services)
  summarizeTransports(services)

  // after
  const surface = { services, runtimeTools }
  buildToolManifest({ ...surface, transport: 'AGENT' })
  listToolNames(surface)
  summarizeTransports(surface)
  ```

- **Managed MCP runtime tools are declarative; `nativeTools` is removed.** A
  protected `defineRuntimeTool` now belongs in the surface's `runtimeTools`
  array, so its schemas and presentation metadata can be prepared once. The
  deliberately unprotected SDK escape hatch is now the explicit `rawTools`
  callback.

  ```ts
  // before — protected registrar
  nativeTools: ({ registerTool }) => registerTool(preview)
  // after — protected immutable definition
  runtimeTools: [preview]

  // before — raw SDK opt-out
  nativeTools: ({ rawServer }, auth) => mountRaw(rawServer, auth)
  // after — raw SDK opt-out
  rawTools: (server, auth) => mountRaw(server, auth)
  ```

- **`defineErrors` now takes object definitions and returns constructors.**
  Each code declares `{ status, details? }`; the optional details schema is the
  runtime and TypeScript source of truth. Generated functions accept one named
  options object and return a literal-code `AppError` for the caller to throw.
  Positional throwers and numeric definitions are removed without aliases.

  ```ts
  // before
  const { errors } = defineErrors({ QUOTA_EXCEEDED: 429 })
  errors.QUOTA_EXCEEDED('Try later', { retryAfterSeconds: 30 }, 'Wait')

  // after
  const { errors } = defineErrors({
    QUOTA_EXCEEDED: {
      status: 429,
      details: z.object({ retryAfterSeconds: z.number().positive() }),
    },
  })
  throw errors.QUOTA_EXCEEDED({
    message: 'Try later',
    details: { retryAfterSeconds: 30 },
    hint: 'Wait',
  })
  ```

### Added

- **Unified contract/runtime introspection.** Mixed manifests use the exact
  immutable presentation schema advertised by MCP/Agent, honour transport
  filters, preserve mount order and fail first on cross-origin name collisions;
  name snapshots and boot summaries now include runtime identities too.

- **Async, endpoint-aware `createErrorHook`.** Its observer and renderer may now
  await identity/audit enrichment and receive the matched operation; failures
  before route resolution receive `undefined`. The observer completes before
  rendering, so the response can use the enriched request context.
- **Finite prepared MCP surface registries.** Declare bounded
  `{ services, runtimeTools }` entries under `surfaces` and select one with a
  typed `selectSurface(auth)` key. Every entry is validated and compiled once;
  each request/session still receives a fresh server, auth context, lifecycle
  runner and isolated tool-call context. Direct identity factories remain
  uncached for genuinely arbitrary surfaces.
- **Typed domain error definitions.** `defineErrors` exposes its frozen
  `definitions` registry, preserves literal codes and schema-parsed details on
  constructed `AppError` instances, and derives `codes` / `isCode` from the
  same source.

## [0.41.0] — 2026-08-07

### ⚠️ Breaking changes

- **Contract output presence now comes only from `output`.** A nullable output
  returns JSON `null` with status `200`; `undefined` for a declared output and
  non-null data without an output schema are handler contract violations on
  HTTP and tool transports. Typed clients return `null` for nullable output and
  `undefined` only for endpoints without output.

  ```ts
  // before: null was converted to 204 and then failed against the output
  result: { output: ResultSchema.nullable(), handler: () => null }

  // after: 200 application/json with body `null`
  result: { output: ResultSchema.nullable(), handler: () => null }
  ```

  A handler that intentionally returns data must declare its schema; a handler
  with no result must omit `output` and return `undefined` or `null`. Runtime
  tools without `output` now type their handler as void; add an output schema
  before returning neutral data.

## [0.40.0] — 2026-08-07

### ⚠️ Breaking changes

- **`createToolInvoker` runtime state is now per invocation.** The factory only
  compiles exposure, extension and argument-presentation policy; move
  `source`, `context`, `lifecycle`, `hooks` and `onOutputStrip` to the third
  argument of `invoke`. This prevents a reusable registry from retaining one
  request identity.

  ```ts
  // before
  const invoker = createToolInvoker(services, {
    transport: 'AGENT', context: { identity }, lifecycle, hooks,
  })
  await invoker.invoke(name, args)

  // after
  const invoker = createToolInvoker(services, { transport: 'AGENT' })
  await invoker.invoke(name, args, { context: { identity }, lifecycle, hooks })
  ```

### Added

- **Throwing in-process tool composition.** `invokeOrThrow` returns validated
  data or throws the runner's exact normalized `AppError`, preserving custom
  code/status/message/details/hint while unexpected errors remain scrubbed.
- **Literal-preserving scoped contract factory.** `createContractFactory`
  retains each contract's concrete scope literal while still constraining it to
  the application's allowed scope union, so scope-aware registries infer the
  exact config without a consumer wrapper.
- **Scope-aware URL builder registry.** `createScopedUrlBuilders` selects
  dynamic prefix configuration from each contract's literal scope and composes
  multiple contracts into one typed URL namespace, mirroring
  `createScopedClients` without duplicating the request planner.

## [0.39.0] — 2026-08-07

### ⚠️ Breaking changes

- **Protected native MCP handlers now return neutral output.** The MCP-only
  `NativeMcpToolDefinition`, `NativeMcpOperationIdentity`,
  `NativeMcpHandlerContext` and `NativeMcpResult` types are removed. Define a
  shared runtime operation; move MCP content and metadata into `present.mcp`.
  Stitchkit owns validated `structuredContent` and `isError`.

  ```ts
  // before
  registerTool({ input, output, handler: async () => ({
    content: [{ type: 'image', data, mimeType: 'image/png' }],
    structuredContent: { assetId },
  }) })

  // after
  const preview = defineRuntimeTool({
    input, output,
    handler: async () => ({ assetId, data }),
    present: {
      mcp: (result) => ({
        content: [{ type: 'image', data: result.data, mimeType: 'image/png' }],
      }),
    },
  })
  nativeTools: ({ registerTool }) => registerTool(preview)
  mountAgent(services, { runtimeTools: [preview] })
  ```

- **`createEntityCacheHandlers` now declares the real list shape and item
  projection.** The `listKey` shortcut and id-only `detailKey` callback are
  removed. This prevents an untyped helper from guessing cache envelopes,
  missing-update behavior or full-entity → list-item conversion.

  ```ts
  // before
  createEntityCacheHandlers<Entity>({
    getId, listKey: ['entities'], detailKey: (id) => ['entities', id],
  })

  // after
  createEntityCacheHandlers<Entity, EntityListItem>({
    getId,
    getListItemId: (item) => item.id,
    toListItem: projectEntity,
    list: {
      key: ['entities'],
      shape: 'paginated',
      createAt: 'start',
      updateMissing: 'skip',
    },
    detailKey: (event) => ['entities', event.id],
  })
  ```

- **Custom `HttpClient` adapters must implement `head`.** Contract-owned HEAD
  operations need an explicit transport primitive; the built-in
  `createHttpClient` already provides it.

  ```ts
  // before
  const http: HttpClient = { get, post, put, patch, delete, /* lifecycle */ }

  // after
  const http: HttpClient = { get, head, post, put, patch, delete, /* lifecycle */ }
  ```

- **Trailing wildcards are now named.** Bare `/*` and the magic `params['*']`
  key are removed. The name is shared by contract validation, router params,
  typed clients, raw routes and the OpenAPI extension.

  ```ts
  // before
  path: '/app/:slug/*'
  params: z.object({ slug: z.string(), '*': z.string() })
  ctx.params['*']

  // after
  path: '/app/:slug/*filePath'
  params: z.object({ slug: z.string(), filePath: z.string() })
  ctx.params.filePath
  ```

- **`HttpClientConfig.authEndpoints` is replaced by contract-derived expected-401
  matchers.** Broad manual prefix suppression could hide a real session expiry
  from a neighbouring endpoint. There is no default auth-path exception.

  ```ts
  // before
  createHttpClient({ baseUrl, authEndpoints: ['/api/auth/'] })

  // after
  createHttpClient({
    baseUrl,
    suppressUnauthorizedFor: contractEndpointMatchers(authContract, ['login', 'verify']),
  })
  ```

### Added

- **Framework-owned runtime tools for MCP and AI agents.**
  `defineRuntimeTool` describes a pathless operation once; protected MCP
  registration and `mountAgent({ runtimeTools })` share its identity, neutral
  handler, validation, lifecycle, hooks, audit and per-call context. Typed
  `present.mcp` and AI SDK `toModelOutput` adapters preserve multimodal content
  without a second execution engine. → ADR 0055

- **Entity cache adapters for real list shapes.**
  `createEntityCacheHandlers` now covers plain arrays, paginated lists and both
  infinite page forms; event-aware scoped keys, full-entity projection,
  explicit insertion/missing-update policies and backend-owned comparators stay
  type-safe while preserving page/envelope metadata. → ADR 0056

- **In-process contract tool invoker.** `createToolInvoker` compiles one
  exposure-aware name lookup and dispatches nested/parallel calls through the
  canonical tool runner—input/output validation, `ToolExtend`, lifecycle,
  hooks, isolation and output-strip reporting included—without mounting an AI
  SDK or MCP adapter.

- **Explicit contract-owned HEAD endpoints.** `method: 'HEAD'` is an HTTP-only
  `rawResponse` operation with normal routing, params, lifecycle/RBAC, logging,
  typed-client and OpenAPI coverage. GET never gains an implicit HEAD alias,
  and Stitchkit strips any accidental response body while preserving status
  and headers.

- **Scope-aware composed clients.** `createScopedClients` routes each contract by
  its typed `meta.scope`; arrays merge contracts into one namespace with
  fail-first duplicate detection.
- **URLs for every HTTP operation.** `createUrlBuilder` and
  `createUrlBuilders` now include POST, PUT, PATCH, DELETE and multipart
  operations. Body methods accept only scoped-prefix and path params; body/file
  fields are neither required nor silently serialized.
- **Contract-derived expected-401 policy.** `contractEndpointMatchers` compiles
  exact operation paths, including params, dynamic scoped prefixes and trailing
  wildcards, for `HttpClientConfig.suppressUnauthorizedFor`.
- **Named trailing wildcard params.** `/*filePath` captures a decoded,
  slash-joined remainder as `params.filePath`; clients segment-encode the same
  field and OpenAPI publishes its real name.

## [0.38.0] — 2026-08-07

### Added

- **Scoped batch clients and typed prefix callbacks.** `createClients` now
  accepts the same scoped third argument and transport choices as
  `createClient`; every registry entry keeps exact endpoint, multipart,
  raw-response and HTTP-exposure types. Keys in `stripPrefixKeys` also type the
  `pathPrefix` callback, so `({ tenantId }) => ...` needs no cast or coercion.
- **Contract-driven URL builders.** `createUrlBuilder` and `createUrlBuilders`
  synchronously generate absolute or relative links for HTTP-exposed,
  non-multipart GET endpoints. They reuse the exact request planner used by both
  typed-client transports, including scoped prefixes, named/trailing-wildcard
  params and flat query serialization. `createHttpClient` now returns the
  additive `ConfiguredHttpClient` subtype carrying its readonly `baseUrl`.
- **Typed JSON response metadata.** An HTTP-only endpoint may declare
  `responseMeta: { status? }`; its handler receives a fresh
  `ctx.response.headers` collector while still returning schema-validated data.
  Repeated `Set-Cookie` values survive Bun and Node, success metadata is
  discarded on errors, OpenAPI uses the declared 2xx status, and framework-owned
  framing/CORS/request-id headers cannot be replaced.

### Fixed

- **Contract routes now support a trailing `/*` wildcard.**
  `GET /app/:slug/*` matches nested paths, validates
  `{ slug, '*': remainder }` through the endpoint's `params` schema, respects
  specific-route precedence and returns 405 (not 404) for a wrong method. Both
  typed-client transports expand the `'*'` argument segment-by-segment, and the
  shared router decodes each segment back to its semantic handler value. OpenAPI
  marks the non-standard catch-all with
  `x-stitchkit-trailing-wildcard` instead of emitting an invalid path parameter.

## [0.37.0] — 2026-08-07

### ⚠️ Breaking changes

- **Executable flatten helpers are replaced by a presentation-only compiler.**
  `flattenDiscriminatedUnion` and `flattenUnionsDeep` are removed because a
  derived executable Zod parser caused SDK + framework transforms to run twice.

  ```ts
  // before — returns a second executable Zod parser
  flattenUnionsDeep(zodSchema)

  // after — presentation only; the original Zod schema remains the parser
  flattenToolJsonSchema(
    z.toJSONSchema(zodSchema, { target: 'draft-07', io: 'input' }),
  )
  ```

  `MountableTool.schema` is split into `argumentSchema` (CLI adapter) and
  `presentationSchema` (MCP/agent/manifest). → ADR 0050

- **Every `ToolCallHooks` callback now takes one options object.** The three
  callbacks use the same field vocabulary and future observability fields can
  be added without extending positional arity. There are no positional
  overloads or compatibility adapters. → ADR 0046

  ```ts
  // before
  beforeToolCall: (toolName, args, context, endpoint) => {}
  afterToolCall: (toolName, args, result, durationMs, context, endpoint, error) => {}
  onToolError: (toolName, error, context, endpoint) => {}

  // after
  beforeToolCall: ({ toolName, args, context, endpoint }) => {}
  afterToolCall: ({ toolName, args, result, durationMs, context, endpoint, error }) => {}
  onToolError: ({ toolName, error, context, endpoint }) => {}
  ```

- **MCP schema validation is one object-shaped profile.** The positional
  `validateMcpSchemas` signature is removed, and MCP configs replace
  `onIncompatibleSchema` with `schemaValidation.policy`.

  ```ts
  // before
  validateMcpSchemas(services, 'throw', logger, { requireTypedProperties: true })
  createMcpHandler({ services, onIncompatibleSchema: 'throw' })

  // after
  validateMcpSchemas({ services, policy: 'throw', logger, requireTypedProperties: true })
  createMcpHandler({ services, schemaValidation: { policy: 'throw' } })
  ```

- **`nativeTools` now receives a registrar, not a server.** Protected native
  tools register through `registerTool`; direct SDK registration is still
  available only through the visibly unprotected `rawServer` escape hatch.

  ```ts
  // before — raw; lifecycle and ToolCallHooks never ran
  nativeTools: (server, auth) => server.registerTool(name, config, handler)

  // after — framework-owned validation/lifecycle/hooks
  nativeTools: ({ registerTool }, auth) => registerTool({
    name, description, identity, input, output, handler,
  })

  // after — deliberate raw opt-out
  nativeTools: ({ rawServer }, auth) => rawServer.registerTool(name, config, handler)
  ```

  Tool hook and `ToolLifecycle` endpoints are now the path-free
  `OperationIdentity`; contract values remain full `MethodDef` objects, while a
  native operation does not invent an HTTP `path`. → ADR 0048

- **MCP HTTP now uses `sessionMode` and defaults to stateless.** The boolean
  `stateless` field is removed. Omission now creates a fresh server/transport per
  request with no session store; clients that need server push, cross-request
  progress or resumable SSE must opt into stateful mode.

  ```ts
  // before
  createMcpHandler({ stateless: true,  ...config })
  createMcpHandler({ stateless: false, ...config })
  createMcpHandler({ ...config }) // stateful by omission

  // after
  createMcpHandler({ sessionMode: 'stateless', ...config })
  createMcpHandler({ sessionMode: 'stateful',  ...config })
  createMcpHandler({ ...config }) // stateless by omission
  ```

  There is no boolean alias. → ADR 0049

- **Node raw-route and Socket.IO types are now runtime-neutral.** The Bun
  `stitchkit/server` entry keeps its concrete `BunServer` context. The Node
  entry no longer exposes Bun-only `websocket` / `route` fields on its
  `SocketIOServerHandle`, and an explicitly annotated Node `RawRoute` receives
  `server: unknown` unless the consumer supplies its own runtime generic.

  ```ts
  // before — importing from stitchkit/node still required Bun ambient types
  const route: RawRoute = { handler: (_req, ctx) => ctx.server?.upgrade(...) }
  const socket = await createSocketIOServer(config)
  socket.websocket

  // after — Node capabilities only; no @types/bun required
  const route: RawRoute<MyHostServer> = { handler: (_req, ctx) => use(ctx.server) }
  const socket = await createSocketIOServer(config)
  socket.io
  socket.attach(nodeHttpServer)
  ```

### Changed

- **The optional Node adapter peer now targets `srvx ^0.12.5`.** Projects using
  `serveNode` must install the current 0.12 line; the adapter and Node smoke lane
  are tested against that version.
- **Static MCP services are prepared once per handler.** Collection, schema
  conversion and validation now produce one immutable descriptor set reused by
  fresh servers. Auth-dependent service factories remain uncached, and every
  request/session still owns its server, context, runner and callbacks.
- **The Fetch-clean handler boundary is now structurally enforced.** Bun-owned
  listener types and `Bun.serve` live in a dedicated adapter, `RawRouteContext`
  / `HandlerConfig` / `FetchHandler` are runtime-parameterised, a packed Node
  consumer typechecks without `@types/bun`, and Biome rejects the `Bun` global
  anywhere outside the two explicitly Bun-owned source files.

### Fixed

- **Tool input transforms, defaults, coercions and refinements now execute only
  once.** MCP and AI SDK adapters advertise an immutable JSON Schema through an
  identity carrier and forward raw arguments into Stitchkit's shared runner.
  Protected native MCP inputs no longer parse a third time; `ToolExtend` parses
  its own fields once inside the same hooks/audit path. Strict MCP failures now
  produce Stitchkit's `VALIDATION_ERROR` envelope and remain observable.

- **`logging.enrich` can now supply `errorCode` for a raw error response.** A
  `4xx`/`5xx` returned as `Response` previously lost the only available code
  because the framework's empty field overwrote it. Success responses still
  reject enriched error codes, and a framework-derived code still wins. Any
  discarded framework-owned enrichment key now warns once per handler.

### Added

- **Signed JSON webhook bodies can be retained without dropping validation.**
  Declare `rawBody: true` on a body-bearing HTTP endpoint and its handler gets a
  guaranteed `ctx.rawBody` string alongside validated `ctx.input`. The text is
  retained before JSON/Zod parsing, reaches `onError` on parser failures and is
  never kept for endpoints without the flag. Optional route/server
  `maxJsonBodyBytes` caps the stream before full buffering. → ADR 0051

- **Portable MCP JSON Schema format validation.** Set
  `schemaValidation.requirePortableFormats` to catch client-specific formats
  such as `cuid2`, with the tool, input/output side and nested property path.
  `allowFormats` is explicit; stitchkit never strips or rewrites a schema
  keyword.
- **Framework-owned native MCP tools.** `NativeMcpRegistrar.registerTool`
  preserves multimodal MCP content while applying the canonical schema profile,
  isolated call context, lifecycle/RBAC, output validation and tool hooks. The
  configured service/action/scope/semantic method flows into `RequestEvent`.

### Documentation

- Refreshed VISION and ROADMAP to describe the current Bun/Node, OpenAPI, MCP,
  CLI, observability and packed-consumer surface; removed the volatile source
  line count and completed work that was still presented as future scope.

### Internal

- Updated the development and starter dependency set to current releases.
  TypeScript 7 remains the build/typecheck CLI, while the semantic public-type
  declaration guard uses the official side-by-side TypeScript 6 compiler API
  until that API returns in the TypeScript 7 package. MCP Apps bundle inlining
  is now tested both with the optional peer installed and from a packed consumer
  that deliberately omits it.

## [0.36.1] — 2026-08-06

### Fixed

- **`ToolExtend.resolve` was still outside the per-call context**, so the defect
  0.36.0 fixed survived at one remove: `resolve` runs *before* the executor, and
  it is the documented place a project resolves a tenant for the call. Two
  concurrent calls stamped each other's rows exactly as before. The fork now
  opens in the mount, around `resolve` as well. → ADR 0045

### Changed

- **0.36.0's note on injecting identity is qualified.** `createMcpHandler({
  context })` is resolved **once per server build** — in the default stateful mode
  that is once per *session*, not per request, so it carries the session's opening
  identity. For a per-request value use a stateless mount, or read identity from
  the tool row's own arguments.
- Spelled out, having been understated in 0.36.0: the enclosing `POST /mcp` audit
  row loses tool-written **`userId`** as well as `dimensions`, and the same four
  fields (`userId`, `serviceName`, `action`, `dimensions`) leave that request's
  **access-log line**, which reads the same context.

## [0.36.0] — 2026-08-06

### ⚠️ Breaking changes

- **A tool call runs in its own request context; its writes no longer reach the
  enclosing HTTP request.** `executeToolMethod` opened no scope, so every tool
  call in a request wrote into one `AsyncLocalStorage` store. The AI SDK runs a
  step's calls with `Promise.all`, so the last `setRequestDimensions` won for
  **every** row — call A's audit row could name call B's entity, silently. Found
  in production on rows that looked perfectly ordinary.

  ```ts
  // The documented recipe — a lifecycle that stamps the entity it acted on:
  lifecycle: { beforeHandle: (ctx) => setRequestDimensions({ entityId: ctx.input.id }) }

  // before: the value landed on that call's tool row AND on the enclosing
  //         POST /mcp audit row and its access-log line. Under two concurrent
  //         calls, both rows named one entity — whichever wrote last.
  // after:  it lands on that call's tool row only.
  ```

  Each call now runs in a copy of the ambient context — same `traceId`, same
  client info, inherited identity — with its own `dimensions` and `error`.

  **If you read `dimensions` off the `POST /mcp` row, read the tool row instead**
  (`event.toolName != null`). The value is not lost and the join is one field:
  both rows carry the same `traceId`, and the tool row's `parentSpanId` is the
  request's `spanId`.

  Concretely — "every row belonging to bot B7", where the id now lives on the
  tool rows and you still want the request row with them:

  ```bash
  # before: the id was on the request row, so one filter did it
  jq 'select(.dimensions.botId == "B7")' audit.jsonl

  # after: collect the traces the id appears in, then take every row in them
  jq -s '[.[] | select(.dimensions.botId == "B7") | .traceId] as $t
         | .[] | select(.traceId | IN($t[]))' audit.jsonl
  ```
  ```sql
  -- the same in SQL
  SELECT * FROM audit WHERE trace_id IN (
    SELECT trace_id FROM audit WHERE dimensions->>'botId' = $1
  );
  ```

  **Check your incident recipes, not only your code.** A consuming project
  upgraded with a clean typecheck and no code changes at all, and still had a
  documented `jq` filter over request rows return nothing — the schema compiles,
  a runbook does not. Identity for a tool row is better injected through the
  mount's `context` — `createMcpHandler({ context: (auth) => ({ userId: auth.id }) })`
  — which the row already reads.

  **Sequential calls change too.** Dimensions used to *accumulate* through the
  shared store, so a second call's row carried the first call's keys. Each row is
  now what that call would have produced alone.

  **Two more writes change destination, and both are recommended patterns.**
  `setRequestError` from `onToolError` no longer names the enclosing HTTP row —
  and, less obviously, it no longer *suppresses* the framework's own error
  recording on that row (which only fires when the context carries nothing yet,
  → ADR 0043). `setRequestUser` from a tool `lifecycle.beforeHandle` — the shape
  a `createAuthHook` result takes — now reaches no audit row at all: the tool row
  reads identity from the mount's `context`, never from the request context.
  Inject it there instead.

  The forked context also **describes the call**: `source`, `path`, `serviceName`
  and `action` name the tool rather than the enclosing route. It still carries the
  request's `trace` and `startedAt`, because the audit hook needs them as the
  parent — so a span id or a duration read out of `getRequestContext()` inside a
  tool handler is the *request's*, not the call's.

  Unchanged: a call with **no** ambient context — stdio MCP, `createCli`, an
  agent loop outside a request — is not forked and behaves exactly as before.
  There is no shared store there to corrupt, and inventing one would have stamped
  every such row with a `parentSpanId` pointing at a span no row carries.
  → ADR 0045

## [0.35.0] — 2026-08-06

### ⚠️ Breaking changes

- **A collided field in a flattened discriminated union now advertises its
  type.** Previously a key present in more than one variant whose kept schema
  carried *any* check was widened to `z.unknown()` — a bare `description` in the
  JSON Schema a model is handed. `.int().min(0)` triggered it, so the more
  precisely a field was described the less the model was told.

  ```ts
  // before: {"description": "Required if op = setText | setButton"}
  // after:  {"description": "…", "type": "integer", "minimum": 0}
  ```

  Listed as breaking because the **advertised** schema changes for existing
  contracts, and the MCP SDK parses arguments with it: a call that previously
  slipped through as `unknown` and failed inside stitchkit with a
  `VALIDATION_ERROR` is now rejected by the SDK as `MCP error -32602` — **before**
  the tool callback, so `afterToolCall` does not fire and no audit row is written
  for it. If you detect bad calls through those rows, expect this class to stop
  appearing there. Nothing about your contracts or handlers needs to change.
  → ADR 0044

### Added

- **`validateMcpSchemas(…, { requireTypedProperties, allowUntyped })`** — fail a
  build when an advertised property carries no `type` / `enum` / `anyOf` /
  `$ref`, i.e. nothing a model can obey. Off by default; `allowUntyped` takes
  dotted `tool.property` paths for fields that are deliberately free-form.
  `findUntypedProperties` is exported for asserting on a schema you built
  yourself. It lives in a consumer-facing function on purpose: the framework
  ships no contracts, so a build-time check here would have nothing to inspect.

### Internal

- **No test binds a fixed port any more**, and a guard keeps it that way. Every
  hardcoded port (27 of them, plus the Node smoke script) now binds `port: 0` and
  reads the assigned port back. They were a scheduled flake: the ephemeral range
  on the development machine starts at 1024, so an unrelated process's
  **outgoing** connection can hold any of those numbers, and the bind then fails
  reporting a server that does not exist. Worse, when the bind happened at module
  scope the file dropped out of the run and the suite reported green — a gate
  that could pass by not running its tests.

## [0.34.0] — 2026-08-06

### Added

- **Nine types that a public signature names are now exported.** A consumer who
  has to write a type down must be able to import it; these could not be, so the
  only way to name one was `Parameters<...>` gymnastics.

  `stitchkit/tools` — `ViewFileOptions`, `McpAnnotations`, `CollectToolsConfig`.
  `stitchkit/server` — `MultipartResult`, `VerifyJwtOptions`, `EventBusOptions`,
  `EventHandler`, `DefaultEventMap`. `stitchkit/observability` —
  `WrapRequestContextOptions`.

### Internal

- **A guard for the rule** (`check-public-types.mjs`, part of `build`): every
  type named in a public signature must be exported from some entrypoint, read
  off the emitted declarations with the TypeScript compiler API. It is what found
  four of the nine. Types this package keeps internal — inference helpers, union
  members, aliases over `@types/bun` — are listed with their reason, and an entry
  that stops being referenced is reported so the list cannot rot.

## [0.33.0] — 2026-08-06

### Added

- **An audited HTTP failure names its cause without being wired to.** Every error
  travels one path inside the framework, and that path now records
  `{ code, message, details }` onto the request context — so `createAuditHook`'s
  HTTP row says *why* a request failed whether or not you wrote an `onError`, and
  whether or not your `onError` returns its own `Response` (that branch recorded
  nothing at all before).

  Where the envelope was scrubbed to `INTERNAL_SERVER_ERROR` the row gets the
  real message instead of the placeholder — the same rule 0.32.0 gave the tool
  row, now shared in one place rather than written twice. The caller still
  receives the scrubbed envelope, byte-identical to before.

  `setRequestError` becomes an **override** rather than the wiring: the framework
  writes only when the context carries nothing yet, so a project that curates its
  own value keeps winning and needs no change. → ADR 0043

### Internal

- **A consumer lane in the gate** (`bun run consumer-lane`, part of `verify`).
  The suite imports from `src`, in one process, with everything in scope; a
  consumer gets a tarball, an `exports` map and the emitted declarations. Four
  defects in one day lived in that gap and were all reported from outside. The
  lane packs the built package, installs it into fixture apps and uses it through
  the published entrypoints only — annotating types on purpose, so a missing
  export is a compile error, and asserting behaviour only the built artifact can
  show. Each of the four defects was reintroduced and confirmed to fail it. No
  runtime change.

## [0.32.0] — 2026-08-06

### Added

- **`afterToolCall` receives the raw thrown value as a seventh parameter**, and
  **`createAuditHook` uses it** — a tool audit row can finally name why the call
  failed.

  0.30.0 made the cause observable; it was still not *recordable*, because the
  hook holding the raw value and the hook building the row were different hooks.
  The HTTP row has always taken its message from `ctx.error` (whatever the project
  curated); the tool row took it from the scrubbed envelope, so every unexpected
  throw was recorded as `Internal server error`.

  ```ts
  hooks: {
    afterToolCall: (toolName, args, result, durationMs, context, endpoint, error) => {
      void writeRow({ toolName, result, durationMs, cause: error, endpoint })
    },
  }
  ```

  `error` is present **only** when the call failed by throwing — a validation
  failure, an output-schema mismatch and a `beforeToolCall` rejection leave it
  `undefined`. Additive: a six-parameter hook stays assignable, keeps compiling
  and keeps firing, so no existing hook needs touching.

  In `createAuditHook` the raw message replaces the placeholder **only** where the
  envelope was scrubbed to `INTERNAL_SERVER_ERROR`; a truthful envelope keeps its
  own message, `errorCode` and `errorDetail` are untouched, and the stack is never
  written to a row. The caller still receives the scrubbed envelope in every case
  — the raw text reaches your server-side record, never the response. → ADR 0042

  If you were correlating `onToolError` with `afterToolCall` through a `WeakMap`
  to get this, you can drop it.

## [0.31.0] — 2026-08-06

### Added

- **`ToolCallContext` is exported from `stitchkit/tools`.** Every tool hook takes
  one — `onToolError` names it in its signature — but the type itself was not
  public, so a hook written as a standalone function had to recover it with
  `Parameters<NonNullable<ToolCallHooks['afterToolCall']>>[4]`.

### Fixed

- **`onToolError` guidance no longer points at `setRequestError`.** It writes to
  the *request* context, which `createAuditHook`'s **tool** row does not read —
  a tool event takes `errorCode` / `errorMessage` / `errorDetail` from the
  `ToolResult`, and only identity and `dimensions` from the context. The advice
  left the tool audit row as scrubbed as before and, for MCP over HTTP, wrote the
  cause into the enclosing `/mcp` request's log line as well — one incident, two
  records. The guide now routes the cause to the consumer's own sink and shows
  how to correlate `onToolError` with `afterToolCall` if a single row must carry
  both.

## [0.30.0] — 2026-08-06

### Added

- **`ToolCallHooks.onToolError`** — the raw value behind a failed tool call, as
  thrown, before it is normalised into a `ToolResult`.

  A thrown `AppError` already reaches `afterToolCall` intact. Anything else does
  not: `normalizeError` scrubs an unexpected throw down to a bare
  `INTERNAL_SERVER_ERROR` with the message `Internal server error` (a raw
  `Error.message` can carry a connection string), so the cause existed only for
  the framework's own `console.error` and no consumer hook could reach it — while
  the HTTP path has handed the value as thrown to `hooks.onError` all along.

  ```ts
  createMcpHandler({
    serverInfo, auth, services,
    hooks: {
      onToolError: (toolName, error, _context, endpoint) => {
        reportToolFailure({
          tool: toolName,
          action: endpoint.key,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        })
      },
    },
  })
  ```

  Fires for a throw from `lifecycle.beforeHandle`, the handler or
  `lifecycle.afterHandle`, and runs **before** `afterToolCall` so what it records
  is in place when the audit hook reads it. It does not fire for an
  argument-validation failure, an output-schema mismatch or a `beforeToolCall`
  rejection — each is already described in full by the `ToolResult`. Observation
  only: the return value is ignored and a throw from the hook is reported and
  swallowed. Reaches every mount that takes `hooks` — `mountMcp`,
  `createMcpHandler`, `mountAgent`, `createCli`.

## [0.29.0] — 2026-08-06

### Added

- **`logging.format: 'pretty' | 'json'`** — the built-in formatter's output is
  now the consumer's choice, not a guess.

  ```ts
  createServer({ services, logging: { format: 'json' } })
  ```

  | `format` | Writes | Carries `enrich` / context identity |
  |---|---|---|
  | `'pretty'` | two coloured lines per request (`→`, `←`) | no |
  | `'json'` | one structured line per completed request | yes |

  Unset, it follows `NODE_ENV` — `json` under `production`, `pretty` otherwise —
  read **per request**, so it reflects the environment your app runs in. Set it
  and the environment is not consulted at all. It governs the **built-in**
  formatter only: a custom `logger` always receives the structured object.
  → ADR 0040

### Fixed

- **The structured log line was unreachable in every installed copy of this
  package.** The format was decided by a module-scope
  `process.env.NODE_ENV === 'production'`, which a bundler folds into a literal
  at build time — *this package's* build, not yours. The published bundle
  carried `var isProd = false`, so every consumer got the pretty format
  permanently, whatever they ran under, and no `NODE_ENV` on their own build
  could change it (that only freezes their code the same way). The environment
  is now read through an indirection, per request.

  This is why anything the structured line carries — the request-context
  identity and `enrich` fields added in 0.28.0 — appeared not to work outside a
  custom `logger`. It affected every version since 0.1.0.

  A build guard (`check-env-live`) now fails the build if the read is ever
  folded away again.

## [0.28.1] — 2026-08-06

### Fixed

- **A throwing `hooks.onRequest` no longer escapes the handler.** It ran before
  the dispatch `try`, so an exception from the gate skipped every layer — no
  `onError`, no error envelope, no CORS headers, no log line, no
  `x-request-id` — and the runtime answered with a bare 500. It now takes the
  same path as any other failure. An `AppError` thrown by the gate keeps its
  status.
- **A throwing `traceId` resolver no longer costs the response.** The id exists
  to label a log line; a resolver that throws now falls back to the framework
  resolver, and the failure is reported **once per handler** (not once per
  request) through the configured logger. Consumers who wrapped `getTraceId` in
  a throwing guard — the shape the pre-0.28.0 type error forced — were one
  forgotten `wrapInRequestContext` away from bare 500s on every request. With
  the signature fixed in 0.28.0, `traceId: getTraceId` needs no guard at all.

## [0.28.0] — 2026-08-06

### ⚠️ Breaking changes

- **`logging` no longer takes a `StitchLogger` directly** — it takes a config
  object, so the logger can finally be tuned instead of only replaced.
  `logging: true` is now shorthand for `logging: {}`: **any** object turns
  request logging on, `logger` decides which sink writes it, and `skip` /
  `enrich` apply to whichever is active.

  ```ts
  // before
  createServer({ logging: myLogger })
  // after
  createServer({ logging: { logger: myLogger } })
  ```

  The migration is mechanical and loud: `LoggingConfig` shares no property with
  `StitchLogger`, so TypeScript's weak-type detection rejects the old form.
  A logger typed `any` or carrying an index signature would slip past the
  compiler and silently mean "a config with no logger" — that case **throws at
  `createHandler`** with the line above rather than booting with logging off.
  → ADR 0039

- **`DEFAULT_CORS_EXPOSE_HEADERS` no longer advertises `X-Trace-Id`; it
  advertises `X-Request-Id`.** The old value named a header the server has never
  sent, while the one it does send on every response was unreadable
  cross-origin. This is the **one change here the compiler cannot catch**: if
  something else in your chain (a proxy, a middleware) sets an `X-Trace-Id`
  *response* header that browser code reads, that read starts returning `null`.

  ```ts
  // before: the default list ended in `X-Trace-Id`
  // after: keep reading a proxy-set X-Trace-Id by asking for it explicitly
  createServer({ cors: { origin, exposeHeaders: `${DEFAULT_CORS_EXPOSE_HEADERS}, X-Trace-Id` } })
  ```

  `DEFAULT_CORS_ALLOW_HEADERS` is unchanged — inbound `X-Trace-Id` is still
  accepted and read by `resolveTraceId`. (0.27.0 introduced this default and
  quoted the old list verbatim in its own breaking note; this corrects it.)

- **`logging: true` emits more in production.** With an observability context
  active, every completion line now also carries `userId`, `serviceName`,
  `action` and nested `dimensions` — see *Added* below. A log store with a fixed
  schema will see new keys. Development output is unchanged.

### Added

- **`logging.skip(req, url)`** — drop chosen requests from the log. Runs after
  the built-in filter (framework assets, favicon, preflights), so it can only
  quieten more: health probes, a monitoring path that 404s every cycle,
  Socket.IO's polling transport.
- **`logging.enrich(req, url, outcome)`** — extra fields on the completion
  line. Runs once at close and is merged *under* the framework's own fields,
  which always win. A throw in either callback is swallowed — neither can fail a
  request.
- **The completion line picks up the active request context** — `userId`,
  `serviceName`, `action` and nested `dimensions`, with no configuration, when
  something established a context. Unchanged when nothing did.

  ⚠️ Both of the above reach the **structured** output only: the production JSON
  line and a custom `logger`'s `data`. The development `←` line is a line to
  read, not a record to query, and never carries them — so with
  `logging: true` in development you will see no difference at all.
- **`wrapFetch` on `createServer` / `serveNode`** — the seam for
  `wrapInRequestContext` and `createAuditHook`, which must wrap the handler from
  outside. Both servers build their own `fetch`, so until now neither could
  reach the observability layer at all.
  ```ts
  createServer({ services, wrapFetch: (h) => wrapInRequestContext(audit.http(h)) })
  ```
- **`ToolCallRecord.traceId`** — joins a tool call to the HTTP request that
  triggered it.
- New exported types: `LoggingConfig`, `LogOutcome`, `FetchHandler`,
  `FetchComposition`.

### Fixed

- **`traceId: getTraceId` now compiles.** The option demanded `string` while
  `getTraceId` returns `string | undefined`, so the documented way to share one
  id between request and application logs was a type error. `traceId` may now
  return `undefined`, and the framework falls back to its own resolver instead
  of stamping `"undefined"`.
- **A throwing logger can no longer take the request with it.** On the error
  path the throw was swallowed by the `onError` catch and then re-thrown,
  uncaught, by the fallback call. The whole log step is now guarded.
- **One completion line per request.** A result `Response.json` cannot
  serialise (a `BigInt`, a cycle) logged a `200` and then a `500` for the same
  request; the line is now written only once the response exists.
- **A custom logger now receives `ip`** on the completion line, as the built-in
  formatter always has, and `errorCode` is always present (`undefined` on
  success) so an `enrich` value can never forge one.

## [0.27.0] — 2026-08-05

### ⚠️ Breaking changes

- **CORS now sends `Access-Control-Expose-Headers` by default.** Every response
  from a server with `cors` configured — JSON endpoints included — begins
  advertising `Content-Disposition, Content-Length, Content-Range,
  Accept-Ranges, ETag, Last-Modified, X-Trace-Id` as readable cross-origin.
  Without this a browser cannot recover a downloaded file's name, revalidate or
  resume, so file responses were unusable cross-origin; but it is a **changed
  default**, and widening what cross-origin JavaScript may read is a
  security-review surface. These are headers the server already sends — nothing
  new is disclosed to the network — but review it rather than assume.
  `// before: (no header)` → `// after: cors: { origin, exposeHeaders: [] }` to
  keep the old behaviour, or pass your own list.

### Added

- **Raw-response endpoints — `rawResponse: true`.** An endpoint that answers with bytes
  rather than data (a PDF, a file download, an SSE stream) declares `rawResponse: true`
  and returns the `Response` itself. Until now such endpoints had to leave the
  contract for `rawRoutes`, which costs three things unrelated to bytes: the
  typed client, a single route registry, and — the serious one — the **auth
  gate**, since raw routes never run `hooks.beforeHandle` and each handler had
  to call the guard on its own first line. A raw endpoint keeps all three: the
  request half (`params` / `input` / `multipart`, `beforeHandle`) is completely
  unchanged; only the response is handed over. It is never an MCP tool, an agent
  tool or a CLI command, and declaring `output`, `toolName`, `ui`, `annotations`
  or a non-HTTP `expose` beside it is a type error (and throws at definition
  time for a contract assembled at runtime). `afterHandle` is **skipped** for
  raw endpoints — it transforms data, and there is none. On the typed client the
  method resolves to the untouched `Response`, so `Content-Disposition` (the
  download filename) survives, which a `Blob` would lose. → ADR 0038.

  ```ts
  download: {
    method: 'GET', path: '/:id/pdf', desc: 'Download a document as a PDF',
    params: z.object({ id: z.uuid() }),
    rawResponse: true, contentType: 'application/pdf',
  }
  // handler — no guard on the first line; beforeHandle already ran
  download: (ctx) => serveFile(ctx.req, { path: pathFor(ctx.params.id) }),
  ```

- **`RequestOptions.responseType: 'response'`** — hand back the untouched
  `Response` instead of parsed JSON or a `Blob`. What `rawResponse` endpoints use; also
  available for a direct `HttpClient` call.

- **`cors.exposeHeaders`** — control `Access-Control-Expose-Headers`, which the
  framework emitted nowhere. Pass `[]` to emit none, or a list to replace the
  default (see the breaking note above).

- **`isWithinDir` is exported** from `stitchkit/server`. `serveFile` deliberately
  leaves path containment to its caller, and the guide and ADRs 0023 / 0038 tell
  you to call this before serving a URL-derived path — but it was internal, so
  the advice was unactionable. The guide now carries the full recipe.

- **A raw route that shadows a contract route is reported at startup.** Raw
  routes match first, so a leftover one keeps serving while the contract
  endpoint — and its auth gate — never runs. The warning names the raw route,
  the dead endpoint and the scope being bypassed. Silent, this is the exact
  failure raw-response endpoints exist to prevent.

### Fixed

- **A `Response` on the data path no longer vanishes.** Returned from a normal
  handler it was wrapped by `afterHandle`, serialized by `json()` into `{}` and
  answered with status 200 — headers, status and body gone, and nothing logged.
  The guide's own SSE example (`return streamSSE(tokens())`) sat in that hole.
  The handler's return type already rejected it (`void | Promise<void>` admits
  no `Response`); what is new is that it now **fails at runtime** with a 500
  naming the fix, instead of answering 200. Checked after the hooks, so an
  `afterHandle` returning a `Response` is caught too. Declare `rawResponse: true` (see above); the SSE guide section is updated.

- **CORS no longer corrupts a partial response.** `applyCors` rebuilt every
  response it decorated (`new Response(res.body, …)`), and on Bun reading `.body`
  off a response built from `Bun.file().slice()` re-reads the *whole* file. A
  `206` therefore kept its honest `Content-Range` while shipping the rest of the
  file — a client stitching ranges (a video player, a download manager,
  `curl -C -`) got garbage. Measured: `Range: bytes=10-14` on a 26-byte file
  returned 16 bytes. Headers are now mutated in place, with the rebuild kept only
  as the fallback for the immutable-header case it was written for
  (`Response.redirect()`, which has no body to corrupt). Affects any raw route,
  `onError` response or `serveFile` handler behind `cors`.
- **`Vary` is appended, not overwritten.** With a list `origin`, CORS set
  `Vary: Origin` over whatever the handler had put there — a file response
  carrying `Vary: Accept-Encoding` lost it, and a shared cache would then serve
  one encoding to every client.

### Docs

- **`meta` opt-out documented:** an endpoint declaring `key: undefined` shadows
  the contract-level value — "the contract turns this on for everyone, this
  endpoint turns it off". This was already how 0.26.0 behaves; the ADR and guide
  wrongly said "no unset sentinel". Driven by a real consumer case (a public
  form-submission endpoint inside an admin-gated contract). The key stays present
  with value `undefined`, so read `meta` by value (`meta?.key`), not membership.

## [0.26.0] — 2026-08-05

### ⚠️ Breaking changes

- **Tool names are normalised across the whole character class, and an
  undeliverable name now throws at mount.** `toToolName` normalised only the
  hyphen, so anything else rode into the advertised name (`prefix:
  'admin/analytics'` derived `overview_admin/analytic`). Nothing downstream checks
  this — the MCP SDK only *warns* (SEP-986) and registers anyway, the `ai` SDK has
  no rule — so the provider rejected the request and **every** tool of that mount
  went dark, at the first model call. The enforced rule is `[a-zA-Z0-9_-]`, ≤64
  characters: OpenAI's, the tightest of the surfaces, so a passing name is
  deliverable everywhere (MCP and Anthropic both allow 128 and a dot, so an
  MCP-only consumer may need a shorter explicit `toolName`). → ADR 0035.

  ```ts
  // before: prefix 'admin/analytics' + `overview` → "overview_admin/analytic" (illegal, ships)
  // after:                                       → "overview_admin_analytics"
  ```

  Two things can now fail or move:
  - **An illegal name throws at mount**, naming the endpoint — an explicit
    `toolName` outside `[a-zA-Z0-9_-]`, a name over 64 characters (the only remedy
    is a shorter explicit `toolName`), or a prefix with no usable character at
    all — `'///'`, `'_'`, `''`, a fully non-ASCII prefix. Those last ones derived
    a degenerate name (`get____`, `get__`, `get_`) that *passes* the charset check
    while being meaningless and identical for every such service, so they are
    rejected on their own terms; setting an explicit `toolName` rescues them,
    since the prefix then never enters the name. Note this is the one sub-case
    where a name that was **provider-legal** now throws — an underscore-only or
    empty prefix. Otherwise nothing that worked stops working: an illegal name was
    already rejected provider-side.
  - **Some legal names are renamed**, because `singularize` now applies to the
    last `_` segment instead of the whole name — the exception list previously
    only ever matched an unprefixed service. `get_bot_statu` → `get_bot_status`,
    `get_user_setting` → `get_user_settings`, `get_chat_analytic` →
    `get_chat_analytics`, `get_site_new` → `get_site_news`. A host config or agent
    prompt pinned to an old name breaks — diff with `listToolNames` before and
    after (see `docs/guide/upgrading.md`).

  Names that are legal today are otherwise **byte-identical**: no run-collapsing,
  no trimming, and a hyphen in a *method key* is kept (`get-user_note` still
  derives as before) — so `get__internal`, `list_a__b` and `get_foo_` are
  untouched. **The CLI is exempt** from the charset and length rules entirely: a
  command name goes to a shell, not to a provider. The built-in native tools
  (`mountWait` / `mountDownload` / `mountUpload`) now assert their names too, since
  they share the `tools/list` with contract tools.
  `implementRemote` inherits the check — it derives names over someone else's
  contract. `listToolNames` deliberately does **not** throw, so it can still show
  you the offending row.

### Added

- **`warnOnOutputStrip` — see what the `output` schema is removing.** A handler
  returning more than its contract declares has the extra fields deleted, which is
  correct but invisible: types cannot catch it and nothing logged it. Turn the flag
  on while migrating a live API and every removed key is reported as a dot-path
  with the endpoint identity (`notes.get: secret, nested.alsoSecret`); tool mounts
  take the same via `onOutputStrip: (toolName, paths) => …`. Off by default, and
  the key diff only runs when a reporter is attached, so nothing changes for anyone
  who does not opt in. → ADR 0037.
- **`createErrorHook`'s `render` and `onError` receive the `RuntimeContext`.** The
  helper dropped it, so putting a `traceId` in the error envelope — the ordinary
  reason to have one — meant abandoning the helper and hand-rolling `onError`,
  re-implementing the normalisation it already does. Additive: a one-argument
  `render` stays assignable.
  `// before: render: (info) => …` → `// after: render: (info, ctx) => ({ …, traceId: ctx.traceId })`
- **`nativeTools` receives the resolved identity**, like `services` and `context`
  already did — `nativeTools: (server, auth) => …`. A native tool can now be
  per-tenant. It is **not** a scope gate: native tools are not contract methods, so
  `lifecycle` still does not run for them.
- **A contract can declare a default `meta` that endpoints inherit** —
  `defineContract({ prefix, meta: { owner: 'auth' } }, …)`. An endpoint's own
  `meta` is **shallow-merged over** it (endpoint keys win, one level), so a
  contract-wide `{ public: true }` survives an endpoint that adds
  `{ rateTier: 2 }` — which matters because `meta: { public: true }` is the
  documented allowlist for the generated OpenAPI spec. Applies through
  `implement`, `implementRemote` and `createContractFactory` (which previously
  rebuilt the meta object and would have dropped the field). `expose`
  deliberately does **not** cascade — → ADR 0036 for the reasoning, and pin
  `listToolNames` in a snapshot to catch an endpoint that forgot it.

## [0.25.0] — 2026-08-03

### ⚠️ Breaking changes

- **The advertised tool schema no longer deletes unknown keys — a `.strict()`
  contract schema is now enforced on the wire.** The MCP and AI SDKs parse a
  tool call's arguments *with the advertised schema* and hand the handler the
  parsed result, so every object stitchkit rebuilt while deriving that schema
  (the union flatten walk, the `params` + `input` merge, the `ToolExtend` fold)
  silently **removed** keys before validation could see them: a call carrying a
  key a `.strict()` schema forbids **succeeded**, with the key gone. Objects now
  carry their own key policy through every rebuild. → ADR 0034.

  ```ts
  // contract, unchanged
  input: z.object({ node: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('send'), outputs: z.object({ ok: z.string() }).strict() }),
  ]) })

  // before: tools/call { node: { kind: 'send', outputs: { ok: 'x', typo: 1 } } }
  //         → 200, handler receives outputs: { ok: 'x' } — `typo` silently dropped
  // after:  → rejected, the caller is told `Unrecognized key: "typo"`
  ```

  What to check when upgrading:
  - **A previously-accepted call may now fail.** Anything that leaned on the
    sanitising behaviour (a client sending a stale or extra field to a strict
    tool) must stop sending it. `.loose()` / `.passthrough()` / `.catchall()`
    schemas keep receiving their extra keys, as they always did on HTTP.
  - **A strict violation arrives on a different channel.** The SDK rejects it
    *before* the tool callback runs. `callTool` still resolves (it does not
    throw), but with an `isError: true` result carrying the SDK's own
    `MCP error -32602: Input validation error: … Unrecognized key: "…"` instead of
    stitchkit's `{ error, details, _hint }` envelope (agent: an `invalid: true`
    tool call) — and **`beforeToolCall` / `afterToolCall` do not fire**. Such
    calls move from "logged as a success" to "not logged at all"; audit
    dashboards counting tool calls will shift.
  - **A filtered `ToolExtend` can now reject cross-tool.** Where `extend.filter`
    advertises `tenantId` on some tools only, a model that sends it to a strict
    *non*-extended tool was sanitised before and is rejected now.
  - **The advertised JSON Schema changed** for strict/loose objects
    (`additionalProperties: false` / `{}`) on the MCP surface and in
    `buildToolManifest` — a snapshot test of a generated manifest will diff.
    OpenAPI output is unchanged.
  - Not covered: `z.intersection` (a `params` + union-`input` tool on the agent
    surface) still strips — Zod drops both sides' key policy when intersecting.

### Fixed

- **`flattenUnionInput` no longer injects a non-matching variant's `.default()`
  into the payload.** Every field of the flattened object is advertised optional,
  so a variant's default materialised on *every* call: sending variant `a` came
  back carrying variant `b`'s defaulted field, which the real union then rejected
  as an unrecognized key — a legal call turned into a hard `VALIDATION_ERROR`.
  `.default()` is now unwrapped when variant fields are merged, exactly as
  `.optional()` already was. Pre-existing since 0.14.0; it bites hardest on the
  all-`.strict()` unions the change above makes the sound choice.

## [0.24.0] — 2026-07-28

### Added

- **OAuth provider — `iss` on every authorization response (RFC 9207,
  MCP 2026-07-28 / SEP-2468).** `mountOAuthProvider` now returns the `iss`
  parameter on both the success and the error redirect from `/authorize`, and
  the authorization-server metadata advertises
  `authorization_response_iss_parameter_supported: true`. A client that talks to
  several authorization servers validates `iss` before redeeming the code, which
  closes the **authorization-server mix-up** attack. Additive on the wire — a
  client that ignores the parameter is unaffected.
- **OAuth provider — `application_type` on Dynamic Client Registration
  (SEP-837).** `/register` accepts `application_type: "native" | "web"`, echoes
  it back, and carries it on `RegisteredClient`. A **native** client (desktop /
  CLI) may register an `http` loopback redirect (RFC 8252 §7.3); a **web** client
  is held to `https` only — the mismatch behind the `redirect_uri` errors CLI
  clients hit. Omitting the field keeps the previous permissive behaviour, so no
  existing client breaks; an unknown value is rejected with
  `invalid_client_metadata` rather than silently defaulted. New exported type
  `ApplicationType`.

## [0.23.0] — 2026-07-18

### Added

- **`generateOpenApiDocument` — `includeMethod` predicate for a curated public
  spec.** Emit only the methods a predicate keeps, instead of the whole HTTP
  surface — a public `/openapi.json` that advertises a subset without revealing
  the rest. The core stays generic (no `public` field): the policy is the app's,
  filtering on anything the method carries. The recommended declarative allowlist
  uses the existing `meta` passthrough —
  `includeMethod: (m) => m.meta?.public === true` over endpoints flagged
  `meta: { public: true }`. An excluded method's path and every inlined schema
  are never emitted, so nothing about a hidden endpoint leaks. Additive — omit
  it for the previous behaviour (every HTTP method). **The filter advertises, it
  does not authorize** — the `scope` gate is still the guard; serve a full
  internal spec and a filtered public spec on separate routes.

## [0.22.0] — 2026-07-18

### Added

- **`VALIDATION_ERROR` now carries the offending fields as structured
  `details.issues`** — `{ path, code, message }[]` — alongside the text
  `message`. A machine client (or an MCP tool caller) matches on fields instead
  of parsing the message. It flows through the default error envelope,
  `normalizeError`, and `createErrorHook`'s `render` (`info.details.issues`), so
  the batteries-included path now serves a machine client without a hand-rolled
  `ZodError` branch. Additive — `details` was absent before.
- **`zodIssues(error)` exported from `stitchkit/server`** (with `ZodIssueSummary`)
  — project a `ZodError` into that structured `{ path, code, message }[]`, the
  machine-readable sibling of `formatZodError`. Use it in a bespoke `onError`.

### Docs

- Documented the `onError` contract explicitly: a hook receives the **raw**
  thrown value (a `ZodError`, an `AppError`, anything) — the framework normalises
  only when no hook is set. Call `normalizeError` / `zodIssues` yourself for the
  canonical classification or structured fields.

## [0.21.0] — 2026-07-18

### Fixed

- **`createErrorHook` now returns an honest `400 VALIDATION_ERROR` for invalid
  input, not a `500`.** It classified any non-`AppError` as
  `INTERNAL_SERVER_ERROR`, so a `ZodError` from input validation — a client fault
  — was dressed as a server fault (every consumer had to add its own ZodError
  branch). It now runs the thrown value through the framework's `normalizeError`
  first, exactly as the framework default does: `ZodError` → `VALIDATION_ERROR`
  400 (remapped through `codeMap` like any stitch code), `AppError` keeps its
  code/status, anything else stays a generic 500 with no message leak.

### Added

- **`normalizeError`, `errorCode` and `formatZodError` are exported from
  `stitchkit/server`.** The framework's canonical error classification — reuse it
  in a bespoke `onError` (or for log attribution) instead of reinventing the
  `ZodError` → 400 mapping. `createErrorHook` and the framework default both run
  through `normalizeError`.

### Docs

- **Corrected the multipart / query boolean-coercion guidance to `z.stringbool()`
  (Zod v4).** The 0.20.0 migration note recommended `z.coerce.boolean()` for a
  boolean field, but that is `Boolean(str)` — every non-empty string, including
  `'false'`, is truthy, so a `'false'` field silently became `true`.
  `z.stringbool()` decodes `'true'` / `'false'` (and `'1'` / `'0'`, `'yes'` /
  `'no'`) correctly. Applies to both multipart and query-string boolean fields.

## [0.20.0] — 2026-07-17

### ⚠️ Breaking changes

- **Multipart text fields are no longer JSON-decoded — they arrive as raw
  strings, and the schema coerces.** `parseMultipart` used to run every text
  field through `JSON.parse`, so a field's type depended on its *content*: an id
  like `'33111715'` silently became a number and failed a `z.string()` schema by
  the luck of its digits (`'true'` → boolean, `'[1,2]'` → array, and so on). A
  multipart text field is always a string per the spec; the type belongs to the
  contract, not the value — the same rule as query params. Update a multipart
  `input` field to coerce, and opt a JSON field in explicitly:
  `// before: z.number()` → `// after: z.coerce.number()`;
  `// before: z.boolean()` → `// after: z.stringbool()` (Zod v4 — **not**
  `z.coerce.boolean()`, which is `Boolean(str)`, so `'false'` would become `true`);
  `// before: z.object({ … })` → `// after: z.preprocess((v) => JSON.parse(String(v)), z.object({ … }))`.
  A field already typed `z.string()` now works as written (it previously broke on
  numeric-looking values). Removing the value-level `JSON.parse` also drops a
  prototype-pollution vector; the `__proto__` key guard stays.

## [0.19.0] — 2026-07-10

### Fixed

- **Default CORS now allows the `traceparent` / `tracestate` request headers**,
  so `createHttpClient({ trace: true })` (added in 0.18.0) actually works
  cross-origin. The client sends `traceparent` on every request, but the default
  `Access-Control-Allow-Headers` omitted it — every browser preflight failed and
  the API was unreachable whenever `trace` was on. The three divergent CORS
  header defaults (HTTP server, OAuth provider, OAuth metadata) are unified into
  one exported constant, `DEFAULT_CORS_ALLOW_HEADERS`.

### ⚠️ Breaking changes

- **The `HttpClient` (ky) client path now validates responses against the
  endpoint's `output` schema.** It previously returned the body unvalidated,
  while the bare-fetch client path validated — so which guarantee you got
  depended on whether you passed a `createHttpClient(...)` or a plain
  `{ baseUrl }`. Both paths now honour the contract's documented promise ("when
  set, the client parses the response through it"). A response the server sends
  that does **not** match `output` now throws a `ZodError` on the ky path where
  it used to slip through. For a correctly-built app this never fires — the
  server handler's return is already type-checked against the same `output`; it
  only surfaces a genuine server/client schema-version skew.
  `// before: createClient(c, createHttpClient({...}))  // returned unvalidated`
  → `// after: … validates output, throwing on a mismatch`

### Added

- **`createContractFactory<Scope>()`** (`stitchkit/contract`) — a `defineContract`
  with a required, typed `scope`, so a missing scope is a compile error, not a
  silent `'public'` endpoint. The scope vocabulary is the app's.
- **`defineErrors({...})`** (`stitchkit/contract`) — declare domain error codes
  once → typed throwers (`errors.SESSION_NOT_FOUND(msg)`) for the server and a
  code table (`codes.SESSION_NOT_FOUND`) the client matches with autocomplete
  instead of a magic `message` string.
- **`createErrorHook({ codeMap, render })`** (`stitchkit/server`) — an `onError`
  hook from an exhaustive `Record<StitchErrorCode, …>` map + an envelope
  renderer; never leaks an internal message.
- **`createToolLogger()`** (`stitchkit/tools`) — a ready `afterToolCall` preset
  that logs every tool call (ok/failed, duration, endpoint identity), with an
  optional `onRecord` metrics sink. **`summarizeTransports(services)`** returns
  per-transport operation counts for a boot-time summary.
- **`createEntityCacheHandlers()`** (`stitchkit/react`) — declarative
  created/updated/deleted cache handlers for `createCacheBridge`, patching the
  `Paginated<T>` list + detail queries (does not flatten pages).
- The bare-fetch client path now applies an endpoint's declared `timeout` (via
  `AbortSignal.timeout`) — it previously ignored it, so a declared `timeout` did
  nothing on that path. The ky path already applied it.
- **`DEFAULT_CORS_ALLOW_HEADERS`** exported from `stitchkit/server` — the default
  allow-list, to extend (not replace) when setting a custom `cors.headers`.
- The API reference — and the generated `llms.txt` / `llms-full.txt` a consuming
  agent reads — now documents ~45 previously-missing public exports (the OAuth
  provider, MCP Apps, the native `mountDownload` / `mountUpload` / `mountWait`
  tools, `signJwt`, PKCE, the whole `stitchkit/node` entry). No code change; the
  surface was already there, just undocumented. A new test keeps every export
  documented from now on.

### Changed

- **`createSocketIOClient` loads `socket.io-client` lazily.** It is no longer a
  static import of the root `stitchkit` entry, so `import { defineContract }`
  (or any non-socket use) no longer drags the Socket.IO client into a bundle —
  a minimal `bun add stitchkit zod` quick start now runs without the peer
  installed. The peer loads on the first `connect()`; the connection opens
  asynchronously as it always did, and a missing peer throws a clear
  install-me error. No API change.
- **Multipart on the `HttpClient` path now uses the endpoint's declared method**
  (`POST` / `PUT` / `PATCH`) instead of always `POST` — a `PUT` upload no longer
  silently becomes a `POST`. A multipart endpoint declared `GET` / `DELETE` now
  throws (it never had a valid body verb).
- **An `onRequest` hook's early `Response` now carries CORS headers** like every
  other response exit — a short-circuit (auth wall, maintenance page) answered
  to a browser is now readable cross-origin.

## [0.18.0] — 2026-07-09

### ⚠️ Breaking changes

- **The typed client now throws on a non-flat `GET` / `DELETE` input field**
  (a nested object, an array with non-primitive items, a function). Previously
  such a field was **silently dropped** from the query string, sending a subtly
  incomplete request. A query string can only carry `string` / `number` /
  `boolean` and arrays of `string` / `number` — see
  [Contracts → query input](docs/guide/contracts.md#query-input-get--delete).
  `// before: api.search({ filter: { status: 'active' } })  → GET /search (filter silently dropped)`
  → `// after: throws "GET /: input field \"filter\" is a nested object …" — flatten the field or use POST`
  Flat fields and primitive arrays are unaffected. Both client paths
  (`createHttpClient` adapter and the bare-fetch `ClientConfig` mode) enforce
  the same rule.

### Added

- **`createHttpClient` — `trace` option (`boolean`, default `false`).** Emits a
  W3C `traceparent` header with a fresh root trace on every request. The server
  already continues an inbound `traceparent` (`resolveTraceContext`), so with
  this on, a browser call, its HTTP handler and every nested tool call share
  one trace id end-to-end. A `traceparent` set via `headers` wins — the client
  never overwrites it.
- **Trace helpers on the root `stitchkit` entry.** `createTraceContext`,
  `formatTraceparent`, `parseTraceparent`, `childSpan` and the `TraceContext`
  type are now also exported from the browser-safe root entrypoint (they are
  Web Crypto-only), so a custom client can format its own `traceparent` without
  importing the server-only `stitchkit/observability`.
- **`listToolNames(services)` in `stitchkit/tools`.** Resolves every tool name
  the services expose — the `toolName` override or the derived name, with its
  `(service, method)` identity and tool transports (`MCP` / `AGENT` / `CLI`),
  sorted. Built on the exact resolver the mounts use, so it can never drift
  from what actually mounts. Use it for a name-baseline snapshot test (a
  derived-name drift across upgrades fails CI instead of silently breaking MCP
  client configs) and for migration diffs. Returns `ToolNameEntry[]`.

## [0.17.0] — 2026-07-05

### Added

- **`createSocketIOClient` — `onConnectionChange` now passes the disconnect
  reason.** The listener gains an optional second argument:
  `(connected: boolean, reason?: string) => void`, where `reason` is the
  Socket.IO disconnect reason (`io server disconnect`, `transport close`,
  `ping timeout`, …) on a down event and `undefined` on connect. Purely additive
  — an existing `(connected) => void` listener keeps working unchanged.
- **`createSocketIOClient` — `reconnectOnServerDisconnect` config option
  (`number | false`, default `1000` ms).** When the **server** initiates the
  disconnect (reason `io server disconnect`, e.g. a backend restart or an
  auth-gate drop), Socket.IO by design does **not** auto-reconnect — a long-lived
  client would stay dead for good. The client now recycles itself after the given
  delay, reconnecting on the same socket (which re-reads the `auth` function, so a
  rotated token is picked up automatically). Set `false` to keep Socket.IO's
  stay-disconnected default. Other disconnect reasons are untouched — Socket.IO's
  own reconnection already handles them.

### Changed

- **`createSocketIOClient` now recovers from a server-initiated disconnect by
  default.** Previously such a disconnect left the client permanently down; it now
  recycles after 1000 ms (see `reconnectOnServerDisconnect` above). Not a breaking
  API change — no signature or export changed — but the runtime behavior differs;
  pass `reconnectOnServerDisconnect: false` to restore the old behavior.

## [0.16.0] — 2026-06-26

### ⚠️ Breaking changes

- **`ai` peer dependency now requires `^7.0.0` (dropped v6).** `mountAgent` /
  `createToolkit` build the Vercel AI SDK `ToolSet` from your contract, so the
  `ai` major stitchkit links against must match the one your app runs. AI SDK 7
  keeps the symbols stitchkit uses — `tool`, `zodSchema`, `ToolSet` — source
  compatible, so **no stitchkit code changed** and the agent-tool surface behaves
  identically. But a consumer still on `ai@6` will hit a peer-dependency conflict
  on upgrade. Move your app to `ai@7` in the same step.
  `// before: "ai": "^6"` → `// after: "ai": "^7"`
  (if your app uses more of the SDK than stitchkit's tool mount, run
  `npx @ai-sdk/codemod v7` to migrate the rest.)

## [0.15.2] — 2026-06-26

### Fixed

- **A `ToolExtend` no longer strips a non-extended tool's own colliding param.**
  (`stitchkit/tools`) `createToolRunner` resolved the extend context only for a
  tool the extend applied to (`shouldExtend`), but stripped the extend keys from
  **every** tool's arguments. So a tool the `extend.filter` excluded, whose own
  contract param is named like an extend key (e.g. a `botId` path param on a
  service the extend doesn't cover), had that argument silently removed → the
  handler received it as `undefined` and validation failed (`Invalid params:
  <key>`), even though the client sent it. The strip is now gated on
  `shouldExtend`, mirroring the resolve — and `applyExtend` already forbids an
  extend key clashing with an extended tool's own field, so a non-extended tool's
  matching param is always legitimately its own. Affects all tool transports
  (MCP / agent / CLI — shared `createToolRunner`).

## [0.15.1] — 2026-06-22

### Fixed

- **Flatten collision-soundness now covers JSON-invisible checks at any depth.**
  (`stitchkit/tools`) 0.15.0 widened a colliding field to `z.unknown()` when its
  kept schema carried a `.refine()`/custom check, but the check was **shallow** —
  it only inspected the top node. A constraint nested below the kept field — behind
  a `.pipe()` output, an object field, an array element, or a `.default()` wrapper —
  still leaked verbatim onto the sibling variant and rejected its valid value (the
  same advertise-stricter-than-union hole, relocated deeper). `hasChecks` is now
  **deep** (recurses through wrappers, object fields, array items and both sides of
  a pipe), so any hidden constraint on a collided key widens to `z.unknown()`.
  Found by a 3-agent final-validation pass. → ADR 0033.

## [0.15.0] — 2026-06-22

### Fixed

- **`flattenUnionInput` no longer produces an unsatisfiable schema when variants
  share a key with different shapes.** (`stitchkit/tools`) The variant-field merge
  was first-wins: two variants declaring the same key with a different type (e.g.
  `media: object` in one, `media: array` in another) silently dropped one → the
  advertised schema was *stricter* than the original union → for the losing
  variant **no valid input existed** (the advertised schema rejected one form, the
  union rejected the other). The merge now **widens** the advertised field to a
  superset — identical types kept, string literal/enum collisions merged into one
  widened `enum`, otherwise `z.unknown()` — so it accepts every variant's value
  while staying free of `oneOf`/`anyOf` (the original union still validates the
  real shape). Covers the same defect on differing enums, object shapes, defaults
  and nested unions. → ADR 0033.
- **Discriminator handling.** A multi-value `z.literal([...])` discriminator now
  keeps all its values, and a `z.enum` discriminator is accepted. A union that
  cannot be flattened (non-string discriminator, non-object variant) is left
  untouched instead of throwing — it no longer crashes the whole `mountMcp` build.
  → ADR 0033.
- **`validateMcpSchemas` now validates the schema that actually ships.** It
  ignored `flattenUnionInput`/`extend`, so the build-time deploy check vetted the
  *un-flattened* schema — falsely failing union inputs and hiding flatten
  incompatibilities. It now takes those options (forwarded by `createMcpHandler`).
  → ADR 0033.
- **`params` + discriminated-union input is now a mountable tool.** `params` and
  `input` are flattened separately then merged, so a union input becomes a
  `ZodObject` and merges with path params into one object — instead of an `allOf`
  intersection MCP rejected. → ADR 0033.
- **`coerceJsonArgs` repairs nested double-serialization.** It coerced only
  top-level args and skipped union inputs; it now recurses into object fields,
  array items and the matching variant of a discriminated union, so a model's
  stringified nested value is un-stringified at any depth. → ADR 0033.

### Added

- **`flattenUnionsDeep` recurses into plain `ZodUnion` members and `ZodRecord`
  values** — a discriminated union nested there now flattens too. → ADR 0033.

## [0.14.0] — 2026-06-22

### Fixed

- **Domain errors no longer collapse to `INTERNAL_SERVER_ERROR` on tool calls.**
  `AppError.is` used `instanceof`, but the package ships as two `bun build`s
  (browser + server) that each bundle their own copy of the `AppError` class. A
  consumer's domain error (`class DomainError extends AppError`, extending the copy
  from `stitchkit`) thrown inside an MCP / agent tool handler or `lifecycle.beforeHandle`
  was checked against the *server* build's copy → `instanceof` false → the real
  `code` / `details` / `hint` were dropped and the model received a generic
  `INTERNAL_SERVER_ERROR` (so weak models retried blindly, cascading 500s). HTTP via
  the framework was affected by the same fragility. `AppError.is` now identifies by a
  global `Symbol.for('stitchkit.AppError')` brand instead of `instanceof`, so every
  chunk's copy — and every consumer subclass — is recognised across the bundle and
  across realms. The brand is non-enumerable (invisible to JSON / spread / keys).
  Additive: it recognises everything `instanceof` did, plus the cross-boundary cases.
  → ADR 0032.

## [0.13.0] — 2026-06-22

### Fixed

- **`flattenUnionInput` now flattens nested discriminated unions, not just the
  top level.** (`stitchkit/tools`) The flag advertises a discriminated union as a
  flat object so a tool schema carries no `oneOf` / `anyOf` (which weaker models
  drop or mangle) — but it only ever flattened a union that was the *entire* input.
  A union nested inside an object field or an array item (e.g. a `content.parts[]`
  that is an array of a discriminated union) still reached the model as `oneOf`. It
  is now **deep**: every discriminated union is flattened at any depth — object
  fields, array items, and through `optional` / `nullable` / `default` /
  intersection wrappers — with `.describe()` hints preserved. Still advertised-only
  and lossy (the original schemas remain the validation schemas in
  `executeToolMethod`), still opt-in behind the same flag, and schemas a transform
  cannot safely rebuild (refined / piped / lazy / plain unions) are left as-is.
  → ADR 0031.

### Added

- **`flattenUnionsDeep`** (`stitchkit/tools`) — the recursive flatten exposed
  beside `flattenDiscriminatedUnion`, for building a `oneOf`-free advertised schema
  directly.

## [0.12.0] — 2026-06-18

### Added

- **`RequestEvent.httpMethod` — the contract verb on tool events.**
  (`stitchkit/observability`) A tool event carries `method: 'TOOL'`; `httpMethod`
  now carries the endpoint's declared verb (`POST` / `GET` / …), so one filter
  tells a read from a write across HTTP and tools —
  `(event.httpMethod ?? event.method) !== 'GET'`. The raw verb, not a derived
  `isMutation` flag (the app decides). A project can fold a hand-rolled tool audit
  into the single `createAuditHook`. → ADR 0030.
- **`errorDetail` on tool audit events** — a failed tool call now carries the
  structured `ToolResult.details` (sanitised) on `RequestEvent.errorDetail`,
  symmetric with the HTTP path. → ADR 0030.

### Changed

- **`setRequestError({ details })` now accepts `unknown` and sanitises it.**
  (`stitchkit/observability`) `details` was typed `JsonValue` (0.11.0), so passing
  a domain `AppError`'s `Record<string, unknown>` details needed a
  `JSON.parse(JSON.stringify(...))` round-trip to launder the type. It now accepts
  the detail raw and runs it through `sanitizePayload` (the same masking/capping as
  the payload) before it lands on `RequestEvent.errorDetail` — no pre-laundering,
  and `errorDetail` can no longer leak a secret. (Considered narrowing
  `AppError.details` to `JsonValue` instead — rejected, it breaks the boundaries
  that build an `AppError` from untyped network data. → ADR 0030.)

### Fixed

- **The access log renders the error code even when `onError` returns its own
  Response.** 0.10.0 rendered `errorCode` only on the framework-default error
  path, so a project with a custom error envelope saw `← 400` with no code. The
  code is now derived from the original error (side-effect-free, no double log) on
  the `onError`-Response path too. → ADR 0030.

## [0.11.0] — 2026-06-18

### Added

- **Audit events carry the endpoint's `(serviceName, action)` identity.**
  (`stitchkit/observability`) `RequestEvent` gains `serviceName` / `action` — the
  stable contract identity of the matched operation (→ ADR 0022), populated on the
  HTTP path and the tool path alike, from the contract rather than parsed from the
  URL. The HTTP pipeline writes it into the request context at route-match, *before*
  validation, so even a pre-handler (400) failure is attributed to its operation.
  A sink with `service` / `action` columns no longer parses them out of `path`.
  → ADR 0029.
- **`setRequestDimensions` — domain dimensions on the audit event.**
  (`stitchkit/observability`) `RequestEvent` gains an opaque
  `dimensions?: Record<string, string>` bag the core attaches no meaning to (the
  ADR 0021 passthrough pattern). Resolve a tenant / project / entity id cheaply
  from `ctx.params` / headers in `beforeHandle` (success) or `onError` (a
  pre-handler failure, which carries `ctx.params` / `ctx.req` since 0.10.0) and it
  lands on the event for the request, success or failure alike — instead of the
  sink re-deriving identity from the path. → ADR 0029.

  Together these let a project drop a hand-rolled `afterHandle` + `onError` audit
  and adopt `createAuditHook` (now identity- and dimension-complete), which also
  removes that split's success/error asymmetry.

## [0.10.0] — 2026-06-17

### ⚠️ Breaking changes

- **`createContractDispatcher` removed** (`stitchkit/tools`) — along with the
  `ContractDispatcher` and `ContractDispatcherConfig` types. It shipped in 0.9.0
  for one requesting consumer (a webview ↔ local-sidecar raw-WebSocket lane), who
  on integration did not adopt it: their boundary already had a ~40-line executor,
  the typed-envelope benefit was a ~10-line addition to their own wire, and
  migrating *to* the dispatcher was net +90–110 lines. No other consumer uses it,
  so the export is withdrawn rather than carried as speculative surface toward 1.0.
  The execution core (`executeToolMethod`) is unchanged and still internal — a BYO
  executor can be re-exposed on real evidence later. The rest of 0.9.0
  (`idempotent`, `createRetainedTopics`, `MultipartFile` / `FileDescriptor`, the
  open `TransportSource` union) is unchanged. → ADR 0028.

  ```ts
  // before: const d = createContractDispatcher(service, { source: 'local-ws' })
  //         const result = await d.dispatch(method, args)
  // after:  run the method on your own transport — validate the frame against the
  //         contract's Zod schemas and call the handler (the ~40-line executor a
  //         raw-WS/IPC lane already has). `ctx.source` stays an open tag.
  ```

### Fixed

- **`onError` now sees the path params and the request on a validation failure.**
  Body/param validation runs before `beforeHandle`, so a malformed request threw
  while the context was still being assembled — `onError` (and any audit built on
  it) received an empty context: no `params`, no request, so a pre-handler failure
  could not be attributed to the resource it targeted. The context is now bound
  from the URL (path params, request) *before* parsing, so a validation failure
  still hands `onError` the matched path params, the `Request`, and the endpoint
  identity. The schema-validated `params` / `input` still replace the raw values
  on success — no change to a successful request.

### Added

- **`req` / `url` / `headers` are first-class, typed fields on the handler
  context.** They were already present at runtime but only under the context's
  index signature (`unknown`), so reading them needed an `as` cast. They are now
  declared on `RuntimeContext` / `HandlerContext` as optional Web Fetch types
  (`Request` / `URL` / `Headers`) — set on the HTTP transport, absent on the tool
  transports (MCP / agent / CLI / a bring-your-own lane). The core stays
  Fetch-clean. Additive — existing code is unaffected.
- **The built-in access log renders the error code.** A failed request logged
  `← 400 3ms` with no code, though the framework already knew it. The completed
  line now carries it — `← 400 VALIDATION_ERROR 3ms` (dev) / an `errorCode` field
  (prod JSON and a custom `StitchLogger`).
- **`setRequestError` accepts structured `details`, surfaced as
  `RequestEvent.errorDetail`.** (`stitchkit/observability`) The error handler can
  record the structure the message string flattens (e.g. the failing Zod issues)
  alongside the code and message; `createAuditHook` carries it onto the audit
  event. Additive — `details` is optional.

## [0.9.0] — 2026-06-05

### Added

- **Run a contract over a bring-your-own transport — `createContractDispatcher`.**
  (`stitchkit/tools`) Drives a `defineContract` over a transport stitchkit does
  not own (a raw-WebSocket lane between a webview and a local sidecar, an IPC
  channel, a queue worker) without hand-rolling a method registry. `dispatch(method,
  args, context?)` runs a method by its contract key through the **same** execution
  core as the MCP / agent mounts — same Zod validation, the same `{ ok, data } |
  { ok: false, code, details, hint }` envelope, the same `beforeToolCall` /
  `afterToolCall` hooks and `beforeHandle` scope gate. The app keeps its own wire
  (framing, handshake, reconnect); stitchkit ships the executor, not a competing
  engine. → ADR 0027.
- **`idempotent?: boolean` on an endpoint** — a transport-neutral hint that the
  operation is safe to call twice with the same input (like HTTP `PUT`/`DELETE`).
  The core attaches no behaviour; it rides through to `MethodDef.idempotent`, where
  a retrying transport reads it to decide whether to replay a call after a
  reconnect. → ADR 0027.
- **`createRetainedTopics` — sticky events (retained last value).** (`stitchkit`,
  browser-safe) A transport-agnostic store that replays the last payload per topic
  to a late subscriber (MQTT retained / `BehaviorSubject`), so a subscriber that
  connects or re-renders after an event still sees current state.
  `createSocketIOClient` gains a **`retain`** option that uses it — list the
  server → client events to retain and a late `on()` handler is replayed the last
  value at once (and across a `disconnect()` / `connect()` cycle). → ADR 0027.
- **`TransportSource` is now an open union** (`… | (string & {})`) — the four
  built-in transports keep autocomplete, and a bring-your-own transport can tag
  its calls (`source: 'local-ws'`). Additive — no existing value breaks. → ADR 0027.

- **Typed client multipart accepts a platform file descriptor, not only `Blob`.**
  React Native / Expo represent a file as `{ uri, name, type }` (their `FormData`
  streams it from disk by `uri`); the client previously hard-required
  `file instanceof Blob`, forcing RN consumers to bypass the typed client and
  hand-roll `FormData` + `fetch` (losing baseUrl / auth / per-endpoint timeout /
  `ApiError` / output parsing). The multipart file field now accepts
  `Blob | FileDescriptor`, and the new public types `MultipartFile` and
  `FileDescriptor` let a consumer type its own upload helpers. The web / Bun path
  is unchanged (`Blob`); the descriptor is matched only when it carries string
  `uri` + `name` + `type` and is not a `Blob`.

## [0.8.1] — 2026-06-05

### Fixed

- **Browser bundlers no longer break on the root `stitchkit` entry.** A
  `createRequire` / `node:module` helper from the MCP-apps code was hoisted by the
  bundler (`--splitting`) into a shared chunk that the browser-safe root entry
  side-effect-imported, so a client build (Next.js / Turbopack) failed with
  *"the chunking context does not support external modules (request:
  node:module)"*. The browser-safe entrypoints (`stitchkit`, `/react`,
  `/contract`) are now built **separately** from the server / tools entrypoints,
  so no Node built-in can leak into their graph; a post-build
  `check-browser-clean` guard fails the build if one ever does, and the Node
  smoke test now also runs in the local `verify` gate (not just CI).

## [0.8.0] — 2026-06-05

### Server

- **Raw routes combine `:param` with a trailing `/*` wildcard** — `/app/:slug/*`
  now matches `/app/x/a/b` with `ctx.params.slug === 'x'` and the remainder in
  `ctx.params['*']` (an SPA deep-link fallback). Previously a trailing `/*` was a
  literal prefix and a `:param` before it was not interpolated, so such a route
  404'd. Pure literal wildcards (`/static/*`) are unchanged and now also expose
  the remainder as `params['*']`.

### Pagination

- **`encodeCursor` / `decodeCursor`** (`stitchkit`) — the opaque cursor codec that
  completes the pagination story (`Paginated` / `paginatedSchema` /
  `createCursorQuery` already shipped). Encode a keyset value (`{ v, id }`) into
  the `nextCursor` string and decode + Zod-validate it back (garbage / malformed →
  `null`, treated as "no cursor"). base64url over UTF-8 via `btoa`/`atob` — works
  on the server, the typed client and the browser, and a non-ASCII sort value
  round-trips (a naïve `btoa(JSON)` corrupts it; `Buffer` is not browser-safe).
  The keyset WHERE clause stays in the app (ORM-specific); this is only the
  string ⇄ value codec.

### Docs & packaging

- **The package now ships `llms.txt` + `llms-full.txt`** — a consumer-agent entry
  point. `llms.txt` is a curated index of the guide + reference; `llms-full.txt`
  inlines the whole guide for offline use. Generated from `docs/` by
  `bun run gen:llms` (runs in `build`). A coding agent in a consuming project
  reads them from `node_modules/stitchkit/`.
- **A Claude Code skill** (`skills/stitchkit/`) — the consumer build workflow for
  agents that support skills.
- **Breaking-change marking convention + an [upgrading guide](docs/guide/upgrading.md)** —
  a release that breaks a public API leads its changelog entry with a
  `### ⚠️ Breaking changes` section (with before → after); a version without one
  is purely additive. Docs reorganised into two roads — *build with* (README +
  guide + `llms.txt`) vs *develop* (AGENTS.md + CONTRIBUTING).

## [0.7.0] — 2026-06-05

### Errors

- **Published stitch error-code registry** — `STITCH_ERROR_STATUS` (the `code →
  HTTP status` map for the codes stitchkit itself emits), `StitchErrorCode` (its
  `keyof`, so type and map never drift) and `isStitchErrorCode()`, exported from
  `stitchkit` and `stitchkit/server`. A consumer maps stitch → app codes in an
  `onError` hook against `Record<StitchErrorCode, …>` instead of a hand-copied
  string list — a renamed/added code becomes a TS error, not a silent 500.
  `appError()` and the router resolve status through it (`METHOD_NOT_ALLOWED` →
  405). → ADR 0026.

### Tools

- **`afterToolCall` / `beforeToolCall` now receive the `MethodDef`** as a final
  argument — the tool-side twin of `afterHandle(ctx, result, endpoint)`. Read
  `endpoint.serviceName` / `.key` / `.meta` directly for audit / metrics; no
  toolName→identity map and no replicating the internal tool-naming (which lost
  audit rows for auto-named tools). → ADR 0022.

### Server

- **Configurable multipart upload limit** — `EndpointDef.maxUploadBytes`
  (per-route) and `createServer`/`createHandler` `maxUploadBytes` (global
  default) thread into `parseMultipart`, replacing the hard-coded 25 MB cap. A
  per-route value overrides the global; without either the 25 MB framework
  default applies (avatar 5 MB vs video 200 MB declared per endpoint).
- **Actionable missing-peer errors** — `createSocketIOServer` now turns a missing
  optional peer into `"needs the optional peer \"@socket.io/bun-engine\" — install
  it: bun add @socket.io/bun-engine"` instead of a bare `Cannot find module` at
  bootstrap.

### Docs

- New **peer-dependency matrix** (feature → packages) in getting-started, so the
  optional peers each feature needs are discoverable up front.
- Documented that span ids live in the observability request context
  (`getRequestContext()?.trace`), not on the handler `ctx` — the core carries a
  single `traceId`.

## [0.6.0] — 2026-06-05

### Range-capable file serving

- **`serveFile(req, opts)`** (`stitchkit/server`, Bun) — serve a file with full
  HTTP `Range` support (`206` / `416` / `Content-Range` / `Accept-Ranges`) plus
  the conditional-request handling Range correctness needs: weak `ETag`,
  `Last-Modified`, `If-Range`, and `If-None-Match` / `If-Modified-Since` → `304`.
  Handles `HEAD`, streams the byte range via `Bun.file().slice()` (no full read
  into memory), and auto-detects `Content-Type`. For media seeking / caching that
  `staticRoute` deliberately does not cover. → ADR 0023.
- **`parseByteRange(header, size)`** + **`weakETag(size, mtimeMs)`** — the pure,
  runtime-neutral core, exported for direct use and unit testing. Single-range
  only; multiple ranges return `null` (full `200`).
- **`staticRoute` now detects media MIME types** (mp4 / webm / mov / mp3 / m4a /
  wav / ogg / pdf / wasm / …) — the extension→MIME map is shared with
  `serveFile`. Behaviour is otherwise unchanged (still basic, in-memory).

### Resource-scoped mounting & client

- **`scopePrefixes`** on `createServer` / `createHandler` — a `scope → URL prefix`
  map (`{ tenant: 'tenants/:tenantId', … }`). Each `services` entry mounts under
  its `service.scope` prefix (`:param` segments reach the context); an unmapped
  scope mounts flat; explicit `groups` are unaffected. Declares the
  scope↔prefix mapping once instead of hand-partitioning into groups. Scope stays
  a free string. → ADR 0024.
- **Typed scoped client** — `stripPrefixKeys` (a `const` tuple) now adds the
  consumed keys as required, typed args on every method of the client
  `createClient` returns. `createClient(c, http, { stripPrefixKeys: ['tenantId'] })`
  → `api.list({ tenantId, … })` is typed; the per-tenant scoped-client type
  wrapper is no longer needed. The **bare-fetch client** (a plain `{ baseUrl }`
  config) now also honours `pathPrefix` / `stripPrefixKeys` — previously only the
  `HttpClient` path did, so the typed keys had no runtime effect there.
  `TypedHttpClient<C>` is now an alias of the new `ScopedHttpClient<C, unknown>`
  (structurally identical). → ADR 0025.

### Realtime

- **`SocketIOServerConfig.serverOptions`** — a typed passthrough for the rest of
  socket.io's `ServerOptions` (`maxHttpBufferSize`, `connectionStateRecovery`,
  `perMessageDeflate`, `connectTimeout`, …). On Bun the engine-level options
  (`maxHttpBufferSize`, ping heartbeat, `upgradeTimeout`) are now forwarded to the
  hand-built `@socket.io/bun-engine` too — previously only `path` reached it, so a
  configured `maxHttpBufferSize` was silently dropped and large emits truncated at
  the 1 MB default. → ADR 0008.

### Raw-route helpers

- **`respondJson` / `errorResponse` / `parseBody`** (`stitchkit/server`) — the
  three things every raw route re-implemented: a JSON response (`204` for
  null/undefined), the framework error envelope from any thrown value (via
  `normalizeError`, with `x-request-id` when in a request context), and a
  no-throw Zod body parse (`data | null`). Conveniences over the existing error
  normalization — raw routes and contract routes now return identical errors.

### Tools

- **`McpServerBuildConfig.extend`** — `ToolExtend` now reaches the batteries-path
  (`createMcpHandler` / `buildMcpServer`), not only the manual `mountMcp` /
  `mountAgent`. Add a tool argument (e.g. a `tenantId` resolved into handler
  context) without hand-wrapping every service. → ADR 0007.

### Endpoint identity for hooks & audit

- **`MethodDef.serviceName` + `MethodDef.key`** — stable `(service, action)`
  identity (contract prefix + endpoint key), populated by `implement` /
  `implementRemote`. Read it in `beforeHandle` / `afterHandle` / `onError` (or on
  a tool mount) to key audit / metrics — the action is not in the URL and
  `toolName` is absent on HTTP-only endpoints, so this is the only stable pair.
  → ADR 0022.
- **`implementRemote` now passes `EndpointDef.meta` through** — it was dropped for
  remote-proxied contracts (`implement` already carried it). → ADR 0021.

### Client

- **`ContractClientConfig` and `ClientConfig` are now exported from the root
  `stitchkit` entrypoint** — the per-tenant / resource-scoped client config and
  the bare-fetch client config (siblings of `HttpClientConfig` /
  `SocketIOClientConfig`, which were already exported).

### Fixed

- **`safePath` no longer ships raw control bytes in `server/logger.ts`** — the
  sanitiser was a regex literal containing literal `\x00`–`\x1f`/`\x7f` bytes,
  which older Bun regex parsers (≤ 1.3.5) reject at parse time, so `import
  'stitchkit'` threw on those versions (`engines.bun >= 1.2.0`). Rewritten as a
  char-code filter (no regex, no raw bytes); a regression test scans `src/**`
  for raw control bytes so it cannot recur.

### Docs

- Documented the `EndpointDef.meta` gotcha — declare a meta type as a `type` /
  inline literal / `satisfies`, not an `interface` (an interface is not
  assignable to `Record<string, unknown>`). Guide + ADR 0021 + field JSDoc.
- New **multi-tenant / resource-scoped** guide (`docs/guide/multi-tenant.md`) —
  contract → `scopePrefixes` server → auth → typed scoped client → `extend` for
  the AI surface, end to end.
- **Node deployment** documented — `serveNode` in getting-started and a "Deploy on
  Node" section (`@types/bun` peer, `transports: ['websocket']`, Bun-only helpers).

## [0.5.0] — 2026-06-05

### Endpoint metadata passthrough

- **`EndpointDef.meta`** + **`MethodDef.meta`** (`Record<string, unknown>`) — an
  opaque, app-defined per-endpoint metadata bag the core attaches no meaning to
  (the `scope`-style escape-hatch). It rides through `implement()` and is
  readable in lifecycle hooks (`beforeHandle`/`afterHandle`/`onError`) and on
  tool mounts — for app concerns the generic core does not model (feature gate,
  rate tier, cache hint, doc tag). Never serialized into OpenAPI. → ADR 0021.

## [0.4.0] — 2026-06-05

### Realtime — token handshake auth + a raw WebSocket lane

- **`SocketIOClientConfig.auth`** (`stitchkit`) — token-based handshake auth, the
  alternative to cookie auth (`withCredentials`). Reaches the server as
  `socket.handshake.auth`. A **function** form (sync or async) is re-read on
  every (re)connect, so a rotated token is picked up without recreating the
  client (and losing durable subscriptions). **`query`** and **`extraHeaders`**
  added alongside. No server change — the gate stays project `io.use(...)`.
- **`composeWebSocketHandlers`**, **`webSocketLane`**, **`socketIoLane`** +
  types **`ComposedLane` / `WebSocketLane` / `WebSocketComposeConfig`**
  (`stitchkit/server`, Bun-only) — compose Bun's single `websocket` handler from
  several lanes, so a truly-raw binary lane can run beside Socket.IO on one
  server. Routing is by a positive raw marker on `ws.data`; Socket.IO is the
  catch-all, so the engine's opaque data is never inspected — cast-free. → ADR 0020.

### MCP Apps — interactive UI widgets

A contract tool can now render an inline UI widget in the chat (MCP Apps /
SEP-1865). stitchkit owns the generic plumbing; the app owns the widget HTML/UI.

- **`EndpointDef.ui`** — a tool endpoint declares `ui: { resourceUri, visibility? }`;
  its MCP registration carries `_meta.ui` so a host renders the named `ui://`
  resource as a widget for that tool's results.
- **`McpServerBuildConfig.resources`** + **`mountMcpResource()`** (`stitchkit/tools`) —
  serve `ui://…` UI resources over `resources/list` / `resources/read`, default
  MIME `text/html;profile=mcp-app`, with per-resource `_meta.ui` (CSP, border, domain).
- **`inlineMcpAppBundle()`**, **`RESOURCE_MIME_TYPE`**, **`EXT_APPS_BUNDLE_PLACEHOLDER`**,
  **`McpResourceDef` / `McpAppCsp` / `McpAppResourceMeta`** (`stitchkit/tools`) —
  inline the `@modelcontextprotocol/ext-apps` runtime (new optional peer) into a
  widget HTML; the app keeps full ownership of the widget markup.

### CLI — the fourth transport

A `defineContract` now drives a command-line program too, peering with the HTTP,
MCP and agent surfaces — same validation, same auth gate, same error model
(HTTP ≡ MCP ≡ agent ≡ CLI). See [ADR 0016](./docs/decisions/0016-cli-transport.md)
and the [CLI guide](./docs/guide/cli.md).

- **`createCli()`** (`stitchkit/cli`, also `stitchkit/tools`) — build and run a
  CLI from contract services: `<app> <command> [positional] [--flags]`. Resolves
  identity once at startup, routes each command through the shared
  `executeToolMethod` pipeline. The `stitchkit/cli` entrypoint needs neither the
  MCP SDK nor `ai`.
- **`Transport` gains `'CLI'`, `TransportSource` gains `'cli'`.** CLI exposure is
  **opt-in** — a method is a command only when its `expose` lists `'CLI'`.
- **CLI-unique behaviour:** schema-aware argv coercion, positional args, piped
  stdin, `--json` / `--quiet` / `--dry-run`, per-`ToolResult.code` exit codes,
  `--output-dir` downloads, and a generic `--wait` poller (`pollUntilDone`).
- **`parseCliArgs`, `emitResult`, `DEFAULT_EXIT_CODES`, `CliConfig`,
  `CliWaitConfig`, `ExitCodeMap`** and friends are exported for advanced use.
- The core ships **no binary** — `createCli` is the building block; an app writes
  its own `#!/usr/bin/env node` executable and `bin` entry.
- **Output is JSON** — pretty-printed by default (like an MCP tool result),
  compact with `--json` for `| jq`. No hand-formatted tables; the audience is
  agents / scripts. Per-command `format` overrides are intentionally not shipped.
- **`passthrough`** — a command's unknown `--flags` fold into a freeform object
  field (`generate <model> --prompt … --aspect_ratio 16:9` → `parameters`), no
  `--parameters '{json}'` blob.

### Generic native MCP tools

The imperative tools the contract model can't express — shipped generic so an
app configures them instead of hand-rolling on the raw SDK. → [ADR 0019](./docs/decisions/0019-generic-native-tools.md).

- **`mountWait` / `mountDownload` / `mountUpload`** (`stitchkit/tools`) — native
  MCP tools (poll-until-done / save URL to disk / upload a local file); the app
  injects the domain (`poll` / `done`, `resolveUrl`, `upload`).
- **`pollUntil`** — one backoff/timeout poll loop behind both the CLI `--wait`
  (`pollUntilDone`) and `mountWait` — no duplicate loop.
- **`type McpServer` is re-exported** from `stitchkit/tools` so a native-tool
  registrar needs no direct `@modelcontextprotocol/sdk` import.

### Fixes

- **Remote errors keep their code.** `implementRemote` translates the typed
  client's `ApiError` to `AppError`, so a proxied remote `400` surfaces as a
  clean `VALIDATION_ERROR` (correct exit code, no stack) instead of being
  flattened to `INTERNAL_SERVER_ERROR`.
- **`z.record(...)` arguments are JSON-coerced** — a `--parameters '{…}'` string
  for a record-typed field now parses (was object/array only).

### Typed tool-path context

- **`createToolkit<AppContext>()`** (`stitchkit/tools`) — the tool-side mirror of
  `createImplement`. Returns context-pinned `mountMcp` / `mountAgent` /
  `buildMcpServer` / `createMcpHandler` / `createStdioMcpServer` / `createCli`,
  type-checking the injected `context` (and `ToolExtend.resolve`) against your
  app's context shape. Pure typing sugar; the loose form still compiles.
  See [ADR 0017](./docs/decisions/0017-typed-tool-context.md). `ToolExtend` is now
  generic (`ToolExtend<TContext>`).

### OpenAPI 3.1 from the contract

- **`generateOpenApiDocument()` / `openApiRoute()`** (`stitchkit/server`) —
  generate an OpenAPI 3.1 document straight from contract services (HTTP-exposed
  methods only), sharing the single `toJsonSchema` point and the `jsonSchemaFields`
  walker with the CLI `--help` table. No decorators, no parallel spec.
  See [ADR 0018](./docs/decisions/0018-openapi-generation.md).

### OAuth 2.1 for MCP

A remote MCP server can now be a native Claude (Desktop / web) custom connector —
the framework ships the OAuth 2.1 resource-server machinery, the app supplies
only identity and storage. See [ADR 0015](./docs/decisions/0015-oauth-resource-server.md).

- **`createMcpHandler({ protectedResource })`** — a `401` now carries
  `WWW-Authenticate: Bearer resource_metadata="…"` (RFC 9728 §5.1) so a client
  can discover the authorization server.
- **`oauthProtectedResourceRoute()`** (`stitchkit/tools`) — serves
  `/.well-known/oauth-protected-resource` (RFC 9728).
- **`mountOAuthProvider()`** (`stitchkit/tools`) — returns the authorization-
  server routes: AS metadata (RFC 8414), Dynamic Client Registration
  (RFC 7591), `/authorize` and `/token` with PKCE (RFC 7636) and resource
  indicators (RFC 8707). Pluggable `clients` / `codes` / `refreshTokens` stores
  and an `authorizeUser` login/consent callback.
- **`signJwt()`** (`stitchkit/server`) — HS256 signer, the issuing counterpart
  of `verifyJwt`; mints access tokens whose `aud` binds them to one resource.
- **`verifyPkce()` / `deriveCodeChallenge()`** (`stitchkit/server`) — S256 PKCE.

### Observability

- **`RequestEvent` gains `authMethod` and `clientId`** — the audit event now
  carries how a tool call authenticated (`'oauth'` / `'apikey'`) and the OAuth
  client id, threaded through `createAuditHook`.

### Security & correctness hardening (pre-release)

A per-file review of the unreleased surfaces above closed a set of holes before
the cut.

- **SSRF guard is now shared and applied to every fetched URL.** The
  `view_file` private-host / per-redirect-hop guard is extracted to one module
  and reused by **`mountDownload`** and the CLI **`--output-dir`** downloader —
  both fetch model/handler-derived URLs that were previously fetched raw. New
  `allowPrivateHosts` (download tool) / `allowPrivateDownloadHosts` (CLI) opt-ins.
- **A redirect to a non-`http(s)` scheme is refused.** A `302` to
  `file://` / `gopher://` no longer turns a fetch into a local-file read; the
  scheme is re-checked on every hop.
- **Download bodies are size-capped.** `mountDownload` / CLI downloads read with
  a byte cap (`maxBytes` / `maxDownloadBytes`, default 100 MB) so a hostile or
  unbounded URL cannot OOM the process.
- **CLI download filenames are contained.** A result `name` is reduced to its
  basename and re-checked, so `../../etc/x` cannot escape `--output-dir`.
- **`view_file` local reads are media-only + symlink-safe** — a non-media file
  (`config.json` / `.env`) inside the sandbox is refused, and a symlink that
  points out of the sandbox is rejected via a `realpath` re-check.
- **RFC 9728 metadata path fixed.** For a resource with a path
  (`https://h/mcp`), the protected-resource metadata is served at
  `/.well-known/oauth-protected-resource/mcp` (the path is no longer dropped).
- **PKCE is S256-only.** `plain` is removed (`verifyPkce(verifier, challenge)`,
  no method arg) — OAuth 2.1 forbids it for public clients.
- **DCR is stricter.** `refresh_token` is advertised in the registration
  response only when the grant is enabled; an `http` redirect URI is accepted
  only on a loopback host (RFC 8252).
- **OpenAPI accuracy.** Multipart endpoints are documented as
  `multipart/form-data`; DELETE input is documented as query params (matching the
  typed client, via the shared `inputIsQuery`); `requestBody.required` reflects
  whether the body schema has required fields; a single unrepresentable field
  (`z.date()`, …) degrades to `{}` instead of collapsing the whole endpoint.
- **CLI prototype-pollution & passthrough.** A `--__proto__…` flag (dotted or
  flat) is dropped at every argv write boundary; `--parameters '{json}'` merged
  with passthrough flags no longer loses the JSON payload.

## [0.3.0] — 2026-05-20

### Security hardening

A multi-agent audit of the framework surfaced and closed a set of holes.

- **Prototype-pollution defence at every input boundary.** A `__proto__` key in
  a JSON body, query string, cookie, multipart field, tool argument, path param
  or JWT claim is stripped before it can rewire a prototype chain. New
  `safeJsonParse` helper.
- **Real client IP, unspoofable by default.** `ctx.ipAddress` (and a raw
  route's `ctx.ipAddress`) is the actual socket peer — resolved by the adapter
  (`Bun.serve` / `srvx`), not a header. `HandlerConfig.trustProxy` (default
  `false`) switches it to the `x-forwarded-for` client for deployments behind a
  trusted proxy. A spoofed forwarded header is ignored unless `trustProxy` is
  set.
- **SSRF — `view_file` no longer follows redirects past the guard.** A public
  URL could `302` to an internal address; the guard now re-validates every
  redirect hop. A non-canonical numeric host (`http://2130706433/`) is rejected.
- **CORS — `credentials: true` with a wildcard origin is rejected** at
  construction. A rejected origin no longer receives `Allow-Credentials`.
  Origin matching is case-insensitive.
- **Internal error messages no longer leak.** An unexpected (non-`AppError`)
  error returns a generic `Internal server error`; the real cause is logged
  server-side. Applies to the HTTP response and the SSE error event.
- **Multipart uploads are capped before buffering.** The body is stream-read
  with a hard byte limit, so an upload with a missing / spoofed
  `Content-Length` can no longer exhaust memory.
- **JWT verification hardened** — an empty secret is rejected, `exp` / `nbf`
  honour a configurable clock-skew leeway (default 60 s), a non-numeric `exp`
  is malformed (not "non-expiring"), optional `issuer` / `audience` checks, an
  oversized token is rejected, and a non-base64url segment is rejected.
- **`createAuthHook` fails closed** — a scope with no matching rule now throws
  instead of silently passing the request. Identity resolution branches on the
  authoritative `ctx.source`, not the presence of `ctx.req`.
- **MCP session and event stores are bounded** — hard caps with LRU eviction
  on top of the TTL sweep, closing a memory-exhaustion vector.
- **`createHandler` is fully Web-Fetch-clean** — request timing uses
  `performance.now()`, not `process.hrtime`.
- A non-empty request body must declare `Content-Type: application/json` — a
  `text/plain` body (a forgeable cross-origin form post) is rejected.
- `staticRoute` uses `node:fs` (runs on Node, not just Bun), sets
  `X-Content-Type-Options: nosniff` and a content type, and rejects
  percent-encoded path traversal.
- The JSON-coercion of tool arguments is now an argument transform, not a
  schema wrapper — the advertised tool schema keeps its correct `required`
  fields. `withJsonCoercion` is replaced by `coerceJsonArgs`.
- Smaller fixes: rate-limiter LRU key-space cap, `afterToolCall` fires even when
  `beforeToolCall` throws, the response `x-request-id` is always the
  framework-resolved id, `createEventBus` takes an `onListenerError` hook,
  `traceparent` rejects the all-zero id, `buildToolManifest` tolerates an
  incompatible schema, `redact` no longer mislabels a shared subtree as
  circular.

### Tool ≡ HTTP parity — follow-up fixes

A post-0.2.0 audit found gaps in the contract-parity guarantee between the HTTP
and tool surfaces.

- **`createAuthHook` no longer silently skips tool calls.** It previously
  early-returned when there was no `ctx.req`, so a `createAuthHook` passed as a
  tool mount's `lifecycle.beforeHandle` enforced **nothing** — a scoped tool was
  callable by anyone. The hook now resolves identity per surface: `resolve`
  (HTTP, from `ctx.req`) or the new `resolveFromContext` (tool calls). A scoped
  tool call with no `resolveFromContext` **fails closed**.
- **HTTP output-validation mismatch is now `INTERNAL_SERVER_ERROR`.** A handler
  returning a value the contract `output` rejects is a server fault — it was
  reported as a client `VALIDATION_ERROR` (400). Now `500`, matching the tool
  transport.
- **ADR 0014** — the tool surface carries the same contract guarantees as HTTP.
  Records the invariant the parity fixes established; lists the intentional
  differences (error envelope, multipart endpoints are HTTP-only).
- New `tests/parity.test.ts` runs one contract's args through both surfaces and
  asserts identical accept / reject.

## [0.2.0] — 2026-05-20

### Tools — LLM robustness and mount extensions

New mount-time options for real-world LLM tool usage.

- **JSON coercion for tool arguments.** `coerceJsonArgs` (default `true`) on
  `mountAgent` / `mountMcp` / `createMcpHandler` — LLMs that double-serialize
  arrays/objects (sending `"[1,2]"` instead of `[1,2]`) no longer hit validation
  errors. New public `withJsonCoercion()` helper.
- **Discriminated union flatten for MCP.** `flattenUnionInput` on mount configs
  flattens a `z.discriminatedUnion` into a single `z.object` with an enum
  discriminator — MCP tools with variant inputs (patch operations) register
  instead of being rejected. New public `flattenDiscriminatedUnion()` helper.
- **Global error hints.** `errorHint` callback on mount configs — inject a
  recovery hint into every failed tool result (e.g. "try a different approach").
  Combined with per-error `AppError.hint` when both are present.
- **Tool manifest for deferred tools.** `buildToolManifest(tools)` produces a
  searchable `{ name, description, inputSchema }[]` from `collectTools()` — the
  primitive for building a `tool_search` native tool. `collectTools` and
  `MountableTool` are now public exports.

### Runtime-agnostic core

The core is now Web Fetch-clean — `createHandler` has no Bun globals. Node ≥ 22
is a supported runtime.

- **`stitchkit/node` subpath.** `serveNode(config)` runs the same `createHandler`
  on Node via [`srvx`](https://srvx.h3.dev). One contract, one `implement()`,
  one set of handlers — different import for the server bootstrap.
- **Type split.** `ServerConfig` is replaced by `HandlerConfig` (runtime-neutral,
  used by `createHandler`) and `BunServerConfig` (extends `HandlerConfig` with
  Bun-specific fields, used by `createServer`).
- **`new URL` fallback.** `createHandler` passes a base to `new URL(req.url)` so
  Node adapters that supply only a pathname no longer throw.
- **New exports from `stitchkit/node`:** `serveNode`, `NodeServerConfig`,
  `NodeServerHandle`, `createHandler`, `HandlerConfig`.
- **New exports from `stitchkit/server`:** `HandlerConfig`, `BunServerConfig`.
- `engines` in `package.json` now declares `node: ">=22"` alongside
  `bun: ">=1.2.0"`. `srvx` is an optional peer dependency.
- CI runs a Node 22 smoke test against the built `dist/`.

### ADR split

- Architecture decisions moved from a single `docs/DECISIONS.md` into individual
  files under `docs/decisions/` (one per ADR). New: ADR 0013 (runtime-agnostic
  core).

### Tools — tool-surface integrity

A pass over the MCP / agent layer to close the cases where a tool surface
silently diverged from the HTTP contract.

- **MCP tools fail loud on an incompatible schema.** A tool whose schema cannot
  be represented as JSON Schema (a `z.date()`, a `z.map()`, …) no longer
  vanishes from the surface with a `console.error`. `mountMcp` /
  `buildMcpServer` / `createMcpHandler` take `onIncompatibleSchema:
  'throw' | 'skip' | 'warn'` (default `'throw'`), and `createMcpHandler`
  validates a static `services` array at construction — a failed deploy, not a
  lost tool. New `validateMcpSchemas()` runs the same check on its own.
- **One Zod → JSON Schema conversion point** (`tools/json-schema.ts`) — the
  build-time validity probe now uses the same converter direction (`io`) the
  transport SDKs emit with, so it tests what is actually shipped.
- **Tool arguments are validated by the schema the tool advertises.** The
  advertised schema is no longer coerced or discriminated-union-flattened away
  from the schema used to validate a call — `withJsonCoercion` and the lossy
  union flatten are gone. An agent tool advertises a union / discriminated
  union natively; an MCP tool needs an object input (the MCP surface cannot
  advertise a top-level union), so a non-object input is reported through
  `onIncompatibleSchema` rather than shipped as an empty schema.
- **Tool calls parse params and input over disjoint argument slices**, like the
  HTTP transport — a `.strict()` contract schema now works as a tool.
- **Tool calls run a `beforeHandle` / `afterHandle` lifecycle.** `mountMcp`,
  `mountAgent`, `buildMcpServer` and `createMcpHandler` take a `lifecycle` —
  pass the same `createAuthHook` result used for the HTTP `beforeHandle` and
  tool calls are scope-guarded identically (previously a tool call bypassed it).
- **A tool's handler output is validated against the contract** (an
  `INTERNAL_SERVER_ERROR` on mismatch), as on HTTP.
- **A non-object `output` still yields `structuredContent`** — it is wrapped in
  `{ result: … }` for the MCP structured payload.
- **Cross-service tool-name collisions throw** in `mountMcp` / `mountAgent`.
- `mountAgent` now also accepts `ServiceDef | ServiceDef[]` (`mountMcp` already did).
- `defineContract` rejects an empty `desc` and a `toolName` on an endpoint not
  exposed on any tool transport.
- New exports from `stitchkit/tools`: `validateMcpSchemas`,
  `IncompatibleSchemaPolicy`, `ToolLifecycle`, `ToolCallHooks`, `ToolResult`.

## [0.1.0] — 2026-05-20

First public release.

### Contract

- `defineContract(meta, endpoints)` — one declaration describing an API: method,
  path, Zod `input` / `output` / `params`, `scope`, `expose` transports,
  `multipart`, per-endpoint `timeout`.
- `AppError` + `notFound` / `badRequest` / `unauthorized` / `forbidden` /
  `conflict` / `rateLimited` / `appError` — a single error model. `ErrorEnvelope`
  is the one error-response shape, shared by the server and the typed client.
- `paginatedSchema()` / `Paginated<T>` — the cursor-pagination envelope.

### HTTP server

- `createServer()` / `createHandler()` — HTTP on `Bun.serve()`, no HTTP
  framework dependency. Route groups, lifecycle hooks, raw routes, CORS,
  request logging, trace ids.
- `implement()` / `createImplement<Ctx>()` — type-safe handler binding.
- `createAuthHook()` / `createBearerResolver()` — scope-aware auth derived
  from `contract.scope`.
- `streamSSE()` / `parseSSE()`, `parseMultipart()`, `createRateLimiter()`,
  `createCache()`, `createEventBus<EventMap>()`.

### MCP & AI agents

- `createMcpHandler()` — a full MCP Streamable-HTTP server from contracts; the
  consuming app never imports `@modelcontextprotocol/sdk`.
- `createStdioMcpServer()` — serve contract tools over the **stdio** transport,
  as a subprocess of the MCP client. `buildMcpServer()` is the transport-neutral
  core shared by both MCP transports.
- `mountMcp()` mounts contract tools onto an existing server; `mountAgent()`
  produces Vercel AI SDK tools. `ToolExtend` adds host-supplied arguments.
- `implementRemote(contract, http)` — bind a contract to a remote HTTP API, for
  building a thin local MCP / agent server. Optional `transformArgs` hook.
- `instructions` on the MCP server config — a host-facing usage hint, surfaced
  to MCP tool-search.
- MCP tools register an `outputSchema` (from the contract `output`) and return
  `structuredContent` — the structured payload consumed by MCP App UIs.

### Observability

- `stitchkit/observability` — the audit layer above the raw hooks. A project's
  request logging becomes a table plus a `write` function.
- `createAuditHook({ write, filter?, sanitize? })` — wires the HTTP fetch
  handler and the `afterToolCall` hook into one sink, normalising every
  completed call into a `RequestEvent`.
- `wrapInRequestContext` + `getRequestContext` / `getTraceId` / `setRequestUser`
  / `setRequestError` — a per-request `AsyncLocalStorage` context.
- W3C Trace Context — `resolveTraceContext` / `parseTraceparent` /
  `formatTraceparent` / `childSpan`.
- `sanitizePayload` / `redact` / `truncatePreview` / `measureSize` — mask
  secret-named keys, drop binary blobs, cap payload size.

### Client & React

- `createClient()` / `createClients()` / `createHttpClient()` — a typed fetch
  client built from contracts (Ky-based, SSR cookies, error parsing).
- `createCursorQuery()` — the canonical cursor-paginated infinite query, built
  on `react-query-kit`.
- `createSocketIOClient()` / `createSocketIOServer()` — typed Socket.IO
  wrappers with durable subscriptions.
- `createCacheBridge()` — sync socket events into the TanStack Query cache;
  transport-agnostic.

[Unreleased]: https://github.com/max-listov/stitchkit/compare/v0.70.4...HEAD
[0.70.4]: https://github.com/max-listov/stitchkit/compare/v0.70.3...v0.70.4
[0.70.3]: https://github.com/max-listov/stitchkit/compare/v0.70.2...v0.70.3
[0.70.2]: https://github.com/max-listov/stitchkit/compare/v0.70.1...v0.70.2
[0.67.0]: https://github.com/max-listov/stitchkit/compare/v0.66.1...v0.67.0
[0.66.1]: https://github.com/max-listov/stitchkit/compare/v0.66.0...v0.66.1
[0.66.0]: https://github.com/max-listov/stitchkit/compare/v0.65.1...v0.66.0
[0.65.1]: https://github.com/max-listov/stitchkit/compare/v0.65.0...v0.65.1
[0.65.0]: https://github.com/max-listov/stitchkit/compare/v0.64.0...v0.65.0
[0.64.0]: https://github.com/max-listov/stitchkit/compare/v0.63.0...v0.64.0
[0.63.0]: https://github.com/max-listov/stitchkit/compare/v0.62.0...v0.63.0
[0.62.0]: https://github.com/max-listov/stitchkit/compare/v0.61.0...v0.62.0
[0.61.0]: https://github.com/max-listov/stitchkit/compare/v0.60.1...v0.61.0
[0.60.1]: https://github.com/max-listov/stitchkit/compare/v0.60.0...v0.60.1
[0.60.0]: https://github.com/max-listov/stitchkit/compare/v0.59.4...v0.60.0
[0.59.4]: https://github.com/max-listov/stitchkit/compare/v0.59.3...v0.59.4
[0.59.3]: https://github.com/max-listov/stitchkit/compare/v0.59.2...v0.59.3
[0.59.2]: https://github.com/max-listov/stitchkit/compare/v0.59.1...v0.59.2
[0.59.1]: https://github.com/max-listov/stitchkit/compare/v0.59.0...v0.59.1
[0.59.0]: https://github.com/max-listov/stitchkit/compare/v0.58.0...v0.59.0
[0.58.0]: https://github.com/max-listov/stitchkit/compare/v0.57.0...v0.58.0
[0.57.0]: https://github.com/max-listov/stitchkit/compare/v0.56.5...v0.57.0
[0.56.5]: https://github.com/max-listov/stitchkit/compare/v0.56.4...v0.56.5
[0.56.4]: https://github.com/max-listov/stitchkit/compare/v0.56.3...v0.56.4
[0.56.3]: https://github.com/max-listov/stitchkit/compare/v0.56.2...v0.56.3
[0.56.2]: https://github.com/max-listov/stitchkit/compare/v0.56.1...v0.56.2
[0.56.1]: https://github.com/max-listov/stitchkit/compare/v0.56.0...v0.56.1
[0.56.0]: https://github.com/max-listov/stitchkit/compare/v0.55.0...v0.56.0
[0.55.0]: https://github.com/max-listov/stitchkit/compare/v0.54.0...v0.55.0
[0.54.0]: https://github.com/max-listov/stitchkit/compare/v0.53.2...v0.54.0
[0.53.2]: https://github.com/max-listov/stitchkit/compare/v0.53.1...v0.53.2
[0.53.1]: https://github.com/max-listov/stitchkit/compare/v0.53.0...v0.53.1
[0.53.0]: https://github.com/max-listov/stitchkit/compare/v0.52.0...v0.53.0
[0.52.0]: https://github.com/max-listov/stitchkit/compare/v0.51.0...v0.52.0
[0.51.0]: https://github.com/max-listov/stitchkit/compare/v0.50.0...v0.51.0
[0.50.0]: https://github.com/max-listov/stitchkit/compare/v0.49.2...v0.50.0
[0.49.2]: https://github.com/max-listov/stitchkit/compare/v0.49.1...v0.49.2
[0.49.1]: https://github.com/max-listov/stitchkit/compare/v0.49.0...v0.49.1
[0.49.0]: https://github.com/max-listov/stitchkit/compare/v0.48.1...v0.49.0
[0.48.1]: https://github.com/max-listov/stitchkit/compare/v0.48.0...v0.48.1
[0.48.0]: https://github.com/max-listov/stitchkit/compare/v0.47.0...v0.48.0
[0.47.0]: https://github.com/max-listov/stitchkit/compare/v0.46.0...v0.47.0
[0.46.0]: https://github.com/max-listov/stitchkit/compare/v0.45.0...v0.46.0
[0.45.0]: https://github.com/max-listov/stitchkit/compare/v0.44.1...v0.45.0
[0.44.1]: https://github.com/max-listov/stitchkit/compare/v0.44.0...v0.44.1
[0.44.0]: https://github.com/max-listov/stitchkit/compare/v0.43.1...v0.44.0
[0.43.1]: https://github.com/max-listov/stitchkit/compare/v0.43.0...v0.43.1
[0.43.0]: https://github.com/max-listov/stitchkit/compare/v0.42.0...v0.43.0
[0.42.0]: https://github.com/max-listov/stitchkit/compare/v0.41.0...v0.42.0
[0.41.0]: https://github.com/max-listov/stitchkit/compare/v0.40.0...v0.41.0
[0.40.0]: https://github.com/max-listov/stitchkit/compare/v0.39.0...v0.40.0
[0.39.0]: https://github.com/max-listov/stitchkit/compare/v0.38.0...v0.39.0
[0.38.0]: https://github.com/max-listov/stitchkit/compare/v0.37.0...v0.38.0
[0.37.0]: https://github.com/max-listov/stitchkit/compare/v0.36.1...v0.37.0
[0.36.1]: https://github.com/max-listov/stitchkit/compare/v0.36.0...v0.36.1
[0.36.0]: https://github.com/max-listov/stitchkit/compare/v0.35.0...v0.36.0
[0.35.0]: https://github.com/max-listov/stitchkit/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/max-listov/stitchkit/compare/v0.33.0...v0.34.0
[0.33.0]: https://github.com/max-listov/stitchkit/compare/v0.32.0...v0.33.0
[0.32.0]: https://github.com/max-listov/stitchkit/compare/v0.31.0...v0.32.0
[0.31.0]: https://github.com/max-listov/stitchkit/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/max-listov/stitchkit/compare/v0.29.0...v0.30.0
[0.29.0]: https://github.com/max-listov/stitchkit/compare/v0.28.1...v0.29.0
[0.28.1]: https://github.com/max-listov/stitchkit/compare/v0.28.0...v0.28.1
[0.28.0]: https://github.com/max-listov/stitchkit/compare/v0.27.0...v0.28.0
[0.27.0]: https://github.com/max-listov/stitchkit/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/max-listov/stitchkit/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/max-listov/stitchkit/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/max-listov/stitchkit/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/max-listov/stitchkit/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/max-listov/stitchkit/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/max-listov/stitchkit/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/max-listov/stitchkit/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/max-listov/stitchkit/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/max-listov/stitchkit/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/max-listov/stitchkit/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/max-listov/stitchkit/compare/v0.15.2...v0.16.0
[0.15.2]: https://github.com/max-listov/stitchkit/compare/v0.15.1...v0.15.2
[0.15.1]: https://github.com/max-listov/stitchkit/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/max-listov/stitchkit/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/max-listov/stitchkit/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/max-listov/stitchkit/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/max-listov/stitchkit/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/max-listov/stitchkit/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/max-listov/stitchkit/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/max-listov/stitchkit/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/max-listov/stitchkit/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/max-listov/stitchkit/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/max-listov/stitchkit/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/max-listov/stitchkit/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/max-listov/stitchkit/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/max-listov/stitchkit/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/max-listov/stitchkit/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/max-listov/stitchkit/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/max-listov/stitchkit/releases/tag/v0.1.0
