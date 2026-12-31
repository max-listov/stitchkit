# API reference

Every public export of stitchkit, grouped by entrypoint. Each entry links to the
guide page that explains it in context. Types are marked _type_; everything else
is a value (a function, a class, a constant).

The root `stitchkit` entrypoint is browser-safe; `stitchkit/server` and
`stitchkit/tools` are server-only. See
[Getting started → entrypoints](../guide/getting-started.md#entrypoints).

---

## `stitchkit`

The browser-and-server entrypoint. Re-exports everything from
[`stitchkit/contract`](#stitchkitcontract), plus the client and browser realtime.

### Client

| Export | Kind | Summary |
|--------|------|---------|
| `createClient` | function | build a typed client from a contract — [guide](../guide/client.md#createclient) |
| `createClients` | function | build one exact typed client per contract from a registry; accepts the same scoped config and transports as `createClient` |
| `createScopedClients` | function | build one registry routed by contract scope; arrays compose contracts into one namespace |
| `createScopedUrlBuilders` | function | build one URL registry routed by contract scope; arrays compose contracts into one namespace |
| `ScopeClientConfigs` | _type_ | per-scope routing configuration consumed by scoped clients and URL builders |
| `ScopedClientRegistry` | _type_ | exact composed registry returned by `createScopedClients` |
| `ScopedUrlBuilderRegistry` | _type_ | exact composed registry returned by `createScopedUrlBuilders` |
| `ClientRegistryValue` | _type_ | one contract or a contract array composing one client namespace |
| `ClientContract` | _type_ | HTTP-client-compatible contract value used by scoped registries |
| `RegistryScope` | _type_ | contract-scope union inferred from a scoped client registry value |
| `createUrlBuilder` | function | build synchronous browser-native URLs for all HTTP endpoints; body methods accept URL-bound args only — [guide](../guide/client.md#contract-url-builders) |
| `createUrlBuilders` | function | build one exact URL builder per contract in a registry |
| `readContractIdentity` | function | read the server's contract fingerprint in one call and return it beside the client's own — [guide](../guide/client.md#which-contract-does-the-server-speak) |
| `ContractIdentity` | _type_ | `{ client, server }` fingerprints; `server` is `undefined` when the server answers no identity |
| `UrlBuilderConfig` | _type_ | explicit `{ baseUrl }` source for a URL builder |
| `ClientConfig` | _type_ | config for `createClient`'s bare-fetch mode (2nd arg, no `HttpClient`); `retry.limit` bounds how often a call that got no answer is sent again when its endpoint allows it — [details](../guide/client.md#calls-that-never-got-an-answer) |
| `ClientFetch` | _type_ | injectable Fetch-compatible transport used by framework and application-owned adapters |
| `ClientRequestOptions` | _type_ | per-call `{ signal?, onUploadProgress? }` passed through an endpoint callable's `.withOptions(...)`; caller abort is distinct from timeout — [guide](../guide/client.md#per-call-cancellation) |
| `UploadProgress` | _type_ | `{ sentBytes, totalBytes, attempt }` heard by `onUploadProgress`: bytes of the encoded body handed to the network, first `0`, last `totalBytes`, counted again on each transport retry — [guide](../guide/client.md#upload-progress) |
| `uploadInChunks` | function | send a file larger than one request as `init` → parts → `finalize` through three calls the app owns; client-minted id, repeats of a part on a failure that may pass (`isRetryable` names those of another transport), `finalize` never repeated, an empty file without a part, several parts side by side with `concurrentParts`, cancel checked between parts, progress in file bytes — [guide](../guide/client.md#chunked-uploads) |
| `ChunkedUploadConfig` / `ChunkedUploadStart` / `ChunkedUploadPart` / `ChunkedUploadProgress` | _type_ | the driver's file, part size, parts side by side, retries and three calls; what `init` declares; one part; progress `{ sentBytes, totalBytes, index, chunkCount, attempt }` |
| `ChunkSource` | _type_ | what the driver reads a file through — `size` and `slice(start, end)`; a `Blob` is one, so is a platform file that is not (an Expo `File`), and a part's `bytes` is what its `slice` returns |
| `ContractClientConfig` | _type_ | per-tenant / resource-scoped client config — dynamic `pathPrefix` + `stripPrefixKeys`, and `bound` arguments given once for every call ([guide](../guide/client.md#contractclientconfig--per-tenant--resource-scoped-clients)) |
| `contractEndpointMatchers` | function | compile exact pathname matchers for selected HTTP contract operations and expected-401 policy |
| `PathPrefixArgs` | _type_ | required string-valued keys exposed to a typed dynamic `pathPrefix` callback |
| `createHttpClient` | function | the Ky-based HTTP transport; on Next.js SSR its first attempt stays request-memoizable while every retry is a distinct transport attempt — [guide](../guide/client.md#createhttpclient) |
| `ApiError` | class | a non-2xx or client failure, with `code` / `status` / `details` / `hint`, optional readonly `traceId` from `x-request-id`, and standard `cause` preserving an injected transport failure |
| `zodIssues` | function | a `ZodError` → structured `{ path, code, message }[]` — the exact projection a `VALIDATION_ERROR` carries in `ApiError.details.issues`, so a caller renders one shape. Also on `stitchkit/server`; same name, one definition |
| `ZodIssueSummary` | _type_ | one structured validation issue (`{ path, code, message }`) — the element type of `details.issues`. Also on `stitchkit/server` |
| `formatZodError` | function | a `ZodError` → a readable, field-summarised string. Also on `stitchkit/server` |
| `HttpClient` | _type_ | the transport interface `createClient` builds on |
| `ConfiguredHttpClient` | _type_ | a framework-created `HttpClient` carrying its readonly `baseUrl` for URL builders |
| `HttpClientConfig` | _type_ | config for `createHttpClient`; retry `limit` counts retries after the initial attempt (default 2 = at most 3 GET attempts), with `statusCodes: []` by default; `fetch` installs an explicit transport and is mutually exclusive with the legacy Bun-only `unix` option — [details](../guide/client.md#createhttpclient) |
| `UnauthorizedMatcher` | _type_ | exact `(pathname) => boolean` policy accepted by `suppressUnauthorizedFor` |
| `RequestOptions` | _type_ | per-call options — params, timeout, response type, `onUploadProgress`, `idempotent` (whether a call that got no answer may be sent again; the typed client passes the endpoint's) |
| `HeaderProvider` | _type_ | static or per-request headers |
| `ApiEvent` | _type_ | a client event — `unauthorized` / `network_error` / `logout` |
| `ApiEventListener` | _type_ | an `ApiEvent` handler |

### Realtime (client) & streaming

| Export | Kind | Summary |
|--------|------|---------|
| `createSocketIOClient` | function | low-level typed Socket.IO transport primitive — [guide](../guide/realtime.md#low-level-transport) |
| `defineRealtimeContract` | function | Zod-first shared Socket.IO event contract — [guide](../guide/realtime.md#zod-first-event-contract) |
| `createRealtimeClient` | function | inferred, runtime-validated Socket.IO client — [guide](../guide/realtime.md#client--createrealtimeclient) |
| `bindRealtimeClient` | function | bind contract validation and typed acknowledgements to an existing StitchKit client transport without owning its lifecycle |
| `createLiveStateController` | function | keep typed application state current across one source-owned snapshot/event generation with finite pre-snapshot buffering, generation fencing and explicit resync — [guide](../guide/realtime.md#snapshot--event-state-synchronization) |
| `LiveStateController` | _type_ | renderer-neutral `start` / `resync` / `getSnapshot` / `subscribe` / `close` handle |
| `LiveStateControllerConfig` | _type_ | typed source, reducer, explicit event/byte bounds, event sizing and isolated error hooks |
| `LiveStateControllerSnapshot` / `LiveStateControllerStatus` | _types_ | current value plus phase, generation, buffer and application/duplicate/gap/refusal counters |
| `LiveStateControllerStatusSchema` | schema | strict runtime validation for controller status metadata |
| `LiveStatePhaseSchema` / `LiveStatePhase` | schema / _type_ | `idle`, `opening`, `live`, `resync-required`, `unavailable` or `closed` |
| `LiveStateStopReasonSchema` / `LiveStateStopReason` | schema / _type_ | explicit gap, overflow, source loss, controller failure and bounded `controller-capacity` reasons |
| `LiveStateEventDecision` | _type_ | provider-owned reducer result: applied state, duplicate or gap |
| `LiveStateSource` / `LiveStateSourceOpenInput` / `LiveStateSourceOpenResult` | _types_ | host binding for one continuous snapshot/event boundary; transport retry and cursor semantics remain host-owned |
| `LiveStateControllerError` / `LiveStateSubscriberError` | _types_ | isolated observer failure payloads that do not change source or subscriber truth |
| `createRetainedTopics` | function | retained last-value store for sticky events — [guide](../guide/realtime.md#sticky-events) |
| `parseSSE` | function | parse SSE from a `Response`, a web stream or an async byte iterable into an async generator — [guide](../guide/client.md#sse) |
| `parseNDJSON` | function | parse bounded fatal-UTF-8 NDJSON from a `Response`, a `ReadableStream<Uint8Array>` or an `AsyncIterable<Uint8Array>` (a child's stdout); blank keep-alives are skipped, `finalLine: 'require-newline'` makes the delimiter mandatory and `signal` cancels the source — [guide](../guide/client.md#any-byte-source) |
| `createNDJSONDecoder` / `NDJSONDecoder` | function / _type_ | the same bounded NDJSON reading driven by `push(chunk)` / `end()`, for a socket `data` callback |
| `readBoundedBody` / `BoundedBodyOptions` | function / _type_ | the whole body of a `ReadableStream<Uint8Array>` or async byte iterable as bytes, never reading past `maxBytes` plus one chunk; `limitError(observedBytes)` and `abortError(reason)` choose the two errors, the source is cancelled on both, a `null` body is empty — [guide](../guide/client.md#reading-a-body-up-to-a-byte-limit) |
| `StreamByteSource` | _type_ | `Response \| ReadableStream<Uint8Array> \| AsyncIterable<Uint8Array>`, what the NDJSON and SSE readers accept; each is recognised by its shape, not its class — a reader, `Symbol.asyncIterator`, else the response's `body` — so another runtime's fetch response (`expo/fetch`) reads like the global `Response` |
| `StreamLineLimitError` / `StreamTruncatedLineError` | class | a line past `maxLineBytes` (`limitBytes`, `lineBytes`; a `RangeError`) and a source ended inside a line under `require-newline` (`lineBytes`; a `SyntaxError`) |
| `resumableIterator` | function | re-open a long-lived stream from the last delivered cursor, with jittered backoff, a caller-owned terminal item and prompt abort — [guide](../guide/client.md#resumable-streams) |
| `createBackoff` | function | exponential backoff with subtractive jitter as a value: `next()` / `reset()` |
| `contractFingerprint` | function | synchronous digest of the operations HTTP carries, whole and per `prefix.key` — [guide](../guide/client.md#which-contract-does-the-server-speak) |
| `ContractFingerprintSchema` / `ContractFingerprint` | schema / _type_ | `{ fingerprint, operations }` — one digest for the set and one per operation |
| `contractIdentityContract` | contract | the operation a server answers its fingerprint with; mount it with `withContractIdentity` |
| `ContractStreamFrameSchema` / `ContractStreamFrame` | schema / _type_ | default on-the-wire `data` / safe `error` / `end` envelope of a contract-first stream |
| `ContractStreamFraming` / `ContractStreamCompletion` | _types_ | opt-in item-vs-envelope framing and terminal-vs-stream-end completion policies |
| `StreamFinalLinePolicy` | _type_ | permissive or newline-required final NDJSON line policy |
| `DEFAULT_CONTRACT_STREAM_FRAME_BYTES` | const | default maximum encoded contract-stream frame: 256 KiB |
| `SocketIOClient` | _type_ | low-level client handle; `emit` reports disconnected drops and `emitWithAck` exposes the native Promise primitive used by validated `request()` |
| `SocketIOClientPeerLoaders` | _type_ | inject `socket.io-client` so a bundler can put it in a self-contained artifact |
| `SocketIOClientConfig` | _type_ | config for `createSocketIOClient` (incl. `retain`, `onConnectError`, `onDroppedEmit`) |
| `SocketEventMap` | _type_ | the shape of an event map |
| `RealtimeClient` | _type_ | validated client inferred from a realtime contract |
| `RealtimeClientOptions` | _type_ | transport options plus rejected-event and metadata-only acknowledged-request phase hooks for `createRealtimeClient` |
| `BoundRealtimeClient` | _type_ | validated non-owning `on`/`emit`/`request` client with no `connect`/`disconnect` |
| `RealtimeClientTransport` | _type_ | minimal existing transport capability accepted by `bindRealtimeClient` |
| `BindRealtimeClientOptions` | _type_ | rejection/logger options for a bound existing transport |
| `RealtimeAcknowledgedEvent` | _type_ | event-name union restricted to definitions with an `ack` schema |
| `RealtimeAcknowledgement` | _type_ | validated acknowledgement output inferred from an event definition |
| `RealtimeRequestArguments` | _type_ | request arguments inferred from an acknowledged event tuple |
| `RealtimeRequestOptions` | _type_ | finite positive native acknowledgement `timeoutMs` plus an optional invocation-scoped `onPhase` observer |
| `RealtimeRequestPhaseSchema` / `RealtimeRequestPhase` | schema / _type_ | closed `engine-handoff` / `engine-ack-received` / `settled` / `timeout` / `disconnected` lifecycle |
| `RealtimeRequestPhaseEventSchema` / `RealtimeRequestPhaseEvent` | schema / _type_ | strict metadata-only `{ requestId, event, phase, elapsedMs }` observation |
| `RealtimeRequestPhaseHook` | _type_ | isolated sync/async observer accepted globally by `RealtimeClientOptions.onRequestPhase` or per invocation by `RealtimeRequestOptions.onPhase` |
| `RealtimeRequestTimeoutError` | class | stable `REALTIME_REQUEST_TIMEOUT` rejection |
| `RealtimeRequestDisconnectedError` | class | stable `REALTIME_REQUEST_DISCONNECTED` rejection, including an immediate disconnected call |
| `RealtimeRequestInvalidAcknowledgementError` | class | invalid ack was reported through `onRejected` and the request rejected |
| `RealtimeRequestRejectedError` | class | the peer refused the frame against its own contract and said so — `reason`, `issues` — instead of leaving the sender to time out ([ADR 0106](../decisions/0106-a-refused-frame-answers-its-sender.md)) |
| `REALTIME_REJECTION_KEY` | const | the reserved acknowledgement key a refusal travels under |
| `RealtimeRejectionEnvelope` | _type_ | the wire shape of a refusal |
| `RealtimeRejectionReport` | _type_ | what the sender is told: event, reason, message, issues |
| `RealtimeRejectionIssue` | _type_ | one refused field, already flattened (`path: '0.v'`) |
| `asRealtimeRejection` | function | recognise a refusal in an acknowledgement value, validating it |
| `RealtimeContract` | _type_ | shared server-to-client and client-to-server event registries |
| `RealtimeEventRegistry` | _type_ | string-keyed registry of event definitions |
| `RealtimeEventDefinition` | _type_ | one tuple-shaped event and optional acknowledgement schema |
| `RealtimeEventArguments` | _type_ | tuple inferred from an event definition |
| `RealtimeEmitArguments` | _type_ | emit arguments including an inferred acknowledgement callback |
| `RealtimeEventHandler` | _type_ | handler inferred from an event definition |
| `InferRealtimeEventMap` | _type_ | inferred Socket.IO-compatible event map |
| `RealtimeRejectDirection` / `RealtimeRejectPhase` / `RealtimeRejectReason` / `RealtimeRejectFault` | _types_ | canonical inferred rejection direction, validation phase, reason and fault classification |
| `RealtimeRejectedEvent` | _type_ | structured rejected event with event, direction, phase, reason and fault |
| `RealtimeRejectedEventHook` | _type_ | sync/async observer for structured realtime rejections |
| `ValidatedRealtimeSocket` | _type_ | runtime-validating `on`/`emit` surface inferred from registries; `emit` returns "accepted by the transport" (`false` only for a client-side disconnected drop) |
| `RetainedTopics` | _type_ | the `createRetainedTopics` handle |
| `ParseSSEOptions` | _type_ | options for `parseSSE` |
| `ParseNDJSONOptions` | _type_ | options for `parseNDJSON` |
| `BackoffPolicySchema` / `BackoffPolicy` | schema / _type_ | `minDelayMs`, `maxDelayMs` and a `0`–`1` jitter fraction; a ceiling below the floor is refused |
| `Backoff` | _type_ | the backoff handle returned by `createBackoff` |
| `ResumableIteratorConfig` | _type_ | caller-owned `open` / `advance` / `isTerminal`, retry policy, abort signal and `onAttempt` observer |
| `ResumableAttempt` | _type_ | attempt number, the delay about to be waited and the error that caused it |

### Trace (client)

Browser-safe W3C trace helpers — the same functions as on
[`stitchkit/observability`](#stitchkitobservability), re-exported so a client
can emit / propagate a `traceparent` (see `HttpClientConfig.trace`).

| Export | Kind | Summary |
|--------|------|---------|
| `createTraceContext` | function | a fresh root trace |
| `formatTraceparent` | function | render a `traceparent` header value |
| `parseTraceparent` | function | parse a `traceparent` header |
| `childSpan` | function | a child span of a parent trace |
| `TraceContext` | _type_ | `{ traceId, spanId, parentSpanId?, tracestate?, baggage? }` |

---

### Session lifetime and credential coordination

`createSessionScope` (`stitchkit`) returns the generic `SessionScope`: `replace(context)`
creates a new login lifetime (including same-account relogin), `capture()` returns
its `SessionOperation<T>`, `clear()` invalidates it, `stop()` permanently closes
the host, and `owns(operation)` answers whether an operation is this scope's current
one — `current()` alone cannot tell an operation of another scope. Operations expose `id`, `generation`, `context`, `signal`, `current()` and
`assertCurrent()`. `run(callback)` checks both success and failure across an await;
`deliver(callback)` admits a synchronous final send/state change or returns false.
`bindFetch(fetch, headers?)` guards every attempt and scopes its abort signal. Wrap
the complete client call in `run` too: headers are not the response body boundary.
Expired work throws `SessionExpiredError`, not a refresh instruction; when the work
itself failed, that failure is its `cause`.

`createSessionCredentials` accepts `SessionCredentialsConfig`:
`scope`, `refresh(credentials, signal)`, `storage.read()`, `storage.write(session, credentials)`,
`storage.clear()`, `maxPendingWrites` (128, `1..65536`), `refreshTimeoutMs` (30000, `1..3600000`),
`storageTimeoutMs` (30000, `1..3600000`), optional `refreshAhead` (`SessionRefreshAhead`:
`expiresAt(credentials): number | null`, `leadMs` default 60000 in `1..86400000` capped at half
the token lifetime, `cooldownMs` default 30000 in `1..3600000` on monotonic time, capped at half
the token lifetime when that half is at least one second),
`classifyRefreshFailure` (defaults to `defaultClassifyRefreshFailure`, returning
`SessionRefreshFailure`: `'rejected'` for objects with numeric `status` `401` or `403`,
`'unavailable'` otherwise; `SessionExpiredError` is never classified), `retry` (`BackoffPolicy`,
default `{ minDelayMs: 30000, maxDelayMs: 300000, jitter: 0.5 }`), `storageRetryMs` (5000,
`1..3600000`), `onEvent` (`SessionCredentialsEvent`: `'refreshed'`, `'refresh-unavailable'`,
`'refresh-rejected'`, `'storage-failed'`), and `clock` (`SessionClock`: `now()`, `monotonic()`,
`schedule(run, delayMs)` defaulting to `Date.now`, `performance.now` and unref'd `setTimeout`).

`SessionCredentials` provides `login`, `logout`, `restore()` (returning `SessionRestoreResult`:
`present` arms refresh without rewriting storage, `absent` leaves state unchanged, `unreadable`
returns the read error without calling `storage.clear()` or `scope.clear()`), `read(operation)`,
`refresh(operation, options?)` (accepting `SessionRefreshOptions` `{ rejected? }` to return
already-replaced credentials without a second rotation) and `refreshIfDue(operation)` (for host
wakeup events such as visibility/foreground/online; tokens with `expiresAt === null` never
refresh proactively or on wakeup). Concurrent refresh calls in one generation — manual, timer
and wakeup — share one flight. Logout invalidates memory synchronously and cancels active timers
before its ordered clear settles. Storage errors and queue-capacity refusals reject `login()`
and `logout()`; a storage failure or timeout after `refresh()` has already rotated credentials
keeps the issued credentials in memory, resolves `refresh()`, emits `storage-failed`, retries
persistence every `storageRetryMs` and refuses to rotate again until the previous rotation is
flushed. A `'rejected'` refresh stops proactive refresh for that generation, emits
`refresh-rejected` and rejects with `SessionRefreshRejectedError` (carrying the original `cause`)
without clearing storage or scope. For rotating refresh tokens, keep
`refreshTimeoutMs + retry.minDelayMs` and `storageRetryMs` below the server's replay window. All
writes must pass through the same instance; cross-process/tab locking belongs to storage, and
application-command error classification and one-shot retries remain with the host.

## `stitchkit/contract`

The contract layer alone — browser-and-server safe. All of this is also exported
from the root `stitchkit`.

### Contract

| Export | Kind | Summary |
|--------|------|---------|
| `defineContract` | function | declare a contract — [guide](../guide/contracts.md#definecontract) |
| `defineEndpoints` / `composeEndpoints` / `ScopedDefineEndpoints` | functions / _type_ | split a large contract across files with declaration-site excess-property/scope checks and compile-time + runtime duplicate operation refusal — [guide](../guide/contracts.md) |
| `forgivingSchema` | function | the schema a client reads an answer by: unknown keys are dropped at any depth, everything else is checked — [guide](../guide/live.md#read-the-value-by-its-contract) |
| `DEFAULT_TIME_ZONE` / `IanaTimeZoneSchema` / `IanaTimeZone` / `canonicalizeIanaTimeZone` | const / schema / _type_ / function | browser- and server-safe IANA time zone schema (`'UTC'` default, rejecting bare offsets like `'+08:00'`) and runtime `Intl` canonicalizer |
| `isReadOnlyOperation` / `OperationReadClassification` | function / _type_ | canonical read-only predicate shared by HTTP client replay, MCP `readOnlyHint` publication, CLI refused-view withholding, and tool surface gates — [ADR 0345](../decisions/0345-one-read-rule-across-client-replay-and-tool-surfaces.md) |
| `ConfiguredScopedDefineContract` | _type_ | scoped authoring parameterized by the exact default transport tuple; explicit endpoint exposure replaces it |
| `ConfiguredToolExposureEndpoints` | _type_ | endpoint map with materialized exposure; a second generic selects defaults (HTTP when omitted), preserving explicit, optional and conditional overrides |
| `createContractFactory` | function | a `defineContract` whose scope — on the contract **and** on any endpoint override — is required and held to your union, retaining each concrete literal — [guide](../guide/contracts.md#scope) |
| `ContractFactoryConfig` | _type_ | configuration passed to `createContractFactory<Scope>().configure({ toolExposure: { default: [...] } })`; the constructor itself takes no arguments |
| `ContractFactoryToolExposure` | _type_ | `default: readonly Transport[]`; omitted endpoint exposure uses the immutable policy snapshot, intersected with intrinsic HTTP-only capabilities |
| `FactoryScopedEndpoint` | _type_ | an endpoint authored through the factory — its own `scope` override is held to the same union |
| `ScopedContractDef` | _type_ | a factory-defined contract whose `meta.scope` is the required concrete literal |
| `ScopedDefineContract` | _type_ | the `defineContract` `createContractFactory` returns — endpoint `scope` overrides join the union |
| `ALL_TRANSPORTS` | constant | `['HTTP', 'MCP', 'AGENT', 'CLI']` |
| `TOOL_TRANSPORTS` / `ToolTransport` | constant / _type_ | `['MCP', 'AGENT', 'CLI']` — the transports a model or tool client reads; the one name for a tool surface everywhere (runtime-tool `expose`, invoker, collector, connections) |
| `ContractDef` | _type_ | a defined contract |
| `PathParams` | _type_ | infer named `:segments` and a terminal `*wildcard` from a path literal as string params |
| `ContractMeta` | _type_ | a contract's `prefix` + optional `scope` and `meta` (a default every endpoint shallow-merges over) |
| `EndpointDef` | _type_ | a single endpoint definition; `output` declares JSON response presence (`null` is data, `undefined` is invalid); optional `timeout` bounds both client calls and server-side deadline clamping; optional `effect?: OperationEffect` declares `'read' \| 'write'` side effects; `safelistedBody: true` admits the JSON body as `text/plain` from an allow-listed `Origin` — [guide](../guide/server.md#safelisted-request-bodies-beacons) |
| `DEADLINE_BUDGET_HEADER` | constant | `'x-stitchkit-timeout-ms'` — relative remaining call budget in integer milliseconds propagated across HTTP hops when explicitly opted in via `propagateDeadline: true` (`createHttpClient` / `createClient` outbound — never auto-enabled by `timeout` or `endpoint.timeout`, ADR 0337 — `createHandler` / `createServer` inbound with contract-ceiling clamping, `408 REQUEST_TIMEOUT` on `'0'`, linked `ctx.signal`, and `ctx.remainingTimeoutMs(reserveMs?)`) |
| `OperationEffect` / `OperationEffectSchema` | _type_ / schema | closed `'read' \| 'write'` side-effect classification declared on contract endpoints |
| `contractOperationEffects` / `requireContractOperationEffects` | function | project declared endpoint `effect` tags from a contract; `requireContractOperationEffects` fails closed and lists every operation missing `effect` |
| `withToolView` | function | declare an endpoint's call and answer on the tool surface (MCP, AGENT, CLI): input `defaults`, and optionally a view `output` and a `project`, typed against the endpoint's own schemas; HTTP keeps the full answer — [guide](../guide/mcp-and-agents.md#a-different-answer-for-tools--withtoolview) |
| `EndpointToolOptions` | _type_ | an endpoint's `tool` group — `name`, `view`, `ui`, `annotations`, `shown`, `mcp`, `inputRecursionDepth`, `inputNestingDepth`: what the tool surfaces read that HTTP does not |
| `OperationToolOption` | _type_ | the `tool` options an operation's identity carries to every tool transport — `ui`, `annotations`, `mcp`, `inputRecursionDepth`, `inputNestingDepth` |
| `EndpointToolView` | _type_ | the stored shape of a tool view (`MethodDef.toolView`) |
| `DeclaredToolView` | _type_ | a tool view as `withToolView` produces it — the only form `tool.view` accepts |
| `WithToolView` | _type_ | the endpoint `withToolView` returns: its own tool options plus the declared view in `tool.view` — name it when a helper returns such an endpoint |
| `DefaultsOnlyToolView` / `ProjectedToolView` / `ReshapedToolView` / `SlicedToolView` | _type_ | the four forms `withToolView` accepts: input `defaults` alone with the full answer, own schema + `project`, `project` inside the full schema, a slice by `output` |
| `ToolViewCall` | _type_ | what `project` is told besides the full result: the parsed `input` and the `source` |
| `ToolViewSliceMismatch` | _type_ | the compile-time refusal of a slice whose schema does not accept the full output |
| `ToolViewNeedsToolTransport` | _type_ | the compile-time refusal of a view on an `expose: ['HTTP']` endpoint |
| `EndpointStreamDescriptor` | _type_ | HTTP-only schema-derived stream declaration: item schema, envelope/item framing, stream-end/terminal completion, NDJSON/SSE encoding and frame/lifetime/heartbeat/idle bounds — [guide](../guide/server.md#contract-first-streams) |
| `HeadEndpointDef` | _type_ | explicit HTTP-only, bodyless `HEAD` endpoint definition |
| `EndpointResponseMeta` | _type_ | static success metadata declared by an HTTP-only typed-data endpoint |
| `ResponseMetadata` | _type_ | per-request outbound collector exposed as `ctx.response` only for a `responseMeta` endpoint |
| `HttpSuccessStatus` | _type_ | supported declared 2xx success statuses |
| `BodyHttpSuccessStatus` | _type_ | supported 2xx statuses excluding bodyless 204/205 |
| `HttpMethod` | _type_ | `GET \| HEAD \| POST \| PUT \| PATCH \| DELETE` |
| `Transport` | _type_ | `HTTP \| MCP \| AGENT \| CLI` |
| `TransportSource` | _type_ | `http \| mcp \| agent \| cli` — the value of `ctx.source` |
| `RuntimeContext` | _type_ | the loose context seen by transport and hooks, including optional typed `mcp` metadata |
| `HandlerContext` | _type_ | the typed context seen by a handler, including optional typed `mcp` metadata |
| `McpCallContext` | _type_ | validated metadata for the active managed MCP call (`era`, method, tool, client and multi-round fields) |
| `McpClientInfo` | _type_ | self-reported MCP host name/version; attribution only, never application identity |
| `McpInputRequiredCall` | _type_ | the parsed `params` / `input` an elicitation resolver chooses its questions from |
| `McpInputRequiredResolver` | _type_ | `mcp.inputRequired` as a function of the parsed arguments — returns the rounds for this call, or none |
| `McpProgressUpdate` | _type_ | one mid-call progress update — `message`, and `progress`/`total` when the operation knows a scale |
| `McpReportProgress` | _type_ | `ctx.reportProgress` — sends one update to the host that asked for progress; a no-op when none did, and never throws |
| `McpRoundOutcome` | _type_ | managed multi-round attempt outcome |
| `HandlerContext` | _type_ | contract handler's fully inferred params, input, files and runtime context |
| `EndpointFn` | _type_ | the call signature of one client method |
| `TypedClient` | _type_ | the full typed client for a contract |
| `TypedHttpClient` | _type_ | the typed client, HTTP endpoints only (`= ScopedHttpClient<C, unknown>`) |
| `ScopedHttpClient` | _type_ | a client whose `stripPrefixKeys` become required args ([guide](../guide/multi-tenant.md)) |
| `ScopedEndpointFn` | _type_ | one method's signature with the consumed keys folded in |
| `TypedUrlBuilder` | _type_ | one contract's HTTP endpoints as synchronous, method-aware URL functions |
| `ScopedUrlBuilder` | _type_ | a URL builder whose scoped-prefix keys are required method arguments |
| `ScopedUrlFn` | _type_ | one URL method's signature with scoped-prefix keys folded in |
| `MultipartFile` | _type_ | a `multipart` file field — `Blob \| FileDescriptor` |
| `FileDescriptor` | _type_ | a React Native / Expo file — `{ uri, name, type }` |
| `MultipartDescriptor` | _type_ | file fields, cardinality, delivery and request/text limits |
| `MultipartFilePolicy` | _type_ | required/multiple, per-file bytes/count and declared MIME policy |
| `MultipartBufferedFiles` | _type_ | `File` map inferred from a multipart descriptor |
| `ToolShown` | _type_ | what a person may see of one call: `name`, `place`, `main`, `result`, `effect`, and `action` with a description for each action of a command that does several, as texts with holes into the arguments and the answer, a text per language, a number with its unit or the name of a state — [guide](../guide/cli.md#describe-what-a-person-may-see) |
| `ToolShownWords` | _type_ | one wording, or one per language |
| `EndpointToolAnnotations` | _type_ | MCP behavioural hints on an endpoint (`readOnlyHint` / `destructiveHint` / `title`); omitted `readOnlyHint` derives `true` when `effect: 'read'` (or `GET` / `HEAD` without `effect: 'write'`) and `destructiveHint !== true` |
| `EndpointUiMeta` | _type_ | MCP Apps widget metadata on an endpoint |
| `EndpointMcpInputRequired` | _type_ | typed MCP multi-round input request (`key`, message and Zod object schema) |
| `EndpointMcpPolicy` | _type_ | MCP-only endpoint policy containing `inputRequired` |

### Errors

| Export | Kind | Summary |
|--------|------|---------|
| `ErrorVocabularyCode` / `ErrorVocabularyMapping` / `VocabularyCodeMap` / `ErrorCodeMapping` | _type_ | application-code union, partial/exhaustive framework mapping input, resolved wire map returned by `defineErrors`, and transport-neutral error-code mapping shared across HTTP, MCP, AGENT, CLI, and `createToolkit` |
| `AppError` | class | the framework error — `code` / `status` / `details` / `hint` |
| `ErrorEnvelope` | _type_ | the JSON shape of an error response, preserving optional declared boolean `error.retryable` without changing HTTP retry policy |
| `notFound` | function | throw `404 NOT_FOUND` — [guide](../guide/auth-and-errors.md#throwing-errors) |
| `badRequest` | function | throw `400 BAD_REQUEST` |
| `unauthorized` | function | throw `401 UNAUTHORIZED` |
| `forbidden` | function | throw `403 FORBIDDEN` |
| `conflict` | function | throw `409 CONFLICT` |
| `rateLimited` | function | throw `429 RATE_LIMITED` |
| `defineErrors` | function | declare immutable domain error definitions → typed `AppError` constructors, codes and schemas — [guide](../guide/auth-and-errors.md#domain-errors--defineerrors) |
| `DefinedErrors` | _type_ | the `{ errors, codes, definitions, isCode, codeMap }` handle `defineErrors` returns |
| `DefinedAppError` | _type_ | literal-code error instance with schema-refined details |
| `ErrorDefinition` | _type_ | `{ status, message?, details? }` definition for one domain code |
| `ErrorDefinitions` | _type_ | string-keyed domain error definition registry |
| `ErrorDetailsSchema` | _type_ | required or optional Zod object accepted for structured details |
| `ErrorDetailsOutput` | _type_ | parsed details inferred from one definition |
| `ErrorFactoryArguments` | _type_ | options tuple with forbidden/required/optional details inferred per code |
| `ErrorFactory` | _type_ | one typed `AppError` constructor; it carries its `code` and `definition`, so an endpoint can list it in `refuses` |
| `RefusalDeclaration` | _type_ | one entry of an endpoint's `refuses` — an `ErrorFactory` (`{ code, definition }`) — [guide](../guide/auth-and-errors.md#the-codes-an-operation-refuses-with) |
| `DescribedRefusal` | _type_ | a declared refusal resolved for a reader without types — `{ code, status, retryable, message?, details? }`, on `MethodDef.refuses`; `MethodDef.refusesOthers` says that they are not all |
| `OperationRefusal` | _type_ | every refusal a call of one endpoint can end with — its declared codes with typed `details`, plus framework and client codes; what `client.op.refusal(error)` returns |
| `DeclaredRefusal` | _type_ | the `ApiError` shape `OperationRefusal` narrows — `{ code, status, details, message, hint?, traceId?, retryable? }` |
| `CLIENT_ERROR_CODES` / `ClientErrorCode` | const / _type_ | codes only the typed client raises, with no server status — `UNKNOWN_ERROR`, `STREAM_TRUNCATED`, `STREAM_PROTOCOL_ERROR` |
| `ErrorFactories` | _type_ | mapped constructor registry derived from all definitions |
| `FrozenErrorDefinitions` | _type_ | read-only definition registry returned to consumers |
| `STITCH_ERROR_STATUS` | const | `code → HTTP status` map for stitchkit's own error codes — [guide](../guide/auth-and-errors.md#stitch-codes-vs-your-codes) |
| `StitchErrorCode` | _type_ | a code stitchkit itself emits (`keyof STITCH_ERROR_STATUS`) |
| `isStitchErrorCode` | function | type guard — is a code one of stitchkit's own? |
| `isRetryableStatus` | function | whether a status class means "the same call could work later" — `408`, `429`, `502`, `503`, `504`, and deliberately not every `5xx` |

### Pagination

| Export | Kind | Summary |
|--------|------|---------|
| `paginatedSchema` | function | the `{ items, nextCursor }` Zod schema — [guide](../guide/contracts.md#pagination) |
| `Paginated` | _type_ | the cursor-pagination envelope |
| `encodeCursor` | function | encode a keyset value into an opaque `nextCursor` string (base64url, UTF-8-safe) |
| `decodeCursor` | function | decode + Zod-validate a cursor back to its value (`null` if missing/invalid) |

---

## `stitchkit/live`

**Evolving.** Browser-and-server-safe declarations for the things that change while a caller is
watching: announcements, and reads the server re-runs. It owns no transport — the wire is the
realtime contract from `stitchkit`, and the server halves live in `stitchkit/application`.
→ [ADR 0150](../decisions/0150-an-event-declaration-projects-onto-the-socket-we-already-run.md),
[ADR 0153](../decisions/0153-a-watched-read-is-one-read-per-question.md).

| Export | Kind | Summary |
|--------|------|---------|
| `liveFeedStream` / `LiveFeedStreamOptions` / `LiveFeedItem` | function / _types_ | declare a contract stream that carries one state and its changes (→ [guide](../guide/live.md#live-feeds)) |
| `createLiveFeed` / `LiveFeed` / `LiveFeedConfig` / `LiveFeedReaderView` | function / _types_ | serve it: `publish` a change, `open` a reader with a bounded queue and what it may see, `refresh` when that changes, `close` |
| `followLiveFeed` / `LiveFeedReader` / `LiveFeedView` / `FollowLiveFeedConfig` | function / _types_ | keep the state current: opens the stream again after a break and says whether the state is `live` |
| `LiveFeedSnapshotReasonSchema` / `LiveFeedSnapshotReason` / `LiveFeedBrokenError` | schema / _type_ / class | why the state was sent, `opened` or `behind`; a stream that broke the rules of a feed |
| `defineEvents` | function | declare topics: a wire name, one payload schema and how the topic is delivered to in-process listeners |
| `toRealtimeContract` | function | project a declaration onto `RealtimeContract`, so the existing validated socket carries it |
| `EventDeliveryMode` | _type_ | `emit` / `serial` / `decision` — how a topic reaches its in-process listeners |
| `PolicyDecision` / `UndecidedOutcome` | _types_ | one voter's `allow` / `deny` / `defer`, and what a run settles on when every voter defers — the same two types the decision pipeline in `stitchkit/application` uses, because a listener voting on an event and a policy voting on a request are answering the same question |
| `EventTopicDeclaration` / `EventTopicRegistry` / `EventsConfig` / `EventsDeclaration` | _types_ | one topic's schema, mode, `whenAllDefer` and `listenerTimeoutMs`, and the declaration they compose into |
| `EventPayloads` / `EventTopicsOfMode` / `WireTopic` | _types_ | payload map keyed by wire topic, the topics of one mode, and the `prefix.name` a topic is addressed by |
| `createWatchClient` | function | contract-shaped watch client: `watch.action(args)` returns a ref-counted handle sharing one subscription |
| `WatchHandle` / `WatchListeners` / `WatchClientConfig` / `WatchTransport` / `TypedWatchClient` | _types_ | subscribe/close, the value and state listeners, hold window and open deadline, and the bound realtime client it rides |
| `watchTransport` / `RealtimeClientLike` / `WatchInboundEvents` | function / _types_ | hands a bound realtime client to a watch client — two generic signatures TypeScript will not relate, converted once here |
| `watchContract` | const | the four-event realtime contract a watched read travels on |
| `WATCH_OPEN` / `WATCH_CLOSE` / `WATCH_VALUE` / `WATCH_STATE` | const | the event names of that contract |
| `WatchKey` / `WatchKeySchema` / `watchKeyString` | type / schema / function | `(service, action, arguments digest)` — the identity both ends compute the same way |
| `WatchOpenInput` / `WatchAccepted` | _types_ | Zod-inferred payload (`{ key, args, have? }`) and acknowledgement (`{ accepted, reason? }`) for `WATCH_OPEN` |
| `createWatchFanout` / `WatchFanout` / `WatchFanoutConfig` / `WatchFanoutUpstream` / `WatchFanoutDelivery` | function / _types_ | multi-client watch relay sharing one upstream subscription per `(service, action, digest)` across local windows while preserving per-client `WatchKey.instance`, optional per-client `maxKeysPerClient` cap, host copy verification, monotonic downstream revisions across cloud restarts, resync on bad deltas, and `forget` / `reopen` — [guide](../guide/live.md#relaying-watches-to-multiple-local-windows-createwatchfanout) |
| `WatchValueFrame` / `WatchValueSchema` / `WatchStateFrame` / `WatchStateSchema` | _types_ | one answer — `full`, `delta` or `unchanged`, with its monotonic revision and fingerprint — and a phase from `LiveStatePhase` with the read's own code and message |
| `WatchHave` / `WatchHaveSchema` | type / schema | what a reconnecting subscriber already holds, offered on `open`: a revision and the fingerprint that proves it |
| `WatchDelta` / `WatchDeltaSchema` / `WatchArrayOp` / `WatchArrayOpSchema` | _types_ / schemas | a structural difference over parsed JSON — objects by changed and dropped key, arrays by runs copied from the previous value |
| `watchDiff` / `applyWatchDelta` / `watchDeltaWins` | functions | build a difference (`undefined` when equal), rebuild the value from one (throws rather than inventing), and whether it is actually smaller than the value |

---

### Session-scoped watch lifetime

`WatchClientConfig.session` captures a `SessionOperation`; `maxKeys` (1024) and
`maxListenersPerKey` (128) bound retained subscriptions; a handle takes its key on
`subscribe`, which is where capacity refuses. Its lifetime nonce travels
in optional `WatchKey.instance`, preventing old-session frames from matching a new
client on the same socket. This is routing identity, never authorization.

## `stitchkit/primitives`

Browser-and-server-safe declarations for facts an application wants to define once. See the
[primitives guide](../guide/primitives.md). Storage, transactions, data-adapter predicates,
schedules, transports and file generation remain application-owned.

| Export | Kind | Summary |
|--------|------|---------|
| `defineLifecycle` | function | immutable finite-state transition declaration, role/payload validation, available-action projection and transition event |
| `LifecycleState` / `LifecycleTransitionDefinition` / `LifecycleDefinition` | _types_ | branded state value and the declaration inferred from application strings |
| `LifecycleTransitionInput` / `LifecycleTransitionResult` / `LifecycleTransitionSuccess` / `LifecycleTransitionFailure` | _types_ | typed execution input and distinct transition/state, role and payload outcomes |
| `LifecycleTransitionEventSchema` / `LifecycleTransitionEvent` | schema / _type_ | canonical event returned for application-atomic persistence |
| `defineOwnerScope` | function | resolve one owner from identity or require the explicit `acrossAllOwners` capability |
| `OwnerScope` / `OwnerScopeDefinition` / `OwnerScopeResolution` | _types_ | branded adapter input and its resolved/refused outcomes |
| `definePermissionMatrix` | function | exhaustive role × operation decisions with server check and client capability projection |
| `PermissionGrantMatrix` / `PermissionCheckResult` | _types_ | compile-time complete matrix and unknown/allowed/denied runtime result |
| `defineMoney` / `createMoneySchema` | functions | fixed-currency JSON-safe minor-unit value and Zod schema |
| `errnoOf` | function | the text `code` of a thrown value, such as `ENOENT`; `undefined` without one, never throws |
| `DeliveryStateSchema` / `DeliveryState` | schema / _type_ | how far a failed call got: `not-dispatched`, `possibly-dispatched` or `response-received`; input to application retry policy, never an implicit retry |
| `causesOf` / `findCause` | functions | a thrown value and its chain of `cause`, and the first link a function knows; safe on circles, endless chains and unreadable objects |
| `CausesOptions` | _type_ | `maxDepth`, the most links to read, 16 by default |
| `mapConcurrently` | function | run one task per item, at most `limit` at once, answers in item order; fails with the first item of the list that fails, as a loop would |
| `MapConcurrentlyOptions` | _type_ | `limit`, `run(item, { index, signal })` and an optional `signal` of the caller |
| `addMoney` / `subtractMoney` / `multiplyMoney` / `shareMoney` / `splitMoney` | functions | exact same-currency arithmetic with explicit indivisible remainder |
| `moneyFromDecimal` / `moneyToDecimal` | functions | major units to minor ones and back, with the currency's scale as a parameter |
| `multiplyMoneyByDecimal` / `roundMoney` | functions | an exact product rounded once, and an amount brought to a policy's steps |
| `defineRoundingPolicy` / `roundDecimal` / `RoundingPolicySchema` / `RoundingPolicy` / `RoundingModeSchema` / `RoundingMode` | functions, schemas, _types_ | a rounding table as data, by magnitude, and its modes |
| `DecimalStringSchema` / `DecimalInputSchema` | schemas | one canonical decimal spelling, and the input form that reaches it; a number is refused |
| `Money` / `MoneyShare` / `MoneySplit` | _types_ | currency-literal value and remainder-bearing operation results |
| `defineUnitSystem` / `createQuantitySchema` / `addQuantity` | functions | exact decimal quantities and caller-declared finite conversions |
| `Quantity` / `UnitConversion` / `QuantityProjection` | _types_ | unit-literal value, rational conversion and recorded/derived provenance |
| `QuantityProjectionSchema` | schema | transport-safe recorded/derived quantity union |
| `defineDeadlinePolicy` | function | elapsed- or calendar-day projection with explicit timezone, threshold, current time and caller category keys |
| `DeadlineResultSchema` / `DeadlineResult` | schema / _type_ | due instant, remaining/overdue days and projected category |
| `audit` | constant | constructors for explicit `record(changeSchema)` or `omit(reason)` endpoint metadata |
| `assertAuditDeclared` | function | refuse a contract operation with no audit decision |
| `createAuditRecord` | function | validate one declared change and return the canonical event value |
| `AuditPolicy` / `AuditRecordPolicy` / `AuditOmitPolicy` / `CreateAuditRecordInput` | _types_ | audit declaration and record input contracts |
| `AuditRecordSchema` / `AuditRecord` | schema / _type_ | domain-event-shaped audit record |
| `createDomainEventSchema` | function | wrap a typed payload in the canonical event envelope |
| `DomainEventSchema` / `DomainEvent` | schema / _type_ | generic event with stable id, time, subject and optional actor |
| `DomainEventActorSchema` / `DomainEventActor` | schema / _type_ | structured actor identity and application role |
| `DomainEventSubjectSchema` / `DomainEventSubject` | schema / _type_ | generic subject type/id pair |
| `defineDomainEventDelivery` | function | plan routes and dispatch only application-outbox claims by committed event id |
| `DomainEventDestinationSchema` / `DomainEventDestination` | schema / _type_ | transport-neutral destination identity |
| `DomainEventDeliveryOutcomeSchema` / `DomainEventDeliveryOutcome` | schema / _type_ | delivered, retryable, terminal or unknown transport result |
| `DomainEventDeliveryClaimSchema` / `DomainEventDeliveryClaim` | schema / _type_ | application-owned atomic outbox claim |
| `DomainEventOutbox` / `DomainEventRoute` / `DomainEventTransport` | _types_ | host capabilities composed by process-local delivery |
| `DomainEventDeliveryPlan` / `DomainEventDispatchResult` | _types_ | transaction input and bounded dispatch summary |
| `defineExportOperation` / `createExportResultSchema` | functions | one typed contract operation returning a ready managed file or pending operation id |
| `scanMoneyNumberRisks` / `scanOwnerFilterRisks` | functions | source-text migration diagnostics with caller-owned identifiers |
| `orderKeyBetween` / `isOrderKey` | functions | a fractional order key strictly between two keys (`null` is an open end), compared code unit by code unit as `COLLATE "C"` sorts; the format and keys of the `fractional-indexing` package's default alphabets; plain JavaScript |
| `OrderKeySchema` / `OrderKeyError` / `OrderKeyRefusal` | schema / class / _type_ | a well-formed key at a boundary; a refusal with `reason` `malformed`, `order` (bounds not ascending) or `exhausted` |
| `createId` | function | a random record id in the shape of cuid2's default `createId()` — `[a-z][a-z0-9]{23}`, so `z.cuid2()` and existing id patterns accept it — from `crypto.getRandomValues` with every character equally likely (about 123 bits); not ordered by time; runs on a plain `http:` page; an id, not a secret — a credential is `defineOpaqueToken` |
| `SourceText` / `SourceRisk` | _types_ | migration scanner input and exact path/line evidence |

---

| Export | Kind | Purpose |
|---|---|---|
| `canonicalJson` | function | bounded plain JSON, UTF-16 key sort, optional object members omitted |
| `CanonicalJsonOptions` | type | inferred depth/node/UTF-8 bytes limits |
| `CanonicalJsonError` / `CanonicalJsonRefusal` | class / _type_ | the `TypeError` of a refusal and its `reason`: `cycle`, `negative-zero`, `depth`, `nodes`, `bytes` or `not-json` |
| `ProcessInstanceSchema` / `ProcessInstance` | schema / _type_ | browser-safe strict Zod schema and type for OS process lifetime identity (`platform`, `bootId`, `namespace`, `startId`), identical to the re-export in `stitchkit/process` |


## `stitchkit/primitives/errors`

What a thrown value says of itself, for a program that needs nothing else of `stitchkit/primitives`. The exports are
the same ones, and no schema loads with them ([guide](../guide/primitives.md#why-it-failed),
[ADR 0437](../decisions/0437-a-small-client-takes-only-the-parts-it-uses.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `errnoOf` | function | the text `code` of a thrown value, such as `ENOENT` |
| `causesOf` / `findCause` / `CausesOptions` | functions / _type_ | a thrown value with what caused it, and the first link a function knows |

## `stitchkit/server`

`EndpointHandlerContext` is the server endpoint handler’s inferred params, input, files and runtime context.

Server-only. Builds and runs the HTTP server, and carries the server primitives.
Also re-exports the error helpers from `stitchkit/contract`.

### Server & handlers

| Export | Kind | Summary |
|--------|------|---------|
| `createServer` | function | build the router and start `Bun.serve` — [guide](../guide/server.md#createserver) |
| `createHandler` | function | the router as a bare `(req) => Response` — [guide](../guide/server.md#createserver) |
| `generateSwiftSDK` / `SwiftSDKFiles` / `SwiftSDKOptions` / `SwiftSDKService` | function / _types_ | emit or verify one dependency-free Swift client for the operations, streams and one-way snapshots of several contracts — [guide](../guide/server.md#swift-clients) |
| `createLocalHostGuard` / `LocalHostGuard` / `LocalHostGuardConfig` / `LocalHostRefusal` | function / _types_ | a host that serves only its own machine's windows: loopback `Host`, allowed `Origin`, a constant-time Bearer secret — as `hooks.onRequest` and as Socket.IO `allowRequest` and `handshake`, with `cors` for the same origins (`undefined` when `origins` is empty for native-only hosts) — [guide](../guide/server.md#a-host-beside-its-own-window) |
| `secretsEqual` | function | constant-time string comparison that hides both byte position and length differences; pure JavaScript for custom bearer/token/webhook verification alongside `createLocalHostGuard` |
| `createLocalHostClients` / `DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER` / `HostClient` / `LocalHostClientData` / `LocalHostClients` / `LocalHostClientsConfig` / `LocalHostClientsSetup` | function / const / _types_ | per-window identity (`labelSchema` + `guard` handshake), targeted `sendTo(client, ...)`, HTTP `callerFromRequest(req)`, `clients()`, `onClientGone` / `onLastClientGone`, and CORS header extension for multi-window local hosts — [guide](../guide/server.md#tracking-multiple-windows-createlocalhostclients) |
| `extractReportedClient` / `ReportedClient` / `ReportedClientField` / `ReportedClientOptions` | function / _types_ | extract sanitized caller-supplied attribution headers tagged `verified: false` for local control sockets — [ADR 0346](../decisions/0346-local-control-socket-trust-model-and-consent-key-issuance.md), [ADR 0347](../decisions/0347-unix-socket-peer-credentials-boundary.md) |
| `createLocalControlJournal` / `LocalControlJournal` / `LocalControlJournalConfig` / `LocalControlJournalEntry` / `LocalControlJournalEntrySchema` | function / _types_ / schema | append-only `0600` metadata-only JSONL call journal with serialized `.1` rotation and bounded `maxPendingWrites` backpressure queue for local control sockets |
| `createLocalControlGuard` / `LocalControlGuard` / `LocalControlGuardConfig` | function / _types_ | wrap local control socket `fetch` with `maxHeaderBytes` (`431 HEADERS_TOO_LARGE`), explicit `Content-Length` / `maxBodyBytes` (`413 REQUEST_TOO_LARGE` / `400 BAD_REQUEST`), `maxConcurrentRequests` (`503 CONTROL_API_BUSY` holding slots for live streams), and journal recording |
| `createLocalConsentKeyIssuance` / `LocalConsentAuthorization` / `LocalConsentDecision` / `LocalConsentKeyConfig` / `LocalConsentKeyIssuance` / `LocalConsentKeyRequest` / `LocalConsentKeyRequestSchema` / `LocalConsentQuestion` | function / _types_ / schema | fail-closed native-consent program key issuance route (`ROLE_NOT_ALLOWED`, `KEYS_MANAGE_REQUIRED`, `INIT_DENIED`, `INIT_TIMEOUT` non-retryable, `CONSENT_PENDING`, `no-store`) plus `guardWhileConsentPending` |
| `defineOpaqueToken` / `definePrefixedApiKey` / `OpaqueTokenConfig` / `PrefixedApiKeyConfig` / `OpaqueTokenSpec` / `GeneratedOpaqueToken` / `OpaqueTokenDigestAlgorithm` / `MIN_OPAQUE_TOKEN_BYTES` / `MAX_OPAQUE_TOKEN_BYTES` / `MIN_SECRET_BYTES` / `SecretInput` | functions / _types_ / consts | 256-bit minimum CSPRNG opaque tokens (128-bit with `use: 'once'`, [ADR 0419](../decisions/0419-a-token-accepted-once-may-be-shorter.md)) and prefixed API keys with pre-storage format validation, bounded previews, domain-separated SHA-256/384 digests and constant-time verification — [ADR 0359](../decisions/0359-auth-crypto-primitives-apple-oidc-and-trust-fence-guards.md) |
| `createPasswordHasher` / `PasswordHasher` / `PasswordHasherConfig` / `PasswordHashAlgorithm` / `PasswordArgon2Options` / `PasswordScryptOptions` / `PasswordLegacyVerifier` | function / _types_ | runtime-adaptive password hasher (Argon2id on Bun, self-describing async scrypt on Node with explicit `maxmem` and CPU/memory bounds), `maxLength` DoS cap, cached CSPRNG `verifyOrDummy` (also covering malformed/unrecognized hashes), non-downgrading `needsRehash`, UTF-8 as-is (caller handles NFKC if needed), and legacy verifier hooks |
| `createSecretCipher` / `SecretCipher` / `SecretCipherConfig` / `SecretCipherAadOptions` / `PreviousCipherKey` / `SecretCipherError` / `SecretCipherErrorCode` | function / class / _types_ | versioned AES-256-GCM authenticated secret encryption at rest with HKDF-SHA256 key derivation, version/kid/context and optional per-call AAD binding, key rotation, and `needsReseal` |
| `createSignedTokenCodec` / `SignedTokenCodec` / `SignedTokenCodecConfig` / `SignedTokenVerifyResult` / `SignedTokenRefusalReason` / `defineSignedCookie` / `SignedCookieConfig` / `SignedCookieDef` / `SignedCookieVerifyResult` | functions / _types_ | verify-before-parse versioned HMAC-SHA256 JSON tokens (`v1.<payload>.<mac>`) and signed HTTP cookies with HKDF purpose and cookie-name isolation, Zod validation, mandatory TTL, and `previousSecrets` rotation |
| `generateOneTimeCode` / `createOneTimeCodeCodec` / `OneTimeCodeCodec` / `OneTimeCodeCodecConfig` / `OneTimeCodeGenerateOptions` / `OneTimeCodeFormat` / `IssuedOneTimeCode` | functions / _types_ | CSPRNG (`crypto.randomInt`) numeric OTP and unambiguous pairing codes with keyed HMAC-SHA256 hashing, constant-time verify, and `previousSecrets` rotation |
| `createHmacRequestSigner` / `HmacRequestSigner` / `HmacRequestSignerConfig` / `HmacRequestSignInput` / `HmacRequestVerifyInput` / `HmacRequestVerifyResult` / `HmacRequestHeaderPrecheckResult` / `HmacRequestHeaderPrecheckReason` / `HmacRequestRefusalReason` / `HmacRequestHeaderNames` / `PreviousHmacKey` / `createReplayGuard` / `ReplayGuard` / `ReplayGuardConfig` / `ReplayGuardFullPolicy` / `ReplayConsumeResult` | functions / _types_ | channel-isolated HKDF (`<channel>/v1`) HTTP HMAC-SHA256 request signing over timestamp, 128-bit CSPRNG nonce, method, path+query and SHA-256 body, body-free `precheckHeaders`, key rotation (`kid`), and fail-closed bounded `ReplayGuard` |
| `createOAuthTransactionCookie` / `OAuthTransactionCookie` / `OAuthTransactionCookieConfig` / `BeginOAuthTransactionInput` / `BeginOAuthTransactionResult` / `OAuthTransactionConsumeResult` / `OAuthTransactionRefusalReason` | function / _types_ | server-side signed one-shot OAuth PKCE S256 transaction cookie with `safeInternalReturnPath` sanitization, `SameSite=Lax`/`None`, and constant-time `state` verification |
| `createRefreshRotation` / `RefreshRotation` / `RefreshRotationConfig` / `RefreshFamilyState` / `RefreshRotationClassifyInput` / `RefreshRotationVerdict` / `IssuedRefreshToken` / `DerivedRefreshToken` | function / _types_ | pure storage-agnostic refresh-token rotation state machine binding parent tokens into deterministic next tokens, classifying `rotated`, `replayed_in_window`, `reused_theft` and `invalid` across `previousSecrets` |
| `createHttpRateLimitHook` / `HttpRateLimitHook` / `HttpRateLimitHookConfig` / `HttpRateLimitRule` / `HttpRateLimitRuleContext` / `HttpRateLimitHit` / `HttpRateLimiterLike` / `OnRequestInfo` | function / _types_ | declarative `onRequest` HTTP rate-limit hook over `createRateLimiter()` receiving ADR-0340 `ipAddress`, namespacing per-rule buckets, returning HTTP 429 with `Retry-After` and the canonical error envelope |
| `createTrustFenceFromEnv` / `trustedBrowserAuthorities` / `TrustFenceEnvInput` / `TrustFenceFromEnvConfig` | functions / _types_ | declarative environment wiring for `createTrustFence` (`TRUSTED_HOSTS`, `CORS_ORIGIN`, `PUBLIC_WEB_ORIGIN`, `PUBLIC_WEB_HOSTS`) independent of client-IP `trustProxy` and `X-Real-IP` |
| `SocketIOUnsentConfig` / `SocketIOUnsentExceededEvent` | _types_ | how many bytes may wait for a slow client (`limitBytes`, 16 MiB) and what tells that one was closed for it (`onExceeded`), for `createSocketIOServer({ unsent })` — [guide](../guide/realtime.md#a-client-that-reads-slowly) |
| `SocketIOReadmitConfig` / `SocketIOReadmitCheckContext` / `SocketIOReadmitRevokedEvent` | _types_ | periodic Socket.IO session re-admission sweep configuration and revocation event for `createSocketIOServer({ readmit })` |
| `implement` | function | bind a contract to typed handlers — [guide](../guide/server.md#implement) |
| `withContractIdentity` | function | the given services plus the one answering `contractIdentityContract` with their fingerprint — the list to mount — [guide](../guide/client.md#which-contract-does-the-server-speak) |
| `createImplement` | function | fix the handler context type once |
| `createScopedImplement` | function | fix one scope→context map, then type every handler by its endpoint's effective scope; `.declare(contract)(handlers)` types without binding for the registry path, `.stream(scope, …)` covers streaming multipart — [guide](../guide/server.md#per-scope-handler-context--createscopedimplement) |
| `ScopedHandlers` | _type_ | handler map typed per endpoint by its effective scope |
| `ScopeContexts` | _type_ | scope → extra context fields map accepted by `createScopedImplement` |
| `EffectiveScope` | _type_ | an endpoint's own `scope`, else its contract's group scope |
| `createScopedImplementRegistry` | function | the registry form of `createScopedImplement` — one contract registry, handlers still typed per endpoint scope |
| `ScopedRegistryHandlers` | _type_ | scoped handler registry inferred from a contract registry |
| `ScopedImplementationRegistry` | _type_ | contract registry whose every group scope is a key of the scope map |
| `StreamScope` | _type_ | the scope `createScopedImplement(...).stream` accepts for one endpoint |
| `ExactScopedRegistryHandlers` | _type_ | fail-first scoped registry shape that rejects extra registry and endpoint keys |
| `implementRegistry` | function | bind one exact contract registry to one exact backend handler registry |
| `createImplementRegistry` | function | context-typed factory for `implementRegistry` |
| `ImplementationRegistry` | _type_ | flat literal registry of concrete contracts accepted by `implementRegistry` |
| `ImplementOptions` | _type_ | `{ onMissingHandler }` — how a binding treats a contract endpoint with no handler |
| `MissingHandlerPolicy` | _type_ | `'throw'` (default) or `'stub'`, the dev-stand policy that mounts a `501` instead of refusing to start |
| `KeyedServices` | _type_ | registry result: the mount-ordered `ServiceDef[]` carrying the same services under `.byKey` |
| `RegistryHandlers` | _type_ | exact backend handler registry inferred from a contract registry |
| `ExactRegistryHandlers` | _type_ | fail-first handler shape that rejects extra registry and endpoint keys |
| `staticRoute` | function | a raw route that serves a contained directory through `serveFile` (`Range` / `304` / validators) |
| `StaticRouteOptions` | _type_ | `{ cacheControl, allowedDotNames }` — what `staticRoute` adds to every file it serves, and which dot-segment names it serves (none by default) |
| `serveFile` | function | serve a file with `Range` / `304` / `HEAD` — [guide](../guide/server.md#serving-files--range-requests) |
| `parseByteRange` | function | parse a single `Range` header → range / `unsatisfiable` / `null` |
| `isWithinDir` | function | path containment — `(root, resolvedTarget) => boolean`; call it before `serveFile` on any URL-derived path |
| `weakETag` | function | a weak `ETag` from content (`string` / `Uint8Array`) or from size + mtime |
| `ServeFileOptions` | _type_ | options for `serveFile` |
| `ByteRange` | _type_ | an inclusive `{ start, end }` byte range |
| `respondJson` | function | a raw route's JSON response (`204` for null/undefined) |
| `errorResponse` | function | any thrown value → the framework error envelope + `x-request-id` |
| `normalizeError` | function | any thrown value → an `AppError` (an `AppError` as is — contract input failures arrive as `VALIDATION_ERROR` 400 with structured `details.issues`; anything else, a `ZodError` from handler code included, generic 500) — the framework's canonical classification, for a bespoke `onError` |
| `NormalizeErrorOptions` | _type_ | `logUnexpected` defaults to logging the raw server-side cause; tool adapters disable process dumps while their existing observers retain that cause |
| `errorCode` | function | the stable error code for a thrown value (side-effect-free — for log attribution) |
| `formatZodError` | function | a `ZodError` → a readable, field-summarised string |
| `zodIssues` | function | a `ZodError` → structured `{ path, code, message }[]` — the machine-readable sibling of `formatZodError` |
| `ZodIssueSummary` | _type_ | one structured validation issue (`{ path, code, message }`) |
| `parseBody` | function | parse + Zod-validate a JSON body → `data` or `null` (no throw); reads at most `options.maxBytes` (1 MiB by default) and is `null` for a larger body |
| `HandlerConfig` | _type_ | config for `createHandler`, including optional `maxJsonBodyBytes`; bound to `BunServer` on this entrypoint |
| `BunServerConfig` | _type_ | config for `createServer` (Bun); `unix` listens on a unix domain socket (mutually exclusive with `port`/`hostname`) — [details](../guide/server.md#local-daemon-over-a-unix-socket) |
| `defineRequestIngress` / `RequestIngress` / `RequestIngressSource` | function / _type_ | a typed key the code that builds a `Request` attaches a value to (`attach(request, value)`) and an endpoint, `authorize`, `beforeHandle` or `onError` reads from its `ctx` (`from(ctx)`); a header, `clone()` and `new Request(request)` carry nothing, a second `attach` is refused, and `ctx.req` is the very request the handler received — [guide](../guide/server.md#request-attributes-from-the-ingress) |
| `inheritRequestLifecycle` | function | binds a synthetic or wrapped `forwardedRequest` to `outerRequest`'s server transport lifecycle so `ownHttpStream` (graceful shutdown cancellation and draining) and `applyIdleTimeout` (`server.timeout`) act on the underlying native request without copying `RequestIngress` trust attributes |
| `ProxyOriginConfig` | _type_ | explicit real-peer trust for Bun `createServer({ proxyOrigin })`; strict external-scheme normalization before composition — [details](../guide/server.md#external-origin-behind-a-trusted-proxy) |
| `UnixListenConfig` | _type_ | unix listener — a socket path bound under the process umask, or `{ path, mode }` for a socket born with exactly `mode` (`bindUnixSocket`) |
| `BunServerHandle` | _type_ | managed Bun handle (`url`, `port`, `runtime`, `status`, `shutdown`) |
| `ManagedServerHandle` | _type_ | shared lifecycle shape generic over the runtime escape hatch |
| `ShutdownOptionsSchema` / `ShutdownOptions` | schema / _type_ | HTTP/application grace, a separate WebSocket close-handshake bound, bounded forced-completion timeout, retry hint and optional external abort signal |
| `ShutdownStatusSchema` / `ShutdownStatus` | schema / _type_ | live state and request/WebSocket counters; owned streams remain pending through source cleanup |
| `ShutdownResultSchema` / `ShutdownResult` | schema / _type_ | clean/forced result with final counters, outer-force snapshots and `forcedWebSockets` including bounded realtime terminations |
| `ShutdownStateSchema` / `ShutdownState` | schema / _type_ | managed lifecycle state machine |
| `ServiceDef` | _type_ | the result of `implement` |
| `MethodDef` | _type_ | one resolved endpoint inside a service |
| `OperationIdentity` | _type_ | path-free service/action/scope/method/optional `effect?` identity shared by contract and native tool operations; repeatable-read derivation (`readOnlyHint` and CLI view withholding) follows explicit `annotations.readOnlyHint` → `effect: 'write'` (non-read) → `effect: 'read'` (read unless `destructiveHint: true`) → `GET` fallback (unless `destructiveHint: true`) |
| `Handlers` | _type_ | the typed handler map `implement` expects |
| `LifecycleHooks` | _type_ | `onRequest` / pre-body `authorize` / `beforeHandle` / `afterHandle` / `onError` |
| `composeLifecycleHooks` | function | compose HTTP lifecycle phases in declaration order with short-circuit/fallthrough semantics |
| `AuthorizationContext` | _type_ | HTTP pre-body context with validated params, `input: undefined` and no files |
| `RouteGroup` | _type_ | a prefixed group of services with its own hooks; matched errors try group `onError` → global `onError` → standard envelope, keeping the original error on fallback — [precedence](../guide/server.md#lifecycle-hooks) |
| `RawRoute` | _type_ | a non-contract `Request → Response` route with a concrete `BunServer` context and optional stable `serviceName` / `action` observability identity |
| `RawRouteContext` | _type_ | the Bun-bound routing context a raw handler receives |
| `BunServer` | _type_ | the `Bun.serve` instance type |
| `ServerPassthrough` | _type_ | extra `Bun.serve` options |
| `StitchLogger` | _type_ | the custom-logger interface; `StitchLogger<Data>` names what a call may pass after the message, fields by default |
| `LoggingConfig` | _type_ | [request logging](../guide/server.md#request-logging) with `path`, `includeIp`, `logger`, `format`, `skip` and `enrich` |
| `LogFormat` | _type_ | `'pretty'` or `'json'` — what the built-in formatter writes |
| `LogOutcome` | _type_ | how a request finished, as `enrich` sees it |
| `FetchHandler` | _type_ | what `createHandler` returns, bound to `BunServer` here |
| `FetchComposition` | _type_ | the Bun-bound `wrapFetch` seam |

### Auth

| Export | Kind | Summary |
|--------|------|---------|
| `createAuthHook` | function | one scope gate for HTTP `authorize` and tool `beforeHandle` — [guide](../guide/auth-and-errors.md#createauthhook) |
| `composeAuthHooks` | function | route multiple canonical auth domains by owned scope and atomically commit their typed contributions |
| `createErrorHook` | function | an async-capable, endpoint-aware `onError` hook from a `defineErrors` vocabulary or a code map, plus an envelope renderer — [guide](../guide/auth-and-errors.md#createerrorhook) |
| `ErrorHookBase` / `ErrorCodeMapping` | _type_ | common hook fields and the transport-neutral vocabulary-or-map branch accepted by `createErrorHook` |
| `ErrorHookConfig` | _type_ | async observer/renderer config with partial `codeMap` and optional typed `unmappedCode` fallback |
| `ResolvedError` | _type_ | the normalised error handed to `createErrorHook`'s `render` |
| `createBearerResolver` | function | a bearer-token identity resolver |
| `signJwt` | function | sign an HS256 JWT |
| `VerifyJwtOptions` | _type_ | options for `verifyJwt` — `leewaySeconds`, `issuer`, `audience`, `expiration` (`'required'` by default) |
| `verifyJwt` | function | verify an HS256 JWT |
| `signLink` / `SignLinkOptions` | function / _type_ | a short-lived link for a request that cannot carry a header (`<audio src>`, `<img src>`): appends `expires` and an HMAC-SHA-256 `signature` over the method, path and every query parameter — [guide](../guide/auth-and-errors.md#signed-links) |
| `verifySignedLink` / `VerifySignedLinkOptions` | function / _type_ | check a request against its link (signature compared with a constant-time comparison, then expiry); call it from `createAuthHook`'s `resolve` or a raw route |
| `SignedLinkVerdict` / `SignedLinkRefusal` | _types_ | `{ ok: true, expiresAt }` or `{ ok: false, reason }` with `unsigned`, `malformed`, `expired` or `forged` |
| `MAX_SIGNED_LINK_SECONDS` | constant | the longest lifetime `signLink` accepts: seven days |
| `extractToken` | function | read a bearer token from header or cookie |
| `deriveCodeChallenge` | function | PKCE — derive the `code_challenge` from a verifier |
| `verifyPkce` | function | PKCE — verify a verifier against a stored challenge |
| `AuthHook` | _type_ | the hook `createAuthHook` returns |
| `AuthHookConfig` | _type_ | config for `createAuthHook` |
| `AuthRule` | _type_ | `'public' \| 'authenticated' \| predicate` |
| `AuthRuleContribution` | _type_ | plain context fields a sync/async rule may contribute after authorizing |
| `ScopedAuthRule` | _type_ | a rule plus its typed context contribution — `{ rule, inject? }` |
| `AuthRules` | _type_ | the `rules` map: bare rules or scoped rules |
| `RuleScopes` | _type_ | scope→context map derived from a `rules` object; `'public'` fields become optional |
| `ScopedAuthHook` | _type_ | an auth hook carrying its derived scope map at the type level |
| `AuthScopes` | _type_ | recover the derived map — `createScopedImplement<AuthScopes<typeof hook>>()` |
| `ComposeAuthHooksConfig` | _type_ | ordered canonical hooks plus the optional explicit composite default scope |
| `ComposedAuthScopes` | _type_ | scope→context map derived from every owner in a composed auth hook |
| `BearerResolverConfig` | _type_ | config for `createBearerResolver` |
| `JwtPayload` | _type_ | a decoded JWT payload |
| `SignJwtOptions` | _type_ | options for `signJwt` (expiry, claims) |
| `PkceMethod` | _type_ | the PKCE challenge method — `'S256' \| 'plain'` |

### Cookies & CORS

| Export | Kind | Summary |
|--------|------|---------|
| `defineCookie` | function | a typed cookie `get` / `getAll` / `set` / `clear` handle; `duplicates` names what `get` answers when two cookies share the name — [guide](../guide/auth-and-errors.md#cookies) |
| `parseCookies` | function | parse a `Cookie` header to a record (the last of two same-named cookies wins) |
| `parseCookieHeader` | function | parse a `Cookie` header to `[name, value]` pairs in header order, duplicates kept |
| `serializeCookie` | function | build a `Set-Cookie` value |
| `corsHeaders` | function | compute CORS response headers |
| `corsPreflightResponse` | function | build a preflight `Response` |
| `DEFAULT_CORS_ALLOW_HEADERS` | const | the default `Access-Control-Allow-Headers` (incl. `traceparent`) — extend it when overriding `cors.headers` |
| `DEFAULT_CORS_EXPOSE_HEADERS` | const | the default `Access-Control-Expose-Headers` (incl. `Content-Disposition`, `ETag`, `Content-Range`, `X-Build-Id`) — extend it when overriding `cors.exposeHeaders`, or a cross-origin page loses the build id |
| `CookieDef` | _type_ | the `defineCookie` handle |
| `CookieOptions` | _type_ | cookie attributes, plus the `duplicates` read policy |
| `CookieDuplicatesPolicy` | _type_ | `'last'` (default) / `'first'` / `'reject'` — `reject` yields `undefined` for two different values and the value when they agree |
| `CorsConfig` | _type_ | static CORS policy: origin (or list, or `'*'`) and one `credentials` flag |
| `CorsOriginPolicy` | _type_ | CORS decided per request: `origin(origin)` answers each exact serialized origin, sync or async; no `credentials` beside it. Decided once per request for every exit, always `Vary: Origin`, a throw or malformed answer grants nothing and runs nothing; a safelisted `text/plain` body needs a grant with credentials |
| `CorsOriginDecision` | _type_ | what the policy answers: `false` or `{ credentials: boolean }` |

### Realtime (server)

| `bindSocketRegistry` | function | room membership and consistent replay over an already-authenticated realtime server |
| `AuthorizedSocketRoom` / `SocketRegistry` / `SocketRegistryConnection` / `SocketRegistryOptions` / `SocketRegistryServer` / `SocketRegistrySnapshot` / `SocketReplayFrame` | _type_ | authorized room token, structural server boundary, replay frames and immutable registry state |
| `bindDevicePresence` | function | mounts account-scoped online device presence, ephemeral capability state slots and targeted remote commands onto an existing `RealtimeServerHandle`; refuses a device announcing the reserved sender id `'server'` and a device command to a `serverOnly` capability with `FORBIDDEN` |
| `DevicePresenceServer` / `DevicePresenceServerOptions` / `DevicePresenceServerSnapshot` / `DevicePresenceAccountResolver` / `DevicePresenceServerCommandInput` | _type_ | mounted server registry handle (with `sendCommand`, a typed server-initiated command to one online device of an account), `accountOf` authorization callback and diagnostic snapshot for `bindDevicePresence` |
| Export | Kind | Summary |
|--------|------|---------|
| `createSocketIOServer` | function | the typed Socket.IO server — [guide](../guide/realtime.md#server--createsocketioserver) |
| `bindRealtimeServer` | function | inferred, runtime-validated connection and broadcast boundary |
| `RealtimeServer` | _type_ | validated broadcast and connection API inferred from a realtime contract |
| `RealtimeServerConnection` | _type_ | one validated connection with raw socket access for auth and rooms |
| `RealtimeServerHandle` | _type_ | minimal Socket.IO server handle accepted by `bindRealtimeServer`; carries the handshake identity type through to `connection.raw.data` |
| `SocketIORequestPolicy` | _type_ | runtime-neutral async-capable Web `Request` handshake admission policy |
| `SocketIOServerConfig` | _type_ | config for `createSocketIOServer`; `handshake` is the typed identity gate — [guide](../guide/realtime.md#handshake-auth--cookie-or-token) |
| `SocketIOPeerLoaders` | _type_ | `peers: { server, bunEngine }` — literal dynamic imports written in YOUR source, so a bundler puts the optional peers inside a self-contained artifact. Omit for the lazy default |
| `SocketIOHandshakeConfig` | _type_ | the `handshake` gate — Zod `schema` over `handshake.auth` plus optional async `verify`; the result lands typed in `socket.data` |
| `SocketIOServerHandle` | _type_ | typed Socket.IO server plus Bun mount fields and idempotent lifecycle |
| `SocketIOServerLifecycle` | _type_ | non-generic Bun mount/shutdown portion accepted by `createServer` |
| `composeWebSocketHandlers` | function | compose one Bun `websocket` from N lanes — a raw binary lane beside Socket.IO ([guide](../guide/realtime.md#raw-binary-lane-bun)) |
| `webSocketLane` | function | a typed, cast-free lane for `composeWebSocketHandlers` |
| `socketIoLane` | function | the Socket.IO catch-all lane for `composeWebSocketHandlers` |
| `ComposedLane` | _type_ | a lane bridged to the loose data type |
| `WebSocketLane` | _type_ | a typed lane (`{ match, handlers }`) |
| `WebSocketComposeConfig` | _type_ | server-wide tuning for the composed handler; without a `backpressureLimit` the largest of the lanes holds, and a smaller one is refused |

### Primitives

| `createFileStateStore` | function | cross-process locked atomic JSON state updates over one Zod schema; `watch` tells of a change by any process |
| `FileStateStoreCorruption` / `FileStateStoreOptions` | _type_ | explicit corrupt-state report/policy, lock timing and the state read cap `maxBytes`; a transition whose resulting state encodes to the bytes it started from writes nothing |
| Export | Kind | Summary |
|--------|------|---------|
| `streamSSE` | function | an async generator → SSE `Response` — [guide](../guide/server.md#sse-streaming) |
| `streamingRoute` | function | a long-lived subscription route: idle timeout, heartbeat, opening flush, cancellation — [guide](../guide/server.md#long-lived-subscriptions) |
| `ndjsonRoute` | function | `streamingRoute` framed as NDJSON |
| `sseRoute` | function | `streamingRoute` framed as SSE |
| `DEFAULT_STREAM_HEARTBEAT_MS` | const | 5000 — deliberately well under Bun's ten-second idle threshold |
| `MultipartLifecycle` | _type_ | request-scoped rollback ownership for accepted streamed handles |
| `MultipartResult` | _type_ | what `parseMultipart` returns |
| `parseMultipart` | function | parse a typed buffered/streaming multipart descriptor — [guide](../guide/server.md#multipart) |
| `defineMultipartStream` | function | bind typed streaming file receivers and a final endpoint handler |
| `createMultipartStream` | function | fix one handler context type for streaming multipart endpoints |
| `MultipartStreamConfig` | _type_ | receivers plus the context-typed handler accepted by the streaming builders |
| `MultipartFileMetadata` | _type_ | field, filename, declared media type and optional declared size |
| `MultipartReceiver` | _type_ | consumer-owned Web-stream storage receiver |
| `MultipartReceiverResult` | _type_ | receiver value plus rollback cleanup |
| `StreamingMultipartImplementation` | _type_ | receiver registry and handler shape inferred by `defineMultipartStream` |
| `bindReleaseRefreshSignal` / `ReleaseRefreshSignalOptions` / `ReleaseRefreshSignal` | function / _type_ | a deploy signal (`SIGUSR2`, the one user-defined signal the process vocabulary has) refreshes a `stitchkit/release` marker, whose subscribers tell every socket; never throws at the signal — [guide](../guide/release.md) |
| `bindProcessSignals` | function | bind `SIGINT` / `SIGTERM` to one managed `shutdown()` — one chain, force on a later signal, default disposition on the one after — [guide](../guide/testing-and-deployment.md#process-signals--bindprocesssignals) |
| `ProcessSignalsOptions` | _type_ | config for `bindProcessSignals` |
| `ProcessSignalsBinding` | _type_ | the `{ promise, close }` handle `bindProcessSignals` returns; reading `promise` keeps the process running until it settles |
| `ProcessSignalsErrorPhase` | _type_ | `'prepare' \| 'shutdown' \| 'complete'` — which phase an `onError` report came from |
| `SignalSource` | _type_ | injectable signal source — `process` by default |
| `ProcessSignalName` | _type_ | signal names the binding accepts (owned, so the published types need no `@types/node`) |
| `ShutdownTarget` | _type_ | the `shutdown`-only slice a binding needs — an interface, so a [composite target](../guide/testing-and-deployment.md#composite-shutdown-target--parallel-domain-drains) can drain several domains under one signal machine |
| `createRateLimiter` | function | in-memory token-bucket rate limiter (burst capacity `max`, continuous refill `max / window` tokens/s, `window` in seconds) — [guide](../guide/server.md#rate-limiting) |
| `createCache` | function | typed TTL cache with [shared loads, cancellation and optional background refresh](../guide/server.md#shared-snapshots) |
| `CacheOptions` | _type_ | bounds for keys, loaders, waiting readers and load duration |
| `CacheLoadOptions` | _type_ | per-read freshness and optional stale duration in seconds, and a caller signal |
| `cacheHeaders` | function | build a `Cache-Control` header |
| `EventBusOptions` | _type_ | options for `createEventBus` |
| `EventHandler` | _type_ | one event-bus subscriber |
| `DefaultEventMap` | _type_ | the default event map — `Record<string, unknown>` |
| `createEventBus` | function | typed in-process pub/sub — [guide](../guide/server.md#event-bus) |
| `generateTraceId` | function | a fresh trace id |
| `resolveTraceId` | function | the default per-request trace-id resolver |
| `extractIp` | function | the caller IP from a request |
| `isPublicIp` | function | whether an address belongs to the public internet; anything unparseable is not |
| `resolveSocketIp` | function | the real socket peer IP from the runtime (`server.requestIP` on Bun, `req.ip` under `srvx`); headers are not read |
| `getClientInfo` | function | caller IP + user-agent |
| `EventBus` | _type_ | the `createEventBus` handle |
| `RateLimitConfig` | _type_ | token-bucket parameters for `createRateLimiter`: `window` (refill period in seconds, `> 0`) and `max` (burst capacity / tokens refilled per `window`, `>= 0`) |
| `ClientIpOptions` | _type_ | socket peer and trusted-proxy config for `extractIp` / `getClientInfo` |
| `StreamingRouteOptions` | _type_ | options for `streamingRoute` / `ndjsonRoute` / `sseRoute` |
| `StreamingSourceContext` | _type_ | what a streaming source is given, including the cancellation `signal` |
| `StreamingFormat` | _type_ | `'ndjson' \| 'sse'` |
| `createUnixClientTransport` | function | owned Fetch-compatible Unix-socket transport with HTTP/1.1 keep-alive pooling on Bun and Node; enforces parent-directory, symlink, non-group/world-writable, owner-UID (`expectedOwnerUid`, defaulting to current process UID), and optional world-bit (`rejectWorldAccessible`) checks before opening each connection — [guide](../guide/client.md#unix-domain-sockets) |
| `UnixClientTransportConfig` | _type_ | absolute socket path, optional `expectedOwnerUid` and `rejectWorldAccessible`, request/header/connection/redirect bounds, and an explicit bounded-or-streaming response policy |
| `UnixClientRequestOptions` | _type_ | per-request limit overrides (`maxRequestBytes`, `maxResponseBytes`, `headersTimeoutMs`, `responseBodyMode`) for `transport.withOptions(options)` sharing the parent keep-alive pool |
| `UnixClientTransport` | _type_ | `{ fetch, withOptions(options), closed, close() }`; `close()` settles owned active and idle pooled sockets |
| `UnixResponseBodyMode` | _type_ | `bounded \| streaming`; bounded is the 16 MiB cumulative default, streaming keeps pull-driven buffering without a lifetime total |
| `UnixClientTransportError` | class | stable transport failure with `code` and dispatch certainty in `delivery` |
| `UnixClientTransportErrorCode` | _type_ | finite Unix transport failure-code union |
| `createSafeFetch` | function | SSRF-guarded, DNS-pinned outbound `fetch` (`ClientFetch`-compatible) validating every A/AAAA record via `isPublicIp`, refusing credentials/private/mapped/NAT64 hops, preserving RFC 6066 TLS SNI and `Host`, re-validating every redirect hop (`maxRedirects`), transparently decompressing `gzip`/`deflate`/`br` under a streaming `maxResponseBytes` ceiling, and supporting opt-in `allowPrivateHosts` (`boolean` or monotonic `host`/`host:port` list) — [ADR 0349](../decisions/0349-public-ssrf-safe-fetch-primitive.md) |
| `SafeFetch` | _type_ | SSRF-safe Fetch-compatible signature `(input: string \| URL \| Request, init?: RequestInit) => Promise<Response>` |
| `SafeFetchOptions` | _type_ | eagerly validated bounds (`timeoutMs`, `bodyTimeoutMs`, `idleTimeoutMs`, `maxRedirects`, `maxResponseBytes`, `requireHttps`, `allowPrivateHosts`, `decompress`, `lookup`) for `createSafeFetch` |
| `SafeFetchLookup` | _type_ | custom DNS lookup `(hostname: string) => Promise<readonly string[]>` whose returned IP literals remain subject to all address checks and single-hop pinning |
| `SafeFetchError` | class | cross-chunk branded error thrown when `createSafeFetch` refuses a URL, address, redirect, limit, or deadline (`SafeFetchError.is`) |
| `SafeFetchErrorReason` | _type_ | closed typed refusal-reason union on `SafeFetchError.reason` |

### OpenAPI

| Export | Kind | Summary |
|--------|------|---------|
| `generateOpenApiDocument` | function | an OpenAPI 3.1 document from contract services — [ADR 0018](../decisions/0018-openapi-generation.md) |
| `openApiRoute` | function | a `RawRoute` that serves the document as JSON |
| `OpenApiConfig` | _type_ | config for `generateOpenApiDocument` (incl. `includeMethod` — curate a public subset) — [guide](../guide/server.md#curating-the-spec--includemethod) |
| `OpenApiDocument` | _type_ | the generated document |
| `OpenApiInfo` | _type_ | the spec `info` block |
| `OpenApiSecurity` | _type_ | `OpenApiConfig.security` — named schemes and the schemes each protected scope accepts — [guide](../guide/server.md#security-schemes--security) |
| `OpenApiSecurityScheme` | _type_ | one way a caller presents its credential: HTTP bearer or basic, or an API key in a header, query or cookie |
| `OpenApiServer` | _type_ | a spec `servers` entry |

---

### Trust fence

Refuses a request whose `Host` is not a declared authority, at both admission points — the socket
lane never reaches the hooks on either runtime.
→ [ADR 0151](../decisions/0151-a-trust-fence-names-its-lanes-because-one-of-them-bypasses-hooks.md).

| Export | Kind | Summary |
|--------|------|---------|
| `createTrustFence` | function | `hooks` for the HTTP lane and `allowRequest` for the Socket.IO lane; a bare 403 that never says which rule refused |
| `isLoopbackAddress` | function | whether an address is this machine — for the auth rule a privileged operation belongs in, not for the fence |
| `loopbackPeerOf` / `LoopbackConnection` / `LoopbackPeer` | function / _types_ | the process on this machine that opened a TCP connection: pid, executable, name and working directory; `undefined` when it is not known |
| `TrustFence` / `TrustFenceConfig` / `CapabilityWriteRule` / `CapabilityWriteMethod` / `TrustRefusal` / `TrustRefusalReason` / `TrustLane` | _types_ | the two admission points, the declared authorities (`trustedHosts`, `trustedOrigins`, optional HTTP `GET`/`HEAD`-only `publicReads`, and optional explicit-method `capabilityWrites`), and why and where a request was refused |
| `RouteGroupHooks` | _type_ | a route group's hooks — `LifecycleHooks` without `onRequest`, which runs before the group is known |

---

## `stitchkit/application`

Construct a directory inbox with `createDirectoryInbox` from `stitchkit/application/directory-inbox`.

`StartFact` also carries `previousDrainUpperBoundMs`: the time from a predecessor's recorded admission stop to this start when its exit is `interrupted`, otherwise `null`. This is an upper bound, and does not identify a kill signal or supervisor deadline.


Server-only process-local application composition. See the
[application kernel guide](../guide/application-kernel.md) and
[architecture](../architecture/application-kernel.md). Complete consumer
cutovers are covered by the executable
[migration recipes](../guide/application-migration-recipes.md).

### Kernel and resources

| Export | Kind | Summary |
|--------|------|---------|
| `createApplication` | function | compose a validated resource DAG into one startup, readiness, admission and shutdown state machine |
| `StateStore` / `StateStoreUpdate` | _type_ | async atomic read/update boundary shared by durable application state machines |
| `WatchedStateStore` | _type_ | a `StateStore` with `watch(changed, failed)`, which tells of a change by another process too; the outbox and the inbox require it, and `createFileStateStore` gives one |
| `createProcessLifecycleLedger` / `ProcessLifecycleLedger` / `ProcessLifecycleLedgerConfig` | function / _type_ | durable bounded run history and typed fact subscription |
| `LifecycleRunSchema` / `LifecycleRun` / `LifecycleStateSchema` / `LifecycleState` / `LifecycleTerminationSchema` / `LifecycleTermination` | schema / _type_ | versioned process-run state — open (`active`, `draining` with `unavailableAt`) and ended (`clean`, `forced`, `startup-failed`, `hot-reload`, `abnormal`) |
| `PreviousExitSchema` / `PreviousExit` / `StartFact` / `ReadyFact` / `DrainingFact` / `ShutdownFact` / `ProcessLifecycleFact` | schema / _type_ | first-boot, hot-reload, clean, forced, startup-failed, handoff and abnormal lifecycle facts; `processGapMs` on start, `downtimeMs` (unavailable → ready) on ready |
| `transitionProcessStart` / `transitionProcessReady` / `transitionProcessDraining` / `transitionProcessShutdown` | function | pure idempotent runId+pid-owned transitions |
| `LifecycleTransition` / `TransitionStartInput` / `TransitionRunInput` / `TransitionShutdownInput` / `SameVersionOverlap` / `VersionChangeOverlap` | _type_ | pure transition inputs (`TransitionRunInput` for ready and draining, extended with `forced` for shutdown), the same-build overlap policy (`abnormal` default / `handoff`), the version-change overlap policy (`handoff` default / `abnormal`) and state+fact result |
| `lifecycleLedgerResource` / `LifecycleLedgerResource` / `LifecycleLedgerResourceConfig` | function / _type_ | managed-resource adapter that records start, readiness, admission stop (draining) and shutdown |
| `createNotificationOutbox` / `NotificationOutbox` / `NotificationOutboxConfig` | function / _type_ | bounded at-least-once queue with durable claims, leases, retries and supersede |
| `NotificationOutboxItem` / `NotificationOutboxReceipt` / `NotificationOutboxState` / `NotificationSend` / `NotificationFailureClassification` / `DroppedNotification` / `EnqueueNotification` | _type_ | versioned queue records, stable send identity and delivery decisions |
| `createNotificationOutboxStateSchema` | function | strict persisted-state schema over an application payload schema |
| `formatDiagnosticJournalLockDiagnosis` | function | exhaustive human-readable formatter for `DiagnosticJournalLockDiagnosis` (browser-clean) |
| `notificationOutboxResource` / `NotificationOutboxResource` / `NotificationOutboxResourceConfig` | function / _type_ | thin managed-resource scheduler over an outbox handle |
| `DirectoryInbox` / `DirectoryInboxConfig` / `DirectoryInboxDelivery` / `DirectoryInboxResource` | _type_ | one managed directory inbox for files or durable `accept({ source, key, entry })` (`entry` is the schema's input, stored as given); a hard-linked file is set aside as `invalid`; first payload wins, bounded capacity/bytes/receipts and renewable fenced leases; delivery begins after readiness and effects remain at least once |
| `DirectoryInboxIdentitySchema` / `DirectoryInboxIdentity` / `DirectoryInboxAccept` / `DirectoryInboxAcceptResultSchema` / `DirectoryInboxAcceptResult` | schema / _type_ | validated source/key, typed entry and durable accepted/duplicate result with filename; duplicates do not replace the first payload |
| `StateStoreUpdateContext` | _type_ | real active protected transaction: `assertHeld()` refuses after ownership loss or completion; custom adapters supply this context to their transition |
| `DirectoryInboxStateSchema` / `DirectoryInboxState` / `DirectoryInboxRejection` / `DirectoryInboxRejectionReasonSchema` / `DirectoryInboxRejectionReason` | schema / _type_ | the inbox's claims, receipts and rejections (`invalid`, `too-large`, `attempt-limit`) |
| `ApplicationHandle.restart` | method | replace one resource and everything that depends on it, leaving the rest of the graph running and the process epoch unchanged |
| `ApplicationRestartInputSchema` / `ApplicationRestartInput` | schema / _type_ | the resource to replace, by id, and optionally `gracePeriodMs` / `forceTimeoutMs` for this restart — the application's own shutdown budget otherwise |
| `ApplicationRestartResultSchema` / `ApplicationRestartResult` | schema / _type_ | the subtree that was actually taken down and brought back, in start order, with the outcome, the reason on anything but success, and how long it took |
| `ApplicationRestartOutcomeSchema` / `ApplicationRestartOutcome` | schema / _type_ | `restarted`, `failed` or `refused` — a refusal (unknown id, shutting down, not yet ready) is not a failure and touches nothing |
| `ApplicationResourceFailure` | _type_ | one resource failure with the cause its phase label cannot carry — delivered to `onResourceFailure` |
| `ApplicationResourcePhase` | _type_ | the phase a managed resource failed in — the vocabulary of `ApplicationResourceShutdown.failures` |
| `ApplicationShutdownOptionsSchema` / `ApplicationShutdownOptions` | schema / _type_ | the two shutdown budgets and an abort signal — without the HTTP-only `retryAfterSeconds` |
| `ApplicationShutdownBudgetSchema` / `ApplicationShutdownBudget` | schema / _type_ | the same two budgets without a signal — `ApplicationConfig.shutdown`, the default for `shutdown()` and the only budget a failed startup's rollback can read |
| `ActivityTokenBrand` | const | the brand symbol `ActivityToken` carries, exported so `ActivityProjection` is implementable |
| `defineManagedResource` | function | retain the exact typed resource declaration; every invoked start is rollback-eligible |
| `managedServerResource` | function | own a managed server's lifecycle without copying its HTTP/WebSocket shutdown machine — a thunk is called during `start`, and the handle is published to dependants |
| `managedResourceDependencyId` | function | the id of a dependency declared either as a string or as the resource itself |
| `createApplicationHealthHandler` | function | build a Fetch-clean liveness or readiness response from the sanitized application snapshot |
| `createApplicationOperationalHandlers` | function | compose always-readable status plus the canonical readiness/liveness handlers |
| `ApplicationAdmissionError` | class | stable `APPLICATION_NOT_ACCEPTING` rejection from `admission.run(...)` |
| `ApplicationConfig` / `ApplicationHandle` | _type_ | application declaration and its start/snapshot/subscription/admission/shutdown handle |
| `ApplicationAdmission` / `ApplicationOperationLease` | _type_ | atomic process-local admission and idempotent release primitive |
| `ManagedResource` / `ManagedResourceContext` / `ManagedResourceStartResult` | _type_ | resource lifecycle callbacks, shared deadlines, health reporting, separate readiness/completion promises and the value a resource publishes to its dependants |
| `ManagedResourceAdmission` | _type_ | `context.admission`: `acquire()` now or `null`, and `acquireWhenAccepting(signal)` for a resource that fetches work — a poller waits instead of fetching while the application is starting or degraded; rejects on abort and once the application can no longer admit |
| `ManagedResourceDependency` | _type_ | a dependency named by id or given as the resource itself — the second form is what `context.use(...)` can type |
| `ManagedResourcePublished` | _type_ | the value type `context.use(resource)` returns, recovered from that resource's own `start` |
| `ManagedResourcePublishesNoValue` | _type_ | what `context.use(...)` returns for a resource that publishes nothing — a branded refusal rather than `never`, so reading it does not silently compile |
| `ManagedServerResourceConfig` | _type_ | the server or a sync/async factory receiving `ManagedResourceContext`, plus stable ID, dependencies and server shutdown policy (`retryAfterSeconds`, `realtimeCloseTimeoutMs`) |
| `ManagedServerResource` | _type_ | the resource `managedServerResource` returns, whose `start` publishes the `ManagedServerHandle` |
| `ApplicationHealthHandlerOptions` / `ApplicationHealthHandlerOptionsSchema` | _type_ / schema | liveness/readiness selection and sanitized `Retry-After` policy |
| `ApplicationOperationalHandlers` / `ApplicationOperationalHandlersOptions` / `ApplicationOperationalHandlersOptionsSchema` | _type_ / schema | conventional status/readiness/liveness route surface and shared retry policy |

### Bounded admission

| Export | Kind | Summary |
|--------|------|---------|
| `createBoundedAdmission` | function | process-local no-queue global/per-key concurrency and rate leases, optionally composed with application admission |
| `BoundedAdmissionPolicySchema` / `BoundedAdmissionPolicy` | schema / _type_ | finite global budget and optional finite per-key budget with `maxKeys`, declared either as one flat ceiling or as a resolver — never both |
| `BoundedAdmissionPerKeyLimitsSchema` / `BoundedAdmissionPerKeyLimits` | schema / _type_ | one key's resolved ceiling: `maxConcurrent` and optional `rate` |
| `BoundedAdmissionPerKeyLimitResolver` | _type_ | `(key) => limits`, resolved on a key's first admission and cached until the key is evicted |
| `BoundedRateBudgetSchema` / `BoundedRateBudget` | schema / _type_ | `{ limit, intervalMs }` monotonic sliding-window budget |
| `BoundedAdmissionStateSchema` / `BoundedAdmissionState` | schema / _type_ | `accepting \| draining \| closed` |
| `BoundedAdmissionRefusalReasonSchema` / `BoundedAdmissionRefusalReason` | schema / _type_ | exact local/upstream refusal vocabulary |
| `BoundedAdmissionSnapshotSchema` / `BoundedAdmissionSnapshot` | schema / _type_ | absolute active/lifetime/refusal/rate-accounting counters |
| `BoundedAdmission` / `BoundedAdmissionConfig` / `BoundedAdmissionClock` | _type_ | handle, policy/upstream/clock configuration and monotonic clock seam |
| `BoundedAdmissionResult` / `BoundedAdmissionLeaseResult` / `BoundedAdmissionRefusedResult` | _type_ | explicit leased-or-refused acquisition result; retry time exists only for rate bounds |
| `BoundedOperationLease` | _type_ | idempotent release lease, optionally carrying its key |
| `BoundedOperationRunContext` / `BoundedOperationRunOptions` | _type_ | underlying work signal and caller abort/timeout wait budget |
| `BoundedAdmissionDrainOptions` / `BoundedAdmissionDrainResult` / `BoundedAdmissionForceResult` | _type_ | bounded drain inputs and honest remaining-work results |
| `BoundedAdmissionRefusalError` | class | `run()` refusal with reason and optional `retryAfterMs` |
| `BoundedOperationWaitError` | class | caller wait ended as `cancelled` or `timed-out`; underlying capacity remains leased until work settles |

### Revision wake-up

| Export | Kind | Summary |
|--------|------|---------|
| `createRevisionSignal` | function | finite broadcast wait for the next monotonic process-local revision |
| `RevisionSignal` / `RevisionSignalConfig` / `RevisionSignalClock` / `RevisionSignalTimer` | _type_ | signal handle, waiter bound and replaceable timer boundary |
| `RevisionSignalWaitOptions` | _type_ | optional caller `signal` and positive `timeoutMs`; absent options wait until advance or close |
| `RevisionSignalWaitOutcomeSchema` / `RevisionSignalWaitOutcome` | schema / _type_ | `changed \| timed-out \| aborted \| closed \| capacity` |
| `RevisionSignalWaitResultSchema` / `RevisionSignalWaitResult` | schema / _type_ | terminal wait outcome with the revision observed at settlement |
| `RevisionSignalAdvanceResultSchema` / `RevisionSignalAdvanceResult` | schema / _type_ | successful `advanced` or post-close `closed`, with the resulting revision |
| `RevisionSignalStateSchema` / `RevisionSignalState` | schema / _type_ | `open \| closed` lifecycle |
| `RevisionSignalSnapshotSchema` / `RevisionSignalSnapshot` | schema / _type_ | current revision, finite pending count and lifetime outcome counters |

### Bounded delivery

| Export | Kind | Summary |
|--------|------|---------|
| `createBoundedChannel` | function | finite single-reader async channel with explicit ordered or latest-value policy |
| `BoundedChannelPolicySchema` / `BoundedChannelPolicy` | schema / _type_ | `ordered \| latest` retention policy |
| `BoundedChannelStateSchema` / `BoundedChannelState` | schema / _type_ | `open \| draining \| closed \| failed` |
| `BoundedChannelSnapshotSchema` / `BoundedChannelSnapshot` | schema / _type_ | exact retained count/bytes, waiter and outcome counters |
| `BoundedChannel` / `BoundedChannelConfig` / `BoundedChannelCloseOptions` | _type_ | iterator/offer handle, explicit count/byte/size policy and drain/discard close mode |
| `BoundedChannelOfferResult` | _type_ | `delivered`, `queued`, `coalesced`, or reasoned `refused` outcome |
| `BoundedChannelReaderError` | class | refusal of a second concurrent pending `next()` |
| `createCreditWindow` | function | finite byte-credit lease window with exact once-only replenishment |
| `CreditWindow` / `CreditWindowSnapshot` / `CreditWindowSnapshotSchema` | _type_ / schema | byte-credit handle and absolute accounting record |
| `CreditAcquireResult` / `CreditRefusalReason` / `CreditLease` | _type_ | reasoned refusal or idempotently releasable byte-credit lease |
| `CreditAcquireWaitOptions` | _type_ | `signal` / `timeoutMs` for the waiting form of `acquire` and `spend`; absent budget waits until credit, close or abort |
| `createRemoteCreditWindow` | function | permission to send, in bytes or frames, that only the reader on the other side of a connection gives — [guide](../guide/application-kernel.md#bounded-delivery-and-byte-credit) |
| `RemoteCreditWindow` / `RemoteCreditWindowConfig` / `CreditGrantResult` / `CreditSpendResult` / `CreditSpendWaitResult` | _type_ | `grant` / `spend` / `available` / `close` handle, its `capacity`, and the reasoned answers |
| `CreditWaitResult` / `CreditWaitRefusalReason` | _type_ | waiting-acquire outcome; `insufficient-credit` is absent by construction, `timed-out` and `aborted` replace it |

### Bounded diagnostic journal

Construct the writer with `createDiagnosticJournal` from `stitchkit/application/diagnostic-journal`.

| Export | Kind | Summary |
|--------|------|---------|
| `DiagnosticJournalConfig` / `DiagnosticJournal` | _type_ | owner schema/path/limits/failure observer, `startupScan` (`tails` by default, or `full`), `onStartupRefusal` (`quarantine` by default, or `fail`), `compression` (`none` by default, or `gzip`) and the synchronous `submit`, bounded-wait `flush`/`close`, status handle |
| `DiagnosticJournalLimitsSchema` / `DiagnosticJournalLimits` | schema / _type_ | positive event, pending-item, pending-byte, file-byte and retained-file limits |
| `DiagnosticJournalLockPolicySchema` / `DiagnosticJournalLockPolicy` | schema / _type_ | `refuse` (default) or `reclaim-stale`, which reclaims only a lock whose recorded owner is provably gone |
| `DiagnosticJournalStartupScanSchema` / `DiagnosticJournalStartupScan` | schema / _type_ | how much of the retained generations opening a journal reads: `tails` (default) checks only the end of each file for a torn line, `full` parses every line |
| `DiagnosticJournalCompressionSchema` / `DiagnosticJournalCompression` | schema / _type_ | how closed generations are kept: `none` (default) as they were written, `gzip` as `<path>.<n>.gz` |
| `readDiagnosticJournalLockDiagnosis` / `DiagnosticJournalLockDiagnosis` | function / _type_ | why a `reclaim-stale` acquisition refused — attribution, PID liveness and optional process `identity` evidence (`matched`, `different-boot`, `reused-pid`, `pid-gone`, `legacy`, `unavailable`) — read off the thrown `EEXIST` |
| `DiagnosticJournalSubmitResultSchema` / `DiagnosticJournalSubmitResult` | schema / _type_ | accepted epoch/sequence or explicit invalid, oversized, capacity, closed or failed refusal |
| `DiagnosticJournalStatusSchema` / `DiagnosticJournalStatus` | schema / _type_ | state, limits, exact admission/write/failure counters, pending ownership, rotations, partial tails, `totalBytes` on the disk, `compression` counters when it is on, and last safe sequences |
| `DiagnosticJournalFrameSchema` / `DiagnosticJournalFrame` | schema / _type_ | version-1 JSONL frame carrying process epoch, contiguous accepted sequence and schema-validated JSON event |
| `DiagnosticJournalWaitResultSchema` / `DiagnosticJournalWaitResult` | schema / _type_ | flush settlement boundary with truthful settled, timed-out or cancelled result |
| `DiagnosticJournalCloseResultSchema` / `DiagnosticJournalCloseResult` | schema / _type_ | physical close or caller timeout/cancellation without pretending an active write stopped |
| `DiagnosticJournalStateSchema` / `DiagnosticJournalState` | schema / _type_ | `open \| draining \| closed \| failed` |
| `DiagnosticJournalRefusalReasonSchema` / `DiagnosticJournalRefusalReason` | schema / _type_ | `closed \| failed \| invalid \| oversized \| item-capacity \| byte-capacity` |
| `DiagnosticJournalFailurePhaseSchema` / `DiagnosticJournalFailurePhase` | schema / _type_ | internal `write \| rotation \| close \| compression` failure phase exposed only to status and the isolated observer; `compression` does not end the journal and reaches only the observer |
| `DiagnosticJournalWaitOptions` / `DiagnosticJournalFailure` | _type_ | caller wait signal/timeout and isolated internal failure callback record |
| `DiagnosticJournalAnomalySchema` / `DiagnosticJournalAnomaly` | schema / _type_ | corrupt-row reason, file, zero-based byte offset, one-based line, tail/interior position and skipped bytes |
| `createDiagnosticJournalReadResultSchema` / `DiagnosticJournalReadResult` | function / _type_ | owner-schema frame output or explicit anomaly; retains transformed event output types |
| `DiagnosticJournalRecoveryStatusSchema` / `DiagnosticJournalRecoveryStatus` | schema / _type_ | bounded startup inspection counts, first/last anomaly locations and every quarantined file beside the journal (`quarantined`, this open's moves first with their `reason`, at most 32; `quarantinedUnlisted` counts the rest); evolving and `.strict()`, so every shape change is a breaking changelog item |
| `DiagnosticJournalStartupRefusalPolicySchema` / `DiagnosticJournalStartupRefusalPolicy` | schema / _type_ | `quarantine` (default) renames a file opening cannot keep in place to `<file>.quarantined-<epoch>` and starts; `fail` throws and moves nothing |
| `DiagnosticJournalStartupRefusalReasonSchema` / `DiagnosticJournalStartupRefusalReason` | schema / _type_ | `torn-without-retention-slot \| not-a-regular-file \| unreadable` |
| `DiagnosticJournalRecoveryError` / `DiagnosticJournalRecoveryErrorOptions` | class / _type_ | typed startup refusal (`reason`, `file`, optional `recovery`, `quarantineFailed`) thrown under `fail` or when moving a file aside failed; preserves evidence and releases its lock |

`accepted` is bounded in-memory admission and `written` is completed append, not `fsync` or durable
delivery. Its filesystem reader is in the diagnostic-journal leaf; there is no managed replay/upload API. See the
[guide](../guide/application-kernel.md#bounded-local-diagnostic-journal),
[architecture](../architecture/diagnostic-journal.md) and [ADR
0134](../decisions/0134-diagnostic-journal-is-bounded-local-evidence.md).

### Managed schedules

| Export | Kind | Summary |
|--------|------|---------|
| `createManagedSchedule` | function | fixed-rate process-local timer that activates after top-level readiness and participates in drain |
| `ManagedScheduleOverlapSchema` / `ManagedScheduleOverlap` | schema / _type_ | `skip`, `queue-one` or bounded `parallel` overlap policy |
| `ManagedScheduleErrorPolicySchema` / `ManagedScheduleErrorPolicy` | schema / _type_ | `continue` or `stop-schedule` after an observed callback failure |
| `ManagedScheduleDescriptorSchema` / `ManagedScheduleDescriptor` | schema / _type_ | immutable public schedule identity and cadence policy |
| `ManagedScheduleStatusSchema` / `ManagedScheduleStatus` | schema / _type_ | absolute schedule state, revision, counters and timestamps |

Schedule authoring additionally exports `ManagedSchedule`, `ManagedScheduleConfig`,
`ManagedScheduleRunContext`, `ManagedScheduleClock`, `ManagedScheduleTimer` and `ManagedScheduleTrigger`.
The clock exposes monotonic cadence/deadline arithmetic and a wall-clock projection for portable
status timestamps; it is a deterministic test boundary, not a durable scheduler.
A `ManagedSchedule` also has `wake()`: the owner of the event that creates work asks for one run now,
and the run follows the timer path (`overlap`, `errorPolicy`, `onError`, counters). Run context
carries `trigger` (`'timer'` or `'wake'`); status adds `runsWoken`, `wakesCoalesced` and `lastTrigger`.

### Application and activity projection

| Export | Kind | Summary |
|--------|------|---------|
| `createActivityProjection` | function | aggregate anonymous process-local activity into declared bounded stages and absolute snapshots |
| `createApplicationSnapshotSink` | function | latest-value delivery with one write in flight and one replaceable pending revision |
| `applicationLifecycleEvent` | function | project a sanitized lifecycle fact from a canonical application snapshot |
| `createApplicationEventSink` | function | bounded failure-isolated lifecycle-event delivery; events are not canonical state |
| `ActivitySnapshotSchema` / `ActivitySnapshot` | schema / _type_ | epoch, monotonic revision, timestamps, declared stages and aggregate counts |
| `ApplicationSnapshotSinkStatusSchema` / `ApplicationSnapshotSinkStatus` | schema / _type_ | immutable latest-value sink delivery and coalescing counters |
| `ApplicationLifecycleEventSchema` / `ApplicationLifecycleEvent` | schema / _type_ | sanitized operator-facing application lifecycle fact |

Activity authoring additionally exports `ActivityId`, `ActivityIdSchema`,
`ActivityStageId`, `ActivityStageIdSchema`, `ActivityStageSnapshot`,
`ActivityStageSnapshotSchema`, `ActivityLiveState`, `ActivityLiveStateSchema`,
`ActivityProjection`, `ActivityProjectionConfig`,
`ActivityProjectionSubscriberError`, `ActivityToken` and `ActivityTransition`.
Latest-value delivery exports `ApplicationSnapshotSink`,
`ApplicationSnapshotSinkConfig`, `ApplicationSnapshotSinkError` and
`RevisionedApplicationSnapshot`; event delivery exports `ApplicationEventSink`
and `ApplicationEventSinkConfig`.

### Canonical application records

All canonical application schemas are browser-clean directly from `stitchkit/application`,
so browser bundles import them without pulling in any server runtime.

The entrypoint exports each Zod schema beside its inferred type:
`ApplicationIdSchema` / `ApplicationId`, `ApplicationLifecycleSchema` /
`ApplicationLifecycle`, `ApplicationHealthSchema` / `ApplicationHealth`,
`ManagedResourceStateSchema` / `ManagedResourceState`,
`ApplicationAdmissionSnapshotSchema` / `ApplicationAdmissionSnapshot`,
`ManagedResourceSnapshotSchema` / `ManagedResourceSnapshot`,
`ApplicationSnapshotSchema` / `ApplicationSnapshot`,
`ApplicationStatusProjectionSchema` / `ApplicationStatusProjection` with
`projectApplicationStatus` — what a status or probe endpoint may publish, and
the function that derives it from a snapshot,
`ApplicationResourceShutdownSchema` / `ApplicationResourceShutdown`, and
`ApplicationShutdownResultSchema` / `ApplicationShutdownResult`.

### Decisions

A pipeline of policies that each vote `allow`, `deny` or `defer`, sharing its
vocabulary with an event topic declared `mode: 'decision'`.

| Export | Kind | Summary |
|--------|------|---------|
| `createDecisionPipeline` | function | run policies in declaration order; the first terminal verdict wins and the rest do not run |
| `DecisionPipelineConfig` | _type_ | `policyTimeoutMs` — how long one policy has to answer. Required, no default: a policy that never settles hangs every caller of the operation it guards |
| `PolicyDecisionSchema` / `PolicyDecision` | schema / _type_ | `allow`, `deny` with a reason, or `defer` — a deny cannot be silent |
| `DecisionPolicy` / `DecisionPipeline` | _types_ | one named voter over the caller's subject, and the pipeline it composes into |
| `DecisionResult` / `DecisionTraceEntry` | _types_ | the verdict, and the trace of what actually ran — not what was declared |
| `DecisionUndecidedError` | class | every policy deferred and no undecided outcome was declared: an unanswered question, raised rather than guessed |
| `DecisionPolicyError` | class | a policy returned a non-decision, threw, or ran past `policyTimeoutMs` — one error for all three, carrying the policy id and the trace so far |

### Keyspace and watched reads

| Export | Kind | Summary |
|--------|------|---------|
| `defineKeyspace` / `keyspaceResource` | function | a named record set read synchronously from memory and written through one serialised chain; backend first, then memory, then the change event |
| `openKeyspace` / `OpenedKeyspace` | function / type | the same keyspace opened directly, for an application that owns its own lifecycle rather than declaring resources to a kernel |
| `KeyspaceBackend` / `KeyspaceDeclaration` / `KeyspaceChange` / `KeyspaceResourceConfig` / `OpenKeyspace` | _types_ | the four-method durability port, the declaration, the announced change, the resource's options and the published handle. `backend` takes a value or a **factory** — a factory is called once per generation, so a restarted keyspace gets a backend that was never closed |
| `memoryKeyspaceBackend` / `sqliteKeyspaceBackend` / `SqliteKeyspaceBackendConfig` | function / type | a disposable in-process backend, and one table with a key and a JSON payload over a caller-owned database |
| `SqliteDatabase` / `SqliteStatement` / `SqliteValue` | _types_ | the minimal synchronous SQLite boundary the framework types against |
| `createWatchHub` / `watchKey` | function | one read per question however many are asking: single-flight per key, re-read on a declared topic, publish only what changed |
| `WatchHub` / `WatchHubConfig` / `WatchOperation` / `WatchSubscriber` / `AttachedWatcher` | _types_ | the hub, its read/watchable/invalidation policy, the operation identity, and one connection's attachment |
| `WatchReadRequest` | _type_ | what `read` receives: `{ operation, args, scope?, signal }`; `signal` belongs to that one read and aborts when the key's last subscriber leaves or the hub closes |

→ [ADR 0152](../decisions/0152-a-keyspace-is-memory-that-nothing-reaches-before-it-is-durable.md),
[ADR 0153](../decisions/0153-a-watched-read-is-one-read-per-question.md).

### SQLite migrations

| Export | Kind | Summary |
|--------|------|---------|
| `defineSqliteMigrations` / `SqliteMigrationDefinition` / `SqliteMigration` | function / _types_ | checksum each migration (32-bit FNV-1a of `statements.join('\n')`, plain JavaScript, runs in Hermes); a repeated version or name, a non-positive version or a migration without statements refuses |
| `planSqliteMigrations` / `SqliteMigrationPlanInput` / `AppliedSqliteMigration` | function / _types_ | `planSqliteMigrations({ scope, applied, migrations })` — the migrations still to apply, in version order; every applied one is checked first, and a ledger ahead of the code is not an error |
| `runSqliteMigrations` / `SqliteMigrationRun` / `SqliteMigrationBegin` | function / _types_ | apply what is missing on a synchronous connection (`bun:sqlite`, `node:sqlite`, synchronous `expo-sqlite` through the wrapper in the sync guide), one transaction per migration, no `await` inside it; `begin` defaults to `IMMEDIATE`; `ledger` names the table one list is recorded in (default `schema_migrations`), so independent lists share one database |
| `runSqliteMigrationsAsync` / `AsyncSqliteConnection` | function / _type_ | the same plan through a promise-only connection; the caller gives the run the connection alone |
| `SQLITE_MIGRATION_LEDGER_SQL` | constant | the default `schema_migrations(version, name, checksum, applied_at)` ledger; a list with its own `ledger` gets the same columns under its name |
| `SqliteMigrationLedgerMismatchError` | class | an applied migration's name or text changed: the database is not this code's schema; `scope` and `version` name it, and what to do is the host's decision |
| `SqliteMigrationFailedError` / `SqliteMigrationLedgerUnreadableError` | classes | a migration failed and rolled back (`scope`, `version`, the driver's error as `cause`); a ledger row that is not a migration |

→ [ADR 0304](../decisions/0304-sync-is-a-client-half-a-server-half-and-the-apps-own-merge.md).

### Managed change subscriptions and scoped watches

`changeSubscriptionResource` (`stitchkit/application`) accepts
`ChangeSubscriptionConfig`: `id`, unique `keys` (1–128, at most 256 characters each),
`connect(signal)`, `reconcile(key, context)`,
optional `timeoutMs` (30000; 1 ms–1 h), `backoff`, and `onError`.
`ChangeConnection` supplies `subscribe({ signal, hint, disconnected })`, which completes subscription
before the first read; `close()` releases it. `ChangeReconciliation` exposes `signal`
and a synchronous `commit(callback)` guard against late publication. Drivers must
honor cancellation. Uncooperative work retains its slot until settled instead of
allowing overlapping connections/reads. Errors reach `onError`; no raw payload or
connection string is logged by this resource. Every key is read after each connect and after
a hint, and at no other time; `disconnected` is how a driver says that hints may have been lost.

`WatchHubConfig` adds `maxSources` (1024) and `maxSubscribers` (1024).
`hub.reconcile()` reads every watched answer once more, for a source of topics that was away. `hub.attach(subscriber, scope?)` accepts a
`WatchAdmissionScope` containing a **server-verified** `key` (1–512 characters),
revocation `signal`, and optional per-connection `maxWatches` override (replacing
`maxWatchesPerSubscriber` for that attached connection with the same refusal message). The key separates sharing and reaches the application as
`scope` in the one `WatchReadRequest` that `read({ operation, args, scope, signal })`
receives; a key's `instance` routes frames and never separates sources. The request's
`signal` belongs to that one read: it stays live while any subscriber watches the
key and aborts when the last one leaves (its scope revoked included) or the hub
closes. An aborted read's outcome, value or error, is dropped — not published,
announced, logged or retried with backoff — and the next read of the key starts only
after it settles. Attached over `maxSubscribers`, a subscriber gets a watcher whose
`open` refuses with `Watch subscriber capacity exceeded`; `attach` does not throw
for capacity. It must represent account, session and permissions;
never trust a client-supplied owner ID as that scope.



### Notification action and projection receipts

`NotificationOutboxConfig.delivery` accepts `NotificationDeliveryConfig`:
immutable executor `version`, pure `actions(payload)` plan selector (1–128 unique
names, each at most 128 characters), and idempotent `project(notification, receipts)`.
`send` receives optional `action` and stable `idempotencyKey`, and returns a JSON
remote receipt (void becomes null), kept as `JSON.stringify` writes it. A result JSON
cannot carry (a BigInt, a cycle; `onError` names the field) or that does not fit the
byte budget is kept as `receipt: null` with `unrecorded: 'not-json' | 'too-large'`;
the action stays confirmed and is not sent again. `retiredVersions` maps earlier
plan versions to their `NotificationProjection` so queued items drain after an
executor upgrade; an unknown version is reported to `onError` as
`NotificationPlanVersionError` and waits, spending no attempt and not consulting
`classify`, for an executor that knows it. `NotificationDeliveryStateSchema` validates the
optional `NotificationDeliveryState` on queued items and completed receipts:
`version`, `actions`, `receipts` and optional `projectedAt`. Checkpoints share the
existing atomic StateStore and lease fence. Receipt retention and serialized byte
budgets still apply. Single-send configuration remains valid without `delivery`.
A remote result lost before its checkpoint may be sent again; provider idempotency
or reconciliation is required. A projection may repeat after a crash before its
checkpoint. Business-transaction enqueue and durable quarantine are not implied.

## `stitchkit/application/admission`

`createBoundedAdmission` for a program that needs nothing else of `stitchkit/application`. The exports are the same
ones, and neither the kernel nor Zod load with them ([guide](../guide/application-kernel.md#bounded-operation-admission),
[ADR 0437](../decisions/0437-a-small-client-takes-only-the-parts-it-uses.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `createBoundedAdmission` | function | the admission of [`stitchkit/application`](#bounded-admission) |
| `BoundedAdmission` / `BoundedAdmissionConfig` / `BoundedAdmissionClock` / `BoundedAdmissionPolicy` / `BoundedAdmissionPerKeyLimits` / `BoundedAdmissionPerKeyLimitResolver` / `BoundedRateBudget` | _types_ | the handle, its configuration and its limits |
| `BoundedAdmissionResult` / `BoundedAdmissionLeaseResult` / `BoundedAdmissionRefusedResult` / `BoundedAdmissionRefusalReason` / `BoundedOperationLease` | _types_ | a lease, or the bound that refused it |
| `BoundedOperationRunContext` / `BoundedOperationRunOptions` / `BoundedAdmissionDrainOptions` / `BoundedAdmissionDrainResult` / `BoundedAdmissionForceResult` / `BoundedAdmissionSnapshot` / `BoundedAdmissionState` | _types_ | a run under a lease, the end of the admission and its counters |
| `BoundedAdmissionRefusalError` / `BoundedOperationWaitError` | classes | `run` was refused, or its caller stopped waiting |

## `stitchkit/application/grammy`

Isolated optional-peer lifecycle adapters. Importing `stitchkit/application`
does not resolve grammY.

| Export | Kind | Summary |
|--------|------|---------|
| `grammyPollingResource` | function | adapt an injected bot's long polling with distinct `onStart` readiness, observed completion and one stop chain |
| `grammyBotResources` | function | a long-polling bot as `telegram-configuration` (optional `configure`, e.g. `setMyCommands`) then `telegram-polling`, both after the bot's `dependsOn`; updates admitted by batch and the end of polling reported to `onEnded` |
| `GrammyBotResourcesConfig` / `GrammyBotResources` | _type_ | injected bot, `dependsOn`, `configure`, polling options, `onStart` / `onError` / `onEnded`; `{ configuration?, polling, resources }` in start order |
| `TELEGRAM_CONFIGURATION_RESOURCE_ID` / `TELEGRAM_POLLING_RESOURCE_ID` | constant | the two stable ids a monitor, a test or a restart addresses |
| `GrammyPollingEnd` | _type_ | `{ error? }` — how a poller that was ready ended on its own; never reported for a requested stop |
| `createGrammyWebhookResource` | function | return a managed resource plus admission-guarded `handleUpdate`; HTTP hosting and webhook registration stay application-owned |
| `GrammyWebhookUnavailableError` | class | stable `GRAMMY_WEBHOOK_NOT_ACCEPTING` rejection after webhook admission closes |
| `GrammyPollingResourceConfig` | _type_ | injected bot, polling options, resource graph policy and isolated error observer |
| `GrammyWebhookResourceConfig` / `GrammyWebhookResource` | _type_ | injected webhook bot declaration and `{ resource, handleUpdate }` handle |
| `GrammyUpdate` | _type_ | exact update input inferred from the injected grammY bot context |

## `stitchkit/application/opentelemetry`

Type-only optional-peer adapter for applications that already own an
OpenTelemetry SDK and exporter. Its observable gauges pull absolute canonical
snapshots; the adapter owns no SDK lifecycle, polling or delta state.

| Export | Kind | Summary |
|--------|------|---------|
| `createApplicationOpenTelemetry` | function | register fixed observable application, resource, admission, schedule and activity gauges on an injected Meter |
| `ApplicationOpenTelemetryConfig` | _type_ | injected meter and canonical application/activity/schedule pull sources plus isolated diagnostic hook |
| `ApplicationOpenTelemetryBinding` | _type_ | idempotent exact callback removal and closed state |
| `ApplicationTelemetryMeter` | _type_ | minimal structural `Meter.createObservableGauge` boundary compatible with `@opentelemetry/api` |
| `ApplicationOpenTelemetryCollectionError` | _type_ | isolated instrument-name/error diagnostic without product/provider attributes |

## `stitchkit/application/diagnostic-journal`

| Export | Kind | Summary |
|--------|------|---------|
| `createDiagnosticJournal` | function | the bounded local journal: a file lock, a spawn to diagnose a stale one, and framed writes |
| `readDiagnosticJournal` | function | bounded async stream of validated frames and explicit anomalies from finite snapshots of caller-selected files; I/O failures throw |
| `listDiagnosticJournalFiles` | function | the journal's files that exist, oldest first and the active one last, each generation once in the form it has; pass them to `readDiagnosticJournal` |
| `DiagnosticJournalReaderConfig` | _type_ | normalized absolute `paths`, owner `eventSchema`, positive safe-integer `maxLineBytes` and optional cancellation `signal` |

Its own entrypoint because of what it reaches — `node:child_process`,
`node:fs`, `node:os`, `node:util` — with `promisify(execFile)` evaluated while
the module initialises. Exported from `stitchkit/application`, that one line made
the entire barrel unusable in a browser bundle: not by failing at the call, but
by throwing during module initialisation, on every route.

Its **contract** stays in `stitchkit/application` — every
`DiagnosticJournal*Schema`, the states and the refusal reasons touch nothing but
Zod, and a client reading a journal's status has as much right to them as the
server writing it.

---

## `stitchkit/agent-runtime`

Server-only, peer-free optional application runtime. Runs models exclusively through `AgentModelDriver` (one provider call per step) with no AI SDK dependency. See the
[agent runtime guide](../guide/agent-runtime.md).

| Export | Kind | Summary |
|--------|------|---------|
| `createAgentRuntime` | function | compose durable acceptance, native `AgentModelDriver` step loop, tool parsing/validation, WebCrypto HMAC-SHA256 tool approvals, `beforeStepToolCalls`, bounded terminal continuations (`maxContinuations`), `onAttemptDiscarded`, `onToolInputStart`, checkpoints, coordination, managed tools and winner-only terminal publication; reconciles same-owner terminal/interrupt/head CAS races before releasing the lane |
| `createDeferredAgentToolSurface` | function | bounded canonical catalog search plus durable cumulative same-run activation (append-only wire order + deterministic LRU eviction across `maxSelectedTools`/`maxActiveTools`/`maxSchemaBytes`) of direct `mountAgentTools` tools; supports one immutable surface or a finite identity-specific registry |
| `DeferredAgentToolSearchInputSchema` / `DeferredAgentToolMatchSchema` / `DeferredAgentToolReceiptSchema` | schema | bounded search input, public match and versioned durable selection receipt |
| `DeferredAgentToolSurfaceConfig` / `DeferredAgentToolCommonConfig` / `DeferredAgentToolSurfaceDefinition` / `DeferredAgentToolController` | _type_ | finite catalogs, selector, pin, budget and `mount`/`prepareStep`/`repairToolCall` composition contracts |
| `DeferredAgentRuntimeToolDefinition` / `DeferredAgentToolMountConfig` | _type_ | peer-free Agent-only runtime definition and mount configuration derived from `AgentMountConfig` (including `errors` and `durability`, omitting surface-owned projection and tool-catalog options) |
| `DeferredAgentToolManifestEntry` / `DeferredAgentToolSearchContext` / `DeferredAgentToolReceipt` | _type_ | canonical selector input and inferred durable receipt records |
| `DeferredAgentToolEvent` | _type_ | PII-free search/step evidence with surface, provenance, counts (`selectedTools`, `evictedTools`, `activeTools`), canonical schema bytes and ceilings |
| `defineAgentProtocol` | function | declare context, input metadata, canonical parts and optional pre-CAS terminal acceptance (`allow-empty`, `require-output` or callback returning `AgentTerminalAcceptanceDecision`) |
| `hasAgentTerminalOutput` | function | generic `require-output` predicate for non-blank text, generated files, structured provider parts and explicit tool-only policy stops |
| `carriedToolWork` | function | pure helper returning whether any completed `AgentStepResult` performed client or provider tool work |
| `AgentTerminalAcceptanceDecision` | _type_ | `boolean \| { action: 'accept' } \| { action: 'reject' } \| { action: 'continue', message, instructions? }` returned by `protocol.acceptTerminal` for bounded continuations (capped by `loop.maxContinuations`, default 3) |
| `AgentMessageSchema` / `AgentRunSchema` / `AgentSnapshotSchema` | schema | versioned canonical engine records |
| `AgentRunQueuePrioritySchema` | schema | durable opt-in priority for queued `interrupt-next` runs |
| `AgentRuntimeStore` | _type_ | aggregate CAS transaction boundary for message, run and compaction mutations |
| `BranchAgentConversationInputSchema` / `BranchAgentConversationInput` | schema / _type_ | strict branch request: stable request key, empty destination, settled conversation boundary or archive bytes, fresh artifact authorization, and `applicationFiles` — `{ reference, destinationReference }` pairs for file parts the application stores; an undeclared non-spill file reference refuses the branch. Spills validly retired by `spill/deleted` cross as deterministic rekeyed history (emitting an inert `runtime/branch-observation` across `throughRunId` cutoffs) while missing or inconsistent spills refuse with `integrity`. `applicationKeys` declares, once each, runtime reference names such as `messageId` or `runId` that are the application's own data inside its JSON — `sourceIdentity: 'refuse'` (default) refuses a value naming the source, `'retain'` carries a value naming the source conversation, a run or a message byte for byte as a record of the past, and `'rekey-spill'` rekeys source spill references (live or legitimately expired) while still refusing foreign spills and all other source identities (→ ADR 0300, ADR 0328) |
| `AgentConversationBranchRefusedError` / `AgentBranchRefusalSchema` / `AgentBranchRefusal` / `AgentBranchRefusalCodeSchema` / `AgentBranchRefusalCode` | class / schemas / _types_ | a branch refusal: a `TypeError` whose `refusals` lists every refusal a declaration or authorization lifts (up to 100, `omittedRefusals` counts the rest), each with `code` and its address — event `seq`, `eventKind`, `messageId`, `toolName`, key `path`, attachment `reference` — never a value; `integrity` stops at once |
| `AgentConversationBranchPlanSchema` / `AgentConversationBranchPlan` / `AgentRuntimeStore.planConversationBranch` | schema / _type_ / method | what `branchConversation` would refuse for the same input, without writing: `ready`, `refusals`, `omittedRefusals`, `applicationFiles` (every non-spill attachment reference to grant and declare), `undeclaredKeys`, `fingerprint`, `sourceArchiveDigest` |
| `AgentConversationBranchReceiptSchema` / `AgentConversationBranchReceipt` | schema / _type_ | durable lineage: request fingerprint, source/destination identities, source sequence/version/digest and creation time |
| `AgentConversationBranchResultSchema` / `AgentConversationBranchResult` | schema / _type_ | `created` or `duplicate` with the same durable receipt; `AgentRuntimeStore.branchConversation` is optional for hand-written stores |
| `createAgentRuntimeStore` | function | build the aggregate store from one coherent transaction driver; framework owns every state transition; the store reports `capabilities` |
| `AgentRuntimeStoreCapabilities` / `AgentStoreOptionalCapability` | _type_ | `store.capabilities`, frozen: `{ archive, historyRestore, purge }` — whether the driver has `archive`, `history.restore` and `conversations`; a driver whose `archive` lacks `export` or `import` is refused when the store is built |
| `AgentStoreUnsupportedCapabilityError` | class | a `TypeError` with `.capability` (`'archive'` or `'historyRestore'`): `importConversation`, `branchConversation` or `planConversationBranch` got a source that needs a driver member the store lacks — without `archive`, an archive carrying spills or companion projections, or a branch source carrying spills; without `history.restore`, a compacted baseline — and refused it before writing anything |
| `AgentRuntimeStoreDriver` | _type_ | ORM-neutral transaction over a bounded head, normalized runs/admissions, product history, a **required** `events: { append, list }` ledger table, an optional `archive: { export, import }` for driver-owned durable payloads, and indexed run recovery; optional `{ access: 'read' }` selects a coherent read transaction while absent options remain write-safe |
| `createTableAgentRuntimeStore` / `createTableAgentRuntimeStoreDriver` | functions | build an aggregate `AgentRuntimeStore` or normalized `AgentRuntimeStoreDriver` over an application's own database tables via `AgentTableStorePort` without coupling StitchKit to an ORM; owns schema validation, active-state filtering, cursor pagination, duplicate event checks, sequence-conflict classification, optional column codecs and automatic per-conversation write locking |
| `AgentTableStorePort` / `AgentTableStoreCodecs` / `AgentTableStoredRunRow` / `AgentTableStoredAdmissionRow` / `AgentTableStoredSeedRow` / `AgentTableStoredEventRow` / `AgentTableRecoverableRunRow` | _types_ | ORM-neutral table bindings, optional column codecs and row shapes for `createTableAgentRuntimeStore` |
| `createTableAgentHistory` / `AgentTableHistoryPort` / `AgentTableHistoryRow` / `AgentTableHistoryInsertStrategy` / `AgentTableHistoryCompactionAnchor` / `AgentTableHistoryReplaceInput` | function / _types_ | build an `AgentRuntimeStoreDriver['history']` over an application's own ordered message table with seed prepending, idempotent settled inserts (`'shift-prefix-down'` for autoincrement `seq` or `'shift-suffix-up'` for explicit positions), compaction range integrity and optional compacted-row event fallback |
| `createAgentStoreTransactionRunner` / `AgentStoreTransactionRunner` / `AgentStoreTransactionRunnerConfig` / `AgentStoreTransactionAccess` / `AgentStoreTransactionExhaustedInfo` / `AgentStoreSeqConflictError` | function / _types_ / class | database-client-agnostic transaction runner with bounded jittered conflict retry (`maxAttempts`, `firstPauseMs`, `lastPauseMs`, `isRetryable`, `onRetriesExhausted`), automatic retry of `AgentStoreSeqConflictError` and per-transaction deduplicated `lockConversation` on write transactions |
| `AgentStorageCodec` / `base64UrlAgentRecordIdCodec` / `base64UrlAgentPayloadCodec` / `jsonStringAgentPayloadCodec` / `encodeAgentStorageId` / `decodeAgentStorageId` / `encodeAgentStoragePayload` / `decodeAgentStoragePayload` | _type_ / constants / functions | lossless column codecs for encoding arbitrary runtime IDs and JSON payloads into text columns |
| `deriveAgentMessageStatus` / `DeriveAgentMessageStatusInput` | function / _type_ | derive the canonical `AgentMessage['status']` from an application message row and its active/terminal run state |
| `recordAgentRetryDecision` / `AgentRetryPolicy` | function / _type_ | `loop.retry` policy and the ledger record of a retry decision: explicit retryability and backoff at a durable provider-step boundary |
| `AgentRuntimeHeadSchema` | schema | constant-size conversation identity plus monotonic runtime version |
| `AgentStoredRunSchema` | schema | canonical normalized run with an optional retained terminal assistant |
| `AgentAdmissionReceiptSchema` | schema | durable idempotency receipt with canonical input and assigned run/assistant identities |
| `AgentHistoryMutationSchema` | schema | typed canonical message mutation applied inside the winning state transaction |
| `RecoverAgentRunSchema` | schema | explicit abandon/requeue recovery decision; acquired runs require replay-safe evidence |
| `createMemoryAgentRuntimeStore` | function | process-local reference adapter, not production durability |
| `purgeAgentConversation` | function | dispatch optional atomic deletion; returns `unsupported`, `active`, `conflict`, `purged` or `already_purged` |
| `AgentConversationPurgeInputSchema` / `AgentConversationPurgeInput` | schema / _type_ | conversation ID and optional expected snapshot version |
| `AgentConversationPurgeResultSchema` / `AgentConversationPurgeResult` | schema / _type_ | typed deletion/refusal outcomes; active refusal includes run IDs |
| `AgentConversationPurgedError` | class | runtime mutation rejected because its conversation ID is permanently purged |
| `AgentConversationPurgeDriver` | _type_ | optional `driver.conversations` capability: serialized tombstone read and atomic removal of all owned records |
| `projectAgentHistory` | function | asynchronously project canonical records and resolved multimodal files into provider-valid peer-free `AgentModelMessage[]`; a `tool-result` part sends its recorded `modelOutput` (what the tool's `toModelOutput` showed the model in the live step) and calls `toModelOutput` only for a record without it; `resolveToolModelOutput` runs first |
| `defineModelRegistry` | function | typed language-model descriptors, capabilities and `AgentModelDriverFactory` construction |
| `AgentModelCatalogSchema` / `AgentModelCatalog` | schema / _type_ | provider-neutral complete/partial model catalog with separately sourced popularity, metrics, prices and observation time |
| `AgentModelCatalogEntrySchema` / `AgentModelCatalogEntry` | schema / _type_ | one canonical provider model descriptor with optional price, popularity and metric evidence |
| `AgentModelPriceSchema` / `AgentModelPrice` | schema / _type_ | normalized per-token input/output pricing and source currency |
| `AgentModelPopularitySchema` / `AgentModelPopularity` | schema / _type_ | independently sourced ranked popularity observation with window and timestamp |
| `AgentModelMetricSchema` / `AgentModelMetric` | schema / _type_ | independently sourced benchmark measurement with provenance and observation time |
| `AgentModelCatalogProvider` | _type_ | abortable live catalog loader supplied by a provider adapter or application |
| `AgentModelSearchInputSchema` / `AgentModelSearchInput` | schema / _type_ | bounded catalog text query and result ceiling |
| `AgentModelSearchResultSchema` / `AgentModelSearchResult` | schema / _type_ | exact bounded catalog projection with total match count |
| `searchAgentModelCatalog` | function | deterministic bounded search over a loaded canonical catalog |
| `AgentModelSelectionSchema` / `AgentModelSelection` / `AgentModelSelectionStore` | schema / _type_ | durable per-conversation model choice; runtime resolvers receive run and snapshot to recover the model pinned to input metadata |
| `createMemoryAgentModelSelectionStore` | function | process-local selection reference adapter |
| `AgentConversationReader` | _type_ | optional bounded conversation-summary and message-history reader; `messages` takes `includeCompacted` and every page names its `compacted` ids; not part of the required runtime store contract |
| `AgentConversationSummarySchema` / `AgentConversationSummary` | schema / _type_ | bounded durable conversation list item with version, activity and preview |
| `AgentConversationPageSchema` / `AgentConversationPage` | schema / _type_ | cursor-paged conversation summaries |
| `AgentConversationMessagePageSchema` / `AgentConversationMessagePage` | schema / _type_ | cursor-paged durable message history |
| `composeAgentPrompt` | function | ordered prompt contributions and provenance-aware signed context budget; irreducible reservation deficits are `oversized`, not compactable history |
| `SeedConversationInputSchema` / `SeedConversationInput` | schema / _type_ | atomic once-seeding input; partial imported identity sets are refused |
| `AgentSeedReceiptSchema` / `AgentSeedReceipt` | schema / _type_ | durable seed receipt retained beyond compaction and implemented by custom store drivers |
| `StepRunOptions` | _type_ | per-step options of the durability engine (`stitchkit/tools`) as the runtime drives it |
| `DURABILITY_STEP_EVENT_KIND` | const | the ledger event kind a recorded step is written under |
| `StepResultDecodeError` / `StepResultNotSerializableError` / `StepAbortedError` / `ParkRecordDecodeError` / `ParkAbortedError` | class | fail-closed decode of a recorded step or park, a body whose result cannot be serialized, an aborted step, and a park collapsed around an aborted waiter |
| `structuredCompaction` | function | summarize a provider-valid snapshot range and replace it through CAS |
| `createCompactionPolicy` | function | one compaction policy road for `threshold`, `manual` and `idle` runs: `keepRecentTurns` cascade (`[2, 1, 0]` / `[1, 0]`), app-supplied `measure`/`threshold`/`minGain`, disabled overflow refusal, disclosed `tool-result` bounding, incomplete-summary rejection (`AgentCompactionIncompleteError`) and per-call `onUsage` reporting |
| `boundCompactionToolResults` | function | replace oversized `tool-result` outputs with `{ omitted: true, totalChars, preview }` for summarization prompts without mutating canonical messages |
| `AgentCompactionIncompleteError` | class | thrown by `createCompactionPolicy` when summarization ends with `finishReason !== 'stop'`, leaving history untouched while still reporting spend to `onUsage` |
| `selectCompactableHistory` | function | which oldest whole complete turns may be summarised away — the half of compaction that needs no store (→ ADR 0142) |
| `SelectCompactableHistoryOptions` / `CompactableHistory` | _type_ | message list, retained-turn count and evidence policy in; `leadingSummary`, `compactable` and `retained` out |
| `createAgentSessionCoordinator` | function | strict process-local queue/interrupt/supersede lifecycle |
| `AgentRuntimeStopPolicy` | _type_ | named stop rule `AgentRuntimeStopPolicy<CONTEXT = unknown>` persisted and published on policy stop; `when` receives `AgentStepResult[]` plus the run context `prepareStep` gets (`context`, `run`, `signal`, `toolFenceLifecycle`, `contextUsage`) |
| `AgentRuntimePrepareStep` | _type_ | per-run controlled step callback with typed domain context and managed run signal/fence |
| `AgentContextOverflowError` | class | deliberate application budget refusal thrown from `loop.prepareStep`; terminalizes as `context_overflow` without classifying arbitrary error text |
| `AgentRuntimeRecordIds` | _type_ | optional caller-provided input, run and assistant IDs for stable application records |
| `AgentRuntimeAdmission` | _type_ | canonical committed input, assigned run, pending assistant projection, compatibility IDs and snapshot version |
| `AgentAdmissionEventSchema` | schema | post-commit admission projection; removes store rereads but does not imply exactly-once delivery |
| `AgentRunMetricsSchema` | schema | optional provenance-aware usage and timings; `partial` says the provider never reported the run finished, so the figure beside it is not a confirmed total |
| `AgentRuntimeRecoverOptions` | _type_ | bounded paged startup recovery with causal per-conversation scheduling, context resolver and explicit evidence policy |
| `AgentRuntimeAbandonInput` | _type_ | one known orphan identity, expected revision and mandatory stale-owner evidence for `runtime.abandon()` |
| `AgentRuntimeConflictError` | class | thrown when a store mutation loses to a concurrent writer — catchable by type from `stitchkit/agent-runtime` |
| `AgentRunUnsettledError` | class | rejects `result` when the store never answered: `.run` is still active with no executor, close it with `runtime.abandon()` |
| `AgentSessionCloseOptions` | _type_ | `gracePeriodMs` for natural settlement, then abort, then `forceTimeoutMs` for bounded settlement after it |
| `AgentSessionCloseResult` | _type_ | what `close()` achieved: `settled`, or `timedOut` with `remaining` runs still in flight. Only omitting `forceTimeoutMs` guarantees nothing is in flight on return |
| `AgentHistoryProjectionOptions` | _type_ | storage-neutral file resolver, explicit unresolved-file behavior, and how an interrupted turn reaches the model (`interruptedAssistant`) |
| `createAgentToolFenceLifecycle` | function | pre-effect and post-effect run ownership fence for `mountAgentTools` / `mountAgent`; compose beside application idempotency for [durable operations](../guide/mcp-and-agents.md#durable-application-owned-execution) |
| `AgentRuntimeEventSchema` | schema | transient stream lifecycle plus post-commit admission/checkpoint/run-state/run-operation/terminal projections |
| `AgentRunOperationKindSchema` / `AgentRunOperationPhaseSchema` / `AgentRunOperationSchema` / `AgentRunOperation` | schemas / _type_ | latest durable model-request or compaction phase with operation/step identity and original timestamps; request admission is awaited before provider invocation |
| `RecordRunOperationSchema` / `RecordRunOperation` | schema / _type_ | owner/fencing/revision-checked mutation of `AgentRun.lastOperation` |
| `createAgentObservability` | function | separate agent-run sink over the shared bounded observability lifecycle |
| `AgentProviderResponseSchema` / `AgentProviderResponse` | schema / _type_ | provider-assigned response ID and the optional upstream provider the model's own adapter resolves, shared by `step-finished.response` and durable `provider/response` facts |
| `AgentStepFinishedEventSchema` / `AgentStepFinishedEvent` | schema / _type_ | one completed provider step, abandoned retry attempt, or compaction call with required usage, optional provider response identity, `attempt`, `phase`, `provider`, and isolated `spendHookError` diagnostics |
| `AgentStepSpendPhaseSchema` / `AgentStepSpendPhase` | schema / _type_ | lifecycle phase (`'step' \| 'abandoned-attempt' \| 'compaction'`) that produced a billed spend fact |
| `AgentStepSpendSchema` / `AgentStepSpend` | schema / _type_ | canonical per-step spend fact delivered to `AgentRuntimeConfig.onStepSpend` (`conversationId`, `runId`, `step`, `attempt`, `phase`, `model?`, `provider?: { key, upstream? }`, `response?`, `usage`, `trace?`) |

### Durable capability layer

| Export | Kind | Summary |
|--------|------|---------|
| `AgentConversationArchiveSchema` / `AgentConversationArchive` / `encodeAgentConversationArchive` / `decodeAgentConversationArchive` / `canonicalAgentJson` | schema / _type_ / functions | canonical validated conversation archive (`canonicalAgentJson` is `canonicalJson` with the node and byte limits at their maximum, reading `-0` as `0` like `z.json()`) with exact ledger events, recovery projection and durable spill payloads |
| `AgentStoreEventEnvelopeSchema` / `AgentStoreEventEnvelope` / `AgentStoreEventKindSchema` / `AgentStoreEventKind` / `AgentStoreEventPageSchema` / `AgentStoreEventPage` | schema / _type_ | append-only event envelope, closed current vocabulary (including `provider/request` and `provider/response`) and bounded page |
| `AppendAgentStoreEventSchema` / `AppendAgentStoreEvent` / `ReadAgentStoreEventsSchema` / `ReadAgentStoreEvents` | schema / _type_ | required append and bounded-read store contracts |
| `AgentStoreTransitionSchema` / `AgentStoreTransition` / `AgentStoreEventDraft` / `AgentStoreEventDecodeAccepted` / `AgentStoreEventDecodeIgnored` / `AgentStoreEventDecodeResult` / `decodeAgentStoreEvent` | schema / _types_ / function | normalized runtime mutations, append drafts and strict current/ignorable future-event decoding outcomes |
| `AgentStoreTransitionRecordSchema` / `AgentStoreTransitionRecord` | schema / _type_ | persisted journal payloads: full runtime mutations or hash-only streaming checkpoint observations with numeric part/byte counts; inspection does not authorize replay |
| `defineAgentProjection` / `AgentProjectionDefinition` / `AgentProjectionValue` / `createAgentProjectionRegistry` / `createAgentProjectionStore` | functions / _type_ | deterministic folds with persisted version and honest `uptoSeq` checkpoints |
| `agentSummaryProjection` / `agentUsageProjection` / `agentOutlineProjection` | constants | built-in list summary, provenance-carrying usage and request outline projections |
| `agentConversationCardProjection` / `agentStateSlotsProjection` / `agentScheduleSummaryProjection` | constants | focused card, durable-state and schedule lifecycle projections |
| `defineStateSlot` / `AgentStateSlotDefinition` / `AgentStateSlotStore` / `AgentStateSlotValue` / `AnyAgentStateSlot` / `createAgentStateSlotStore` / `renderAgentStateSlots` | functions / _types_ | typed durable state written as ledger events and injected on every provider request |
| `agentGoalStateSlot` / `agentTodoStateSlot` / `createAgentStateTools` / `AgentStateToolsConfig` / `AGENT_STATE_TOOL_DESCRIPTORS` | constants / function / _type_ | built-in goal/todo state, `goal_*` / `todo_write` Agent tools bound to the conversation of the run context `tools()` receives, and their deeply frozen non-executable static catalog descriptors |
| `AgentProcessSandbox` | _type_ | host-provided process sandbox handle accepted by agent coding tools (probe helpers and grade/restriction schemas live in `stitchkit/agent-runtime/sandbox`) |
| `AgentSandboxProcess` / `AgentSandboxOutputStream` | _types_ | structural child/output interface for optional lifecycle-owned `AgentProcessSandbox.spawn`, without Node ambient type dependencies |
| `AgentEventSearchResultSchema` / `AgentEventSearchResult` / `createAgentEventSearch` / `createAgentEventSearchTools` / `AgentEventSearchToolsConfig` / `AGENT_EVENT_SEARCH_TOOL_DESCRIPTORS` | schema / _types_ / functions / constant | authorized event search (SQLite FTS5 or Postgres `tsvector`, ADR 0315) with exact event addresses, `session_*` tools for the conversation of the run context `tools()` receives, and their deeply frozen non-executable static catalog descriptors |
| `PostgresAgentEventSearchConfig` | _type_ | the Postgres index's options for `createAgentEventSearch({ postgres })` — `diacritics` (`preserve` / `unaccent`), `maxIndexedChars`, `maxSyncEvents` |
| `createAgentSpillStore` | function | durable content-address-checked artifact storage, bounded read/search, retention facts and archive participation |
| `AgentScheduleSchema` / `AgentSchedule` / `AgentScheduleService` / `AgentScheduleDeliveryOutcomeSchema` / `AgentScheduleDeliveryOutcome` / `createAgentScheduleService` / `AgentScheduleServiceConfig` / `createAgentScheduleTools` / `AgentScheduleToolsConfig` / `AGENT_SCHEDULE_TOOL_DESCRIPTORS` | schemas / _types_ / functions / constant | durable `at`/`after`/timezone-explicit `every` schedules over the store's `AgentCompanionHost`, required `maxActivePerConversation` and `minIntervalMs`, indexed retry eligibility, typed retry/terminal failure (any other returned value delivers), `maxAttempts` (default 1000) per occurrence — a one-off ends `failed`, a recurring schedule skips to its next slot — bounded dispatch and fenced stable occurrence identity (ADR 0202); the tools are bound to the conversation of the run context `tools()` receives, with deeply frozen non-executable static catalog descriptors |
| `AgentChildBudgetSchema` / `AgentChildBudget` / `AgentChildStateSchema` / `AgentChildState` / `AgentChildRecordSchema` / `AgentChildRecord` | schema / _type_ | durable child graph, bounded seed and measured budget state |
| `AgentChildBlockingKindSchema` / `AgentChildBlockingKind` / `AgentChildBlockingSourceSchema` / `AgentChildBlockingSource` / `AgentChildBlockingEventSchema` / `AgentChildBlockingEvent` / `AgentChildBlockingDecision` | schemas / _types_ | parent-owned request identities; responses discriminate approval decisions from JSON input values |
| `AgentChildHandle` / `AgentChildManager` / `AgentChildManagerConfig` / `AgentChildRemainingBudget` / `createAgentChildManager` / `createAgentChildTools` / `AgentChildToolsConfig` / `AGENT_CHILD_TOOL_DESCRIPTORS` / `agentChildBudgetStopPolicy` | _types_ / functions / constant | host execution port, child lifecycle with required `remainingBudget` and `maxActiveChildren`, optional `authorizeSpawn`, idempotent `requestKey`, restart reconciliation (`recoverChildren`), cascade (given to `createAgentRuntime` as `children`), messaging, Agent tools bound to the parent conversation (`subagent`, `subagent_fork`, `spawn_agent`, `wait_agents`, `list_agents`, `send_message`, `interrupt_agent`, with optional `validateSpawn`, `readResult`, and `describe`, plus their deeply frozen static catalog descriptors), and the child runtime's own budget stop policy — `recordStepUsage` at every step boundary, `policy_stop` as `child-budget` when spent |
| `AgentCompanionHost` / `AgentCompanionScope` / `AgentSqlSession` / `AgentSqlTables` / `AgentSqlValue` | _types_ | the store's companion host — one store transaction with the purge check and the event append (`transaction(conversationId, work)`), a read transaction (`read(work)`), the companion tables — given by the SQLite and Postgres stores and taken by every companion |
| `AgentToolDefinition` / `AgentToolDescriptor` | _types_ | peer-neutral executable shape returned by the bound agent-only tool factories and its non-executable static catalog descriptor shape (assignable to `SurfaceRuntimeToolDefinition` without an active run) |
| `AgentProviderStreamCutError` / `AgentProviderStreamCutErrorOptions` | class / _type_ | explicit retryable provider stream truncation evidence and constructor options |

### Native model port, driver composition and peer-free completions

`stitchkit/agent-runtime` executes models through `AgentModelDriver` — one provider call per step,
no SDK retries and no tool execution inside the driver. `completeText` and `completeObject` reuse
the same native step execution without requiring a store. → ADR 0336.

| Export | Kind | Summary |
|--------|------|---------|
| `AgentModelDriver` / `AgentModelDriverFactory` | _type_ | single-step model port (`stream(request, signal)`) and provider factory registered in `defineModelRegistry` |
| `AgentModelRequest` / `AgentModelStream` / `AgentModelStreamPart` | _type_ | normalized single-step request (`instructions`, `messages`, `tools`, `deferredTools`, `toolChoice`, `responseFormat`, `cacheControl`, `settings`, `providerOptions`, `headers`, `correlation`) and ordered stream event union (including keepalive `ping`, multi-block reasoning/text/tool events with unified `toolCallId`, `file` with optional `filename`, and terminal `finish`) |
| `AgentModelToolSpec` / `AgentModelFunctionToolSpec` / `AgentModelProviderToolSpec` / `AgentModelJsonValue` / `AgentModelToolChoice` / `AgentModelCallSettings` / `AgentModelCorrelation` | _type_ | union of client function tool specs (JSON Schema 2020-12) and provider-native tool specs (`type: 'provider'` with `AgentModelJsonValue` config), tool-choice directive, call sampling settings and non-secret request correlation (`conversationId`, `runId`, `invocationId`, `attemptId`, `step`) |
| `AgentModelFinishReason` / `AgentModelResponseMetadata` / `AgentModelCostDetails` / `AgentStepTimings` / `AgentStepChunkIntervals` | _type_ | normalized step finish reason, response metadata (including server `modelId` and `timestamp`), optional provider-reported cost/BYOK breakdown (`promptCostUsd`, `outputCostUsd`, `isByok`), and measured step/response/tool/TTFT timings with optional inter-chunk interval percentiles (`min`, `p10`, `median`, `avg`, `p90`, `max`) |
| `wrapModelDriver` / `composeModelDrivers` | function | wrap one `AgentModelDriver` with one or an ordered outer-to-inner list of lifecycle decorators whose `onClose` runs once on finish, error, early stream cancellation, or abort |
| `AgentModelDriverDecorator` / `AgentModelDriverStreamOutcome` | _type_ | generic per-stream interceptor (`beforeStream`, `transformRequest`, `transformSignal`, `onPart`, `onClose`) and terminal stream outcome (`finished`, `errored`, `cancelled`) |
| `completeText` / `streamComplete` / `CompleteTextInput` / `StreamCompleteInput` / `CompleteTextOptions` / `CompletePromptInput` / `CompleteTextResult` / `CompleteTextStream` / `CompleteStreamPart` / `CompletePrepareStep` / `AgentCompleteStopPolicy` / `AgentCompleteFallbackPolicy` | functions / _types_ | peer-free single- or multi-step completion and standalone async-iterable streaming over any `AgentModelDriver` (no store required), with compile-time XOR on `prompt` vs `messages`, `retry`, `fallback` (spare `drivers` until the result, or until the first part when somebody reads the parts, and `firstPartTimeoutMs`), `stopPolicies`, `idleTimeoutMs`, `onPart`, `headers`, tools, `prepareStep`, `repairToolCall`, timings and usage; `streamComplete` takes `parts: 'iterate'` (default, backpressured from the first part however late it is read) or `parts: 'ignore'` (result only, no buffer) |
| `fromAgentModelDriver` / `AgentModelDriverAiProviderOptions` | function / _types_ | bridges any `AgentModelDriver` or `AgentModelDriverFactory` (`openRouterProvider`, `openaiProvider`, `anthropicProvider`, `fromAiSdkModel`, `createScriptedModelDriver`) into an `AiProvider` (`text` capability over `completeText`) for `stitchkit/ai` with zero duplicate chat HTTP transports |
| `completeObject` / `CompleteObjectInput` / `CompleteObjectResult` | function / _types_ | peer-free structured-output completion emitting strict JSON Schema (`draft-2020-12` via `toJsonSchema(..., 'input')`), stripping strict-mode optional `null`s prior to Zod validation, and supporting multi-step tool loops |
| `AgentStructuredOutputError` / `AgentStructuredOutputErrorReason` / `AgentStructuredOutputErrorDetails` | class / _types_ | typed error thrown by `completeObject` with `reason` (`'truncated' \| 'tool-calls' \| 'content-filter' \| 'provider-error' \| 'interrupted' \| 'empty' \| 'invalid-json' \| 'schema-mismatch'`), `finishReason`, `rawText`, `steps`, and `usage` |
| `AgentRetryExhaustedError` / `AgentRetryExhaustedErrorDetails` / `AgentRetryAttemptRecord` | class / _types_ | typed error thrown when stateless completion retries exhaust `retry.maxAttempts` or `maxRetryDurationMs`, carrying every failed attempt, `lastError`, and accumulated billable `usage` |
| `AgentProviderError` / `AgentProviderErrorDetails` / `isAgentProviderError` | class / _type_ / function | canonical provider HTTP/envelope error carrying `provider`, `statusCode`, `code`, `errorType`, `requestId`, `retryAfterMs`, optional `retryable` (e.g. `false` when `x-should-retry: false`), `failureReason`, redacted safe message, and runtime type guard |
| `AgentUnknownToolError` / `AgentInvalidToolInputError` | class | PII-safe tool-dispatch errors for unknown/inactive tools and invalid JSON or Zod tool inputs |
| `AgentToolSwitchedOffError` / `AgentToolSwitchOffPolicy` / `AgentToolSwitchOffPart` | class / _types_ | per-tool consecutive identical failure switch-off policy (`afterFailures`, optional `failureOf(part)`) for `loop.switchOffTool` and `completeText` / `streamComplete` / `completeObject`, plus the typed refusal error carrying `toolName`, `reason`, and `failures` while keeping the tool declared to preserve prompt caching |
| `AgentQuietWindow` | _type_ | `{ quietMs, maxMs }` returned by `runs.quietWindow(input)` on `createAgentRuntime` to hold execution start (never durable admission) so burst human messages for the same conversation coalesce into one run |
| `AgentToolApprovalError` / `AgentToolApprovalErrorReason` / `AgentInvalidToolApprovalSignatureError` / `AgentToolCallNotFoundForApprovalError` | class / _type_ | typed failures and machine reason codes (`'invalid-signature' \| 'call-not-found' \| 'input-validation-failed' \| 'input-mutated' \| 'invalid-policy-decision' \| 'approval-unsupported'`) for invalid approval payloads, WebCrypto HMAC-SHA256 signature verification failure, unresolved approval call IDs, or standalone fail-closed `needsApproval` refusal |
| `AgentToolInputError` / `AgentToolInputErrorReason` | class / _type_ | typed failures and machine reason codes (`'invalid-signature' \| 'call-not-found' \| 'input-validation-failed' \| 'input-mutated' \| 'answer-validation-failed' \| 'input-unsupported'`) for invalid tool-input prompts/answers, WebCrypto HMAC-SHA256 signature verification failure, unresolved input call IDs, or standalone fail-closed `needsInput` refusal ([ADR 0351](../decisions/0351-headless-agent-harness-respond-input.md)) |
| `AgentToolInputRequestPartSchema` / `AgentToolInputResponsePartSchema` | schemas | durable assistant `tool-input-request` and tool-role `tool-input-response` message parts persisting structured `waiting-input` / `respond-input` exchanges in snapshots and archives |
| `AgentToolApprovalConfiguration` / `AgentToolApprovalDecision` / `AgentToolApprovalCallOptions` / `AgentToolApprovalToolRule` | _type_ | per-call or per-tool approval policy evaluated by the native step loop |
| `AgentStepToolCallBatchHook` / `AgentStepToolCallBatchInput` / `AgentStepToolCallBatchDecision` | _type_ | `loop.beforeStepToolCalls` whole-step batch policy invoked once all tool calls of a step are parsed and validated, able to refuse selected calls by `toolCallId` |
| `AgentToolCallRepairFunction` / `AgentToolCallRepairInput` | _type_ | first-class `repairToolCall` hook that rewrites an unknown, inactive, or invalid tool call before execution |
| `AgentPrepareStepInput` / `AgentPrepareStepResult` | _type_ | step-preparation input and per-step overrides (`driver`, `instructions`, `messages`, `activeTools`, `deferredTools`, `toolChoice`, `responseFormat`, `cacheControl`, sampling settings, `providerOptions`, `headers`) |
| `AgentStepResult` / `AgentStepContentPart` / `AgentStepToolCall` / `AgentStepToolResult` | _type_ | peer-free completed step record delivered to `prepareStep`, `stopPolicies`, and `onStepFinish` |
| `AgentModelMessageSchema` / `AgentModelMessage` / `AgentModelSystemMessageSchema` / `AgentModelSystemMessage` / `AgentModelUserMessageSchema` / `AgentModelUserMessage` / `AgentModelAssistantMessageSchema` / `AgentModelAssistantMessage` / `AgentModelToolMessageSchema` / `AgentModelToolMessage` / `AgentInstructions` | schemas / _types_ | canonical peer-free model-exchange message schemas and normalized instruction input |
| `AgentModelUserContentPartSchema` / `AgentModelUserContentPart` / `AgentModelAssistantContentPartSchema` / `AgentModelAssistantContentPart` / `AgentModelToolContentPartSchema` / `AgentModelToolContentPart` / `AgentToolModelContentPart` / `AgentToolModelOutputSchema` | schemas / _types_ | non-deprecated content part schemas (`text`, `reasoning`, `file`, `reasoning-file`, `tool-call`, `tool-result`, approvals, `custom`) and structured tool-output schema |
| `AgentModelFileDataSchema` / `AgentModelFileData` / `AgentGeneratedFile` / `AgentGeneratedFileData` | schema / _types_ | tagged file payload (`data`, `url`, `reference`, `text`) and generated model file (`mediaType`, `data`, optional `filename`, `url?`, lazy `base64`/`uint8Array`, `providerMetadata?`) handed to `persistGeneratedFile` |
| `AgentModelResponseFormatSchema` / `AgentModelResponseFormat` / `AgentCacheControlSchema` / `AgentCacheControl` / `AgentModelProviderOptionsSchema` / `AgentModelProviderOptions` / `AgentModelProviderOptionValue` | schemas / _types_ | portable structured-output format (`text`, `json-object`, `json-schema`), prompt-cache breakpoint directive (`ephemeral`, optional `'5m' \| '1h'` TTL), and namespaced provider options with recursive `AgentModelProviderOptionValue` supporting optional `undefined` keys under `exactOptionalPropertyTypes` |

### Complete runtime inventory

The entrypoint deliberately exports the schemas beside their inferred types so persistence and
transport adapters validate the same records. Runtime composition types are `AgentRuntime`,
`AgentRuntimeConfig`, `AgentRuntimeInput`, `AgentRuntimeProtocolInput`, `AgentRuntimeRunContext`,
`AgentRuntimeResult`, `AgentRuntimeInterruptInput`, `AgentRuntimeAbandonInput`, `AgentRuntimeRecoveryInput`,
`AgentRuntimeRecoveryDecision`, `AgentRuntimeRecoveryOutcome`, `AgentRuntimePublisher`,
`AgentInputPolicy`, `AgentStopReason`, `AgentCoordinatedRun`, `AgentRunTicket`,
`AgentSessionCoordinator`, `AgentCompactionContext`, `AgentCompactionResult`,
`AgentCompactionSummaryOutput`, `StructuredCompactionConfig`, `AgentCompactionMode`,
`AgentCompactionPolicyContext`, `AgentCompactionPolicyInput`, `AgentCompactionPolicyResult`,
`AgentCompactionPolicySummarizeContext`, `AgentCompactionPolicySummaryOutput`,
`AgentCompactionUsageEvent`, `BoundCompactionToolResultsOptions` and `CompactionPolicyConfig`.

A provider refusal is classified rather than phrased. `classifyProviderFailure` returns an
`AgentProviderFailure` — an `AgentProviderFailureReason` (`insufficient-credits`, `rate-limited`,
`overloaded`, `server-error`, `model-unavailable`, `context-overflow`, `timeout`, `cancelled`,
`stream-cut`, `unknown`), the provider's `status` when it supplied one, optional `retryAfterMs`,
whether the same request is `retryable` unchanged, and the `evidence` the answer rests on: `code`
is a machine error code from the provider, `status` is the provider stating its own HTTP answer,
`message` is us reading its prose, and `none` is an honest refusal to guess. The sentence a user reads stays with the application —
its tone and its decision about what to admit are not the core's to make. `isToolResultFailure`
recognises a failure carried inside a *successful* tool result, in both the bare and the
`{ value: … }` envelope. Both are plain functions and need no runtime. → ADR 0141

`normalizeOpenRouterUsage` (exported from `stitchkit/agent-runtime/openrouter`, alongside
`normalizeOpenAiUsage` on `/openai` and `normalizeAnthropicUsage` on `/anthropic`) is the same
provenance-aware normalisation `openRouterProvider` applies. Missing fields remain `unavailable`,
explicit zero remains `provider-reported`, and cost is never estimated from token prices.

`AgentContextUsage` reaches every step through `AgentRuntimeRunContext.contextUsage`: how full the
model's context is, as `usedTokens` (an `AgentUsageValue`, so it carries the provenance that says
where the number came from) beside the model's declared `contextWindow`. It is the **last completed
step's prompt size**, not the run's cumulative input tokens — cumulative counts every step's prompt
again and is a multiple of the real fill. Before the first step lands there is no provider-reported
number and the provenance is `unavailable`, which is a different fact from zero. No fraction is
exposed: dividing is one line where it is rendered, and the output reserve belongs to the
consumer's prompt budget rather than to this layer.

Canonical protocol exports are `AgentProtocol`, `AgentProtocolConfig`, `AgentTerminalAcceptance`,
`AgentTerminalAcceptanceInput`, `hasAgentTerminalOutput`, `AgentRecordIdSchema`, `AgentRecordVersionSchema`,
`AgentTimestampSchema`, `AgentJsonObjectSchema`, `AgentProviderEnvelopeSchema`,
`AgentProviderEnvelope`, `AgentMessagePartSchema`, `AgentMessagePart`, `AgentTextPartSchema`,
`AgentReasoningPartSchema`, `AgentFilePartSchema`, `AgentSourcePartSchema`, `AgentSourcePart`,
`AgentToolCallPartSchema`, `AgentToolResultPartSchema`, `AgentOpaquePartSchema`,
`AgentControlPartSchema`, `AgentMessageRoleSchema`, `AgentMessageStatusSchema`, `AgentMessage`,
`AgentAssistantPlaceholderSchema`, `AgentAssistantPlaceholder`, `AgentRunStateSchema`,
`AgentTerminalReasonSchema`, `AgentTerminalReason`, `AgentRunQueuePrioritySchema`,
`AgentRunQueuePriority`, `AgentRun`, `AgentSnapshot`,
`AgentUsageValueSchema`, `AgentCostValueSchema`, `AgentUsageSchema`, `AgentUsage` and
`AgentRunMetrics`.

`AgentProvenanceSchema` / `AgentProvenance` is the entrypoint's single vocabulary for **how a
number came to be known**: `provider-reported` (the provider stated it about a request it served),
`measured` (this process counted it exactly, before any request was made), `computed` (arithmetic
over other values — a sum of exact numbers is still `computed`), `estimated` (a heuristic) and
`unavailable` (not known, so `value` is absent, which is a different fact from a reported zero).
Each surface declares the subset it can produce: `AgentUsageValueSchema` and `AgentCostValueSchema`
describe a request that has already happened and never say `measured`; `AgentTokenCountSchema`
describes a prompt being composed and never says `provider-reported`. Every token count is an
integer — `AgentUsageValueSchema` and `AgentTokenCountSchema` refuse a fractional `value`, and a
provider figure that is not a whole number is normalised to `unavailable` rather than thrown.
`AgentCostValueSchema.value` stays fractional, because money is.

`runs.inputPolicy` takes `queue` (default), `inject`, `interrupt`, `interrupt-next` or `supersede`, or a function of
the raw input returning one. `inject` lets a run in flight take a newly arrived input into its prompt
at a step boundary and answer it too; the absorption is committed in the **same transaction** as that
run's terminal record, via `CommitRunTerminal.absorb`, so a run that ends any other way leaves an
ordinary queued successor. The absorbed run ends with `terminalReason: 'absorbed'`, run state
`'superseded'`, `absorbedIntoRunId` naming the run that answered it, and **no assistant message of
its own**; a submission on its idempotency key resolves through that pointer to the answer
(→ ADR 0113).

`interrupt-next` interrupts the active run, waits for its real settlement and then executes the new
input before ordinary pending work. Ordinary work is not dropped or re-admitted, and urgent work is
FIFO within its own class. `AgentRun.queuePriority` persists the pending class;
`AgentRun.executionSequence` persists the actual first-acquisition order, so recovery and canonical
history preserve the same `A → C → B` order across equal timestamps and scan pages (→ ADR 0127).

With `queue`, a durable successor admission is not prompt eligibility: the current executor sees
only records through its own run boundary. Snapshot history is normalized to causal turn order
(assigned input(s), assistant, then successor input(s)) even when the storage codec physically
appended the successor before the predecessor checkpoint.

`AgentRuntimeStore` has two **bounded** reads beside `loadSnapshot`:
`loadRun({ conversationId, runId })` returns an `AgentRunView` — the run, the conversation version it
was read at, and the retained answer once the run is terminal — or `undefined`; `listActiveRuns(conversationId)`
returns the runs that have not ended in durable execution/priority order. Neither reads history, so
neither grows with the length of the conversation, and neither needs anything new from
`AgentRuntimeStoreDriver`. `loadSnapshot` and every mutation result still carry the whole
conversation — that is what the store's reducer validates against, and what the runtime builds a
prompt from (→ ADR 0112).

`AgentRuntimeStore.purgeConversation` is optional; `purgeAgentConversation(store, input)` explicitly
handles unsupported stores. Official memory and initialized SQLite stores refuse active runs,
remove every owned payload and reserve the conversation ID permanently. Empty snapshots are not
deletion receipts. Consumer metadata, files, event logs and UI cache invalidation remain outside
the transaction. See [purging a conversation](../guide/agent-runtime.md#purging-a-conversation).

Store command/result exports are `AcceptInputAndAssignRun`, `AcceptInputAndAssignRunSchema`,
`AcquireAgentRun`, `AcquireAgentRunSchema`, `CheckpointRunAssistant`,
`CheckpointRunAssistantSchema`, `CommitRunTerminal`, `CommitRunTerminalSchema`,
`RequestRunInterrupt`, `RequestRunInterruptSchema`, `AgentRunView`, `AgentRunViewSchema`,
`runStateForTerminalReason`,
`ACTIVE_AGENT_RUN_STATES`, `RecoverAgentRun`, `ReplaceCompactedRange`,
`ReplaceCompactedRangeSchema`, `AgentStoreMutationResult`, `AgentStoreMutationResultSchema`,
`AgentStoreAppliedSchema`, `AgentStoreConflictSchema`, `AgentStoreDuplicateSchema`,
`AgentStoreNotFoundSchema`, `AgentAdmissionReceipt`, `AgentAdmissionReceiptSchema`,
`AgentRuntimeHead`, `AgentStoredRun`, `AgentStoreCompareAndSwapResult`, `AgentHistoryMutation`,
`AgentRecoverableDescriptor`, `AgentRecoverableDescriptorSchema`, `AgentRecoverablePage` and
`AgentRecoverablePageSchema`.

History and context-budget exports are `projectAgentHistoryDetailed`,
`AgentHistoryProjectionDecision`, `AgentHistoryProjectionResult`, `selectAgentHistory`,
`SelectAgentHistoryOptions`, `AgentHistoryBudgetDecision`, `AgentHistoryBudgetResult`,
`AgentPromptBudget`, `AgentPromptSection`, `AgentPromptSectionContext`, `AgentTokenCount`,
`AgentTokenCountSchema`, `ComposeAgentPromptOptions` and `ComposedAgentPrompt`. Whole-turn history
selection never splits a tool chronology and reports why every canonical record was retained or
removed. `AgentHistoryEvidencePolicy` is the shared opt-in for marked failed-assistant evidence in
projection, budgeting and structured compaction; `isAssistantHistoryEvidence` applies it. The
compatibility default omits it. Approval message schemas are
`AgentToolApprovalRequestPartSchema` and `AgentToolApprovalResponsePartSchema`.

With `failedAssistant: 'assistant-marked'`, `selectCompactableHistory` and
`structuredCompaction` admit a failed prefix only when the entire turn's tool chronology
is complete. `eligibleMessages` stays raw: the summarizer must use the same policy in
`projectAgentHistoryDetailed` and preserve non-success/uncertain outcomes in its summary.
Even an empty opted-in failed assistant carries a non-success marker in that projection.
Use `incompleteToolTurn: 'error'` to refuse a range the projector cannot represent.
Compaction never deletes canonical effect events or the retained terminal receipt;
chronological completeness does not settle an external effect. See the
[failed-prefix recovery contract](../guide/agent-runtime.md#recovering-a-prefix-after-a-failed-turn).

Model exports are `AgentModelDriverFactory`, `AgentModelCapability`,
`AgentModelCapabilitySchema`, `AgentModelDescriptor`,
`AgentModelDescriptorSchema`, `AgentModelRegistry`, `AgentModelRegistryConfig`,
`AgentModelRegistrySnapshot`, `AgentModelRegistrySnapshotSchema`, `AgentModelSnapshotPolicy`,
`AgentResolvedModel` and `validateAgentModelSnapshot`. Registry `preflight` validates availability,
provider and required capabilities without constructing the model; runtime `models.preflight`
runs before durable admission.

Delivery exports are `AgentAdmissionEventSchema`, `AgentAttemptResetEventSchema`, `AgentCheckpointEventSchema`,
`AgentRunStateEventSchema`, `AgentRunOperationEventSchema`, `AgentTerminalEventSchema`,
`AgentTransientDeltaEventSchema`,
`AgentReasoningStartEventSchema`, `AgentReasoningDeltaEventSchema`,
`AgentReasoningEndEventSchema`, `AgentToolStatusEventSchema`, `AgentToolProgressEventSchema` (what a
running tool reported through `ctx.reportProgress`, transient and never part of the model's input),
`AgentRuntimeEvent`,
`AgentRuntimeEventCursor`, `AgentRuntimeEventCursorSchema`, `AgentRuntimeCursorAdvance`,
`advanceAgentRuntimeEventCursor`, `agentDurableEventId`, `AgentRuntimeEventSink`,
`AgentRuntimeEventSinkConfig` and `createAgentRuntimeEventSink`. Cursor gaps require a canonical
snapshot reload; the bounded sink isolates transport failure and supports a typed projection step.

Managed effects and operator telemetry additionally export `AgentToolFenceConfig`,
`AgentToolFenceContext`, `AgentObservability`, `AgentRunEvent`, `AgentRunEventSchema`,
`AgentRunStartedEvent`, `AgentRunStartedEventSchema`, `AgentStepFinishedEvent`,
`AgentStepFinishedEventSchema`, `AgentRunTerminalEvent`, `AgentRunTerminalEventSchema`,
`AgentRunSinkConfig`, `AgentRunSinkDrop` and `AgentRunSinkError`. A monotonic run `fencingToken`
may accompany checkpoint/terminal writes and tool context; internal causes are redacted unless an
operator-only observability sink explicitly opts in.

### Completion and agent invocation receipts

`createModelInvocationLedger` constructs a `ModelInvocationLedger` from
`ModelInvocationConfig`: the existing store and model registry, a 32-byte payload
key, required host authorization, optional bounded payload size and `onAttempt`.
`complete(input, context, signal?)` executes only the supplied prompt, with no tools
or framework instructions; repeated keys return the existing invocation ID. It
resolves `{ invocationId, outcome, text?, receiptError? }`: `receiptError` says a
receipt could not be written and never changes `outcome` or drops `text`.
`read(input, context)` returns a bounded event page shared by agent and completion;
`readPayload(input, context)` requires a separate authorization action and returns a
discriminated `ModelInvocationPayloadRead` (`available` with decrypted payload or `expired`
with `expiredAt` once redacted); `purgePayloads(input, context)` redacts expired ciphertext
in-place across the store and search indexes while retaining receipt metadata and digests.
When a request or response payload exceeds `maxPayloadBytes`, the provider call still succeeds
while recording `payloadOmitted: 'max-payload-bytes'` (with `artifactId` omitted and `payloadSha256`
preserved) and reporting `InvocationPayloadTooLargeError` through `complete().receiptError`. See the
[guide and migration example](../guide/agent-runtime.md#plain-completions-and-shared-invocation-receipts).

| Export | Kind | Purpose |
| --- | --- | --- |
| `CompletionInvocationInputSchema` / `CompletionInvocationInput` | schema/type | strict prompt, model-attempt list, deadline, idempotency key and trace input |
| `ModelInvocationTraceSchema` / `ModelInvocationTrace` | schema/type | operation, purpose, project, parent trace and optional experiment/case/profile |
| `ModelInvocationRecordSchema` / `ModelInvocationRecord` | schema/type | discriminated invocation start/finish and per-attempt requested/sent/effective evidence (with optional `artifactId` and `payloadOmitted` when oversized, keeping `payloadSha256`) |
| `InvocationPayloadTooLargeError` | class | `RangeError` carrying `{ bytes, maxBytes, sha256 }` when a recorded invocation payload exceeds `maxPayloadBytes` without aborting the provider call |
| `InvocationPayloadOmissionReasonSchema` / `InvocationPayloadOmissionReason` | schema/type | reason a payload body was not stored (`'max-payload-bytes'`) |
| `ModelInvocationPayloadReadSchema` / `ModelInvocationPayloadRead` | schema/type | discriminated result of `readPayload`: `{ status: 'available', payload, ... }` or `{ status: 'expired', expiredAt, ... }` |
| `PurgeInvocationPayloadsInputSchema` / `PurgeInvocationPayloadsInput` | schema/type | input for `purgePayloads` / `store.purgeExpiredPayloads`: `before`, optional `conversationId` and `limit` |
| `PurgeInvocationPayloadsResultSchema` / `PurgeInvocationPayloadsResult` | schema/type | result of `purgePayloads`: `purged`, `freedBytes`, and `hasMore` |
| `ModelInvocationAuthorizationInput` | type | discriminated authorization payload passed to `ModelInvocationConfig.authorize` (`'complete'`, `'agent'`, `'read'`, `'read-payload'`, or `'purge-payloads'`) |
| `ModelInvocationAttemptContext` | type | conversation, operation, invocation, attempt, step and optional agent run identity |
| `currentModelInvocationAttempt` | function | returns causal IDs inside the provider transport; undefined outside an invocation |
| `modelInvocationSpendAttribution` | function | the current attempt as `stitchkit/spend` attribution fields (conversation, run, invocation, attempt, step) — a spend gateway's `context` |
| `AgentStepBarriers` / `AgentToolCallDependencies` | _type_ | `loop.stepBarriers`, guards on each model step, checked by `createAgentRuntime`: `maxToolCallsPerStep` (a call past it is refused to the model as a `STEP_TOOL_CALL_LIMIT` tool error, without asking for its approval), `toolDependencies` (in the order the model made the calls, a read of an entity waits for the step's earlier writes of it and a write for its earlier reads and writes), `onPredecessorFailure` (`'run'` default, or `'refuse'` to fail-cascade dependent calls on the same entity with `STEP_PREDECESSOR_FAILED`), `maxReasoningCharsPerStep` (past it the run stops as `policy_stop`), `stepText: 'after-tools'` (a step's text is held to its end and shown only if none of its tool calls failed; held text of an interrupted step is not shown) |
| `AgentStepBarrierError` | class | the run stopped at a step bound: `bound` is `reasoning` |
| `createToolDependencyResolver` | function | `toolDependencies` from operation effects — the `effect` of each endpoint of `contracts`, under its mounted tool name, and `effects` (by tool name) for tools of no contract — and the application's `entityOf(toolName, input)`: a `write` tool writes its entity, a `read` tool reads it |

The runtime `invocations` option takes this ledger and a trace callback; it requires
the same store and preserves the existing tool loop. `AgentRuntimeStore.appendEventOnce`
is an optional atomic capability required by receipt admission, and
`AgentRuntimeStore.findEventOnce` reads the event it wrote by kind and key. Built-in
stores supply both; custom adapters must honor the once-only transaction contract.
A driver's optional `events.find(transaction, { conversationId, eventId })` makes
both one lookup instead of a scan of the conversation log.

## `stitchkit/agent-runtime/testing`

Peer-free, credential-free model drivers, provider fault servers, and concurrency fixtures for Bun and Node tests.

| Export | Kind | Summary |
|--------|------|---------|
| `createScriptedModelDriver` | function | deterministic peer-free `AgentModelDriver` for tests: replays scripted stream parts, records every `AgentModelRequest`, and supports per-step throws or async stream factories |
| `ScriptedModelDriver` / `ScriptedModelDriverOptions` / `ScriptedModelStep` | _types_ | scripted driver handle (exposing `requests`), driver options (`provider`, `modelId`, `steps`, `onRequest`), and one scripted turn (`AgentModelStreamPart[]`, `{ throw }`, or stream function) |
| `createFaultProviderServer` | function | start an OpenAI-compatible local SSE endpoint with deterministic pass, connection-refused, timeout, stream-cut, HTTP, malformed JSON, slow-stream and missing-usage steps; its `url` is the API root (`…/v1`) a provider `baseUrl` takes |
| `AgentFaultStepSchema` / `AgentFaultStep` | schema / _type_ | strict fault-plan step vocabulary |
| `defineAgentFaultPlan` | function | validate a non-empty deterministic fault sequence |
| `createReplayAgentProvider` | function | serve a declared sequence of credential-free `AgentModelDriver` fixtures per model ID |
| `createAgentRaceBarrier` / `AgentRaceBarrier` | function / _type_ | named bounded deterministic concurrency barrier |
| `createAgentRaceTrace` / `AgentRaceTrace` / `AgentRaceTraceEntry` | function / _type_ | record and assert exact event order without wall-clock guesses |
| `createAgentRaceDriver` / `AgentRaceDriver` | function / _type_ | collect named barriers and release their teardown together |
| `runAgentStoreConformance` | function | reusable black-box duplicate/coalescing/stale/recovery contract for durable agent-store adapters |
| `AgentStoreConformanceConfig` | _type_ | `{ createStore(context), capabilities, commitConflict, cleanup?(context) }` — the factory the contract runs against, its declared optional members, how a commit conflict is armed, and a teardown that runs once whether the scenario passed or failed |
| `AgentStoreConformanceCapabilities` | _type_ | `{ branch, planBranch, archive, historyRestore }`: `branch`/`planBranch` are checked against the store's methods, `archive`/`historyRestore` against `store.capabilities`, and each is proven by behaviour — an archive's spill and companion projection round trip, a compacted baseline is restored inactive and a fresh seed key does not revive it, and a store without the member refuses with `AgentStoreUnsupportedCapabilityError` and stays empty |
| `AgentStoreConformanceContext` | _type_ | `{ conversationIds }` — every conversation the scenario will mutate, handed over **before** the first mutation so an adapter can provision application-owned parent rows; a zero-argument factory stays valid |

`inspectAgentRun` takes `(snapshot, runId)` and returns `completed()`, `calledTool(name)`,
`notCalledTool(name)` and `toolSucceeded(name)` assertions over durable evidence for
that exact run. Completion requires terminal reason `success`, not `policy_stop` or
`provider_stop`, and no pending approval. Successful tools require matching call/result IDs.

## `stitchkit/agent-runtime/harness`

Server-only, peer-free evolving facade over the canonical Agent runtime. It introduces no store,
queue or model-provider implementation of its own.

| Export | Kind | Summary |
|--------|------|---------|
| `createHeadlessAgentHarness` | function | compose one `createAgentRuntime` with caller-supplied model resolution, per-run instructions and skills, durable compaction restoration, tools and prompt policy; adds canonical `snapshot` |
| `HeadlessAgentHarness` / `HeadlessAgentHarnessConfig` | _type_ | runtime facade and injected ownership boundary |
| `HeadlessAgentInstructionsConfig` / `HeadlessAgentToolContext` | _type_ | per-run instruction loader/framing hooks and tool mount context carrying `instructions` |
| `HeadlessAgentModelResolver` | _type_ | per-run preflight/resolve port returning the actual `AgentResolvedModel` |
| `loadAgentInstructions` | function | load rule files and skill directories fresh per run with revision digests, `read_skill` receipts, history restoration, and two-block cached `systemMessages` |
| `AgentInstructionsConfig` / `AgentInstructionSnapshot` | _type_ | loader input and immutable per-run rules/catalog snapshot with `opened()`, `readSkill()`, `restore()`, `systemMessages()`, and `runtimeTools` |
| `AgentInstructionSourceSchema` / `AgentInstructionSource` | schema / _type_ | absolute rule file or skills directory with optional absence flag |
| `AgentInstructionLimitsSchema` / `AgentInstructionLimits` | schema / _type_ | per-file, total byte, skill count, skill file count, and traversal depth ceilings |
| `AgentInstructionFileSchema` / `AgentInstructionFile` | schema / _type_ | non-content rule metadata (`path`, `sha256`, `bytes`) |
| `AgentSkillCatalogEntrySchema` / `AgentSkillCatalogEntry` | schema / _type_ | catalog summary (`name`, `description`, `path`, `sha256`, `bytes`) without skill body |
| `AgentOpenedSkillFileSchema` / `AgentOpenedSkillFile` | schema / _type_ | metadata for one skill file opened during the run, without body text |
| `AgentReadSkillReceiptSchema` / `AgentReadSkillReceipt` | schema / _type_ | receipt returned by `read_skill` (`skill`, `file`, `path`, `sha256`, `bytes`, `revision`, `files`) |
| `AgentInstructionMissingSkillSchema` / `AgentInstructionMissingSkill` | schema / _type_ | skill file reference reported when a previously opened skill disappeared on disk |
| `AgentInstructionRestoreResult` / `AgentInstructionSystemMessagesOptions` | _type_ | return shape of `restore()` and framing/cache options of `systemMessages()` |
| `AgentInstructionError` / `AgentInstructionErrorCodeSchema` / `AgentInstructionErrorCode` | class / schema / _type_ | typed refusal naming the failing path, code, and reason |
| `AgentHarnessAppliedInstructionsSchema` / `AgentHarnessAppliedInstructions` | schema / _type_ | audit-safe instruction evidence (`revision`, `rules`, `catalog`, `skipped`, `opened`, `missing`) without body text |
| `AgentHarnessProfileEventSchema` / `AgentHarnessProfileEvent` | schema / _type_ | actual model descriptor, non-content instruction evidence, and sorted direct tool identities applied to one run |
| `createAgentHarnessControlServer` | function | transport-neutral correlated requests, observer attachments and concurrent authorized controller attachments |
| `AgentHarnessControlServer` / `AgentHarnessControlConnection` | _type_ | host server and detachable connection lifecycle. Pending `deliver` calls can overlap. The required out-of-band `onOverflow` closes a slow transport before reconnect |
| `AgentHarnessControlServerConfig` | _type_ | explicit per-connection pending-event and server-wide concurrent attachment-snapshot bounds for failure-isolated control delivery |
| `AgentHarnessPendingApproval` / `AgentHarnessApprovalDecision` | _type_ | exact durable pending request and allow/deny successor input |
| `AgentHarnessApprovalRequest` | _type_ | the pending request as a response-time policy sees it: approval id, call id, tool name and input |
| `AgentHarnessApprovalAuthorization` / `AgentHarnessApprovalAuthorizationResult` | _type_ | response-time policy input (responder, conversation, request, proposed decision) and its `allowed` / `rejected` result |
| `AgentHarnessApprovalRejectedError` | class | thrown when the response policy refuses a responder; the pending request is left answerable |
| `AgentHarnessPendingInput` / `AgentHarnessInputDecision` | _type_ | exact durable pending user-input request (with resolved `callId`, `toolName`, `input`, `prompt`, optional `questions`, `requestedAt`, optional HMAC `signature`) and successor answer input for `respondToInput` |
| `AgentHarnessInputRequest` | _type_ | pending user-input request descriptor handed to `authorizeInputResponse` (`inputId`, `callId`, `toolName`, `input`, `prompt`, optional `questions`) |
| `AgentHarnessInputAuthorization` / `AgentHarnessInputAuthorizationResult` | _type_ | response-time policy input (responder, conversation, input request, parsed answer) and its `allowed` / `rejected` result; runs before prompt-question validation (I12) |
| `AgentHarnessInputRejectedError` | class | thrown when `authorizeInputResponse` refuses a responder; records an `input/response-rejected` audit event and leaves the pending input request answerable ([ADR 0351](../decisions/0351-headless-agent-harness-respond-input.md)) |

Resources default to at most 64 entries, 1 MiB of total UTF-8 text and 128 diagnostics. Duplicate
names and exceeded bounds fail before the provider step. Recovery remains the underlying runtime's
explicit policy; use the Bun or Node SQLite leaf for durable reopen.

## `stitchkit/agent-runtime/coding-tools`

Server-only evolving, peer-free direct runtime tools. `createAgentCodingTools(config)` returns
`read_file`, `write_file`, `edit_file`, `list_directory`, `glob`, `search_files`, optional
`run_command` and, when an
artifact store is supplied, `read_output`.

| Export | Kind | Summary |
|--------|------|---------|
| `createAgentCodingTools` | function | construct direct host-authorized bounded file, listing, glob, search, exact-snippet edit, shell and artifact runtime-tool definitions; `edit_file` inserts `newText` literally in both single and `replaceAll` modes; every ordinary refusal is a typed code with an instructive `hint`, and filesystem operations use Linux `/proc/self/fd` or the packaged macOS Node-API backend and otherwise fail closed |
| `AgentCodingToolDefinition` | _type_ | peer-free structural direct-tool shape accepted by the canonical runtime-tool surface |
| `AgentCodingToolConfig` | _type_ | absolute root, required operation authorization, optional async/sync `authorizePath({ path })` shared by direct file effects and discovery, finite executable alias map, exact child environment and optional limits |
| `AgentCodingToolAuthorizationSchema` / `AgentCodingToolAuthorization` | schema / _type_ | discriminated read/write/search/patch/shell/artifact decision presented to host policy before effect |
| `AgentCodingToolPathAuthorizationSchema` / `AgentCodingToolPathAuthorization` | schema / _type_ | strict workspace-relative path presented to the shared path policy before disclosure, opening or mutation |
| `AgentCodingToolLimitsSchema` / `AgentCodingToolLimits` | schema / _type_ | explicit path/read/write/argument-count/argument-byte/output/artifact/timeout/termination-grace ceilings; shared discovery directory/entry/serialized-output/deadline ceilings, aggregate search-read ceiling and measured coverage |
| `AgentCodingArtifactStore` | _type_ | host-owned opaque artifact write and bounded read boundary |
| `AgentCodingWriteContext` / `AgentCodingWriteFeedback` / `AgentCodingWriteHooks` | _type_ | pre-write (`beforeWrite`) and post-write (`afterWrite`, optional `diagnostics`) hooks executed under the per-path write lock of `write_file` and `edit_file` |
| `createAgentFileCheckpoints` / `AgentFileCheckpoints` / `AgentFileCheckpointsConfig` / `AgentFileCheckpointWriter` | function / _type_ | durable pre-write/post-write file checkpointing, previewing, and crash-safe idempotent revert for `write_file`/`edit_file` edits and recorded file deletions |
| `AgentFileCheckpointStore` / `createMemoryFileCheckpointStore` | _type_ / function | application-owned durable store boundary for checkpoint writes and revert journals, plus an in-memory reference store |
| `AGENT_FILE_CHECKPOINT_COVERAGE` / `AGENT_FILE_CHECKPOINT_COVERAGE_NOTICE` | const | coverage label (`'write_file/edit_file'`) and explicit notice disclosing that shell-command edits are not tracked or reverted |
| `AgentFileCheckpointIdentitySchema` / `AgentFileCheckpointIdentity` / `AgentFileCheckpointImageSchema` / `AgentFileCheckpointImage` / `AgentFileCheckpointWriteSchema` / `AgentFileCheckpointWrite` | schema / _type_ | Zod schemas and inferred types for checkpoint run identity, captured file bytes + permission mode, and write records |
| `AgentFileCheckpointConflictCodeSchema` / `AgentFileCheckpointConflictCode` / `AgentFileCheckpointConflictSchema` / `AgentFileCheckpointConflict` / `AgentFileCheckpointFilePreviewSchema` / `AgentFileCheckpointFilePreview` / `AgentFileCheckpointPreviewSchema` / `AgentFileCheckpointPreview` | schema / _type_ | typed preview results with per-file conflict codes (`modified_after_agent`, `staged`, `preexisting_untracked`, `discontinuity`), revision digest, and coverage notice |
| `AgentFileCheckpointRevertSchema` / `AgentFileCheckpointRevert` / `AgentFileCheckpointReceiptSchema` / `AgentFileCheckpointReceipt` / `AgentFileCheckpointRevertJournalSchema` / `AgentFileCheckpointRevertJournal` | schema / _type_ | idempotent revert request, crash-recovery journal, and completed receipt naming restored files and recovery directory |
| `AgentFileCheckpointLimitsSchema` / `AgentFileCheckpointLimits` / `AgentFileCheckpointPhase` / `AgentFileCheckpointError` / `AgentFileCheckpointErrorCode` | schema / class / _type_ | explicit per-run/per-file checkpoint bounds, revert observation phases, and typed error carrying conflicting file paths |
| `createTypeScriptDiagnosticsHook` / `AgentTypeScriptDiagnosticsConfig` | function / _type_ | post-write hook returning plain-text TypeScript compiler diagnostics for edited `.ts`/`.tsx` files via the project's TypeScript compiler or `tsc` binary, with an explicit unavailable notice when unverified |

File/search operations select a root descriptor before both policy callback kinds and pin directory descriptors across authorization and the actual effect;
resource discovery uses the same ancestor-safe traversal. This closes parent rename/symlink races
without claiming an executable sandbox. The ordinary command launcher passes a pinned cwd to its
isolated guard (inherited fd 4); a custom sandbox launcher owns atomic capture of its pathname cwd. List/glob/search report coverage; canonical spelling work consumes the same budget. List raw entries
are capped by maxListEntries and maxSearchEntries, and glob patterns by 4,096 UTF-16 units.
The default ceilings are 4,096 path bytes, 256 KiB read/write/output, 128 shell arguments, 64 KiB
of aggregate argument text, 4 MiB per artifact and 30 seconds. The root is a path-resolution
boundary, not an OS sandbox; executable behavior, process
isolation, credentials and external-effect idempotency remain host responsibilities.

When `authorizePath` denies a path, direct read/write/edit returns `FORBIDDEN`, while
`list_directory`, `glob` and `search_files` omit it. Denial is recursive: direct access and
discovery base paths check every named ancestor, outermost first and segment-wise; `.` is
checked only when the requested base itself is `.`, so subtree allowlists remain usable. Thus
denying `credentials` denies `credentials/token.txt` but not `credentials-backup`. Directory
admission happens before descent and file admission before opening; `search_files.include` is also
applied before content is read. Requested paths must use `/` — a backslash is refused, because the
containment walk reads it as a separator while a callback would read it as one name.
Absolute paths remain refused; an absolute path inside the canonical root carries an exact
workspace-relative `recoveryPath`, while one outside the root carries no replacement. The
`search_files.include` schema states that its pattern is anchored to the whole workspace-relative
path, `*` does not cross `/`, and `**/` is required for nested matches. `scannedFiles` is the
post-include/post-authorization comparison count. A `hint` is added only when the filter itself
produced the zero — it rejected every file the scan reached — never when there was nothing to
reject or the host refused it.
`run_command` is intentionally outside this guarantee because an executable needs process isolation,
not path filtering, to constrain its filesystem access. → ADR 0172.

## `stitchkit/agent-runtime/browser`

Browser-safe canonical agent data. It re-exports the run, message, part (including `AgentSourcePart`), usage,
terminal and provider-envelope schemas/types listed under
`stitchkit/agent-runtime`, together with all runtime delivery event schemas (durable and transient,
including `AgentAttemptResetEventSchema` for `attempt-reset`),
`AgentRuntimeEventCursorSchema`, `advanceAgentRuntimeEventCursor`,
`AgentControlRequestSchema` / `AgentControlRequest`, `AgentControlResponseSchema` /
`AgentControlResponse`, `AgentControlDeliverySchema` / `AgentControlDelivery`,
`AgentControlErrorCodeSchema` / `AgentControlErrorCode` (the one vocabulary of every control
error code: `FORBIDDEN`, `CONNECTION_CLOSED`, `REQUEST_CAPACITY`, `ATTACHMENT_CAPACITY`,
`LEASE_REQUIRED`, `EVENT_OVERFLOW` and the rest), `AgentMultiSessionCursorSchema` /
`AgentMultiSessionCursor`, `AgentConversationView`, `AgentControlView`, `AgentRunTransient` (a
run's streamed text, reasoning and running tool calls before its next checkpoint),
`AgentToolActivity` (one running call with its last reported progress),
`AGENT_TOOL_PROGRESS_MESSAGE_MAX` (the longest progress message a run publishes),
`advanceAgentMultiSessionCursor`, `createAgentControlView`, `reduceAgentControlSnapshot`,
`reduceAgentControlEvent`, `reduceAgentControlDelivery`, `deriveAgentPendingInputs`, `deriveAgentConversationActivity`,
`deriveAgentConversationState` and
`agentDurableEventId`. For interactive and remote-host runtimes, it also exports strict Zod schemas
and types for pending approvals (`AgentPendingApprovalSchema` / `AgentPendingApproval`),
durable tool-input message parts (`AgentToolInputRequestPartSchema`, `AgentToolInputResponsePartSchema`),
structured input prompts (`AgentPendingInputSchema` / `AgentPendingInput`,
`AgentInputQuestionSchema` / `AgentInputQuestion`, `AgentInputOptionSchema` / `AgentInputOption`,
`AgentInputAnswerSchema` / `AgentInputAnswer`), permission modes (`AgentPermissionModeSchema` /
`AgentPermissionMode`), host reachability (`AgentHostStatusSchema` / `AgentHostStatus`,
`AgentHostAvailabilitySchema` / `AgentHostAvailability`), write delivery reconciliation
(`AgentWriteOperationSchema` / `AgentWriteOperation`, `AgentControlDeliveryOutcomeSchema` /
`AgentControlDeliveryOutcome`, `AgentPendingDeliverySchema` / `AgentPendingDelivery`), and derived
conversation phases (`AgentConversationActivitySchema` / `AgentConversationActivity`,
`AgentConversationStateSchema` / `AgentConversationState`). It imports no model provider, executor,
store, event sink or Node context module.

Use this entrypoint from client components and shared DTO packages. The full
`stitchkit/agent-runtime` entrypoint remains server-only.

---

### Browser control composition

`AgentBrowserRequestSchema` / `AgentBrowserRequest` derive from the trusted control
protocol but exclude runtime `context`. Submit permits only strict text/file parts;
file ownership and metadata policy are checked by server authorization. The shared
`agentControlRealtimeContract` owns `agent:control` acknowledgements and `agent:delivery`.

`createAgentController` / `AgentControllerConfig` take an existing StitchKit
realtime `transport`, `conversationId`, `access` (`observe` or `control`), optional
`timeoutMs` (10000), `maxBufferedEvents` (256), `maxBufferedBytes` (1048576) and
`maxPendingRequests` (32). All bounds are positive safe integers. One controller owns one
attachment per conversation on that transport; share the controller between views.

`AgentController` exposes stable `subscribe`, `getSnapshot`, `request(command)`, typed interactive
actions `respondApproval` (`AgentApprovalResponseInput`), `respondInput`
(`AgentInputResponseInput`) and `setPermissionMode`, and async `close`. `AgentBrowserCommand` uses
the canonical operations, without request/conversation identity; `submit` requires a caller-owned
idempotency key, and `respond-approval` / `respond-input` accept an optional `idempotencyKey`.
Unknown-outcome mutations (`outcome: 'unknown', delivery: 'unknown'` or a mid-flight disconnect)
record `pendingDelivery` on `AgentConversationView` and are never replayed automatically. `AgentControllerState` distinguishes connecting, ready,
disconnected, error and closed and retains the canonical full `view` plus safe error
code/message. Errors in automatic attach/refresh appear there, and so does an
`access-denied` delivery: the server detached the conversation, the state becomes
`error` with code `FORBIDDEN`, and nothing arrives until the controller attaches again.
On `resync-required` with reason `authorization-changed` the controller requests a fresh
snapshot. The `overflow` reason requires reconnecting the transport.
Reconnect attaches again and reads a snapshot; requests of the previous connection are
rejected at once and release their capacity, snapshot gaps coalesce, stale generations
cannot overwrite state, and buffers/queues are bounded. Overflow or failed refresh is visible and requires
explicit recovery. Closing detaches without closing the shared transport or remote run.

See [agent composition](../guide/agent-composition.md) for a complete wiring example.

## `stitchkit/agent-runtime/openrouter`

Server-only, peer-free native OpenRouter provider over Web `fetch` and Chat Completions SSE
(no `@openrouter/ai-sdk-provider` or `ai` peer). Supports `reasoning_details` and Gemini
`thought_signature` round-trip, prompt-cache budgeting (≤ 4 breakpoints), BYOK `costDetails`
(`cost + upstream_inference_cost`), `native_finish_reason` abnormal-stop guards, and
`AgentProviderError` classification. → ADR 0336.

| Export | Kind | Summary |
|--------|------|---------|
| `openRouterProvider` / `OpenRouterProviderAccess` | function / _type_ | native peer-free `AgentModelDriverFactory` over OpenRouter Chat Completions SSE; the optional second argument shapes every request — `defaultPolicy`, `resolvePolicy(modelId)` from the application's own model table, and `sessionPerConversation` (`session_id` derived directly from `request.correlation.conversationId`, hashed when over 256 chars, without requiring `invocations`, yielding to explicit `provider.order`); a provider-level `extraBody` that would overwrite owned wire keys is refused |
| `OpenRouterProviderSettings` | _type_ | `{ apiKey, baseUrl?, headers?, appName?, appUrl?, providerApiKeys?, fetch?, extraBody? }` — camelCase settings sending `HTTP-Referer`, `X-OpenRouter-Title`, and `X-Provider-API-Keys` with `redirect: 'error'` |
| `OpenRouterRequestPolicySchema` / `OpenRouterRequestPolicy` / `OpenRouterProviderRoutingSchema` / `OpenRouterProviderRouting` / `OpenRouterMaxPriceSchema` / `OpenRouterMaxPrice` / `OpenRouterReasoningEffortSchema` / `OpenRouterReasoningEffort` | schemas / _types_ | one request's policy: `sessionId` or `provider.order` (never both; an empty order is refused), routing (`allowFallbacks`, `requireParameters`, `dataCollection`, `zdr`, `only`, `ignore`, `sort`, `quantizations`) and provider-specific `options` keyed by provider slug (also accepted by every non-chat client's `provider`), `maxPrice` in USD per million tokens or per request/image, `reasoning.effort` up to `max`, `looseTools` (`strict: false` while preserving explicit per-tool `strict: true`), and optional portable `cacheControl` (`AgentCacheControl`) |
| `normalizeOpenRouterUsage` | function | provenance-aware normalization of raw OpenRouter `usage` payloads (including BYOK `cost_details.upstream_inference_cost` with `computed` cost provenance; missing counters stay `unavailable`) |
| `createOpenRouterRouteResolver` / `OpenRouterRouteResolver` / `createMemoryOpenRouterRouteStore` / `OpenRouterRouteStore` / `OpenRouterRoutePinSchema` / `OpenRouterRoutePin` | functions / _types_ / schema | keep a thread on one upstream outside the agent runtime: `session-sticky` (its `session_id`; a key over 256 characters is hashed) or `provider-order` (the upstream slug that answered first, from `record`, with `allowFallbacks: false` unless the base policy says otherwise); a pin replaces the base policy's route; the memory store is least-recently-used, bounded by `maxEntries` and `ttlMs` |
| `loadOpenRouterCatalogSnapshot` / `fetchOpenRouterModelEndpoints` / `OpenRouterSnapshotOptions` / `OpenRouterCatalogSnapshotSchema` / `OpenRouterCatalogSnapshot` / `OpenRouterSnapshotModelSchema` / `OpenRouterSnapshotModel` / `OpenRouterEndpointSchema` / `OpenRouterEndpoint` / `OpenRouterPricingTierSchema` / `OpenRouterPricingTier` / `OpenRouterModelAliasTargetSchema` / `OpenRouterModelAliasTarget` / `OpenRouterModelReasoningMetaSchema` / `OpenRouterModelReasoningMeta` | functions / _types_ / schemas | a timestamped snapshot of `/models` (supporting unauthenticated public reads or static/async `apiKey`, full model metadata including `canonicalSlug`, `description`, `createdAt`, `aliasTarget`, `inputModalities`, `outputModalities`, `tokenizer`, `topProviderContextLength`, `maxCompletionTokens`, `reasoning`, per-million/request/image/cache prices including `cacheWrite1hUsdPerMillion` and conditional `pricingTiers` — distinguishing omitted keys from explicit `null`/`-1` unknowns, never treating unknown as zero — rejecting paginated truncation and duplicate ids) and per-model endpoints (including `maxPromptTokens`, `supportsToolChoice`, `cacheWrite1hUsdPerMillion`, `latencyP50Ms`, `throughputP50`, `uptime1d`, `tag`, omitting any field the upstream did not report); ids are checked as `author/slug` (or `~author/slug`) before the network, endpoint requests run 1–16 at once and stop at the first failure, bodies are bounded, redirects refused |
| `resolveOpenRouterModelCeiling` / `OpenRouterModelPricingCeilingSchema` / `OpenRouterModelPricingCeiling` / `summarizeOpenRouterEndpoints` / `OpenRouterEndpointSummarySchema` / `OpenRouterEndpointSummary` | functions / schemas / _types_ | compute separated worst-case pricing ceilings (`promptUsdPerMillion`, `completionUsdPerMillion`, `cacheWriteUsdPerMillion`, `requestUsd`) across base rates, 5m/1h cache-write rates (`cacheWriteUsdPerMillion`, `cacheWrite1hUsdPerMillion`), conditional `pricingTiers`, and UTC-window overrides (refusing to understate unknown/unrepresentable conditional pricing) and aggregate distinct upstream provider count, median latency/throughput, and 1-day uptime across a model's endpoints |
| `findOpenRouterModel` / `listOpenRouterModels` / `OpenRouterModelFilter` | functions / _type_ | query an `OpenRouterCatalogSnapshot` by exact `id` or `canonicalSlug`, or filter models by `tools`, `reasoning` (`reasoning`, `include_reasoning`, or declared efforts), `inputModalities`, `outputModalities`, `minContextLength` (via effective context `min(contextLength, topProviderContextLength)`), `maxPromptUsdPerMillion`, `maxCompletionUsdPerMillion`, `maxCacheWriteUsdPerMillion` (using the same ceiling semantics as `evaluateOpenRouterModelAdmission`), `freeOnly`, and `author` |
| `createOpenRouterCatalogCache` / `OpenRouterCatalogCache` / `OpenRouterCatalogCacheOptions` / `OpenRouterCatalogCacheReadResult` / `OpenRouterCatalogStore` | function / _types_ | Web Fetch-clean cached OpenRouter catalog reader with single-flight coalescing, per-caller `AbortSignal` isolation, `freshMs` TTL, `retryBackoffMs` stale fallback, optional pluggable persistence (`store`), and `read`/`refresh`/`getModel`/`listModels`; `OpenRouterCatalogCacheReadResult` is a discriminated union on `status` (`'current' \| 'stale' \| 'unavailable'`) narrowing `snapshot`, `observedAt`, `models`, and `lastError` without casts (use `read()` for admission/billing decisions; `getModel`/`listModels` map `'unavailable'` to `undefined`/`[]`) |
| `loadOpenRouterSpeechCatalogSnapshot` / `findOpenRouterSpeechModel` / `listOpenRouterSpeechModels` / `OpenRouterSpeechSnapshotOptions` / `OpenRouterSpeechCatalogSnapshotSchema` / `OpenRouterSpeechCatalogSnapshot` / `OpenRouterSpeechModelSchema` / `OpenRouterSpeechModel` / `OpenRouterSpeechVoiceInputModeSchema` / `OpenRouterSpeechVoiceInputMode` / `OpenRouterSpeechSpeedRangeSchema` / `OpenRouterSpeechSpeedRange` / `OpenRouterSpeechModelFilter` | functions / schemas / _types_ | timestamped snapshot and query helpers for OpenRouter's public `/audio/speech/models` TTS catalog (no `apiKey` required, optional static/async `apiKey` and `baseUrl` override, redirect refusal, bounded body, rejecting paginated truncation and duplicate ids); preserves `voices` + `voiceInput` (`'enum' \| 'free-form' \| 'none'`), `responseFormats`, `streamFormats`, `speedRange`, `languages`, `inputModalities`, `supportedParameters`, `providers`, optional pricing fields (unknown never coerced to `0`), and `isFree` (`true` only on explicit zero prices with no unknown or unverified charges) |
| `createOpenRouterSpeechCatalogCache` / `OpenRouterSpeechCatalogCache` / `OpenRouterSpeechCatalogCacheOptions` / `OpenRouterSpeechCatalogCacheReadResult` / `OpenRouterSpeechCatalogStore` | function / _types_ | Web Fetch-clean cached reader over `/audio/speech/models` with single-flight coalescing, per-caller `AbortSignal` isolation, `freshMs` TTL, `retryBackoffMs` stale fallback, optional pluggable `store`, and `read`/`refresh`/`getModel`/`listModels` |
| `evaluateOpenRouterModelAdmission` / `OpenRouterAdmissionPolicySchema` / `OpenRouterAdmissionPolicy` / `OpenRouterModelAdmissionSchema` / `OpenRouterModelAdmission` / `OpenRouterAdmissionReasonSchema` / `OpenRouterAdmissionReason` | function / schemas / _types_ | decide one model from a stored snapshot: `admitted`, `unverified` (stale or future-dated snapshot, `'context-unknown'`, `'price-unknown'`, `'endpoints-unknown'`) or `rejected` with a reason (`requiredParameters`, `requiredInputModalities`, effective context `min(contextLength, topProviderContextLength)`, separated worst-case pricing ceilings `maxPromptUsdPerMillion` / `maxCompletionUsdPerMillion` / `maxCacheWriteUsdPerMillion` via `resolveOpenRouterModelCeiling`, live endpoint); `~`, `-latest`, `:batch`, `stealth/`, `openrouter/auto`, `aliasOf`, and `aliasTarget` models are always refused as `'floating-alias'`; the result is a schema, so a stored decision reads back |
| `openRouterSpendProvider` / `createOpenRouterSpendReconciler` | functions | OpenRouter for `stitchkit/spend`: the gateway provider (origin derived from optional `baseUrl` override, key read per call, chat + non-chat usage facts including `x-generation-id`, `input_tokens`/`output_tokens`, `generation_id`, and `usage.seconds` as `workUnit: 'seconds'`) and the reconciler that prices an attempt by its generation id (`GET /api/v1/generation`, optional `baseUrl` override; a 404 or absent `total_cost` returns `undefined` ("not yet", closed as `unknown` once `maxPendingAgeMs` passes in `reconcilePendingSpend`); `apiKey` may be a function of the record, since OpenRouter prices a generation only for the key that made it) |
| `openRouterModelCatalog` | function | complete tool-capable text catalog (`sort=top-weekly`) plus independent weekly popularity and available benchmark observations (optional static or async `apiKey` and `baseUrl` override); a `timeoutMs` that is not an integer from 1 to 2147483647 ms (the timer range) is refused when the catalog is created (`RangeError`) |
| `OpenRouterModelCatalogOptions` | _type_ | optional static/dynamic credential, `baseUrl` override, timeout, clock and injected `OpenRouterFetch` for catalog loading |
| `OPENROUTER_API_BASE_URL` / `OpenRouterFetch` | const / _type_ | canonical default OpenRouter API v1 base URL (`https://openrouter.ai/api/v1`) and the one Web Fetch-compatible transport type (it receives the resolved `URL`) shared by `openRouterProvider`, catalog, spend and non-chat endpoint helpers |
| `openRouterRequestJson` / `openRouterRequestStream` / `OpenRouterTransportOptions` / `OpenRouterRequestJsonOptions` / `OpenRouterRequestStreamOptions` / `OpenRouterJsonResponse` / `OpenRouterStreamResponse` / `OpenRouterHttpMethod` / `OpenRouterQueryParams` | functions / _types_ | peer-free, Web Fetch-clean transport for any OpenRouter API v1 JSON, multipart (`FormData`), or binary streaming endpoint: validates `baseUrl` and relative `path` against traversal or origin override, enforces `redirect: 'error'` plus defense-in-depth redirect refusal, bounds response/error bodies, throws redacted `AgentProviderError` on non-2xx or invalid JSON/schema, extracts `generationId`, `requestId`, and BYOK-aware `costUsd`, and disarms `openRouterRequestStream`'s open-phase `timeoutMs` once 2xx headers arrive while keeping caller `signal` linked to stream cancellation |
| `openRouterSystemOne` / `OpenRouterSystemOneInput` / `OpenRouterSystemOneQuestion` / `OpenRouterSystemOneResponseSchema` / `OpenRouterSystemOneResponse` / `OpenRouterSystemOneResult` | function / schema / _types_ | typed client for OpenRouter's `POST /systemone` decision endpoint (`noul`, `choice`, `score` and image `box` questions over a `state` string, JSON object or JSON array, image `assets`, `sessionId`, `user`, optional `provider` routing and `extraBody`; calibrated probability answers, `box` answers and per-question `refusal` plus `generationId` and `costUsd`) |
| `openRouterAudioTranscription` / `OpenRouterAudioTranscriptionInput` / `OpenRouterAudioSource` / `OpenRouterAudioTranscriptionResponseSchema` / `OpenRouterAudioTranscriptionResponse` / `OpenRouterAudioTranscriptionResult` / `OpenRouterTranscriptionSegment` / `OpenRouterTranscriptionWord` | function / schema / _types_ | typed client for OpenRouter's `POST /audio/transcriptions` speech-to-text endpoint supporting `base64` JSON (`input_audio: { data, format }`), remote `url` (`input_audio: { url, format? }`), and multipart `file` uploads (`Blob` / `Uint8Array` / `ArrayBuffer`), `verbose_json`, `timestampGranularities`, `diarize` (enforcing `verbose_json`; segments and words carry an integer `speaker` index and optional `speakerLabel`), `provider` routing, `generationId`, and `costUsd` |
| `OpenRouterUsageSchema` / `OpenRouterUsage` / `OpenRouterResponseMeta` | schema / _types_ | what the non-chat clients share: one `usage` schema (tokens, `seconds`, `cost`, `is_byok`) on every non-chat response schema, and the result metadata (`status`, `generationId`, `requestId`, `costUsd`, `headers`) every non-chat result extends; each client validates its request fields with Zod before any request |
| `createOpenRouterClient` / `OpenRouterClient` / `OpenRouterClientOptions` | function / _types_ | one client for the non-chat endpoints: transport settings (`apiKey`, `baseUrl`, `fetch`, `headers`, `appName`, `appUrl`, `providerApiKeys`, `timeoutMs`, `maxErrorBytes`) stated once; methods `audioTranscription`, `audioSpeech`, `systemOne`, `generateImages`, `submitVideo`, `getVideo`, `downloadVideo`, `embeddings`, `rerank`, `requestJson`, `requestStream` are the `openRouter*` functions of the same name with those settings under each call's own (`headers` and `providerApiKeys` merge key by key); an invalid `baseUrl` or static `apiKey` is refused at creation |
| `openRouterAudioSpeech` / `OpenRouterAudioSpeechInput` / `OpenRouterSpeechFormat` / `OpenRouterSpeechTurn` / `OpenRouterAudioSpeechResult` / `OpenRouterAudioSpeechUrlResult` / `OpenRouterSpeechUrlResponseSchema` / `OpenRouterSpeechUrlResponse` | function / schema / _types_ | text-to-speech client for OpenRouter's `POST /audio/speech` endpoint: `input` as text or multi-speaker turns (`{ text, voice?, instructions? }`), optional `voice`, request-wide `instructions`, `responseFormat` `mp3` / `pcm` / `wav`, output `sampleRate` and mp3 `bitRate` (sent where the upstream takes them — `xai` mp3 — and checked on every route); by default resolves `{ delivery: 'stream' }` with binary audio `ReadableStream<Uint8Array>`, `contentType`, `format` and `generationId`, and with `outputDelivery: 'url'` resolves `{ delivery: 'url', url, expiresAt, mediaType }` or the byte stream when zero-data-retention applies |
| `OpenRouterSpeechAudioFormat` | _type_ | what a speech stream carries: `codec`, `sampleRate`, `channels`, `bitRate`, read from `content-type` and the first mp3 frame or WAV `fmt ` chunk |
| `OpenRouterSpeechFormatError` | class | thrown by `openRouterAudioSpeech` when the audio does not match the requested `sampleRate` / `bitRate`: `reason` `'mismatch'` (another rate) or `'unverifiable'` (the response does not show it), with `requested`, `received` and `generationId`; the stream is cancelled |
| `openRouterGenerateImages` / `OpenRouterImageGenerationInput` / `OpenRouterImageGenerationResponseSchema` / `OpenRouterImageGenerationResponse` / `OpenRouterImageGenerationResult` | function / schema / _types_ | typed client for OpenRouter's Unified Image API (`POST /images`) supporting `prompt`, `n`, `aspectRatio`, `resolution`, `responseFormat` (`'b64_json' \| 'url'`), `inputReferences`, `provider` routing, `generationId`, and `costUsd` |
| `openRouterSubmitVideo` / `openRouterGetVideo` / `openRouterDownloadVideo` / `OpenRouterVideoSubmitInput` / `OpenRouterVideoJobInput` / `OpenRouterVideoSubmitResponseSchema` / `OpenRouterVideoSubmitResponse` / `OpenRouterVideoSubmitResult` / `OpenRouterVideoStatusResponseSchema` / `OpenRouterVideoStatusResponse` / `OpenRouterVideoStatusResult` | functions / schemas / _types_ | typed submit (`POST /videos`), status poll (`GET /videos/{jobId}`), and authenticated binary stream download (`GET /videos/{jobId}/content`, optional zero-based output `index`) clients for OpenRouter's asynchronous Video Generation API with `jobId` path-segment validation, `frameImages`, `inputReferences`, `generateAudio`, `callbackUrl`, `generationId`, and `costUsd` |
| `openRouterEmbeddings` / `OpenRouterEmbeddingsInput` / `OpenRouterEmbeddingsResponseSchema` / `OpenRouterEmbeddingsResponse` / `OpenRouterEmbeddingsResult` / `openRouterRerank` / `OpenRouterRerankInput` / `OpenRouterRerankResponseSchema` / `OpenRouterRerankResponse` / `OpenRouterRerankResult` | functions / schemas / _types_ | typed clients for OpenRouter's `POST /embeddings` vector generation and `POST /rerank` document rescoring endpoints (string or `{ text?, image? }` documents, results echoing `text` and/or `image`) with `provider` routing, `generationId`, and `costUsd` |

## `stitchkit/agent-runtime/openai`

Server-only, peer-free native OpenAI Responses API (`POST /v1/responses`) provider over Web
`fetch` and SSE. Defaults to stateless (`store: false`) with automatic
`include: ['reasoning.encrypted_content']` round-trip, `role: 'developer'` instructions,
`strict: false` default tool schemas, `item_id` (`fc_*`) vs `call_id` separation, `text.format`
structured outputs, `prompt_cache_key`, and fail-fast refusal of unsupported settings (I9).
→ ADR 0336.

| Export | Kind | Summary |
|--------|------|---------|
| `openAiProvider` | function | native peer-free `AgentModelDriverFactory` targeting OpenAI Responses (`POST /v1/responses`) |
| `OpenAiProviderSettings` | _type_ | `{ apiKey, baseUrl?, organization?, project?, headers?, fetch?, extraBody? }` — refuses `extraBody` clashes with owned protocol keys and enforces `redirect: 'error'` |
| `OpenAiProviderAccess` | _type_ | `{ defaultPolicy?, resolvePolicy?(modelId), cachePerConversation? }` — per-model policy resolution and automatic ≤ 64-char `prompt_cache_key` derivation from `correlation.conversationId` |
| `OpenAiRequestPolicySchema` / `OpenAiRequestPolicy` | schema / _type_ | validated Responses API request policy (`store`, `reasoning`, `serviceTier`, `truncation`, `promptCacheKey`, `promptCacheRetention`, `parallelToolCalls`, `strictTools`, `include`, `user`) |
| `OpenAiReasoningPolicySchema` / `OpenAiReasoningPolicy` | schema / _type_ | reasoning `effort` (`'none' \| 'minimal' \| 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'`), optional `mode` (`'standard' \| 'pro'`) and optional `summary` (`'auto' \| 'concise' \| 'detailed'`); which values a model takes is the API's call |
| `normalizeOpenAiUsage` | function | provenance-aware normalization of OpenAI Responses `usage` objects (`input_tokens`, `output_tokens`, `cached_tokens`, `reasoning_tokens`; corrupted sub-counters degrade to `unavailable`) |

## `stitchkit/agent-runtime/anthropic`

Server-only, peer-free native Anthropic Messages API (`POST /v1/messages`) provider over Web
`fetch` and SSE. Enforces mandatory `maxOutputTokens`, `maxOutputTokens > thinking.budgetTokens`,
and fail-fast refusal of `temperature`/`topP`/`topK` under effective `anthropic-version >= 2026-10-21`
before any HTTP call, preserves verbatim multi-block `thinking` + `signature` and
`redacted_thinking` blocks, splits images out of `is_error` tool results, budgets ≤ 4 cache
breakpoints with TTL-order validation, computes total `inputTokens = input_tokens + cache_read +
cache_creation` with `computed` provenance (ADR 0109), maps `output_config.format` JSON Schema
(rewriting `oneOf` to `anyOf`, refusing schemaless `json-object`), and classifies `529 overloaded_error`
as retryable, `timeout_error` (HTTP and mid-stream SSE) as `'timeout'`, `billing_error` and
`error.details.error_code: 'enforced_spend_limit_reached'` as non-retryable `'insufficient-credits'`,
while honoring `x-should-retry: false`.
→ ADR 0336.

| Export | Kind | Summary |
|--------|------|---------|
| `anthropicProvider` | function | native peer-free `AgentModelDriverFactory` targeting Anthropic Messages (`POST /v1/messages`) |
| `AnthropicProviderSettings` | _type_ | `{ apiKey, baseUrl?, apiVersion?, betas?, headers?, fetch?, extraBody? }` — merges `anthropic-beta` flags deterministically, refuses `extraBody` clashes, and enforces `redirect: 'error'` |
| `AnthropicProviderAccess` | _type_ | `{ defaultPolicy?, resolvePolicy?(modelId) }` — validates `defaultPolicy` up front and resolves per-model policy |
| `AnthropicRequestPolicySchema` / `AnthropicRequestPolicy` | schema / _type_ | validated Messages API request policy (`maxOutputTokens`, `thinking`, `effort` (`'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'`), `cacheControl`, `eagerInputStreaming`, `disableParallelToolUse`, `serviceTier`, `systemMessages` (`'in-place' \| 'top-level'`), `betas`) |
| `AnthropicThinkingPolicySchema` / `AnthropicThinkingPolicy` | schema / _type_ | thinking mode: `{ type: 'adaptive' }` or `{ type: 'enabled', budgetTokens }` (`budgetTokens >= 1024`), each with optional `display` (`'summarized' \| 'omitted' \| 'updates'`) and `blockBinding: { prefixMismatchBehavior: 'error' \| 'drop_block' }` (their betas are sent automatically); `{ type: 'disabled' }`; or `{ type: 'between_tools' }` |
| `normalizeAnthropicUsage` | function | provenance-aware normalization of Anthropic `usage` objects, assembling total `inputTokens` with `computed` provenance when cache counters are positive |

## `stitchkit/agent-runtime/ai-sdk`

Server-only evolving optional-peer adapter (`ai`). Adapts any AI SDK (`LanguageModelV4` from `ai@7`) or
`ToolSet` onto `AgentModelDriver` and `AgentToolSet` without importing `streamText` or
`generateText`, keeping `stitchkit/agent-runtime` and all three native providers free of AI SDK
dependencies. → ADR 0336.

| Export | Kind | Summary |
|--------|------|---------|
| `fromAiSdkModel` | function | wrap an AI SDK `LanguageModelV4` from `ai@7` (`specificationVersion: 'v4'`) as a single-step `AgentModelDriver` driving `model.doStream()` directly |
| `FromAiSdkModelOptions` | _type_ | optional `{ normalizeUsage?, resolveResponseProvider? }` hooks for mapping AI SDK step usage and gateway `providerMetadata` |
| `fromAiSdkTools` | function | async adapter converting an AI SDK `ToolSet` into a peer-free `AgentToolSet`; refuses provider-defined tools (`type: 'provider'`) and normalizes legacy deprecated tool outputs into canonical `{ type: 'file', data, mediaType }` parts |

## `stitchkit/agent-executor`

The contract between an executor that drives external coding agents — Claude
Code, Codex, ACP agents — and the server that hands it turns. Drivers are
leaves of their own; this entrypoint knows no vendor. Evolving.

| Export | Kind | Purpose |
|--------|------|---------|
| `defineAgentExecutorContract` / `agentExecutorRealtimeContract` | functions / contract | the operations (`hello`, `claim`, `renew`, `release`, `report`) and the events the server pushes (`turn:offer`, `turn:interrupt`, `turn:reply`) |
| `ExecutorHelloSchema` / `ExecutorHello` / `ExecutorHelloAckSchema` / `ExecutorHelloAck` / `ExecutorEngineSchema` / `ExecutorEngine` / `ExecutorEngineInfoSchema` / `ExecutorDriverCapabilitiesSchema` / `ExecutorDriverCapabilities` / `ExecutorReconcileSchema` / `ExecutorProfileSchema` / `ExecutorProfile` / `ExecutorResumableTurnSchema` | schemas / _types_ | what an executor announces — engines (their `models`: `listed` with ids, `not-asked` or `failed` with why, plus optional declarative `capabilities` describing runtime policy enforcement, session approval, `updatedToolInput`, structured input, steer/fork/revert/compact/injectItems, background work, `multiThreadPerProcess`, images, and `planLimits`), private profiles, resumable turns with their `turnOrdinal` — and what the server holds of each: `acked` up to `ackedSeq`, or `not-retained` |
| `PlanLimitsSchema` / `PlanLimits` / `PlanWindowSchema` / `PlanWindow` | schemas / _types_ | a subscription's limits: `known`, `no-plan-limit` or `unpublished`, with optional `plan` and the last read's error beside the last answer; each window carries `name`, `usedPercent`, and optional `resetsAt`, `windowDurationMins`, `label`, and `scope` |
| `ThreadClaimSchema` / `ThreadClaim` / `ThreadLeaseSchema` / `ThreadLease` / `ThreadRenewSchema` / `ThreadReleaseSchema` | schemas / _types_ | thread leases pinned to an executor and profile, under a fence |
| `TurnOfferSchema` / `TurnOffer` / `TurnPhaseSchema` / `TurnPhase` / `TurnReportSchema` / `TurnReport` / `TurnReportAckSchema` / `TurnFailureKindSchema` / `TurnInterruptSchema` / `InteractionReplySchema` / `InteractionReply` / `EXECUTOR_ERRORS` | schemas / _types_ / constant | a turn offered under its thread's `turnOrdinal`, its phases and reports applied once by `executorSeq` (acknowledged `applied`, `duplicate` or `not-retained`), interrupts, answers to an engine's requests (`approve` with optional `scope: 'once' \| 'session'` and `updatedInput`, `deny` with optional `interrupt: boolean`), and the refusal codes |
| `ExecutorDeltaSchema` / `ExecutorDelta` / `ExecutorStatusDeltaSchema` / `ExecutorPlanDeltaSchema` / `ExecutorPlanDelta` / `ExecutorPlanEntrySchema` / `ExecutorPlanEntry` / `ExecutorPlanEntryStatusSchema` / `ExecutorPlanEntryStatus` / `ExecutorPlanEntryPrioritySchema` / `ExecutorPlanEntryPriority` / `ExecutorStartupPhaseSchema` / `ExecutorStartupPhase` / `ExecutorThreadDispositionSchema` / `ExecutorThreadDisposition` / `ExecutorErrorKindSchema` / `ExecutorErrorKind` / `ExecutorRawSchema` / `ExecutorTokenUsageSchema` / `ExecutorTokenUsage` / `ExecutorModelUsageSchema` / `ExecutorModelUsage` | schemas / _types_ | what an engine said: `agent-parts` blocks with `turnId`, `itemId` and `raw` (including optional `provider` metadata on `tool-call` and `tool-result`), live `plan` deltas (`set`, `update`, `remove` with typed `entries` carrying `content`, `status` and optional `priority`), plus requests, usage (including optional `cacheCreationInputTokens`, `thinkingTokens`, `totalTokens`, cumulative `total`, and per-model `modelUsage`), the context gauge (`context-usage`), lifecycle `status` deltas (`ExecutorStartupPhase` is an open label of 1–64 trimmed characters; the drivers emit `spawning`, `initializing` and `verifying`, and a reader treats any other label as a phase it does not know), the end of the turn (with optional `threadDisposition`: `'reusable' \| 'broken'`, also carried on `TurnReportSchema.failure`), errors by kind and window resets |
| `projectExecutorDeltas` | function | fold a turn's deltas into the message parts the agent runtime stores (forwarding `provider` metadata on `tool-call` / `tool-result` and ignoring lifecycle `status` and `plan` deltas) |
| `buildContextHandoff` / `withInlineHandoffContext` / `InlineHandoffComposition` / `ContextHandoffInputSchema` / `ContextHandoffInput` / `ContextHandoffEntrySchema` / `ContextHandoffEntry` / `ContextHandoffMessageEntrySchema` / `ContextHandoffClearEntrySchema` / `ContextHandoffBudgetSchema` / `ContextHandoffStrategySchema` / `ContextHandoffResultSchema` / `ContextHandoffResult` / `ContextHandoffSelectedItemSchema` / `ContextHandoffSelectedItem` / `ContextHandoffStructuredItemSchema` / `ContextHandoffStructuredItem` | functions / schemas / _types_ | pure portable context-handoff builder for cross-engine or cross-session transitions: supports `full` and `delta` (`afterItemId` or `afterTurnId`, fail-closed `missingAnchor: 'error'` or `'full'`) strategies respecting the latest `clear` barrier, keeps intact items by fixed priority (`last user → last assistant → first user → newest..oldest`) under strict `maxTokens` / `maxBytes` / `maxOmittedIds` (and optional `contextWindowTokens` / `usedTokens` / `workReserveTokens`; an omitted `usedTokens` counts as `0` — the caller's statement that the receiving thread is new, so a caller that does not know the fill of a thread in use omits `contextWindowTokens` too) ceilings while dropping non-text/binary/reasoning/provider parts, emits deterministic `inlineText` and Responses API `structuredItems`, and composes inline context ahead of a user prompt via `withInlineHandoffContext` (deferring on leading `/slash` commands) |
| `AgentEngineDriver` / `AgentEngineSession` / `AgentEngineTurn` / `ExecutorEngineInfo` | _types_ | one vendor's engine behind one interface: info, declarative `capabilities`, login status, a session per connection (accepting `onStartupPhase` on `open`), turns with `interrupt` and `respond`, `findInput` for a `client-id` engine. A session stops for one reason, asked in one order — its `close()`, the loss of its engine, the caller's `signal`, its own abort: `open` given an aborted signal rejects with the signal's reason; an abort in a turn fails its stream with that reason, and `respond` and `startTurn` then reject with it; `respond` on a turn that failed rejects with that failure; `interrupt` on an ended turn or a stopped session resolves and tells the engine nothing; `close()` may be called again |
| `dispatchTurn` / `DispatchOutcome` | function / _type_ | send a turn's input at most once through `LocalStepDurability.effect`: `sent`, `delivered` after a reconcile, or `unknown_after_restart` — never resent |
| `spawnEngineProcess` / `EngineProcess` / `EngineProcessCommandSpec` / `EngineProcessWrapCommand` | function / _types_ | an engine process talked to by lines over `stitchkit/process` plus the structural command-wrapper hook contract (`EngineProcessCommandSpec`, `EngineProcessWrapCommand`) accepted by ACP and Codex drivers: declared environment, owner-loss termination, optional leader `pid` / `pidReady`, `stdoutMode` (`'lines'` default or `'drain'` for socket-serving engines), bounded lines (`maxLineBytes`), stderr, queued stdin (`maxPendingStdinBytes`) and stdin written over the connection's life (`maxStdinBytes`, a refused `send()` that leaves the engine running); every option checked before the spawn |
| `createExecutorLeases` / `memoryExecutorLeaseStore` / `ExecutorLeaseStateStore` / `ExecutorLeaseState` / `ExecutorLeaseStateSchema` / `ExecutorLeaseRefusal` | functions / _types_ / class | the server's thread leases and turn receipts over one atomically updated value, bounded by threads: each thread keeps the receipts of its last `retainedTurns` turns (default 64, at most 1024) and the highest `turnOrdinal` it let go, a report of a turn at or below it is `not-retained`, and `resume(resumable)` answers a hello the same way; a `StateStore` of `stitchkit/application` fits; a refusal is an `ExecutorLeaseRefusal` — an `AppError` with status 409 and a code of `EXECUTOR_ERRORS` — so an operation returning the service's promise answers `409 { error: { code } }` |
| `ExecutorProfileConfigSchema` / `ExecutorProfileConfig` / `EXECUTOR_ENV_KEY_PATTERN` / `engineEnvironment` / `ownCredentials` / `helloProfile` / `CREDENTIAL_VARIABLES` | schema / _type_ / constants / functions | a profile on the executor's machine, the one rule for a declared variable's name (`EXECUTOR_ENV_KEY_PATTERN`: the schema refuses a profile whose `env` holds any other name, on every path a profile takes), the engine's allowlisted environment with an explicit profile's `home` as `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or (ACP) `HOME` plus explicit `profile.env` pass-through for host-specific overrides (such as `TMPDIR`, `SSH_CONNECTION`, or agent-specific `AGY_*` variables), and `helloProfile({ profile, status, ambient })` carrying no path and no value; a driver refuses a profile whose `engine` is not its own with a `TypeError`, before it reads a file or starts the engine |
| `mergeRateLimitEvent` / `planLimitsReadFailed` / `planLimitsDue` / `planWindowExpired` / `planWindowDurationMins` | functions | plan limits kept as three answers (`mergeRateLimitEvent` preserving `plan`, `planLimitsReadFailed`, `planLimitsDue` treating clean `no-plan-limit`/`unpublished` as not due, `planWindowExpired`, and `planWindowDurationMins` deriving durations in minutes) |
| `canAdvanceTurnPhase` / `isTerminalTurnPhase` | functions | the turn phase machine: a terminal phase is never left |
| `advanceExecutorConnection` / `canAcceptTurn` / `INITIAL_EXECUTOR_CONNECTION` / `ExecutorConnectionState` / `ExecutorConnectionEvent` | functions / constant / _types_ | the executor's connection as a pure machine with generations: an answer of an earlier connection never acts on a later one |
| `createJsonRpcPeer` / `JsonRpcPeer` / `JsonRpcPeerConfig` / `JsonRpcHeader` / `JsonRpcValue` / `JsonRpcValueSchema` / `JsonRpcRecordSchema` / `JsonRpcError` / `JSON_RPC_METHOD_NOT_FOUND` / `JSON_RPC_LOCAL_TIMEOUT` | function / _types_ / schemas / class / constants | a bidirectional JSON-RPC peer over lines supporting per-call `timeoutMs` and `signal` (`AbortSignal`), Zod schemas `JsonRpcValueSchema` / `JsonRpcRecordSchema`, with the dialect's header or without it; an unhandled request is answered `-32601` at once and local request timeouts fail with `-32099` (`JSON_RPC_LOCAL_TIMEOUT`) |

---

### Version skew between an executor and its server

Every object of the contract is strict: a message with a key its reader does not declare is
refused whole, and `protocol: 1` negotiates nothing. An executor and a server on different
releases therefore agree only on what the older one declares (ADR 0334):

- **Upgrade the server first.** It reads `hello` and `report`; a driver writes `capabilities` on
  every engine it announces, so an executor newer than its server has its handshake refused. An
  older executor keeps working against a newer server: every added key is optional.
- **A server writes an added reply key only to an executor that can read it.** `scope: 'session'`
  needs the engine's `sessionApproval`, `updatedInput` its `updatedToolInput`, `interrupt` its
  `interruptOnDeny`, as that executor's `hello` declared them; an engine announced without
  `capabilities` is sent none of the three.

What a release added to the wire, and so what a reader older than it refuses:

| Added in | Travels | Message | A reader older than the release refuses |
|----------|---------|---------|------------------------------------------|
| 0.130.0 | executor → server | `hello` | `engines[].capabilities` |
| 0.130.0 | executor → server | `report` | `deltas[].type = 'status'`, `turn-end.threadDisposition`, `usage.cacheCreationInputTokens`, `usage.thinkingTokens`, `usage.totalTokens`, `usage.total`, `usage.modelUsage`, `failure.threadDisposition` |
| 0.130.0 | server → executor | `reply` | `approve.scope`, `approve.updatedInput`, `deny.interrupt` |
| 0.131.0 | executor → server | `hello` | `profiles[].planLimits.plan`, `profiles[].planLimits.windows[].scope` |
| 0.134.0 | executor → server | `report` | `deltas[].type = 'plan'`, `tool-result.provider` |
| 0.134.0 | server → executor | `offer` | `input[type=text].provider`, `input[type=tool-result].provider` |

(`offer.input` uses non-strict `AgentMessagePartSchema` part objects, so an executor older than `0.134.0` strips `input[type=text].provider` and `input[type=tool-result].provider` instead of refusing the offer; `report` objects are strict, so an older server refuses `deltas[].type = 'plan'` and `tool-result.provider`.)

For a Claude CLI or SDK profile that should use the user's native sign-in, pass
`{ profileId: 'personal', engine: 'claude-sdk', home: join(homedir(), '.claude'), claudeConfigDir: 'default' }`.
The child uses its native configuration and the executor still reads transcripts from `home`.
The directory must match `.claude` under the child's home. Leave `CLAUDE_CONFIG_DIR` out of
`profile.env`. Omitting `claudeConfigDir` selects the configured directory explicitly, even for that same path.

## `stitchkit/agent-executor/claude`

Claude Code, unmodified, as an engine: `--print` with `stream-json` on both
sides, permission requests asked of the host, an interrupt as a control
request, and reconcile by the input's `uuid` in the profile's transcript.
Evolving.

| Export | Kind | Purpose |
|--------|------|---------|
| `createClaudeCliDriver` / `ClaudeCliDriverConfig` | function / _type_ | the driver; `permissionMode` defaults to `default`, so the server decides every tool the profile does not already allow; optional `wrapCommand` (command wrapper invoked before spawn, e.g. `createProcessSandbox(...).wrapCommand`, for sessions and `info()`/`status()` probes), `resolveFile` and `maxImageBytes` (default 5 MiB) enable ordered turn-input image attachments; `onObserverError(error, hook)` receives every failure of a host callback the driver contained, with the name of the option that failed; without it such a failure is contained and dropped. |
| `claudeFakeScenarios` | constant | the conformance scenarios in this dialect, for a scripted engine |
| `claudeTranscriptPath` / `claudeTranscriptHasUuid` / `findTranscriptInput` | functions | offline Claude transcript path resolution (resolving `realpath` of `cwd` or its nearest existing ancestor) and bounded streaming UUID lookup / reconciliation without instantiating a driver |
| `claudePlanWindows` / `claudeUsagePlanLimits` | functions | Claude's `rate_limit_event` windows and open-bucket usage / `/api/oauth/usage` `PlanLimits` mapping preserving `plan` and the reported model name as `scope` and `label` on model-scoped windows |

---

## `stitchkit/agent-executor/claude-sdk`

Claude through the Agent SDK. The application imports `query` (and optionally
`forkSession`) from `@anthropic-ai/claude-agent-sdk` (an optional peer) and
passes them in; the leaf imports only the SDK's types, so it loads without the
SDK. Records are read by the same classifier as the CLI's, permissions arrive
through `canUseTool`, an interrupt is `Query.interrupt()` and denies a
permission still pending, and a query that breaks fails its turn — the next
turn opens a new one that resumes the session with live model, permission mode
and flag settings re-applied. Reconcile is by the input's `uuid` in the
profile's transcript. Evolving.

| Export | Kind | Purpose |
|--------|------|---------|
| `createClaudeSdkDriver` / `ClaudeSdkDriver` / `ClaudeSdkDriverConfig` | function / _types_ | the driver: `query` and `sdkVersion` required; optional `forkSession`, `model`, `permissionMode` (default `default`), `allowDangerouslySkipPermissions`, `pathToClaudeCodeExecutable`, `systemPrompt`, `settingSources`, `enableFileCheckpointing`, `supportedDialogKinds` / `onUserDialog`, `hooks`, `tools`, `allowedTools`, `disallowedTools`, `mcpServers`, `mcpServersDelivery`, `strictMcpConfig`, `plugins`, `agents`, `extraArgs`, `stderr`, `spawnClaudeCodeProcess`, `wrapCommand` (command wrapper invoked inside `spawnOwnedClaudeCode` before spawning Claude Code — compatible with `createProcessSandbox(...).wrapCommand`, preserving `providerPid`, `ownerLoss: 'terminate'`, `session.close()` wait, eager fail-closed `open()`, and `probeCapabilities()`, mutually exclusive with `spawnClaudeCodeProcess`), `onProviderPid`, `onQueryExit`, `onElicitation`, `onPermissionRequest`, `onEvent`, `onTurnStarted` (receives `ClaudeSdkTurnStarted` whenever Claude begins an autonomous turn on its own after a background task/subagent `task_notification`, Monitor event, or timer wakeup, delivering a full `AgentEngineTurn` handle that supports `deltas`, `respond`, `interrupt`, and `steerTurn`), `onTurnUsage`, `verifyDelegation`, `resolveFile`, `maxImageBytes` (default 5 MiB), `ambient`, and `onObserverError`. `onObserverError(error, hook)` receives every failure of a host callback the driver contained, with the name of the option that failed; without it such a failure is contained and dropped. Exposes `probeCapabilities(input)` for isolated never-yielding capability probes, `status` over passive `rate_limit_event` or active `readUsage()`, and `forkSession(sessionId, options?)` |
| `ClaudeSdkSession` / `ClaudeSdkOpenInput` / `ClaudeSdkSteerTurnInput` / `ClaudeSdkSteerTurnResult` / `ClaudeSdkSteerPriority` / `ClaudeSdkSteerPrioritySchema` / `ClaudeSdkTurnStarted` / `ClaudeSdkTurnStartReason` / `ClaudeSdkTurnStartReasonSchema` / `ClaudeSdkRemoteControlOptions` / `ClaudeSdkRemoteControlResult` / `ClaudeSdkRemoteControlUnsupportedError` / `ClaudeSdkUsageRead` / `ClaudeSdkQueryExitContext` / `ClaudeSdkPermissionRequestMeta` / `ClaudeSdkFlagSettings` | _types_ / schema / error | extended session returned by `open(ClaudeSdkOpenInput)` (supporting `resumeSessionAt`, `resumeDropsTurn`, and `onStartupPhase`): exposes `providerPid`, `remoteControlAvailable` (read from `initializationResult().remote_control_available`, reset on query exit), `enableRemoteControl(enabled, options?)` (explicit host-only Remote Control toggle with runtime check raising `ClaudeSdkRemoteControlUnsupportedError` when the installed SDK omits `Query.enableRemoteControl()`; returns `sessionUrl`, `connectUrl`, and `environmentId` only to the caller, never logged or emitted), `steerTurn(ClaudeSdkSteerTurnInput)` (mid-turn `SDKUserMessage` steering over the open prompt stream with client UUID, `expectedTurnId` guard, `'next'` soft folding or `'now'` preemptive priority, and image parts via `resolveFile`), `readUsage(opts?)`, `setModel`, `setPermissionMode` (returning `SDKControlSetPermissionModeResponse \| undefined`), `applyFlagSettings(ClaudeSdkFlagSettings)`, `initializationResult`, `supportedModels`, `supportedCommands`, `accountInfo`, `getContextUsage`, `mcpServerStatus`, `toggleMcpServer`, `reconnectMcpServer`, `setMcpServers`, `stopTask`, `backgroundTasks`, and `rewindFiles`; supports `approve` with `updatedInput` for `AskUserQuestion`, emits `ClaudeSdkPermissionRequestMeta` (`input: Readonly<Record<string, JsonRpcValue>>`) to `onPermissionRequest`, and attributes host vs autonomous turns by prompt UUID so racing `startTurn()` calls never steal an autonomous wake's deltas or `result` |
| `ClaudeRuntimeEventSchema` / `ClaudeRuntimeEvent` / `ClaudeTaskUsageSchema` / `ClaudeTaskUsage` / `ClaudeSdkTurnUsageSchema` / `ClaudeSdkTurnUsage` / `ClaudeSdkTokenPairSchema` / `ClaudeSdkTokenPair` | schemas / _types_ | structured runtime events delivered to `onEvent` during and after turns (`task_started`, `task_updated`, `task_progress`, `task_notification`, `background_tasks_changed`, `tool_progress`, `api_retry`, `elicitation_complete`, `bridge_state` — stripped of session access URLs/credentials) alongside `compact_boundary` → `window { reset: 'context' }`, plus per-turn additive `modelUsage` deltas and `otherUsage` delivered to `onTurnUsage` |
| `ClaudeSdkProbeCapabilitiesInput` / `ClaudeSdkCapabilitiesProbe` | _types_ | input and result shapes for `driver.probeCapabilities(input)`: runs an isolated never-yielding SDK query to inspect models, commands, account info, `remoteControlAvailable`, and optional usage, always closing the query in `finally` |
| `ClaudeSdkDelegationCheck` | _type_ | fail-closed startup verification options (`requireHooksApplied`, `requireNoMcpServers`, `timeoutMs`) enforced at `open()` and on every query restart |
| `ClaudeSdkQuery` / `ClaudeSdkRun` / `ClaudeSdkForkSession` | _types_ | the SDK `query` / `forkSession` signatures the leaf takes and the subset of a running `Query` it uses; the SDK's own functions fit as they are |
| `AccountInfo` / `EffortLevel` / `ForkSessionOptions` / `ForkSessionResult` / `McpServerStatus` / `McpSetServersResult` / `ModelInfo` / `PermissionMode` / `RewindFilesResult` / `SDKControlGetContextUsageResponse` / `SDKControlGetUsageResponse` / `SDKControlInitializeResponse` / `SDKControlSetPermissionModeResponse` / `SlashCommand` | _types_ | type-only re-exports of the `@anthropic-ai/claude-agent-sdk` types referenced in `ClaudeSdkSession` and `ClaudeSdkDriver` signatures |
| `claudeUsagePlanLimits` / `claudeTranscriptHasUuid` / `findTranscriptInput` | functions | direct offline transcript reconciliation and open-bucket Claude usage plan-limit helpers shared with `stitchkit/agent-executor/claude` |

---

## `stitchkit/agent-executor/acp`

An agent speaking the Agent Client Protocol, version 1, over stdio
(`agy acp`, `gemini --experimental-acp`). A session per connection;
`session/prompt` runs a turn, `session/cancel` interrupts it and answers a
permission request still pending with `cancelled`. A session is reopened with
`session/resume` when the agent declares it, otherwise with `session/load`,
whose replayed history arrives before any turn runs and is never read as one.
ACP keeps no client id, so reconcile is `none`: a send whose outcome is
unknown stays unknown. Unknown keys an agent adds — `_meta`, a vendor's own
fields — are let through; the keys the driver reads are typed. Evolving.

Whether an agent pauses for host approval before running a tool is controlled by the agent
itself, not by ACP: the driver's `approvalEnforcement` is `'agent-initiated'`, meaning it
answers `session/request_permission` requests when the agent sends them and never synthesizes
approvals for unprompted tool calls. Explicit `approve` supports `scope: 'once'` (selecting `allow_once`), `scope: 'session'` (selecting `allow_always` when the agent advertises one, refusing fail-closed otherwise), or direct `optionId` via `{ kind: 'input', value: { optionId } }`; `approve.updatedInput` and `deny` with `interrupt: true` are refused fail-closed with `TypeError`. Host-specific environment variables (such as `TMPDIR`, `SSH_CONNECTION`, or agent-specific `AGY_*` variables) can be forwarded explicitly via `profile.env`.

| Export | Kind | Purpose |
|--------|------|---------|
| `createAcpDriver` / `AcpDriver` / `AcpDriverConfig` | function / _types_ | the driver (`approvalEnforcement: 'agent-initiated'`): `executable` and `args`; optional `clientInfo`, `sessionMeta`, `stdoutLineFilter`, `probeMode` (`'ephemeral-session' \| 'initialize-only' \| 'passive'`) / `passiveVersion`, `model` / `thoughtLevel` / `mode` (also overridable per open via `AcpOpenInput`, falling back to `session/set_model`), `mcpServers`, `transformUpdate`, post-settle `onUpdate` / `onPermissionRequest`, `permissionRequestDelivery` (`'external-only' \| 'all'`), opt-in ACP v1 `elicitation` (`{ form?, url? }`, advertised in `initialize` for interactive sessions only and omitted on non-inference probes; `{}` is rejected), `onElicitationRequest`, `elicitationRequestDelivery` (`'external-only' \| 'all'`), `onElicitationComplete` (requires `elicitation.url: true`), `onProviderPid` (fired during `open()`), `onDisconnect`, `onObserverError` (every failure of a host callback the driver contained, with the name of the option that failed; a `JsonRpcError` thrown by `onPermissionRequest` or `onElicitationRequest` outside a turn is its refusal and is not reported), `watchPromptOutcome`, `usageInputIncludesCachedRead`, `steerMode` (`'none' \| 'prompt'`), `resolveFile`, `maxImageBytes` (5 MiB), `maxFrameBytes` (8 MiB), `ambient`, `wrapCommand` (command wrapper invoked before spawn, e.g. an OS process sandbox), and `requestTimeoutMs` (60 s, capping `session/close` / `session/delete` to at most 5 s; a request the agent sends while `close()` waits for `session/close` is refused — `session/request_permission` with the `cancelled` outcome, enabled `elicitation/create` with `{ action: 'cancel' }`, any other method with `-32601` — and after an abort or a lost connection nothing is written); exposes `probeCapabilities(AcpProbeCapabilitiesInput)` for non-inference capability probing |
| `AcpSession` / `AcpOpenInput` / `AcpSteerTurnInput` / `AcpConfigOption` / `AcpConfigOptionChoice` / `acpOptionChoices` / `acpOptionValues` / `AcpApprovalEnforcement` | _types_ / functions | a session's `providerPid`, its agent's `initialize` answer (`initialized`, with `agentCapabilities.promptCapabilities`), optional `sessionMeta` (`_meta` returned by `session/new`, `session/resume`, or `session/load` when it is a plain JSON object), settings, title and commands, `approvalEnforcement` (`'agent-initiated'`), `setConfigOption(category or id, value)`, `respond(interactionId, reply)` for pending permission and elicitation requests, `steerTurn(input)` when `steerMode: 'prompt'`, per-open overrides on `AcpOpenInput`, and flat/grouped config-option flattening helpers (`acpOptionChoices`, `acpOptionValues`) |
| `AcpProbeCapabilitiesInput` / `AcpCapabilitiesProbe` / `AcpProbeMode` / `AcpSteerMode` / `AcpSessionMetaInput` / `AcpWatchPromptOutcome` / `AcpPromptOutcomeOverride` | _types_ | non-inference capability probe input/result (running regardless of `probeMode`; returns optional `sessionMeta` from `session/new` when `_meta` is a plain JSON object; `eachModel: true` also selects each `model` value in the ephemeral session and returns `optionsByModel`; once `session/new` answered, `session/close` and `session/delete` run even after an abort or timeout), probe strategy, steer mode, static or `initialize`-derived `_meta` attachment on session open, and prompt-outcome verification hook reclassifying masked `end_turn` failures with `errorKind` and `threadDisposition` |
| `AcpTransformUpdate` / `AcpUpdateEvent` / `AcpPermissionRequestEvent` / `AcpElicitationRequestEvent` / `AcpElicitationCompleteEvent` | _types_ | update normalizer (`transformUpdate`), live/post-settle `session/update` observer payload (`onUpdate`), permission request payload (`onPermissionRequest`), elicitation request payload (`onElicitationRequest`) with projected form `fields`, `duringActiveTurn`, and shared single-shot `respond()`, and out-of-band `elicitation/complete` notification payload (`onElicitationComplete`) |
| `AcpElicitationCapabilitiesSchema` / `AcpElicitationCapabilities` / `AcpElicitationRequestSchema` / `AcpElicitationRequest` / `AcpElicitationAnswerSchema` / `AcpElicitationAnswer` / `AcpElicitationFormFieldSchema` / `AcpElicitationFormField` / `AcpElicitationFieldOption` / `projectAcpElicitationFormFields` | schemas / _types_ / function | ACP v1 `elicitation/create` capability toggles (`form`/`url`), request/response Zod schemas (`form` and `url` modes, session and request scopes, flat `{ action, content?, _meta? }` answers), and form-schema projection (`projectAcpElicitationFormFields`) sorting numbered prefix keys (`q1, q2, ..., q10`) numerically and folding optional `<id>_other`/`<id>__other` free-text companions into `otherFieldId` |
| `AcpClientInfoSchema` / `AcpClientInfo` / `AcpInitializeResultSchema` / `AcpInitializeResult` / `AcpConfigOptionSchema` / `AcpSessionUpdateSchema` / `AcpSessionUpdate` / `AcpToolLocationSchema` / `AcpToolLocation` / `AcpPlanEntrySchema` / `AcpPlanEntry` / `AcpPromptResult` / `AcpPromptUsage` / `AcpPermissionRequestSchema` / `AcpPermissionRequest` / `AcpPermissionOptionSchema` / `AcpPermissionOption` | schemas / _types_ | loose Zod schemas and typed ACP v1 wire payloads exposed to `sessionMeta`, `transformUpdate`, `onUpdate`, `onPermissionRequest`, and `watchPromptOutcome` (including tool `title`/`kind`/`locations`, meaningful `tool_call_update` progress updates, and `plan`/`plan_update`/`plan_removed` entries) |
| `AcpSessionSummary` | _type_ | a session the agent keeps: id, working directory, title, last update |
| `AcpMcpServerSchema` / `AcpMcpServer` | schema / _type_ | an MCP server as ACP v1 names it: a command with arguments and environment, or an `http`/`sse` URL with headers |
| `ACP_PROTOCOL_VERSION` | constant | `1`; ACP v1 agents answering `protocolVersion >= 1` are accepted while protocol `< 1` and ACP v2 responses carrying `"info"` are refused at hello |
| `acpFakeScenarios` | constant | the conformance scenarios in this dialect, for a scripted agent |

A turn's input is text and images: an image `file` part goes as an `image`
block when the agent declared `promptCapabilities.image`, read through
`resolveFile`. An image the agent did not declare, one over `maxImageBytes`,
or a file that is not an image is refused before anything is sent, never
dropped. `usage_update` arrives as a `context-usage` delta; the answer's
`usage` as `usage`.

OpenCode and custom harnesses are outside the module: an application drives
them itself, or through this leaf when they speak ACP.

---

## `stitchkit/agent-executor/codex`

Codex through `codex app-server` over stdio (default) or RFC 6455
WebSocket-over-Unix-socket (`unix-listen` / `unix-connect`). Evolving.

| Export | Kind | Purpose |
|--------|------|---------|
| `createCodexDriver` / `CodexDriver` / `CodexDriverConfig` | function / _types_ | the driver: `transport` (`stdio`, `unix-listen`, `unix-connect`), `serverArgs`, `wrapCommand` (command wrapper invoked before spawn, e.g. an OS process sandbox), thread policy (`model`, `modelProvider`, `approvalPolicy`, `sandbox`, `developerInstructions`, `runtimeWorkspaceRoots`, `config`), `prepareThread` / `verifyThread` lifecycle hooks, observers (`onNotification`, `onServerRequest`, `serverRequestDelivery` `'external-only' \| 'all'`, `onDisconnect`, and `onObserverError`, which receives every failure of a host callback the driver contained with the name of the option that failed, or `driver:notification` for a failure inside a shared server's own handling), `maxFrameBytes` (WebSocket/stdio frame ceiling), optional `resolveFile` and `maxImageBytes` (default 5 MiB) for turn-input images, `connectControl(input)` for threadless connections, opt-in `openSharedServer(input)` for headless `stdio` multi-thread multiplexing (ADR 0329), approvals and input asked of the host, and multi-bucket limits from `account/rateLimits/read`. Closing a session, a control connection or a shared server on a stdio app-server answers every server request it still holds, and any that arrives while the process stops, as stopped; after an abort or a lost connection nothing is written, and on a Unix-socket transport such a request is left for the TUI |
| `CodexTransportConfig` | _type_ | transport selector: `{ kind: 'stdio' }`, `{ kind: 'unix-listen', socketPath, listenTimeoutMs? }`, or `{ kind: 'unix-connect', socketPath, expectedOwnerUid? }` (resolving symlink chains on parent directories safely across Linux and Darwin) |
| `CodexSession` / `CodexControlClient` / `CodexControlConnection` / `CodexControlConnectInput` / `CodexRpcCallOptions` | _types_ | extended session returned by `open()` and threadless connection returned by `connectControl()`: expose `providerPid`, `userAgent` (from `initialize`), `respond`, `readConfig`, `readThread`, `resumeThread`, `startThreadTurn` (threadless `turn/start` without occupying a local session turn slot), `interruptTurn`, `steerTurn`, `compactThread`, `listThreads`, `listLoadedThreads`, `listCollaborationModes`, `listTurns`, `listItems`, `archiveThread`, `unarchiveThread`, `unsubscribeThread`, `setThreadName`, `updateThreadMetadata`, `revertThread`, `injectItems`, `listMcpServerStatus`, `listSkills`, `listModels`, `readAccount`, and `readRateLimits`, each accepting optional per-call `CodexRpcCallOptions` (`{ timeoutMs?, signal? }`); `CodexSession` also exposes `threadContext`, `startTurn` (returning `CodexTurn`), and non-mutating `forkThread` |
| `CodexSharedServer` / `CodexSharedServerOpenInput` / `CodexSharedServerThreadInput` | _types_ | opt-in headless `stdio` multi-thread server returned by `driver.openSharedServer()` exposing `userAgent` and multiplexing up to `maxThreads` (default `32`, hard cap `256`) independent `CodexSession` instances with per-thread routing and `thread/unsubscribe` cleanup on thread close (refuses `unix-listen` / `unix-connect` fail-closed) |
| `CodexReadThreadParams` / `CodexResumeThreadParams` / `CodexListThreadsParams` / `CodexListLoadedThreadsParams` / `CodexListTurnsParams` / `CodexListItemsParams` / `CodexThreadItemsCursor` / `CodexThreadItemsDeferOutput` / `CodexThreadSortKey` / `CodexThreadSourceKind` / `CodexThreadSourceKindSchema` / `CODEX_THREAD_SOURCE_KINDS` | schemas / constant / _types_ | typed parameters and source-kind vocabulary for `thread/read`, `thread/resume` (`excludeTurns` defaulting to `true` plus policy overrides), `thread/list`, `thread/loaded/list`, `thread/turns/list` (nullable `cursor`), and `thread/items/list` (nullable `cursor`) |
| `CodexThreadIdParams` / `CodexControlStartTurnParams` / `CodexInterruptTurnParams` / `CodexControlSteerTurnParams` / `CodexSetThreadNameParams` / `CodexUpdateThreadMetadataParams` / `CodexThreadGitInfoUpdate` / `CodexRevertThreadParams` / `CodexRevertThreadResult` / `CodexInjectItemsParams` | _types_ | typed parameters and results for thread lifecycle (`archive`, `unarchive`, `unsubscribe`, `compact/start`, `name/set`, `metadata/update`), threadless `turn/start` (`startThreadTurn`), arbitrary-turn `turn/interrupt` (`interruptTurn`), cross-connection `turn/steer` (`steerTurn`), history rollback (`thread/revert` via `revertThread`), and item injection (`thread/inject_items` via `injectItems`) |
| `CodexProtocolError` / `CodexConfigReadResponseSchema` / `CodexConfigReadResponse` / `CodexConfigSchema` / `CodexReadThreadResponseSchema` / `CodexReadThreadResponse` / `CodexResumeThreadResponseSchema` / `CodexResumeThreadResponse` / `CodexCollaborationModesResponseSchema` / `CodexCollaborationModesResponse` / `CodexCollaborationModePresetSchema` / `CodexItemsPageSchema` / `CodexItemsPage` / `CodexThreadItemEntrySchema` / `CodexThreadItemEntry` / `CodexMcpServerStatusPageSchema` / `CodexMcpServerStatusPage` / `CodexMcpServerStatusSchema` / `CodexSkillsListResponseSchema` / `CodexSkillsListResponse` / `CodexModelsPageSchema` / `CodexModelsPage` / `CodexModelSchema` / `CodexModel` / `CodexAccountReadResponseSchema` / `CodexAccountReadResponse` / `CodexAccountSchema` / `CodexAccount` / `CodexRateLimitsResponseSchema` / `CodexRateLimitsResponse` / `CodexRateLimitSnapshotSchema` / `CodexRateLimitWindowSchema` / `CodexThreadsPageSchema` / `CodexThreadsPage` / `CodexLoadedThreadsPageSchema` / `CodexLoadedThreadsPage` / `CodexThreadUnsubscribeResponseSchema` / `CodexThreadUnsubscribeResponse` / `CodexThreadUnsubscribeStatusSchema` / `CodexThreadUnarchiveResponseSchema` / `CodexThreadUnarchiveResponse` / `CodexThreadMetadataUpdateResponseSchema` / `CodexThreadMetadataUpdateResponse` | class / schemas / _types_ | Zod-first loose response DTOs validated at every `CodexControlClient` boundary (preserving unknown extra fields and open future variants while throwing `CodexProtocolError` on malformed payloads) |
| `CodexThreadSchema` / `CodexThread` / `CodexThreadStatusSchema` / `CodexThreadStatus` / `CodexThreadContextSchema` / `CodexThreadContext` / `CodexThreadItemSchema` / `CodexThreadItem` / `CodexTurnsPageSchema` / `CodexTurnsPage` / `CodexListedTurnSchema` / `CodexListedTurn` / `CodexTurnStatusSchema` / `CodexTurnStatus` / `CodexTurnItemsViewSchema` / `CodexTurnItemsView` / `CodexApprovalPolicySchema` / `CodexApprovalPolicy` / `CodexSandboxModeSchema` / `CodexSandboxMode` / `CodexSandboxPolicySchema` / `CodexSandboxPolicy` / `CodexCollaborationModeSchema` / `CodexCollaborationMode` / `CODEX_TOOL_ITEMS` | schemas / constant / _types_ | core Codex protocol schemas and open-variant types (`CodexThreadStatus`, `CodexSandboxPolicy`, `CodexTurnItemsView`, `CodexListedTurn` carrying `itemsView` and `startedAt`/`completedAt`/`durationMs`/`rootTurnId`, plus `CODEX_TOOL_ITEMS`) |
| `parseCodexNotification` / `CodexNotificationParams` / `CodexNotificationMethod` / `CodexParsedNotification` / `CodexNotificationEvent` / `CodexServerRequestEvent` / `CodexServerRequestMethod` / `CodexMcpElicitationMode` | function / constant / _types_ | discriminated parser for all 14 documented Codex server notifications (including quiet lifecycle notifications; returns `null` for unknown methods and throws `CodexProtocolError` on malformed known payloads) plus observer event payloads for notifications and the 5 handled v2 server requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput`, `mcpServer/elicitation/request`, carrying `requestId` and `duringActiveTurn`) |
| `iterateCodexPages` / `IterateCodexPagesOptions` / `IterateCodexPagesResult` / `CodexPageCursorResult` / `findCodexTurnByClientId` / `FindCodexTurnByClientIdParams` | functions / _types_ | bounded cursor pagination helper (empty-string cursor support, repeated-cursor loop protection, `AbortSignal`) and streaming live-connection turn lookup by `clientId` (failing closed on incomplete `itemsView` or page-ceiling exhaustion) |
| `CodexOpenInput` / `CodexOpenForkOptions` / `CodexThreadPolicyOverrides` | _types_ | `open()` input (including opening directly through `thread/fork` via `forkFrom` with `deferGoalContinuation`) and overridable thread policy fields |
| `CodexTurn` / `CodexTurnInput` / `CodexTurnInputPart` / `CodexLocalImageInputSchema` / `CodexLocalImageInput` / `CodexSkillInputSchema` / `CodexSkillInput` / `CodexSteerTurnInput` / `CodexForkThreadOptions` / `CodexForkedThread` | schemas / _types_ | `CodexTurn` (`nativeTurnId` from `turn/start`), per-turn `startTurn` overrides (`cwd`, `model`, fail-closed `modelProvider`, `reasoningEffort`, `collaborationMode`, `approvalPolicy`, `sandboxPolicy`, `runtimeWorkspaceRoots`), ordered text / image / `localImage` (`{ type: 'localImage', path }`) / `skill` (`{ type: 'skill', name, path }`) turn and steer inputs, and `forkThread` options/result (including `deferGoalContinuation`) |
| `CodexUnixSocketError` / `CodexUnixSocketErrorKind` | class / _type_ | typed Unix-socket refusal/transport error distinguishing `endpoint-absent`, `endpoint-not-listening`, `target-refused`, `upgrade-refused`, and `connection-lost` |
| `codexFakeScenarios` | constant | the conformance scenarios in this dialect, for a scripted app-server |
| `codexPlanWindows` / `codexPlanLimits` | functions | unfolds Codex's `account/rateLimits/read` envelope (camelCase or snake_case rollout `token_count`, seconds/ms/ISO `resetsAt`, `plan_type`) or a flat snapshot with a sibling per-model map into `PlanWindow[]` or full `PlanLimits`, retaining account and scoped measurements |

---

## `stitchkit/agent-executor/testing`

| Export | Kind | Purpose |
|--------|------|---------|
| `runAgentEngineConformance` / `AgentEngineConformanceConfig` / `AgentEngineDialectScenarios` | function / _types_ | prove a driver against its dialect's scripted engine: capabilities (what the driver declares is what `info()` reports, declared or not; a declared set matches the schema), text and reconcile, approvals, failures by kind, interrupts (including `interruptDuringApproval`, whose request must close with `request-resolved`, and `requestAfterInterrupt`, which the driver must refuse rather than offer), a request still held when the turn ends (`requestAtTurnEnd`, closed with `request-resolved` before the end) or when the engine dies (`requestThenCrash`), neither left open to the consumer's answer, a dead or garbled engine, unknown records, a dispatch never sent twice, and the session's life: `open` given an aborted signal, or one aborted from `onStartupPhase`, rejects with the signal's reason; an abort in a turn fails its stream with that reason and `respond` and `startTurn` reject with it; `interrupt` after the turn's end, an abort or a close resolves; `close()` in a turn fails the turn, resolves however often it is called and leaves `onStartupPhase` silent. Each of these waits at most 10 s, so a driver that hangs fails by the name of its check — give the test a longer timeout to read it |
| `createReplayExecutorDriver` / `ReplayExecutorDriver` / `ReplayExecutorDriverConfig` | function / _types_ | in-process, zero-subprocess, deterministic replay `AgentEngineDriver` over validated NDJSON transcripts for local dev and e2e tests; emulates any existing `ExecutorEngine` without widening `ExecutorEngineSchema` and provides `inputsFor`, `wasAnswered`, and `assertComplete`; `onObserverError(error, hook)` receives a throwing `onStartupPhase`, as the real drivers' option does |
| `createReplayGate` / `ReplayGate` | function / _type_ | deterministic label-based synchronization gate pausing `{ kind: 'gate', label }` steps until `waitForReached` / `release` without timers; a label is compared without its surrounding whitespace on every call |
| `ExecutorReplayTranscriptSchema` / `ExecutorReplayTranscript` / `ExecutorReplayStepSchema` / `ExecutorReplayStep` / `parseReplayTranscript` / `ParseReplayTranscriptOptions` / `formatReplayTranscript` | schemas / functions / _types_ | strict Zod-validated NDJSON transcript format (bounded by `maxBytes` and `maxSteps`, substituting `<workspace>` placeholders) and round-trip parser/formatter |
| `REPLAY_SCENARIOS` / `unpackReplayScenario` / `replayDialectScenarios` | constant / functions | built-in deterministic scenario presets (`'text-stream'`, `'approval'`, `'user-input'`, `'tool-calls'`, `'rate-limit'`, `'multi-turn'`, `'crash-mid-turn'`) and conformance dialect adapter |
| `createFakeCodexAppServer` / `FakeCodexAppServer` / `FakeCodexAppServerConfig` / `FakeCodexRpcHandler` / `FakeCodexRpcHandlerOutcome` / `FakeCodexRpcErrorOutcome` / `RecordedJsonRpcRequest` | function / _types_ | portable (Bun and Node.js) real Unix-socket WebSocket JSON-RPC fake Codex app-server for integration tests with `createCodexDriver({ transport: { kind: 'unix-connect' } })`: automatic `initialize` handshake, `'hang'` / DTO / RPC error handlers, `requests` recording, `sendNotification`, `sendRequest`, `sendRaw`, `disconnect()`, and idempotent `close()`; a server `error` after startup drops the connected clients, rejects their pending `sendRequest` calls and makes every later send throw with that error as `cause` |
| `createStubCodexControlClient` / `createStubCodexControlConnection` / `createStubCodexSession` / `createStubCodexSharedServer` / `createStubCodexTurn` / `createStubAgentEngineTurn` / `createStubAcpSession` / `StubOverrides` / `StubAgentEngineTurnOverrides` / `StubCodexTurnOverrides` | functions / _types_ | fail-loud typed consumer stub factories (`exactOptionalPropertyTypes: true`-safe `StubOverrides<T>`, no-op `close()`, unexpected-call throws on unset methods); `createStubCodexSharedServer` declares the capabilities `createCodexDriver()` declares on its shared server |
| `makeExecutorDelta` / `ExecutorDeltaInput` / `makeCodexNotificationEvent` / `CodexNotificationEventOverrides` / `makeCodexThreadFixture` | functions / _types_ | schema-validated fixture factories for `ExecutorDelta`, `CodexNotificationEvent`, and `CodexThread` |
| `FakeEngineScenarioSchema` / `FakeEngineScenario` / `FakeEngineStepSchema` / `FakeEngineStep` | schemas / _types_ | a scripted engine turn in any dialect: expect, emit, delay, crash, exit |
| `runFakeClaudeEngine` | function | play a scenario as Claude Code does on `stream-json` — the engine side of a Claude-dialect conformance test |

This entrypoint declares no optional peer: a Codex or ACP driver's tests import it without
`@anthropic-ai/claude-agent-sdk` installed, with `skipLibCheck: false`.

---

## `stitchkit/agent-executor/testing/claude-sdk`

The testing kit's Claude Agent SDK half. Its declarations name the types of the optional peer
`@anthropic-ai/claude-agent-sdk`; it runs without the SDK. Evolving.

| Export | Kind | Purpose |
|--------|------|---------|
| `createFakeClaudeSdkQuery` / `FakeClaudeSdkQueryConfig` / `FakeClaudeSdkQueryHarness` / `FakeClaudeSdkRunController` / `FakeClaudeSdkScriptedTurn` / `FakeClaudeSdkRecordedCall` | function / _types_ | scripted multi-turn in-process `ClaudeSdkQuery` harness over real `createClaudeSdkDriver` supporting `canUseTool` via `askPermission`, live control call recording, optional experimental usage attachment, and non-inference `probeCapabilities` |
| `createStubClaudeSdkSession` | function | fail-loud typed `ClaudeSdkSession` stub taking `StubOverrides<ClaudeSdkSession>` from `stitchkit/agent-executor/testing`: no-op `close()`, unexpected-call throws on unset methods |

---


---

## `stitchkit/agent-runtime/postgres`

The agent store on Postgres, over the application's own client: the store
opens its transactions through `transaction`, runs them SERIALIZABLE and
retries a serialization conflict, and runs statements through `query`. It
imports no client. Evolving.

| Export | Kind | Purpose |
|--------|------|---------|
| `createPostgresAgentRuntimeStore` | function | the store, the conversation reader and the companion host — `{ store, conversations, host }` — over `{ transaction, query, prefix?, createTables?, maxAttempts? }` |
| `createPostgresAgentRuntimeStoreDriver` | function | the normalized driver alone, for a caller who wraps it before `createAgentRuntimeStore` |
| `postgresAgentRuntimeStoreDdl` | function | the version-1 tables and indexes under a prefix, for a migration that owns the schema (`createTables: false`) |
| `PostgresAgentRuntimeStore` / `PostgresAgentRuntimeStoreConfig` | _types_ | the store handle and its configuration |
| `isRetryablePostgresConflict` / `postgresErrorState` | functions | extract a Postgres SQLSTATE through error/cause/adapter chains and recognize retryable serialization/deadlock/commit conflicts (`40001`, `40P01`, `P2034`, `P2010`, `TransactionWriteConflict`) without importing a database client |
| `PostgresQuery` / `PostgresSqlParameter` | _types_ | one statement with `$1…$n` parameters in the caller's transaction — shared with `stitchkit/sync/postgres` |

---

## `stitchkit/agent-runtime/sqlite/bun`

Bun built-in SQLite persistence. The entrypoint imports `bun:sqlite` and is not
loaded by the neutral, browser or Node runtime surfaces.

| Export | Kind | Summary |
|--------|------|---------|
| `createBunSqliteAgentRuntimeStore` | function | open an owned Bun SQLite connection, initialize/validate the schema, migrate older versions transactionally and return `{ store, conversations, host, optimizeSearchIndex, close }` |
| `BunSqliteAgentRuntimeStoreConfig` | _type_ | database filename plus optional create and initialization policies |
| `createSqliteAgentRuntimeStore` | function | build the normalized store over an injected synchronous SQLite boundary |
| `initializeAgentRuntimeSqlite` | function | initialize or validate only StitchKit's namespaced SQLite schema |
| `SqliteDatabase` / `SqliteStatement` / `SqliteValue` | _type_ | minimal runtime-neutral synchronous SQLite boundary |
| `SqliteAgentRuntimeStore` / `SqliteAgentRuntimeStoreConfig` / `SqliteSearchIndexOptimizeOptions` | _type_ | durable store handle — `store`, `conversations`, `host`, `optimizeSearchIndex({ maxPages? })`, `close` — owned connection lifecycle, bounded FTS5 compaction options, initialization policy, and the companion host every companion takes |

---

## `stitchkit-tui`

Separate optional evolving Bun/OpenTUI package over a caller-composed headless harness.

| Export | Kind | Summary |
|--------|------|---------|
| `defineAgentTui` | function | typed config for title, `theme` (a `TerminalPalette` override) and `themeMode`, status rows, model catalog, context, commands, runtime bundle and optional host-evidenced recovery policy; the default never requeues acquired effects |
| `runAgentTui` | function | start one fresh durable conversation and terminal controller, recover durable work and publish its authenticated local session; `initialConversationId` is an explicit resume override; it closes the session and exits the process on Ctrl-C and every signal OpenTUI catches unless `exitSignals: []` |
| `defineTuiCommand` / `resolveTuiCommand` | function | typed composable slash-command registry; unknown slash input remains an ordinary model prompt |
| `createAgentTuiController` | function | single admission, selection, approval, interruption and conversation-switch owner over the harness |
| `startAgentTuiSessionHost` / `createAgentTuiClient` | function | authenticated mode-`0600` Unix-socket host/client for status, submit and interrupt through that controller |
| `listAgentTuiSessions` | function | discover live local terminal session IDs and their current conversation |
| `createAgentTuiComposer` / `navigateAgentTuiHistory` | function | multiline draft and reversible prompt-history state |
| `defaultAgentTuiStatusLine` / `AgentTuiStatusLineFormatter` | function / _type_ | terminal-native default rows and a host formatter over model capacity, durable snapshot, activity, workspace and local identities; `statusLine: false` hides the rows |
| `createAgentTuiDiagnosticRecorder` / `AgentTuiDiagnosticEventSchema` | function / schema | bounded per-session metadata journal that rejects prompt, reasoning, tool-input and provider-cause payloads before disk admission |

The `stitchkit-agent` binary runs React's production build unless `NODE_ENV` says otherwise and loads `stitchkit.agent.ts` by default and also exposes `sessions`,
`status`, `send` and `interrupt`. `--workspace` addresses a host outside the caller's cwd,
`send --idempotency-key` accepts caller-owned retry identity, and `interrupt` defaults to the
active run returned by `status`. Session descriptors and sockets are local control credentials,
not a remote API.
Interactive `/resume` and `/sessions` open the durable conversation picker. `/clear` creates a new
conversation and keeps the previous one available there; it is not a viewport-only operation.
The slash palette owns its highlighted selection: Up/Down move it, Tab completes it, Enter runs
the exact command and Escape dismisses it. Partial input is never submitted while the palette is
active; unknown slash text with no match remains an ordinary model prompt.

### `stitchkit-tui/core`

Renderer-neutral state only. This entrypoint imports neither React/OpenTUI nor the agent runtime.

| Export | Kind | Summary |
|--------|------|---------|
| `createTerminalCollection` / `reduceTerminalCollection` | function | identity-stable live collection selection, reconciliation, windowing and resize |
| `createTerminalFeedViewport` / `reduceTerminalFeedViewport` | function | generic follow-tail, history anchoring, unseen and bounded visible-range state |
| `createTerminalPaneState` / `reduceTerminalPaneState` | function | bounded split-pane focus, resize and single-pane collapse |
| `createTerminalCommandPalette` / `terminalCommandMatches` | function | bounded command filtering and keyboard selection over a collision-validated registry |
| `resolveExactTerminalCommand` / `validateTerminalCommands` | function | exact dispatch and fail-closed name/alias validation |
| `createTerminalOperationState` / `reduceTerminalOperationState` | function | confirmation and single-pending-operation lifecycle |
| `createTerminalTable` / `reduceTerminalTable` / `projectTerminalTable` | function | live table: typed columns, rows validated on entry, sort with key tie-break and missing values last, tree expansion pruned to present rows, filter on displayed text, selection kept across data; a row's `tone` and a column's `tone(value, row)` colour state |
| `layoutTerminalTableColumns` / `formatTerminalTableCell` / `visibleTerminalTableRows` / `terminalTableTreePrefix` | function | fixed and flexible column widths, `—` for missing values, the virtualized window, tree indentation |
| `createTerminalList` / `reduceTerminalList` / `visibleTerminalListLines` | function | picker with sections, fuzzy query with title highlight ranges, multi-select, disabled items and "more above/below" counts |
| `createTerminalForm` / `reduceTerminalForm` / `readTerminalForm` / `terminalFormFieldsFromJsonSchema` | function | typed fields (text, secret, number, integer, boolean, choice, JSON) from a JSON Schema, relative text edits, validation on leave and submit |
| `createTerminalTabs` / `reduceTerminalTabs` | function | tabs with badges, wrap-around movement, digit selection and reconcile that keeps the selected tab |
| `createTerminalNavigation` / `reduceTerminalNavigation` / `terminalBreadcrumbs` | function | screen stack keeping each level's state, root never popped |
| `createTerminalFocus` / `reduceTerminalFocus` | function | focus ring plus layers that take the keyboard and give it back |
| `createTerminalNotices` / `reduceTerminalNotices` / `nextTerminalNoticeExpiry` | function | bounded toasts on a caller clock, replaced by id |
| `createTerminalTimeSeries` / `appendTerminalSample` / `sampleTerminalTimeSeries` | function | time window bounded by duration and sample count, value-in-force sampling with explicit gaps |
| `terminalBrailleChart` / `terminalSparkline` / `terminalTimeAxis` / `terminalChartScale` | function | multi-series braille line or area chart as toned runs, sparkline, time axis |
| `terminalMeter` / `layoutTerminalMeterGrid` | function | eighth-block bar toned by thresholds, unmeasured as muted; column-major core grid |
| `terminalProgress` / `terminalSpinnerFrame` / `terminalIndeterminateBlock` / `formatTerminalDuration` | function | ratio, rate and ETA only when knowable; spinner frames; indeterminate bar; elapsed time |
| `defineTerminalKeymap` / `matchTerminalKey` / `fitTerminalKeyHints` | function | conflict-checked bindings that both answer keys and draw a footer fitted to the width |
| `terminalTableKeymap` / `terminalTableKey` / `terminalTabsKeymap` / `terminalTabsKey` | function | htop-style table bindings and tab bindings as keymaps |
| `matchTerminalSearch` / `searchTerminalItems` / `terminalHighlightRuns` | function | multi-word fuzzy match with ranges, stable ranking, highlight runs |
| `sanitizeTerminalText` / `terminalTextWidth` / `truncateTerminalText` / `fitTerminalText` / `wrapTerminalText` | function | strip escape and control sequences; measure, cut, pad and wrap by terminal cells |
| `terminalTextEdit` / `applyTerminalTextEdit` | function | one-line edits as relative actions, so fast input is never lost |
| `terminalJsonLines` / `layoutTerminalDetails` | function | toned, sanitized JSON lines; aligned key/value pairs |
| `terminalPalettes` / `resolveTerminalPalette` / `TerminalPalette` / `TerminalTone` | value / function / _type_ | one semantic palette (surfaces plus `primary`, `muted`, `accent`, `success`, `warning`, `danger`) for dark and light terminals |
| `terminalLabelsEn` / `TerminalLabels` | value / _type_ | every word the widgets draw, in English; another language is an object of the application |

### `stitchkit-tui/widgets`

OpenTUI React widgets over the core state. React, `@opentui/core` and `@opentui/react` are peers;
this entrypoint never loads `stitchkit`.

| Export | Kind | Summary |
|--------|------|---------|
| `TerminalAppShell` / `TerminalPanel` / `TerminalStatusBar` / `TerminalKeyHints` | component | breadcrumbs, status lines, body, fitted key hints and toast overlay; titled rounded panels with a focus frame |
| `TerminalTable` | component | virtualized live table with header sort marks, tree, filter line and htop keys; row and cell tones in the palette, bold or dim where colour is missing |
| `terminalToneAttributes` | function | the text attribute that carries a tone without colour: `danger` and `warning` bold, `muted` dim |
| `TerminalList` | component | sections, fuzzy search line with highlights, `›` cursor, meta, badges, multi-select, description |
| `runTerminalApp` / `RunTerminalAppOptions` / `RunningTerminalApp` | function / _type_ | start an application: renderer, theme and labels providers, the error boundary, and an exit with 128 + signal after `onClose` on Ctrl-C and every signal OpenTUI catches — a closed window leaves no orphan |
| `TerminalErrorBoundary` / `TERMINAL_EXIT_SIGNALS` / `TerminalExitSignal` | component / value / _type_ | draws a render error and its stack in place of the screen, where OpenTUI's own boundary renders nothing under production React |
| `TerminalForm` | component | fields edited in place, cycling choices, masked secrets, inline errors; a form without fields says so and submits `{}` on Enter |
| `TerminalTextView` / `TerminalJsonView` | component | pager over sanitized wrapped text or toned JSON |
| `TerminalMeter` / `TerminalMeterGrid` / `TerminalChart` / `TerminalSparkline` | component | htop meters and core grid; btop braille charts with axis |
| `TerminalTabs` / `TerminalDialog` / `TerminalSpinner` / `TerminalProgressBar` / `TerminalAsyncView` / `TerminalDetails` / `TerminalNotices` / `TerminalHelp` | component | views, confirmation, loading, progress, async states, details, toasts, key help |
| `TerminalThemeProvider` / `useTerminalPalette` / `useTerminalThemeMode` | component / hook | palette from the terminal's reported background (`auto`) or a fixed mode |
| `TerminalLabelsProvider` / `TerminalFocusProvider` / `useTerminalFocused` | component / hook | product language and shared focus |

The `stitchkit-tui-gallery` binary shows every widget live.

### `stitchkit-tui/build`

Build-time only; imports Bun and no React.

| Export | Kind | Summary |
|--------|------|---------|
| `compileTerminalApp` / `CompileTerminalAppOptions` | function / _type_ | one standalone executable for any Bun compile target, from any machine, with React's production build defined |
| `terminalNativePlugin` / `TerminalNativePluginOptions` | function / _type_ | the `Bun.build` plugin behind it: the target's `@opentui/core-<os>-<arch>` at the pinned version from the registry, verified against `bun.lock`; other platforms' packages throw; musl refused |
| `terminalNativeTarget` / `TerminalNativeTarget` | function / _type_ | the native package a compile target needs |

### `stitchkit-tui/testing`

| Export | Kind | Summary |
|--------|------|---------|
| `renderTerminalTest` / `TerminalTestScreen` / `TerminalTestOptions` | function / _type_ | a screen inside the kit's providers on a test terminal; `press`, `type`, `burst`, `advance`, `waitForText`, `resize` run inside React's `act` and wait out a lone Esc |
| `TerminalTestKey` / `TerminalTestModifiers` | _type_ | the mock input's key names and modifiers |

## `stitchkit/agent-runtime/sqlite/node`

Node 22.5+ built-in SQLite persistence. It shares the schema and semantics of
the Bun leaf but imports only `node:sqlite`.

| Export | Kind | Summary |
|--------|------|---------|
| `createNodeSqliteAgentRuntimeStore` | function | open an owned Node `DatabaseSync`, initialize/validate the schema, migrate older versions transactionally and return `{ store, conversations, host, optimizeSearchIndex, close }` |
| `NodeSqliteAgentRuntimeStoreConfig` | _type_ | database filename plus optional read-only and initialization policies; read-only requires an initialized schema |
| `createSqliteAgentRuntimeStore` / `initializeAgentRuntimeSqlite` | function | shared normalized adapter and namespaced schema lifecycle |
| `SqliteDatabase` / `SqliteStatement` / `SqliteValue` | _type_ | minimal runtime-neutral synchronous SQLite boundary |
| `SqliteAgentRuntimeStore` / `SqliteAgentRuntimeStoreConfig` / `SqliteSearchIndexOptimizeOptions` | _type_ | durable store handle — `store`, `conversations`, `host`, `optimizeSearchIndex({ maxPages? })`, `close` — owned connection lifecycle, bounded FTS5 compaction options, initialization policy, and the companion host every companion takes |

## `stitchkit/observability`

Server-only. The audit layer one level above the raw hooks — W3C trace context,
an `AsyncLocalStorage` request context, payload sanitisation and a normalised
audit event. See the [Observability guide](../guide/observability.md).

### Events

| Export | Kind | Summary |
|--------|------|---------|
| `createObservability` | function | configure framework-owned request completion and canonical tool event sinks — [guide](../guide/observability.md#createobservability) |
| `auditChanges` | function | the sink `filter` most projects write themselves — drops `GET`/`HEAD`/`OPTIONS`, keeps `401`/`403` whatever the verb, keeps an unrecognised verb |
| `createSpooledSink` / `SpooledSink` / `SpooledSinkConfig` / `SpoolRecovery` | function / _types_ | spool the row to an append-only file before the store, replay what a previous process left undelivered (`recover()`), and redeliver spooled rows in the same process via bounded single-flight auto-drain once the store accepts a write again plus explicit `flush(): Promise<SpoolRecovery>` — at least once, keyed on `spanId`; `recover()` reads the file line by line, and a debt over `maxFileBytes` goes to `<path>.<ms>.overflow`, named by `SpoolRecovery.quarantined` and reported as `SPOOL_QUARANTINED`, so new records still spool; a file that cannot be read sets `unread: true` and reports `SPOOL_UNREADABLE` with its `cause`, never `{ replayed: 0, failed: 0 }`; a row past `maxPendingEntries` or `maxFileBytes` that the store also refuses rejects `write` with `SPOOL_UNSPOOLED` (store error as `cause`) and `onSpoolError` reports `SPOOL_FULL` (ADR 0323) |
| `createDimensionsProjector` / `DimensionsProjector` / `DimensionsProjectorConfig` / `ProjectedDimensions` | function / _type_ | typed request/result/error attribution projected into the existing request context |
| `DimensionCollision` / `SetRequestDimensionsOptions` | _type_ | explicit overwrite, preserve or error policy for dimension keys |
| `createBoundedLogger` | function | decorate a `StitchLogger` with request context, shared sanitisation, redaction and total bounds; returns `StitchLogger<unknown>` — an `Error` passed as the data is written under `err`, any other non-plain value under `value` |
| `DEFAULT_REDACT_PATHS` | constant | baseline credential/token paths added to the sanitizer's sensitive-key policy |
| `createJsonLogger` | function | the process journal: one JSON line per call in pino's shape (numeric `level`, epoch `time`, `msg`) on standard output, through `createBoundedLogger` — an `Error` in any field, or passed as the data itself (under `err`), keeps name, message, stack and cause; secrets masked; `level` threshold, static `fields`, injectable `write`, `format: 'pretty'` for a terminal, `stderrFrom` to route by level |
| `JsonLoggerOptions` / `JsonLogLevel` / `JSON_LOG_LEVELS` | _type_ / constant | the bounded-logger options plus `level`, `fields`, `format` (`json` default, `pretty`), `write` or `stderrFrom` (one of the two), `now`, `repeat`; pino's numbers `debug` 20 … `error` 50, which a line reader matches on; `sensitiveValues` masks exact secrets in every string |
| `repeatLimited` / `RepeatLimitOptions` / `DEFAULT_REPEAT_WINDOW_MS` / `DEFAULT_REPEAT_MAX_KINDS` | function / _type_ / const | bounded per-kind repeat suppression for `warn`/`error`: a kind is the level, the message with numbers as `#`, the stable data fields with every number as `#`, and the `name` and `code` of `cause` and `error` (their `message` too, unless it names the code as a system error's `ENOENT: …, open '/path'` does); `kindOf(level, message, data)` replaces all but the level, for a string field such as a path; the suppressed count is written as `repeatedSinceLastWrite` at the end of its window, with the next entry of the kind, or on LRU eviction (`info`/`debug` pass through unthrottled) |
| `secretValuesFromEnv` / `SecretValuesOptions` | function / _type_ | every secret an environment holds, for `sensitiveValues`: variables named as a token, secret, key, password or credential, the password and secret query values in any URL variable, each URL-encoded too, longest first; values under `minLength` (8) skipped |
| `BoundedLoggerBounds` / `BoundedLoggerOptions` | _type_ | per-value and total record ceilings (`stringLengthByKey` raises the string bound for named keys such as `stack`) plus sink/redaction configuration |
| `RequestEvent` | _type_ | the normalised audit event handed to the sink; opt-in HTTP cancellation rows carry `outcome: 'cancelled'` |
| `runUnitOfWork` / `RunUnitOfWorkOptions` | function / _type_ | run work that did not arrive over a transport — an agent loop, a scheduled broadcast — inside one context, with the same completion record a request gets |
| `RequestContextKind` | _type_ | `'request'` \| `'job'` — what the row describes, written on every event so a filter never has to read it off an absent `method` |
| `ObservabilityConfig` | _type_ | independent request and tool sink configuration |
| `Observability` | _type_ | `{ request?, toolCall, getStatus(), flush(bound?): Promise<boolean>, close(bound?) }` with bounded sink lifecycle |
| `ObservabilityDrainBound` | _type_ | `timeoutMs` and/or `signal` limiting how long `flush`/`close` wait; the wait ends, outstanding writes do not |
| `ObservabilitySinkStatus` | _type_ | immutable counters for one bounded request/tool sink |
| `ObservabilityStatus` | _type_ | per-surface plus aggregate operational snapshot |
| `ObservabilityDrainReport` | _type_ | final closed/drained snapshot, `durationMs` (the shared drain's age, not this call's wait), and `drained` — read from the counters, `false` only when `total.pending + total.preparing` is nonzero |
| `ObservabilitySinkStatusSchema` / `ObservabilityStatusSchema` / `ObservabilityDrainReportSchema` | schema | runtime schemas for status/report integration boundaries |
| `RequestEventSinkConfig` | _type_ | `write`, filter/sanitisation, `maxPending`, `onSinkError` and `onDrop` |
| `RequestObservabilityConfig` | _type_ | request sink plus opt-in payload capture of an admitted JSON body (`payloadMaxBytes` bounds the body read, `payloadTruncated` marks a cut one) and default-off `includeCancelled` rows |
| `SinkDropReason` | _type_ | `'capacity' \| 'closed'` |
| `SinkError` | _type_ | isolated sink/projection failure and optional event |
| `SinkDrop` | _type_ | rejected event, reason and current pending count |
| `HttpRequestCompletion` | _type_ | the single framework-owned HTTP outcome, including optional neutral cancellation, projected to logging and request events |
| `HttpRequestObserver` | _type_ | server-facing projection consumed by `HandlerConfig.observability` |

### Request context

| Export | Kind | Summary |
|--------|------|---------|
| `WrapRequestContextOptions` | _type_ | options for `wrapInRequestContext` |
| `wrapInRequestContext` | function | run a fetch handler inside a request context — [guide](../guide/observability.md#request-context) |
| `getRequestContext` | function | the active request context |
| `getTraceId` | function | the active trace id — pass as `traceId` to `createServer` |
| `getUserId` | function | the active user id, once auth has resolved it |
| `setRequestUser` | function | attach the resolved user to the active context |
| `setRequestEndpoint` | function | attach the resolved endpoint identity to the active context |
| `setRequestDimensions` | function | attach custom audit dimensions to the active context |
| `setRequestError` | function | record the error outcome on the active context |
| `runWithRequestContext` | function | run a function inside a given context |
| `RequestContext` | _type_ | the per-request record |

### Trace context

| Export | Kind | Summary |
|--------|------|---------|
| `resolveTraceContext` | function | the trace for a request — `traceparent` continued or fresh |
| `resolvePropagationContext` | function | continue bounded MCP/W3C propagation metadata with optional ambient fallback |
| `parseTraceparent` | function | parse a `traceparent` header |
| `formatTraceparent` | function | render a `traceparent` header value |
| `createTraceContext` | function | a fresh root trace |
| `childSpan` | function | a child span of a parent trace |
| `TraceContext` | _type_ | `{ traceId, spanId, parentSpanId?, tracestate?, baggage? }` |

### Sanitisation

| Export | Kind | Summary |
|--------|------|---------|
| `sanitizePayload` | function | redact secrets and cap size — [guide](../guide/observability.md#sanitisation) |
| `redact` | function | mask secret-named keys and secrets recognised by shape in every string — the secret half of a bot token, a password in an address, a query parameter named as a secret; drop binary blobs; an error keeps its own fields (`error_code`, `parameters`), a class instance on one is named, not written |
| `truncatePreview` | function | cap a value by serialised size |
| `measureSize` | function | item count + byte size of a result |
| `JsonValue` | _type_ | a JSON-serialisable value |
| `SanitizeOptions` | _type_ | tuning for `redact` / `sanitizePayload` — `maxStringLengthByKey` bounds a named key wherever it sits without changing the record-wide bound |
| `SizeMeasure` | _type_ | the result of `measureSize` |

### Windowed event-loop delay

| Export | Kind | Summary |
|--------|------|---------|
| `createEventLoopDelayMonitor` | function | sliding-window event-loop delay monitor over lazy `perf_hooks.monitorEventLoopDelay` with O(1) ring buffer, Node empty-histogram and Bun `p99 <= max` guards, and `unref()` bucket timer (→ [ADR 0312](../decisions/0312-daemon-reloader-event-loop-delay-and-lock-diagnosis.md)) |
| `EventLoopDelayMonitor` / `EventLoopDelayMonitorOptions` / `EventLoopDelaySnapshot` / `EventLoopDelayHistogram` / `EventLoopDelayClock` | _types_ | monitor handle, options, windowed `p99Ms`/`maxMs` snapshot, structural histogram and injectable clock |
| `DEFAULT_EVENT_LOOP_DELAY_WINDOW_MS` / `DEFAULT_EVENT_LOOP_DELAY_BUCKET_MS` / `DEFAULT_EVENT_LOOP_DELAY_RESOLUTION_MS` / `MAX_EVENT_LOOP_DELAY_BUCKETS` | const | default 5 min window, 10 s bucket, 20 ms resolution and 3,600 bucket cap |

---

## `stitchkit/remote`

Peer-free remote implementation boundary. Importing it does not load the MCP
SDK, `ai`, or other optional tool peers, so it is safe in a thin CLI bundle.

| Export | Kind | Summary |
|--------|------|---------|
| `implementRemote` | function | bind a contract to a remote HTTP API — [guide](../guide/mcp-and-agents.md#proxying-a-remote-api--implementremote) |
| `ImplementRemoteOptions` | _type_ | optional argument-rewrite hook for `implementRemote` |

---

## `stitchkit/tools`

Server-only, and imported without any optional peer: the transport-neutral tool layer —
the registry, tool names and manifest, runtime tools, native tools, the invoker, the OAuth
provider and the durability engine. An application that serves its operations over HTTP and
CLI lists its tool names here with neither MCP nor the AI SDK installed. The adapters that
need a peer have their own subpaths: [`stitchkit/tools/mcp`](#stitchkittoolsmcp) and
[`stitchkit/tools/toolkit`](#stitchkittoolstoolkit) (the MCP server SDK only, free of `ai`), and
[`stitchkit/tools/agent`](#stitchkittoolsagent) (the `ai` peer). → ADR 0284, ADR 0338.

| Export | Kind | Summary |
|--------|------|---------|
| `mountAgentTools` | function | project contract services and runtime tools into a peer-free `AgentToolSet` — the single contract-to-agent projection executed by `stitchkit/agent-runtime` and adapted by `mountAgent` (→ ADR 0336) |
| `defineAgentTool` | function | define one standalone peer-free `AgentTool` from a Zod input schema without importing any external SDK |
| `DefineAgentToolConfig` | _type_ | declarative configuration (`input`, optional `output`, `description`, `strict`, `cacheControl`, `providerOptions`, `flattenUnionInput`, `needsApproval`, `needsInput`, `onInputAvailable`, `toModelOutput`, `execute`) for `defineAgentTool` |
| `AgentToolInputPromptSchema` / `AgentToolInputPrompt` / `AgentInputQuestion` / `AgentInputOption` / `AgentInputAnswer` | schema / _types_ | peer-free structured user-input prompt schema and shared question/option/answer types returned by `AgentTool.needsInput` and delivered on `AgentToolCall.userInput` ([ADR 0351](../decisions/0351-headless-agent-harness-respond-input.md)) |
| `AgentTool` / `AgentToolSet` / `AgentToolCall` / `AgentToolParseResult` / `AgentToolInputAvailableOptions` / `AgentToolToModelOutputOptions` | _types_ | peer-free executable agent tool contract, map, invocation context (`toolCallId`, `messages`, `abortSignal`, `durability`, `reportProgress`, `userInput`), parse verdict and callback option shapes |
| `AgentMountConfig` / `AgentContext` | _types_ | configuration and context map shared by `mountAgentTools` and `mountAgent` |
| `AgentToolModelOutput` | _type_ | peer-free model-facing text/JSON/content output returned by `present.agent` and `AgentTool.toModelOutput` (non-deprecated `{ type: 'file', data, mediaType }` parts) |
| `defineRuntimeTool` | function | define one validated pathless operation for explicit MCP, Agent and/or CLI surfaces — [guide](../guide/mcp-and-agents.md#pathless-runtime-tools-and-multimodal-results) |
| `createRuntimeToolFactory` | function | bind shared identity and Zod-validated per-call context for runtime tools — [guide](../guide/mcp-and-agents.md#pathless-runtime-tools-and-multimodal-results) |
| `createToolInvoker` | function | compile an exposure-aware in-process dispatcher over the canonical tool runner; use `stitchkit/tools/invoker` or `stitchkit/tools`, both peer-free — [guide](../guide/mcp-and-agents.md#in-process-calls--createtoolinvoker) |
| `mountViewFile` | function | a native multimodal "view file" MCP tool |
| `resolveMedia` | function | resolve a media reference for a tool result |
| `listToolNames` | function | every contract/runtime tool name with origin, identity and transports — for stable snapshots — [guide](../guide/mcp-and-agents.md#pinning-tool-names--listtoolnames) |
| `listContractToolNames` | function | the same listing straight from contracts — no handlers or stub services needed |
| `describeToolCatalog` | function | inspect the exact model-facing names, source identities, schema byte sizes and deferred state; an explicit total byte budget fails closed |
| `ToolCatalogConfig` / `ToolCatalogEntry` | _type_ | catalog source, transport, optional explicit schema budget and one inspectable result row |
| `RuntimeToolDefinition` | _type_ | heterogeneous registration of pathless operations in `runtimeTools: [...]`; an inline handler is contextually typed by the parsed object, a definition constructed with its own schema registers unchanged, and the runner validates input before the handler |
| `RuntimeToolDefinitionBase` | _type_ | common name, identity, input, exposure and MCP metadata fields |
| `RuntimeToolDefinitionWithOutput` | _type_ | the one neutral construction: identity, schemas and a handler typed from them; the fourth type argument names the adapter's `present` extension (`RuntimeToolPresenters<…>` here, `RuntimeMcpToolPresenters<…>` on `stitchkit/tools/mcp`, none by default) |
| `RuntimeToolDefinitionWithoutOutput` | _type_ | the same construction with a void handler and no presentation callbacks |
| `RuntimeToolFactory` | _type_ | identity/context-bound runtime-tool definition factory |
| `RuntimeToolFactoryConfig` | _type_ | factory service identity and context schema |
| `RuntimeToolFactoryDefinitionWithOutput` | _type_ | factory-authored runtime tool with a validated output schema |
| `RuntimeToolFactoryDefinitionWithoutOutput` | _type_ | factory-authored void runtime tool without presenters |
| `RuntimeToolFactoryHandlerContext` | _type_ | parsed factory context plus parsed tool input |
| `RuntimeToolFactoryIdentityFields` | _type_ | per-tool action, semantic method, optional `effect?` and optional identity metadata |
| `RuntimeToolIdentity` | _type_ | `{ serviceName, action, scope?, method, effect?, meta? }` for runtime lifecycle/audit and repeatable-read derivation (`readOnlyHint` → `effect: 'write'` → `effect: 'read'` → `GET`, guarded by `destructiveHint !== true`) |
| `RuntimeToolHandlerContext` | _type_ | runtime context with the definition's parsed input |
| `RuntimeToolOutput` | _type_ | output inferred from a runtime tool's optional Zod schema |
| `RuntimeToolPresenters` | _type_ | optional MCP and peer-free `present.agent` (`AgentToolModelOutput`) presentation callbacks |
| `RuntimeMcpPresentation` | _type_ | MCP content/metadata result without framework-owned `structuredContent` or `isError` |
| `RuntimeMcpInput` | _type_ | typed accepted multi-round input for an opted-in runtime tool |
| `OAuthClientRegistrationConfig` | _type_ | deterministic pre-registered → CIMD → explicit-DCR client resolution |
| `CimdClientMetadata` | _type_ | validated Client ID Metadata Document |
| `CimdClientMetadataFetcher` | _type_ | injectable secure network boundary for metadata loading |
| `CimdFetchResponse` | _type_ | bounded metadata fetch result passed across the injectable network boundary |
| `CimdFetchPolicy` | _type_ | CIMD timeout, redirect and size limits |
| `CimdCachePolicy` | _type_ | bounded HTTP-aware cache policy: separate positive/negative pools (`maxEntries`), per-client and server-wide resolution rate limits (`maxResolutionsPerClient` / `maxResolutions` per `resolutionWindowMs`) |
| `CimdCacheEvent` | _type_ | observable CIMD cache hit, miss, revalidation and eviction event |
| `createSecureClientMetadataFetcher` | function | production HTTPS, DNS/IP-pinned CIMD fetcher |
| `AgentToolRegistry` / `AgentToolRegistryBuilder` / `AgentToolRegistryInput` | _type_ | the composed runtime surface and its builder: declared defaults, `replace`/`disable` by name, and the exact `{ tools, names }` a mount receives |
| `defineToolRegistry` | function | compose runtime tools over one declared default set; an unknown `replace`/`disable` name is refused instead of silently leaving the default in place |
| `ToolExtend` | _type_ | extra-args extension for `mountMcp` / `mountAgent` |
| `ToolAccess` / `ToolGate` / `ToolOpenReason` | _types_ | mandatory mount-time access policy: `{ gate: ToolGate }` (with required `beforeHandle`), explicit `{ open: 'public' \| 'local-operator' \| 'remote', afterHandle? }`, or `{ inspect: true }` (read-only surface inspection: mounts schemas/catalog/help while refusing every tool invocation fail-closed with `FORBIDDEN` before extensions, hooks, durability, auth or multi-round handlers) |
| `ToolLifecycle` | _type_ | `beforeHandle` / `afterHandle` hooks composed into a `ToolGate` via `composeToolLifecycle` |
| `ToolExecutionControlReason` | _type_ | internal managed-execution stop reason: stale run or requested interruption |
| `ToolExecutionControlError` | class | control-flow error used to unwind a superseded managed tool call without presenting it as a model-facing tool failure |
| `isToolExecutionControlError` | function | narrow an unknown thrown value to the managed execution control error |
| `ToolOperation` | _type_ | executable path-free operation shape shared by contract and framework-native runners |
| `ToolCallHooks` | _type_ | object-shaped `beforeToolCall` / `afterToolCall` / `onToolError` observability hooks; the raw thrown value reaches the last two as `error` ([guide](../guide/observability.md#the-cause-behind-a-failed-tool-call)) |
| `BeforeToolCallOptions` | _type_ | `{ toolName, args, context, endpoint }` passed before execution |
| `AfterToolCallOptions` | _type_ | completed call options plus `{ result, durationMs, error? }` |
| `ToolErrorOptions` | _type_ | `{ toolName, error, context, endpoint }` for a thrown handler-path value |
| `ErrorHintFn` | _type_ | `(toolName, errorCode) => string \| null` — a per-tool recovery hint, shared by every mount |
| `ToolResult` | _type_ | the result of one tool call |
| `ToolInvoker` | _type_ | immutable compiled dispatcher (`names`, envelope `invoke`, throwing `invokeOrThrow`) |
| `ToolInvokerConfig` | _type_ | compile-time `access`, exposure, extension and presentation options |
| `ToolInvocationOptions` | _type_ | per-call source, context, hooks and output-strip reporter |
| `ToolCallContext` | _type_ | the context every tool hook receives — `{ source, mcp? }` plus whatever the mount's `context` added |
| `ViewFileOptions` | _type_ | shared URL/managed-file-boundary policy for `defineViewFileTool`, `mountViewFile` and `resolveMedia` |
| `ViewFileOutput` | _type_ | neutral managed batch result with multimodal `content` and per-item `errors` |
| `ViewFileInputSchema` | constant | one media path/URL or an array of at most 20; rejects a JSON array written as text, including in array items, before IO |
| `ViewFileOutputSchema` | constant | Zod schema for the neutral managed view-file batch result |
| `describeToolCall` / `ToolCallView` / `ToolCallValue` / `ToolCallResult` / `ToolCallMade` | function / _types_ | what a person may see of one call of a tool, from its description, its arguments and the answer of `tools/call`; the same as the step of a command, `undefined` without a usable description — [guide](../guide/cli.md#tell-a-person-about-a-call-through-mcp) |
| `ToolDescriptionsSchema` / `ToolDescriptions` | constant / _type_ | what `<program> shown` prints: the tools with `operation`, `reads` and `shown` |
| `ViewFileErrorSchema` | constant | Zod schema for one structured per-item view failure |
| `McpAnnotations` | _type_ | MCP annotations on a media result |
| `McpAnnotationsSchema` | constant | Zod schema for MCP media annotations |
| `McpMediaContentSchema` | constant | Zod schema for text/image/audio media content — the blocks MCP declares, field for field |
| `MCP_FILE_NAME_META_KEY` | constant | the namespaced `_meta` key (`stitchkit/fileName`) under which an `image` or `audio` block carries the file name of its source |
| `CollectToolsConfig` | _type_ | options for `collectTools` |
| `findUntypedProperties` | function | every property in a JSON Schema with no `type`/`enum`/`$ref` — what a model is shown and cannot obey ([guide](../guide/mcp-and-agents.md)) |
| `UntypedProperty` | _type_ | one such property — `{ path, description? }` |
| `findNonPortableFormats` | function | deep finder for formats outside the portable MCP/AJV baseline |
| `NonPortableFormat` | _type_ | one `{ path, format }` portability finding |
| `PORTABLE_JSON_SCHEMA_FORMATS` | constant | portable-format baseline used by MCP validation |
| `ToolNameEntry` | _type_ | one `listToolNames` row — `{ kind, name, service, method, expose }` |
| `McpMediaContent` | _type_ | a multimodal MCP content item |

### Native tools

Generic host-supplied operations — managed definitions for the canonical
runtime-tool runner, plus deliberate raw MCP adapters over the same mechanics.

| Export | Kind | Summary |
|--------|------|---------|
| `defineDownloadTool` | function | define a guarded, size-capped managed download for MCP/Agent `runtimeTools` |
| `defineUploadTool` | function | define a typed managed local-file upload for MCP/Agent `runtimeTools` |
| `defineWaitTool` | function | define a typed, cancellable managed polling operation for MCP/Agent `runtimeTools` |
| `defineViewFileTool` | function | define a guarded, batch-capped managed multimodal operation for MCP/Agent `runtimeTools` |
| `DefineDownloadToolConfig` | _type_ | Zod input, stable identity, URL resolver, storage policy and presenters for `defineDownloadTool` |
| `DefineUploadToolConfig` | _type_ | stable identity, typed output, upload callback and presenters for `defineUploadTool` |
| `DefineWaitToolConfig` | _type_ | Zod input/state, identity, poll/done/timeout policy and presenters for `defineWaitTool` |
| `DefineViewFileToolConfig` | _type_ | identity, media security policy and optional presenters for `defineViewFileTool` |
| `ManagedNativeToolConfig` | _type_ | shared name, description, identity, exposure and annotations for managed native factories |
| `NativeToolIdentity` | _type_ | pathless service/action/scope/meta identity; semantic method is factory-owned |
| `ManagedWaitRender` | _type_ | optional managed wait terminal text and failure classification |
| `UploadToolInputSchema` | constant | fixed `{ path: string }` input schema for `defineUploadTool` |
| `defineAsyncOperation` | function | runtime-only start/status/wait plus configured cancel/result/artifacts definitions; see the [durable application-owned recipe](../guide/mcp-and-agents.md#durable-application-owned-execution) |
| `defineAsyncOperationContract` | function | define one canonical Zod-first HTTP contract for start/status/wait plus optional capabilities; execution and recovery remain application-owned |
| `bindContractAsyncOperation` | function | bind literal methods from an existing contract without creating another HTTP surface |
| `createAsyncOperationSnapshotSchema` | function | canonical pending/running/succeeded/failed/cancelled Zod snapshot |
| `AsyncOperationSnapshotSchema` | _type_ | the snapshot union `createAsyncOperationSnapshotSchema` returns when no `progress` schema is configured |
| `AsyncOperationSnapshotSchemaWithProgress` | _type_ | the same union with the configured `progress` schema optional on every phase |
| `AsyncOperationCancelResultSchema` | constant | validated accepted/already_terminal/rejected cancellation result |
| `AsyncOperationCancelResult` | _type_ | validated cancel capability result |
| `AsyncOperationCancelCapability` | _type_ | optional typed domain cancellation callback |
| `AsyncOperationCapability` | _type_ | generated capability-name union |
| `AsyncOperationStartDefinition` / `AsyncOperationFollowDefinition` | _type_ | generated runtime definition types |
| `AsyncOperationIdentity` | _type_ | shared service/action/scope/meta identity for an operation |
| `AsyncOperationOutputCapability` | _type_ | optional result/artifact schema plus handler |
| `RuntimeAsyncOperationConfig` | _type_ | runtime-only descriptor configuration |
| `RuntimeAsyncOperation` | _type_ | inferred generated definitions and schemas |
| `AsyncOperationContractConfig` | _type_ | canonical contract config where start returns the operation id; optional `expose` names the transports per capability, because this contract is built inside the framework and never passes through a consumer's configured factory |
| `AsyncOperationContractWithStartOutputConfig` | _type_ | canonical contract config with an application start envelope and typed id extractor |
| `DefinedAsyncOperationContract` | _type_ | generated contract, capability keys, schemas and parsed adapters |
| `ContractAsyncOperationConfig` | _type_ | literal contract method binding and handlers |
| `AdaptedContractAsyncOperationConfig` | _type_ | existing-contract binding with explicit id and per-capability input adapters |
| `BoundAdaptedContractAsyncOperation` | _type_ | inferred adapted binding with parsed id/input projectors |
| `AdaptedContractAsyncOperationStartKey` | _type_ | existing-contract keys with a declared start output |
| `AdaptedContractAsyncOperationFollowKey` | _type_ | existing-contract keys with both input and output schemas |
| `AdaptedContractAsyncOperationWaitKey` | _type_ | adapted follow-up keys whose output matches the selected status snapshot |
| `ContractAsyncOperationInputAdapters` | _type_ | guaranteed direct-binding status/wait input adapters plus configured optional capabilities |
| `ContractAsyncOperationKeys` | _type_ | literal method-key union of a bound contract |
| `ContractAsyncOperationStartKey` | _type_ | direct-binding start keys whose declared ID schema has stable input/output |
| `ContractAsyncOperationFollowKey` | _type_ | contract keys whose input schema type matches the selected start output |
| `ContractAsyncOperationWaitKey` | _type_ | follow-up keys whose output schema type also matches the selected status output |
| `composeToolLifecycle` | function | ordered composition of tool before/after phases |
| `mountDownload` | function | raw MCP "download a URL to disk" adapter (SSRF-guarded, size-capped) |
| `mountUpload` | function | raw MCP "upload a local file" adapter |
| `mountWait` | function | raw MCP generic `--wait`-style polling adapter |
| `DownloadToolConfig` | _type_ | config for `mountDownload` |
| `UploadToolConfig` | _type_ | config for `mountUpload` |
| `WaitToolConfig` | _type_ | config for `mountWait` |

### OAuth 2.1 provider

A native remote-connector auth surface for MCP — [guide](../guide/mcp-and-agents.md#oauth-21--a-native-remote-connector).

| Export | Kind | Summary |
|--------|------|---------|
| `mountOAuthProvider` | function | the OAuth 2.1 provider routes (DCR, PKCE, token) |
| `oauthProtectedResourceRoute` | function | the RFC 9728 protected-resource-metadata route |
| `protectedResourceMetadataUrl` | function | build the metadata URL for a resource |
| `wwwAuthenticateHeader` | function | build the `WWW-Authenticate` challenge header |
| `PROTECTED_RESOURCE_PATH` | const | the well-known metadata path |
| `OAuthProviderConfig` | _type_ | config for `mountOAuthProvider`; `maxRequestBodyBytes` bounds the `/token` and `/register` bodies (64 KiB by default) |
| `ProtectedResourceConfig` | _type_ | config for `oauthProtectedResourceRoute` |
| `ApplicationType` | _type_ | DCR `application_type` — `'native'` (loopback allowed) \| `'web'` (https only) |
| `AuthCodeData` | _type_ | a stored authorization-code record |
| `AuthRequest` | _type_ | a parsed authorization request |
| `ClientMetadata` | _type_ | dynamic-client-registration metadata |
| `RefreshData` | _type_ | a stored refresh-token record |
| `RegisteredClient` | _type_ | a registered OAuth client |

### Durable tool bodies

A mounted tool body can be made restartable without adopting `agent-runtime`: declare a
factory and `step` / `sleep` / `waitFor` appear in the handler context, backed by whatever
ledger the application already has.

```ts
mountAgent(services, {
  access: { gate: { beforeHandle: authHook } },
  durability: (toolCallId) => myLedgerFor(toolCallId),
});
```

| Export | Kind | Summary |
|--------|------|---------|
| `ToolDurability` | _type_ | the port a tool body needs: `step`, `sleep`, `waitFor` |
| `ToolDurabilityFactory` | _type_ | `(toolCallId, signal) => ToolDurability`, called once per call |
| `DurableJsonValue` | _type_ | what a durable step result may hold — a record is read back in another process, so it must be JSON |
| `createLocalStepDurability` | function | the durability engine — replay, absolute deadlines, park/deliver — over a two-method ledger the application owns |
| `StepDurabilityLedger` | _type_ | the two methods an engine needs: `appendEvent`, `readEvents` |
| `LocalStepDurability` | _type_ | what the engine returns; satisfies `ToolDurability` and adds `deliver`, `effect` and record introspection for the ledger's owner |
| `EffectHandlers` / `EffectOutcome` / `EffectRunOptions` | _type_ | `effect(name, { run, reconcile }, { signal, reconcileTimeoutMs })`: the intent is recorded before `run`, an intent without an outcome is settled by `reconcile` and never run again; `accepted` with the proof or a recorded, final `uncertain` → ADR 0200 |
| `EffectUnresolvedError` | class | an effect whose outcome this call could not settle — `run` or `reconcile` threw, `reconcile` overran, the proof was not recordable; the intent stands and the next call reconciles |
| `LocalStepDurabilityOptions` | _type_ | `{ store, conversationId, runId, signal?, subscribe?, clock? }` |
| `AppendAgentStoreEvent` / `ReadAgentStoreEvents` / `AgentStoreEventEnvelope` / `AgentStoreEventPage` | _type_ | the ledger's row shapes, re-exported so a ledger is typed from the entrypoint that consumes it |
| `AgentToolError` | class | the model-safe envelope a failed agent tool throws |
| `isAgentToolError` | function | brand check for it — a consumer running its own loop no longer parses the message |

### Introspection & internals

Advanced building blocks — the shared machinery the mounts are built on.

| Export | Kind | Summary |
|--------|------|---------|
| `collectTools` | function | resolve a service's methods to mountable tools (the shared resolver) |
| `createToolLogger` | function | a ready `afterToolCall` that logs every tool call — [guide](../guide/mcp-and-agents.md#logging-tool-calls--createtoollogger) |
| `summarizeTransports` | function | mixed contract/runtime operation counts and per-source breakdown for a boot-time summary |
| `buildToolManifest` | function | transport-aware searchable `{ name, description, inputSchema }` rows from a mixed surface |
| `ToolLoggerConfig` | _type_ | config for `createToolLogger` |
| `ToolCallRecord` | _type_ | the structured record `createToolLogger` passes to `onRecord` |
| `TransportSummary` | _type_ | `{ contractServices, runtimeTools, totals, sources }` from `summarizeTransports` |
| `TransportCounts` | _type_ | per-transport counts (`{ HTTP, MCP, AGENT, CLI }`) |
| `ToolSurfaceProjection` | _type_ | the one readonly `{ services?, runtimeTools? }` container shared by full, MCP-only and introspection surfaces (`buildToolManifest`, `listToolNames` and `describeToolCatalog` accept `ToolSurfaceProjection<SurfaceRuntimeToolDefinition>`) |
| `SurfaceRuntimeToolDefinition` | _type_ | peer-free non-executable runtime-tool descriptor accepted by `listToolNames`, `buildToolManifest` and `describeToolCatalog` (including static `AGENT_*_TOOL_DESCRIPTORS`) |
| `ToolManifestConfig` | _type_ | mixed surface plus required model-facing `transport` and presentation options (`flattenUnionInput`, `inputRecursionDepth`) |
| `coerceJsonArgs` | function | coerce JSON-stringified array/object tool arguments, including object guards restored from JSON Schema; arbitrary transform pipes stay untouched; throws a `ZodError` naming the field when a union that keeps a string member receives a string that parses to an array its array member accepts |
| `flattenToolJsonSchema` | function | project structurally identifiable discriminated unions into conservative object joins; scalar collisions retain provable types, object/array collisions retain structural alternatives, and field descriptions retain discriminator labels plus availability/requiredness hints; the projection never executes validation |
| `ToolPresentationSchema` | _type_ | immutable model-facing JSON Schema document shared by tool transports |
| `MountableTool` | _type_ | one operation with separate executable CLI argument schema and model-facing presentation schema |
| `ToolManifestEntry` | _type_ | one `buildToolManifest` row |

---

## `stitchkit/tools/mcp`

Server-only, and the one place the MCP server is exported. Its runtime and strict NodeNext
declarations require Zod and the `@modelcontextprotocol/server` v2 peer, with no AI SDK peer;
MCP hosts and tests use the separate `@modelcontextprotocol/client` package.

Framework-owned MCP tools advertise the exact declared output schema and return
the validated value unchanged as `structuredContent`, including arrays, scalars
and `null`. Tools without an output contract advertise and return no structured
payload. See [MCP guide](../guide/mcp-and-agents.md#mcp--createmcphandler).

| Export | Kind | Purpose |
|--------|------|---------|
| `createMcpHandler` | function | a stateless-by-default dual-era Streamable-HTTP MCP handler with optional bounded stateful `sessions` (enabling lazy `discovery` and `notifications/tools/list_changed` over `GET` SSE); non-discovery `POST` responses carry the served surface's catalog stamp as the `stitchkit-catalog` header (none with `rawTools` or `discovery`) — [guide](../guide/mcp-and-agents.md#mcp--createmcphandler) |
| `createMcpHttpRoute` | function | framework-owned `RawRoute` adapter for an MCP HTTP handler |
| `createStdioMcpServer` | function | a complete stdio MCP server — [guide](../guide/mcp-and-agents.md#mcp-over-stdio--createstdiomcpserver) |
| `bindStdioProcessSignals` | function | end one stdio handle on an OS signal or when its client closes the connection — [guide](../guide/testing-and-deployment.md#stdio-process-signals) |
| `buildMcpServer` | function | build an `McpServer` from contract/runtime surfaces; no-auth configs omit the second argument |
| `mountMcp` | function | add contract tools to an existing `McpServer` — [guide](../guide/mcp-and-agents.md#mountmcp) |
| `validateMcpSchemas` | function | object-shaped assertion over the exact advertised schema surface — compatibility, typed properties and portable formats ([guide](../guide/mcp-and-agents.md#mcp-schema-validation-profile)) |
| `McpHandlerConfig` | _type_ | server surface plus HTTP transport config — stateless by default (`sessions` omitted, `discovery` refused) or opt-in bounded stateful (`sessions: McpHttpSessionConfig<TAuth>`, optional `discovery`, refuses `legacy: 'reject'`) |
| `McpHttpConfig` | _type_ | HTTP auth, protected-resource, legacy-era and security options, and `keepAliveMs`, the interval of SSE keepalive comments (default `5000`, `0` sends none) |
| `McpHttpHandler` | _type_ | framework-owned `{ fetch(request), close() }` lifecycle |
| `McpHttpSecurityConfig` | _type_ | Fetch-boundary Host and Origin allowlists |
| `McpHttpSessionConfig` | _type_ | opt-in bounded in-memory HTTP session policy (`{ principal, maxSessions?, idleTtlMs? }`) for `createMcpHandler`: binds every `Mcp-Session-Id` to a non-empty principal via constant-time `secretsEqual`, enforces `maxSessions` (default `1024`) and `idleTtlMs` (default `1_800_000`), and enables lazy `discovery` + `GET` SSE `notifications/tools/list_changed` |
| `McpLegacyPolicy` | _type_ | `'serve' \| 'reject'` protocol-era compatibility policy |
| `McpStdioHandle` | _type_ | the official stdio transport: `close()`, and `closed`, which resolves when either side has ended the connection |
| `StdioMcpServerConfig` | _type_ | config for `createStdioMcpServer` |
| `StdioCloseReason` | _type_ | what `onClose` gets: the signal, or `closed` when the client ended the connection |
| `StdioCloseTarget` | _type_ | minimal close-only target accepted by `bindStdioProcessSignals` |
| `StdioProcessSignalsOptions` | _type_ | signal source, close callbacks and phased error reporting |
| `StdioProcessSignalsBinding` | _type_ | close-only signal binding with observed `promise` and listener `close()` |
| `StdioProcessSignalsErrorPhase` | _type_ | `'prepare' \| 'close' \| 'complete'` reporting phase |
| `McpServerBuildConfig` | _type_ | shared config for `buildMcpServer` |
| `McpServerSharedConfig` | _type_ | transport-neutral options shared by direct and finite surface configs (including optional `discovery: McpLazyDiscoveryConfig`, enabled on `createMcpHandler` when `sessions` is configured) |
| `McpLazyDiscoveryConfig` | _type_ | opt-in lazy tool discovery config (`{ mode: 'lazy', initialTools, searchToolName?, maxResults?, scope?, meta?, includeInputSchema? }`): starts non-initial contract tools disabled, exposes `tool_search` (a read with its own `scope` and `meta` for the access gate; `includeInputSchema` adds each match's schema), and reveals matches per session with one `notifications/tools/list_changed` (supported on `mountMcp`, `buildMcpServer`, `createStdioMcpServer`, and stateful `createMcpHandler({ sessions })`; refused on stateless `createMcpHandler`). Surfaces with discovery omit the `stitchkit/catalog` stamp (ADR 0293) |
| `McpServer` | _type_ | official split-SDK server instance accepted by raw extension points |
| `DirectMcpSurfaceConfig` | _type_ | static or identity-dynamic `services` / `runtimeTools` source |
| `FiniteMcpSurfaceConfig` | _type_ | bounded `surfaces` registry plus typed selector |
| `McpSurfaceDefinition` | _type_ | one immutable `{ services, runtimeTools }` MCP surface |
| `McpSurfaceRegistry` | _type_ | finite keyed surface registry for eager preparation |
| `StdioAuthConfig` | _type_ | startup identity composed into `StdioMcpServerConfig` |
| `McpMountConfig` | _type_ | config for `mountMcp` (including optional `discovery: McpLazyDiscoveryConfig`) |
| `McpSchemaValidationConfig` | _type_ | shared `{ policy, requireTypedProperties, allowUntyped, requirePortableFormats, allowFormats }` profile |
| `ValidateMcpSchemasConfig` | _type_ | standalone validation profile plus `services`, `extend`, flattening and logger |
| `IncompatibleSchemaPolicy` | _type_ | `'throw' \| 'skip' \| 'warn'` |
| `RuntimeToolDefinitionWithOutput` / `RuntimeToolDefinitionWithoutOutput` | _type_ | the one neutral construction, shared with `stitchkit/cli` and `stitchkit/tools`; MCP-only presenters are its fourth type argument, `RuntimeMcpToolPresenters<z.output<typeof output>>` |
| `RuntimeToolDefinition` | _type_ | heterogeneous registration; the canonical runner validates input/output before invocation |
| `RuntimeMcpToolPresenters` / `RuntimeMcpPresentation` | _type_ | official SDK content without framework-owned `structuredContent` or `isError`; one presenter owner shared with the full SDK surface |

### Catalog stamp

Every advertised tool and every tool result carries the fingerprint of the catalog it came
from, so a long-lived consumer can see that its own copy is stale **without making a
request for it**. Stateless `createMcpHandler` has no retained session to push
`notifications/tools/list_changed` down, so the stamp needs none (and stateful
`createMcpHandler({ sessions })` without `discovery` still sends it on `POST` responses;
with `discovery` enabled, no stamp is claimed because each session lists its own subset).

Store the stamp beside the tools when you list them, compare it against the one on every
result, and re-list when they differ — including on a refusal, which is exactly when a
stale catalog is the likeliest explanation and the least visible one. The server side
needs no wiring: every mount stamps what it advertises — each tool's name, description,
schemas, annotations and `ui` resource — and `createMcpHandler` sends the same stamp as the
`stitchkit-catalog` response header, `initialize` included, which is what a connection's
`catalog` store is checked against before `tools/list`.

| Export | Kind | Summary |
|--------|------|---------|
| `readMcpCatalogStamp` | function | read a peer's stamp out of `_meta`, or `null` when there is none |
| `mcpCatalogMeta` | function | the `_meta` fragment a stamped tool or result carries |
| `MCP_CATALOG_META_KEY` | const | the namespaced `_meta` key (`stitchkit/catalog`) |
| `MCP_SHOWN_META_KEY` | const | the namespaced `_meta` key (`stitchkit/shown`) under which `tools/list` carries the `shown` of a tool |
| `McpCatalogStamp` | _type_ | `{ digest, tools }` — the catalog fingerprint and its tool count |

### MCP Apps (widgets)

Interactive MCP resources — [ADR 0019](../decisions/0019-generic-native-tools.md).

| Export | Kind | Summary |
|--------|------|---------|
| `mountMcpResource` | function | mount an MCP Apps widget resource |
| `inlineMcpAppBundle` | function | inline a built widget bundle into a resource |
| `EXT_APPS_BUNDLE_PLACEHOLDER` | const | the placeholder token `inlineMcpAppBundle` replaces |
| `RESOURCE_MIME_TYPE` | const | the MCP Apps resource MIME type |
| `McpResourceDef` | _type_ | an MCP Apps resource definition |
| `McpAppResourceMeta` | _type_ | resource `_meta` for an MCP App |
| `McpAppCsp` | _type_ | the widget content-security policy |

## `stitchkit/tools/agent`

Server-only thin adapter over `mountAgentTools` (`stitchkit/tools`) that projects a contract's
operations into a Vercel AI SDK `ToolSet` emitting only non-deprecated `{ type: 'file', data,
mediaType }` parts for applications running their own AI SDK loop. Needs Zod and the `ai` peer,
not the MCP server SDK. → ADR 0284, ADR 0336.

| Export | Kind | Summary |
|--------|------|---------|
| `mountAgent` | function | adapt `mountAgentTools` into a Vercel AI SDK `ToolSet`; failed executions reject through the SDK tool-error channel with a safe typed envelope, while successful output is never classified by field name — [guide](../guide/mcp-and-agents.md#ai-agents--mountagent) |
| `AgentMountConfig` | _type_ | config for `mountAgent` (shared with `mountAgentTools`) |
| `AgentContext` | _type_ | the context merged into agent tool handlers (shared with `mountAgentTools`) |

## `stitchkit/tools/toolkit`

Server-only. One context-typed tool set for MCP servers, peer-free `mountAgentTools`, and CLI commands, requiring only the `@modelcontextprotocol/server` optional peer — it never imports or requires `ai`. Callers that need a Vercel AI SDK `ToolSet` import `mountAgent` from `stitchkit/tools/agent`; callers without `@modelcontextprotocol/server` import directly from `stitchkit/tools` or `stitchkit/cli`. → ADR 0284, ADR 0338.

| Export | Kind | Summary |
|--------|------|---------|
| `createToolkit` | function | context-typed tool mounts (`mountMcp`, `mountAgentTools`, `buildMcpServer`, `createMcpHandler`, `createStdioMcpServer`, `createCli`) with optional shared `ToolkitConfig` defaults (`errors`) — [guide](../guide/cli.md#typed-context) |
| `Toolkit` / `ToolkitConfig` | _types_ | the context-pinned tool surface from `createToolkit` and its optional default `{ errors? }` config |

## `stitchkit/tools/connections`

Server-only subexport that consumes external MCP servers and OpenAPI specifications
as typed tools, without adding a peer dependency to `stitchkit/tools`. Foreign
operations mount as the same `RuntimeToolDefinition`s our own produce, so
`mountAgent([], { runtimeTools, access })` runs them through the canonical lifecycle, hooks
and approval path.

| Export | Kind | Summary |
|--------|------|---------|
| `defineMcpClientConnection` | function | declare one external MCP server connection over Streamable HTTP (with optional SSE fallback) or a local stdio child process |
| `ConnectionOperationLimits` / `McpConnectionLimits` | _type_ | positive finite deadline, idle deadline (`idleTimeoutMs`: nothing arrived for that long — headers and every chunk restart it) and raw byte ceilings with independent discovery/call overrides; omitted fields inherit the shared bounds, and discovery with no declared `timeoutMs` allows 300 s in total and 30 s of silence while a call keeps 30 s and no idle deadline; a declared `timeoutMs` has an idle deadline only when one is declared too |
| `ConnectionPhase` / `ConnectionOperation` / `ConnectionFailureContext` | _type_ | closed operation/phase vocabulary and measured read context for existing typed connection errors |
| `ConnectionTimeoutError` / `ConnectionResponseTooLargeError` | class | bounded operation refusal, with phase, operation and finite observed bytes — a timeout also says which `deadline` fired (`'total'` or `'idle'`, with `timeoutMs` the limit that fired); safe tool projection retains the raw cause locally |
| `ConnectionProcessError` / `ConnectionProcessErrorContext` / `ConnectionProcessFailureReason` | class / _types_ | typed failure of a local stdio MCP server process (`'start-failed' \| 'exited' \| 'invalid-frame' \| 'process-reset' \| 'closed'`), carrying optional `stderrTail`, `exitCode` and `signal` while projecting a safe `AppError` across tool boundaries |
| `ConnectionDeadline` / `ConnectionTimeoutContext` | _type_ | `'total' \| 'idle'`, and a timeout's diagnostics with the deadline that fired (default `'total'`) |
| `McpConnectionCatalogStore` / `McpConnectionCatalogEntry` | _type_ | `{ load, store }` the application gives a connection's `catalog`, and the `{ stamp, result }` it keeps: when the server's `initialize` answer carries a catalog stamp (a StitchKit server's does), a stored `tools/list` result whose stamp — and every tool's — matches is mounted without listing; anything else lists and stores again, and a failing store is a miss |
| `defineOpenApiConnection` | function | declare one OpenAPI document (object, JSON text or JSON URL) as a tool surface |
| `mountConnections` / `MountedConnections` | function / _type_ | discover every connection and return `{ tools, close }` (`readonly RuntimeToolDefinition[]` plus an idempotent shutdown handle stopping local stdio MCP processes and their descendants); reported structural failures and bounds stay local, while unions and string-format/pattern refusals (including inside record keys) are judged by the server that owns the original schema (ADR 0266, ADR 0272) |
| `ConnectionAuthorizationRequiredError` | class | typed reauthorization signal raised on `401` with credentials resolved again on the next call |
| `ConnectionBudgetExceededError` | class | the mount would expose more foreign tools than its declared budget |
| `ConnectionRequestError` | class | any non-`2xx` connection response other than the reauthorization signal |
| `ConnectionUrlError` | class | an invalid URL, non-http(s) scheme, embedded URL credential, refused redirect, or disallowed request host caught by the SSRF fence; `.url` is sanitized to strip credentials, query parameters, and fragments |
| `ConnectionTokenProvider` | _type_ | `() => string \| undefined \| Promise<string \| undefined>` — the lazily resolved credential |
| `ConnectionBudget` | _type_ | `{ maxTools? }` ceiling on one `mountConnections` call |
| `ConnectionDefinition` | _type_ | either a defined MCP client or OpenAPI connection |
| `ConnectionMountOptions` | _type_ | shared `{ budget?, onSkippedTool? }` mount policy |
| `ConnectionToolSkipReporter` | _type_ | `(skipped) => void` — called per discovered tool the mount could not build; defaults to a stderr line, and the rest of the surface still mounts |
| `SkippedConnectionTool` | _type_ | `{ connection, tool, reason }` — which tool was not mounted, and why |
| `McpClientConnection` | _type_ | a defined MCP client connection |
| `McpClientConnectionConfig` / `McpHttpClientConnectionConfig` / `McpStdioClientConnectionConfig` | _types_ | HTTP (`url`, `headers?`, `token?`, `allowHosts?`, `catalog?`) or local stdio (`command`, `args?`, `cwd`, `env?`, `onStderr?` — HTTP-only options rejected) connection config plus shared `tools`, `instanceKey`, `limits` and `expose` |
| `McpConnectionTransport` / `McpHttpConnectionTransport` / `McpStdioConnectionTransport` | _types_ | `{ url, headers? }` for remote HTTP or `{ command, args?, cwd, env?, onStderr? }` (absolute `command` and `cwd`, declared-only `env`) for local stdio MCP |
| `McpToolFilter` | _type_ | `{ allow?, block? }` discovered-tool filter |
| `OpenApiConnection` | _type_ | a defined OpenAPI connection |
| `OpenApiConnectionConfig` | _type_ | name, spec, base URL, token provider, instance key, allowed hosts and `expose` |

---

## `stitchkit/testing`

Fetch-only integration helpers that preserve the real generated-client and
handler pipeline without opening a TCP port.

| Export | Kind | Summary |
|--------|------|---------|
| `createHandlerTestClient` | function | one contract client backed by an in-process `FetchHandler` |
| `createHandlerTestClients` | function | exact contract-registry batch form |
| `probeBootstrapPackageProcess` / `BootstrapPackageProcessProbeOptions` / `BootstrapPackageProcessProbeResult` | function / _types_ | invoke a built JS bundle (`kind: 'module'`, default) or compiled executable (`kind: 'compiled'`) through the package's owner-loss guard protocol to verify `bootstrapPackageProcess()` isolation and command outcomes (`'started'`, `'unavailable'`, `'ignored'`) without coupling tests to private flags or environment variables — [guide](../guide/native-io.md#verifying-a-built-entry) |
| `checkOperationCoverage` / `OperationCoverageConfig` / `OperationCoverage` | function / _types_ | which operations of the contracts an app does not call, or a surface does not have, and exceptions nobody needs any more |
| `createManualClock` / `ManualClock` | function / _type_ | manual time for schedules, retries and deadlines: `now`, `wallNow`, `schedule`, `advance(ms)` firing due timers in order with real event-loop yields between them, `until`, `pending` and `hold`; a `ManagedScheduleClock`, `DurabilityClock`, `RevisionSignalClock` and `BoundedAdmissionClock` — [guide](../guide/testing-and-deployment.md#manual-time-for-schedules-and-retries) |
| `ManualClockOptions` / `ManualClockUntilOptions` / `ManualClockTimer` / `ManualClockHold` | _types_ | start and wall instants, event-loop turns per firing and the real-time hold limit; `until` step and manual limit; a cancellable timer; a hold that is released or parked |
| `ManualClockError` / `ManualClockErrorCode` | class / _type_ | `MANUAL_CLOCK_HOLD_TIMEOUT` naming the open holds, or `MANUAL_CLOCK_LIMIT` when `until` runs out |
| `runManagedResourceConformance` | function | run the canonical deterministic lifecycle matrix against a fresh consumer-owned `ManagedResource` fixture; resolves `void` or throws `ManagedResourceConformanceError` with a stable scenario ID and normalized trace |
| `ManagedResourceConformanceScenarioIdSchema` / `ManagedResourceConformanceScenarioId` | schema / _type_ | stable clean, rollback, readiness/completion, activation, shutdown-race and forced-cleanup scenario vocabulary |
| `ManagedResourceConformanceScenarioSchema` / `ManagedResourceConformanceScenario` | schema / _type_ | discriminated scenario record including whether the controlled resource is required |
| `ManagedResourceConformanceTraceEntrySchema` / `ManagedResourceConformanceTraceEntry` | schema / _type_ | sequence-numbered phase/outcome diagnostic without timestamps or generated IDs |
| `ManagedResourceConformancePhaseSchema` / `ManagedResourceConformancePhase` | schema / _type_ | lifecycle and disposal trace phases |
| `ManagedResourceConformanceTraceOutcomeSchema` / `ManagedResourceConformanceTraceOutcome` | schema / _type_ | normalized `enter`, `resolve` or `reject` outcome |
| `ManagedResourceConformanceConfig` | _type_ | fresh-fixture factory, optional scenario subset and emergency watchdog bound |
| `ManagedResourceConformanceFactoryInput` / `ManagedResourceConformanceControls` | _type_ | current discriminated scenario and caller-controlled startup, readiness, completion, activation, close and force promises |
| `ManagedResourceConformanceFixture` | _type_ | tested resource plus required bounded disposal callback |
| `ManagedResourceConformanceError` | class | `MANAGED_RESOURCE_CONFORMANCE_FAILED` diagnostic carrying scenario, expected phase subsequence and observed trace |
| `HandlerTestClientDefaults` | _type_ | ordinary bare-client defaults with handler-owned `baseUrl` and `fetch` removed |
| `HandlerTestClientConfig` | _type_ | handler, contract, path prefix, scoped config and client request defaults |
| `HandlerTestClientsConfig` | _type_ | batch helper configuration |
| `HandlerTestTransportConfig` | _type_ | shared in-process handler, origin, prefix, client defaults and optional server handle |
| `buildSurfaceManifest` | function | deterministic manifest v2 with HTTP topology, transport-specific tool projections, named MCP surfaces and realtime schema digests |
| `assertSurfaceManifestSnapshot` | function | bounded deterministic manifest drift assertion |
| `assertSurfaceDiscovery` | function | compare real OpenAPI/tool/realtime caller-observed discovery to the exact manifest projection |
| `runSurfaceProbes` | function | execute explicit transport drivers under one per-scenario setup/invoke/teardown deadline |
| `defineRealtimeProbe` | function | declare one canonical realtime scenario for a caller-supplied real transport driver |
| `createRealtimeProbeDriver` | function | bind each scenario to a caller-owned transport and normalize actual event/ack/rejection/disconnect outcomes without lifecycle ownership |
| `TransportObservationSchema` | constant | normalized HTTP/tool/realtime outcome including rejection fields and handler-call evidence |
| `RealtimeRejectionObservationSchema` | constant | direction/phase/reason/fault observation for a rejected realtime event |
| `RealtimeDisconnectObservationSchema` | constant | observed before-invoke versus in-flight disconnect phase |
| `ConformanceTransport` | _type_ | explicit probe transport union |
| `RunSurfaceProbesConfig` | _type_ | probes, drivers and diagnostic byte cap |
| `SurfaceDiscoveryObservation` | _type_ | real OpenAPI/tool/CLI/extension discovery values |
| `SurfaceToolDiscoveryObservation` | _type_ | transport, optional named surface and caller-observed tool names |
| `SurfaceRealtimeDiscoveryObservation` | _type_ | caller-observed server→client and client→server event names |
| `SurfaceProbe` / `SurfaceProbeDriver` | _type_ | one bounded scenario and its consumer-supplied runner |
| `DefineRealtimeProbeConfig` | _type_ | name, canonical scenario, explicit fixture and expected realtime outcome |
| `CreateRealtimeProbeDriverConfig` | _type_ | per-scenario foreign-transport binder and optional handler-call counter |
| `RealtimeProbeAdapter` | _type_ | connected-state observation, scenario invocation and subscription-only cleanup |
| `RealtimeProbeFixture` / `RealtimeProbeScenario` | _type_ | driver input and supported event/ack/local-invalid/peer-refusal/disconnect/timeout scenario vocabulary |
| `RealtimeRejectionObservation` | _type_ | parsed structured realtime rejection observation |
| `RealtimeDisconnectObservation` | _type_ | normalized physical timing of a realtime disconnect |
| `TransportObservation` | _type_ | validated normalized driver result |
| `SurfaceManifest` / `SurfaceManifestConfig` | _type_ | deterministic surface snapshot and its inputs |
| `SurfaceManifestOperation` / `SurfaceManifestOperationSchema` | _type_ / schema | one contract or runtime operation row |
| `SurfaceManifestOperationMcp` / `SurfaceManifestOperationMcpSchema` | _type_ / schema | the rounds an operation declares before it runs: a fixed list, `'resolved-per-call'`, or `null` for no MCP policy |
| `SurfaceManifestOperationToolView` / `SurfaceManifestOperationToolViewSchema` | _type_ / schema | an operation's declared tool view — digests of its defaults and output, and whether it projects; present only where a view is declared |
| `SurfaceManifestOperationRefusal` / `SurfaceManifestOperationRefusalSchema` | _type_ / schema | one declared refusal of an operation — `{ code, status, details }` with the details schema digest; `refusals` is present only where an operation declares `refuses`, and `refusesOthers` where it says there are more |
| `SURFACE_MANIFEST_VERSION` | const | the format version this build writes; a committed snapshot on an older one is refused by name |
| `SurfaceManifestTool` / `SurfaceManifestToolSchema` | _type_ / schema | one mounted tool row with advertised input digest |
| `SurfaceManifestToolSurface` / `SurfaceManifestToolSurfaceSchema` | _type_ / schema | one static transport projection, optionally keyed for a finite MCP surface |
| `SurfaceManifestRealtimeEvent` / `SurfaceManifestRealtimeEventSchema` | _type_ / schema | one named directional realtime event with input/output args and ack digests |
| `SurfaceManifestExtension` / `SurfaceManifestExtensionSchema` | _type_ / schema | declared transport extension row |
| `SurfaceManifestSchema` | schema | complete deterministic manifest schema |
| `SurfaceToolDefinition` | _type_ | plain service/runtime selection used by CLI and finite named MCP surfaces |
| `SurfaceAgentProjection` | _type_ | Agent selection plus its reachable extend/flatten presentation policy |
| `SurfaceMcpPreparation` | _type_ | one global MCP extend/flatten/schema-validation/multi-round preparation policy |
| `SurfaceRuntimeToolDefinition` | _type_ | peer-free non-executable runtime-operation descriptor for manifest projection |
| `SurfaceToolExtension` | _type_ | canonical structural tool extension including schema, resolver and optional filter |
| `McpSchemaValidationConfig` / `IncompatibleSchemaPolicy` | _type_ | canonical MCP schema-preparation policy used by real mounts and manifests |
| `SurfaceRealtimeSchemaPairSchema` | schema | input/output digest pair for args or acknowledgements |
| `SurfaceSchemaDigestsSchema` | schema | params/input/output/multipart digest object |
| `checkToolSurface` / `assertToolSurface` / `computeToolSurfaceRatchet` / `writeToolSurfaceBaseline` / `formatToolSurfaceReport` / `ToolSurfaceError` | functions / class | peer-free unified tool-surface gate covering `getReads`, `cliCallable`, `noRefs`, `outputJsonSchema`, `transportParity`, `deadReferences`, bidirectional `schemaRatchet` with atomic `0644` baseline writing, and `operationEffects` — [guide](../guide/testing-and-deployment.md#tool-surface-gates-checktoolsurface) |
| `TOOL_SURFACE_CHECK_NAMES` / `ToolSurfaceCheckName` / `ToolSurfaceCheckNameSchema` / `ToolSurfaceFinding` / `ToolSurfaceFindingSchema` / `ToolSurfaceGetReadsRegistry` / `ToolSurfaceGetReadsRegistrySchema` / `ToolSurfaceRatchetBaseline` / `ToolSurfaceRatchetBaselineSchema` | const / schemas / _types_ | closed check vocabulary, structured finding, GET-reads registry, and ratchet baseline schemas for `checkToolSurface` |
| `ToolSurfaceCheckConfig` / `ToolSurfaceCheckOutcome` / `ToolSurfaceCheckReport` / `ToolSurfaceGetReadsConfig` / `ToolSurfaceOperationEffectsConfig` / `ToolSurfaceCliCallableConfig` / `ToolSurfaceCliConfig` / `ToolSurfaceProjectionOptions` / `ToolSurfaceMcpSurface` / `ToolSurfaceDeadReferencesConfig` / `ToolSurfaceParityConfig` / `ToolSurfaceParityCase` / `ToolSurfaceParityTransport` / `ToolSurfaceHttpParityTarget` / `ToolSurfaceMcpParityTarget` / `ToolSurfaceAgentParityTarget` / `ToolSurfaceCliParityTarget` / `ToolSurfaceRatchetConfig` / `ToolSurfaceRatchetSnapshot` | _types_ | configuration, report, transport parity targets, and ratchet snapshot types for `checkToolSurface` |

---

## `stitchkit/testing/macos`

A Mac for the tests of a program that installs its own service, on any system (→ [guide](../guide/local-service.md#test-the-service), [ADR 0389](../decisions/0389-the-mac-of-a-test-is-one-object-over-real-files.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `createTestMac` / `TestMac` / `TestMacOptions` | function / _types_ | `runner` and `launchd` for the functions of `stitchkit/service-host/macos`, `swap` for `installMacosApp`; `job`, `jobs`, `starts`, `calls`, `changes`, `processes` and `registered` say what happened; `sign`, `load`, `started`, `stopped`, `answer` and `front` set it up; `team` names its Developer ID |
| `TestMacJob` | _type_ | a job of launchd: `label`, `program`, `args`, `path`, and `pid`, which a test sets to `null` for a program that has ended |
| `TestMacProcess` / `TestMacSignature` | _types_ | what `ps` and `codesign` say about a process; who signed a file, an app or a process |

---

## `stitchkit/testing/systemd`

A systemd for the same tests, on any system (→ [guide](../guide/local-service.md#test-the-service), [ADR 0405](../decisions/0405-the-systemd-of-a-test-is-checked-beside-the-real-one.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `createTestSystemd` / `TestSystemd` | function / _type_ | `adapter` for `createSystemdService` and the functions for one unit; `unit`, `units`, `starts`, `calls` and `changes` say what happened; `load`, `lingers`, `started`, `stopped` and `answer` set it up |
| `TestSystemdUnit` | _type_ | a unit: `name`, `path`, `program`, `args`, `enabled`, `active`, and `pid`, which a test sets to `null` for a program that has ended |

---

## `stitchkit/files`

Peer-free Bun/Node filesystem capability. Browser/contract-safe refs are also
available from `stitchkit/contract`.

| Export | Kind | Summary |
|--------|------|---------|
| `createManagedFileBoundary` | function | bind an application-owned root, optionally creating one final directory under a trusted existing parent |
| `ManagedFileBoundary` | _type_ | non-reopenable `read`/`write` capability over canonical relative paths |
| `ManagedFileBoundaryConfig` | _type_ | bound root, optional `createRoot`, finite read/write/inspection limits, inspector and cleanup observer |
| `ManagedFileRefSchema` / `ManagedFileRef` | schema / _type_ | transport-safe relative path, measured size and optional media metadata |
| `ManagedFilePathSchema` / `ManagedFilePath` | schema / _type_ | canonical POSIX relative managed-file path |
| `ManagedFileSource` | _type_ | bounded immutable bytes plus validated ref passed to upload callbacks |
| `ManagedFileReadOptions` / `ManagedFileWriteOptions` | _type_ | per-operation byte cap, signal and atomic write policy |
| `ManagedFileError` / `ManagedFileErrorCode` | class / _type_ | stable boundary failures; registered `FILE_*` mistakes are caller-safe while `FILE_IO_ERROR` remains internal |
| `ManagedFileInspector` | _type_ | bounded-prefix read/write inspection callback with a finite cancellation signal that cannot own path or size |
| `ManagedFileInspectionInput` / `ManagedFileInspection` | _type_ | inspector prefix/name/declared media/signal input and validated metadata-only result |
| `writeFileAtomic` / `writeFileAtomicSync` / `WriteFileAtomicOptions` / `WriteFileAtomicOwner` | function / _type_ | replace a file atomically: a random staging name created exclusively with `O_NOFOLLOW` (never through a planted link), optional POSIX `owner` (`'preserve'` from an existing regular target via `lstat`, or explicit `{ uid, gid }`, applied via `fchown` after comparing real `fstat(fd)` and strictly before `fchmod`), the exact `mode` set on the descriptor before the file is visible (default `0o600`, not masked by the umask), `fsync`, rename; a failure leaves the target untouched, removes the staging file, and propagates the native OS error. The asynchronous form keeps the event loop running. A process killed before publication leaves its staging file; sweeping it is the caller's job |
| `isAtomicStagingName` | function | true for a staging file name of an atomic write of this library (`.stitchkit-<24 lowercase hex>.tmp`, also used by the managed writer and the chunk spool); the form is a stable contract, and changing it is a breaking change ([ADR 0242](../decisions/0242-atomic-staging-name-is-a-public-contract.md)) |
| `sweepAtomicStaging` / `SweepAtomicStagingOptions` | function / _type_ | remove abandoned staging files from one `directory`: only regular files matching `isAtomicStagingName` and older than the required `olderThanMs`, never following a symlink or entering a subdirectory; stops on `signal`; returns the removed names, `[]` for a `directory` that does not exist |
| `withExclusiveLock` / `ExclusiveLockOptions` / `ExclusiveLock` / `ExclusiveLockOwner` | function / _type_ | run work under an exclusive lock between processes — a file recording its owner (pid, host, machine identity, time and nullable kernel process identity); waits up to `timeoutMs` (default 10 s) and stops on `signal`; a dead owner on this machine is taken over, a live, slow or foreign one never is; a lock recorded by this very process is held only while one of its descriptors is open on it, so the lock an earlier image of the same PID left (`bun --watch` restarts in place) is taken over at once; the lock is published with its owner already recorded (temporary file plus hard link), so a stalled holder is never displaced; a legacy empty lock file is taken by age only when `ownerlessGraceMs` is a number (default `null`: never; an abandoned empty reclaim guard is taken after 5 000 ms unless a value is set); exact `mode` is independent of umask; shared readers need a common group and traversable directories |
| `ExclusiveLockError` | class | `LOCK_TIMEOUT` naming the resource and its holder, or `LOCK_ABORTED` with the signal's reason |
| `bindUnixSocket` / `UnixSocketBinding` | function / _type_ | bind a unix socket that exists only with `mode` (`0o000`–`0o777`), never wider first: the umask is narrowed for the one synchronous `bind(path)` (`Bun.serve({ unix })`, `node:http`/`node:net` `listen(path)`) and restored before any other JavaScript; the path must be free beforehand and a socket with exactly `mode` afterwards, else it refuses (a socket born with other rights is removed) — [guide](../guide/native-io.md#a-unix-socket-private-from-birth) |
| `createChunkSpool` | function | the server half of a chunked upload: parts on disk under `owner` + client-minted `uploadId`, each with a size+sha256 receipt; idempotent `open` and `put`, the first writer of a part wins across processes, `assemble` in order once every part is in, `sweep` of untouched uploads — [guide](../guide/client.md#chunked-uploads) |
| `ChunkSpool` / `ChunkSpoolConfig` / `ChunkSpoolKey` / `ChunkSpoolOpen` / `ChunkSpoolPart` / `ChunkSpoolAssembly` | _type_ | the spool, its directory, part size, file limit, meta schema and age; an upload's key; its declaration; one part; the assembled parts with a concatenating `stream()` |
| `ChunkSpoolErrorCode` | _type_ | the `AppError` codes a spool refuses with, each with its 4xx status: `UPLOAD_INVALID`, `UPLOAD_TOO_LARGE`, `UPLOAD_NOT_FOUND`, `UPLOAD_CONFLICT`, `UPLOAD_CHUNK_OUT_OF_RANGE`, `UPLOAD_CHUNK_SIZE`, `UPLOAD_INCOMPLETE` |
| `CHUNK_SPOOL_ERROR_CODES` / `isChunkSpoolErrorCode` | const / function | every `ChunkSpoolErrorCode` as a frozen list, and the guard for one — map them onto the app's own error codes, or a spool refusal reaches its client as an unknown 500 |

---

| Export | Kind | Purpose |
|---|---|---|
| `AtomicFilePublicationError` | class | published=true with cleanup/directory-sync/directory-close phase |
| `FileObservation` | type | observed descriptor dev/ino/size/nlink/mtimeMs/ctimeMs |
| `FileStatsView` | type | the file metadata an `accept` check receives: `FileObservation` plus mode, uid, gid and the kind checks; `fs.Stats` satisfies it, so declarations need no `@types/node` |
| `FileIdentityStats` | type | what `fileIdentity` reads: dev, ino, size and times as numbers or bigints; `fs.Stats` and `fs.BigIntStats` both satisfy it |
| `RegularFileError` / `RegularFileRefusal` / `JsonValueRefusal` | class / _type_ / _type_ | a refused read, with the message naming the path, the original failure as `cause` and `reason` — of the file: `not-regular`, `too-large`, `symbolic-link`, `rejected`, `unsupported` or `changed` (the file kept changing across a read and its one retry); of its bytes (`JsonValueRefusal`): `encoding` (not strict UTF-8), `syntax` (not JSON, or a `__proto__` key) or `schema` (refused or thrown). A refusal of the operating system (`ENOENT`, `EACCES`) is not a `RegularFileError` |
| `DEFAULT_JSON_FILE_BYTES` / `MAX_POLLED_JSON_CACHE_BYTES` | const | default regular-file JSON byte limit (1 MiB) and polled JSON cache memory ceiling (4 MiB) |
| `fileIdentity` | function | stable `dev:ino:size:mtime:ctime` identity string from `Stats` or `BigIntStats` |
| `readRegularFileSync` / `readRegularFile` | function | non-blocking (`O_NONBLOCK`) regular-file readers refusing FIFOs, directories, sockets and oversized files, retrying once on concurrent change; options `{ limit, noFollow, accept }`, plus `signal` for the async one |
| `isOwnerOnly` | function | whether a file or directory belongs to this account and no other account can open it (`fs.Stats` in): an `accept` for the readers above, and the question of a check of an installation |
| `ensurePrivateDirectorySync` | function | a directory only this account can open: mode `0700` under any umask, with every level it had to make, levels that stood already left alone. One that others could only read is closed to them; a link, a directory of another account, or one others can write to is refused |
| `RegularFileReadOptions` / `RegularFileAsyncReadOptions` / `RegularFileAccept` | _type_ | `noFollow` opens with `O_NOFOLLOW`, so a symbolic link as the last path component is refused (`reason: 'symbolic-link'`), never followed — links in the directories above it still are; `accept(info)` runs on the `fstat` of the descriptor the bytes are then read from, before any byte is read and on each attempt, so replacing the file at the path after the check changes nothing; the file is read only when it returns `true` (`reason: 'rejected'` otherwise) |
| `parseJsonBytes` / `readJsonFileSync` / `JsonValueSchema` | function / _type_ | strict fatal UTF-8 JSON parsing that refuses a `__proto__` key rather than dropping it, and schema validation (Zod and `{ safeParse }` compatible); every failure is a `RegularFileError` with reason `encoding`, `syntax` or `schema` |
| `readJsonOnce` / `JsonFileReading` / `PolledJsonFile` / `PolledJsonFiles` / `PolledJsonOptions` | function / _type_ / class / _type_ | classified JSON polling (`missing` / `unreadable` — the operating system or a file rule refused it, with the rule's `reason` / `invalid` — the bytes are not the value, with `reason` `encoding`, `syntax` or `schema` / `read`) with bounded LRU cache and `readChanged()` returning `null` when unchanged; `noFollow` and `accept` apply to every read from disk — a file whose identity is unchanged is answered from the cache, once a read found its last change at least 3 s old (a younger file is read and compared again, since a same-length rewrite in one tick of a coarse filesystem clock keeps size, mtime and ctime) — and with `noFollow` that shortcut uses `lstat`, so a symbolic link to the cached inode is refused too; a schema that throws is an `invalid` file |
| `PolledJsonFiles.refresh(entries)` / `PolledJsonFiles.refreshAsync(entries, { signal })` / `PolledJsonEntry` / `PolledJsonChange` / `MAX_POLLED_JSON_PATHS` | method / method / _type_ / _type_ / const | make the `{ path, options }` entries the tracked set and get its changes in their order: `changed` with the new reading for a new path or a new state, `removed` for a path that left the set. A path's own `options` replace the set's field by field (a set of explicit files that follow links and drop-ins read with `noFollow` and `accept`), and new options read the file again; a path listed twice is a `TypeError`. `refreshAsync` stats and reads asynchronously, commits nothing when aborted, and refuses every other call on the set while it runs. A declaration goes away either way: its path left the set (`removed`), or its file did (`changed` to `missing`). Tracking more than `MAX_POLLED_JSON_PATHS` (1024) throws `RangeError` — from `refresh`, `read` and `readChanged` alike — instead of evicting, since an evicted path would come back as a false change |
| `watchFile` / `WatchFileOptions` | function / _type_ | calls back after a file was written, replaced, removed or made, through links and directories that are not there yet, without a timer at rest; returns the way to stop. Options `settleMs`, `onError`, `keepAlive` ([guide](../guide/native-io.md#hear-of-a-changed-file)) |
| `watching` / `Watching` / `OpenWatchOptions` / `OnMissedOptions` / `OpenedWatch` / `WatchedChange` | const / _type_ | the one place of a process that opens watches: `open(path, changed, { recursive, persistent })`, `onMissed(look, { everyMs })` for what a Mac does not tell while any watch is opened or closed, and `heard()` ([guide](../guide/native-io.md#watches-of-your-own-on-a-mac)) |
| `createWatching` / `WatchingOptions` / `OpenWatch` | function / _type_ | the same for a test, over another `watch` or as on another system |
| `waitForDirectory` / `WaitForDirectoryOptions` | function / _type_ | resolves once a path satisfies `match` (`'directory'`, the default, waits for a directory; `'entry'` resolves as soon as any entry — regular file, broken or cyclic symlink, FIFO, or directory — exists at the target path while still refusing intermediate non-directory components), without a polling timer: `fs.watch` on the nearest existing ancestor, moving down as components appear and back up if the watched directory is removed; each watch start is followed by one immediate and one deferred rescan (`settleMs`, default 250) for an entry created before the watch saw it, and each event re-arms the watch, so a path removed and made again at once is followed; under `match: 'directory'`, a symbolic link at the path counts once it resolves to a directory; `signal` rejects with its reason and closes every watcher; `keepAlive: false` unreferences the watcher and the deferred rescan, so the wait does not hold the process |

## `stitchkit/spend`

Peer-free, server-only spend accounting for paid model APIs (→ [guide](../guide/spend.md), [ADR 0317](../decisions/0317-spend-gateway-records-before-the-call.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `createSpendGateway` / `SpendGateway` / `SpendGatewayConfig` / `SpendProvider` / `SpendStreamBeginInput` / `SpendStreamHandle` / `SpendStreamSettleInput` | function / _types_ | the one door: `fetchFor(provider)` is a `fetch` an SDK takes, and `beginStream(provider, { path, method? })` opens an accounted non-HTTP stream (such as a WebSocket) over the same attribution, `admit` refusal and fail-closed `store.begin`, returning `{ attemptId, attempt, origin, webSocketOrigin, headers(), settle() }`; credentials only for the provider's `origin`, the caller's credential headers dropped, `redirect: 'error'`, `x-request-id` = attempt id; `context` fills attribution from the agent runtime (`modelInvocationSpendAttribution`), `admit` refuses before the call, `onLedgerError` sees a failed close without failing the call; a reader's facts are kept only when they are valid facts |
| `SpendGatewayError` | class | `code`: `unknown-provider`, `origin-mismatch`, `no-attribution`, `intent-unrecorded`, `refused` (`admit` said no; recorded as a `refused` attempt) — every one refused before anything was sent |
| `runWithSpendAttribution` / `getSpendAttribution` | function | the attribution of every gateway call in a call chain (AsyncLocalStorage); nested calls refine, `labels` merge |
| `openAiCompatibleUsage` / `SpendFactsReader` | const / _type_ | reads `id`, `model` and `usage` (tokens, reasoning, cache, OpenRouter's `cost`) from a JSON body or the stream's events |
| `createSpooledSpendStore` / `SpooledSpendStore` / `SpooledSpendStoreConfig` | function / _types_ | a ledger that survives its database: on disk first (`0o600`, bounded), delivered after; `recover()` replays in order, an attempt before its receipts — a receipt whose attempt is undelivered waits on disk with it, in the live path too; once the store accepts a subsequent write, bounded single-flight in-process auto-drain and explicit `flush(): Promise<SpoolRecovery>` redeliver spooled rows in order without restarting; a record neither spooled nor stored refuses the call; `pendingCosts` and `openAttempts` pass through |
| `mergeSpendReceipt` | function | the monotone merge a ledger applies: a higher rank adds what it knows, outcomes advance strictly along `pending` < `orphaned` < real close (`succeeded` / `discarded` / `failed` / `aborted` / `refused`) where `discarded` refines `succeeded` without rolling back on late rank-3 reconciliation and never overwrites `failed`/`aborted`/`refused`, equal ranks give rank-1 real closes precedence over `pending`/`orphaned` regardless of `at` and otherwise resolve by `at` (breaking exact-timestamp ties by factual cost and then outcome finality), a reported cost is never erased, a non-factual rank-3 reconciler receipt neither pollutes a factual cost with `failureCode`/`failureMessage` nor leaves those fields behind once a factual price arrives (while rank 1–2 transport failure codes stay intact), and an `orphaned` sweep closes `pending` attempts of any rank while a real close supersedes `orphaned` and drops `failureCode: 'orphaned'` |
| `reconcilePendingSpend` / `SpendReconciler` / `ReconcilePendingSpendOptions` / `SpendReconcileResult` | function / _types_ | one pass over attempts whose cost is `pending`: settles qualified pre-execution HTTP 402 credit refusals as `costStatus: 'unknown'` with `PRE_EXECUTION_CREDIT_REFUSAL_CODE` without calling the provider billing API, asks each gateway's reconciler for the rest and settles rank-3 receipts; optional `maxPendingAgeMs` (positive safe integer validated upfront) settles attempts whose reconciler still returns `undefined` at or past that age since `record.receipt.at` (or `record.attempt.startedAt`) as `costStatus: 'unknown'` with `failureCode: 'price-never-reported'` (while reconciler throws and gateways without a reconciler stay `pending`); `onError` sees a reconciler that threw or returned invalid facts, an invalid record timestamp, or a receipt-merge failure (while broken `now()` clocks and `store.settle` failures still reject) |
| `createDeepgramSpendReconciler` / `DeepgramSpendReconcilerOptions` | function / _type_ | reconciler for Deepgram Management API (`/v1/projects` → `/v1/projects/{id}/requests/{requestId}`, or direct `projectId`): handles HTTP 404 and HTTP 200 `null`, parses both top-level and `{ request }` shapes, checks `request_id` parity, and returns `undefined` when `usd` is null rather than fabricating zero |
| `planSpendReconcileFailure` / `SpendReconcileFailureClassificationSchema` / `SpendReconcileFailureClassification` / `SpendReconcileFailurePlanInput` / `SpendReconcileFailurePlan` | function / schema / _types_ | deterministic retry/stop failure planner for spend reconciliation (`provider-receipt-delayed`, `receipt-unavailable`, `billing-access-denied`, `billing-lookup-unsupported`, `request-id-missing`, `billing-lookup-failed`) with bounded exponential backoff |
| `qualifyPreExecutionCreditRefusal` / `PRE_EXECUTION_CREDIT_REFUSAL_CODE` / `SpendCreditRefusalQualificationSchema` / `SpendCreditRefusalQualification` | function / const / schema / _type_ | qualify a failed HTTP 402 attempt as a non-billable pre-execution credit refusal only when zero execution/usage facts (including measured zero tokens) were observed |
| `calculateSpendRunway` / `SpendRunwayInput` / `SpendRunway` | function / _types_ | compute daily spend, remaining credit runway in days (`null` when trailing window spend is zero) and optional `low` threshold flag |
| `closeOrphanedSpend` | function | closes attempts left open longer than `olderThanMs` as `orphaned` with an `unknown` cost |
| `markSpendDiscarded` / `MarkSpendDiscardedOptions` / `SpendDiscardResult` / `SpendRecordFilter` | function / _types_ | idempotently reclassifies `succeeded` attempts matching `runId` and/or `attemptIds` (via `store.findRecords`) as `discarded`, preserving observed tokens, `costUsd`, and `pending` reconciliation state while leaving `aborted`, `failed`, `refused`, `pending`, `orphaned`, and already `discarded` rows untouched |
| `SpendAttributionSchema` / `SpendAttribution` / `SpendAttemptSchema` / `SpendAttempt` / `SpendReceiptSchema` / `SpendReceipt` / `SpendRecordSchema` / `SpendRecord` / `SpendFactsSchema` / `SpendFacts` / `SpendOutcomeSchema` / `SpendOutcome` / `SpendCostStatusSchema` / `SpendCostStatus` / `SpendLedgerStore` / `SpendReceiptRank` | schemas / _types_ | the records: attribution (free strings: `scope`, `purpose`, `operation`, `labels`, run/invocation/step links), the attempt, the receipt (`rank`, `outcome`, `facts`), and the ledger the application implements |

## `stitchkit/spend/testing`

| Export | Kind | Summary |
|--------|------|---------|
| `assertSpendCoverage` / `checkSpendCoverage` / `SpendCoverageReport` / `SpendCoverageError` | function / _types_ / class | scan a source tree: red on a value import of a listed model SDK (static, dynamic, `require`, re-export), a listed key name in code, a listed provider host in a string, an allowance nothing needs, or a scan of zero files; `import type` is ignored |
| `scanSpendCoverageSource` / `SpendCoverageFinding` | function / _type_ | the same rules over one source text |
| `SpendCoveragePolicySchema` / `SpendCoveragePolicy` | schema / _type_ | `modules` (optionally `symbols`), `envKeys`, `hosts`, `allowedFiles` with a reason each |

## `stitchkit/products`

Browser-safe schemas and constants of the release contract and of what the installer answers (→ [guide](../guide/products.md), [ADR 0373](../decisions/0373-an-installer-knows-the-release-contract-and-no-product.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `ProductDescriptionSchema` / `ProductDescription` | schema / _type_ | how a product describes itself: `id`, `label`, `repository`, `tagPrefix`, `command`, `publicKeys` |
| `productCommand` | function | `(product, system)` → the command that answers for the product on `darwin` or `linux` |
| `ProductSourceSchema` / `ProductSource` | schema / _type_ | where a release is read from: `github-release`, or a `folder` with the same files, where builds for other machines may be missing |
| `ProductReleaseManifestSchema` / `ProductReleaseManifest` / `ProductReleaseAssetSchema` / `ProductReleaseAsset` / `ProductRequirementSchema` / `ProductRequirement` | schema / _type_ | `manifest.json`: product, version, what it requires, and every file with its checksum; unknown fields are kept |
| `ProductInstallReportSchema` / `ProductInstallReport` | schema / _type_ | the last line of `install.sh --json` |
| `ProductBriefStatusSchema` / `ProductBriefStatus` / `ProductDaemonStateSchema` / `ProductDaemonState` / `ProductUpdateLimitSchema` / `ProductUpdateLimit` | schema / _type_ | the line of `status --brief --json`, with the product's own limit on updates |
| `ProductBuildSchema` / `ProductBuild` / `ProductServerSchema` / `ProductServer` / `ProductMcpSchema` / `ProductMcp` | schema / _type_ | the optional fields of that line: what the files were built from, the servers and whether a key for each is kept, where the MCP is |
| `ProgramRegistrationSchema` / `ProgramRegistration` | schema / _type_ | the file of a program in the list of a machine: `name`, `command`, and what it has besides: `socket` with the number of its `contract`, `icon`, `app`, `project`, `tells`, `service`, `capabilities` |
| `PROGRAM_CONTRACT` | const | the number of the [contract](../guide/program-host.md) that a program with a socket speaks; `registerProgram` writes it |
| `ProductIdSchema` / `ProductVersionSchema` | schema | a product id; an exact SemVer version |
| `parseProductReleaseSums` | function | read `SHA256SUMS`; throws on a line of another form or a name listed twice |
| `splitProductReleaseSignatures` | function | read `SHA256SUMS.sig`: one raw 64-byte signature, or two while a key changes |
| `PRODUCT_RELEASE_SCHEMA` / `PRODUCT_RELEASE_FILES` / `PRODUCT_INSTALLER_EXIT` / `BUN_PRODUCT_ID` | const | the edition of the manifest, the names of the fixed files, the installer's exit codes, the id of the runtime |
| `ProductStateSchema` / `ProductState` | schema / _type_ | what was read about one product; `unknown` is not `absent` |
| `ProductPlanSchema` / `ProductPlan` / `PlannedProductSchema` / `PlannedProduct` / `ProductPlanStepSchema` / `ProductPlanStep` / `ProductRefusalCodeSchema` / `ProductRefusalCode` | schema / _type_ | what an installation would do for each product asked for, or why it would not, the steps in order, and the one digest that confirms them |
| `ProductOutcomeSchema` / `ProductOutcome` / `ProductStepOutcomeSchema` / `ProductStepOutcome` / `ProductInstallEventSchema` / `ProductInstallEvent` | schema / _type_ | how an installation ended, step by step, and the events while it runs |
| `ProductUpdateRecordSchema` / `ProductUpdateRecord` | schema / _type_ | what an installation last learned about newer releases, and the last one it installed by itself |

## `stitchkit/products/install`

Peer-free installer for Bun or Node on macOS and Linux (→ [guide](../guide/products.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `createProductInstaller` | function | `status`, `plan` and `apply` over a list of products of one machine |
| `ProductInstaller` / `ProductInstallerOptions` / `InstallableProduct` / `BunLocation` | _types_ | the installer, its machine, products, deadlines, where a required Bun goes and the `gh` that reads a private repository |
| `ProductInstallRequest` / `ProductPlanOptions` / `ProductApplyOptions` / `ProductStatusOptions` | _types_ | what is asked for: a list of products, exact `versions` and `limits` by product, the confirmed `digest` |
| `createLocalProductMachine` / `LocalProductMachineOptions` | function / _type_ | the machine this process runs on; passes only the variables an installer needs |
| `ProductMachine` / `ProductMachineCommand` | _types_ | another machine as one function that runs a bash script |
| `createProductUpdates` / `ProductUpdates` / `ProductUpdatesOptions` | function / _types_ | how an installed program updates itself: `run` looks when it is time and installs when `mayInstall` allows it, `look` looks now (→ [guide](../guide/products.md#let-a-product-update-itself), [ADR 0390](../decisions/0390-a-product-decides-when-it-updates-and-stitchkit-remembers.md)) |
| `WaitingProductUpdate` / `ProductUpdateEvent` | _types_ | what `mayInstall` is asked about; `found`, `unreadable`, `installing` and `failed` |
| `registerProgram` / `unregisterProgram` / `ProgramPlace` / `ProgramRegistered` / `ProgramUnregistered` | functions / _types_ | put the file of a program in that list at installation, take it out at removal (→ [guide](../guide/products.md#say-that-the-program-is-here)) |
| `productUpdateRecordFile` / `ProductUpdateRecordFile` | function / _type_ | the record in a private file, `read` and `write`, for the service and its command line |

## `stitchkit/local-service`

What a local service keeps in its own SQLite database about the programs that call it. Bun or Node (→ [guide](../guide/local-service.md), [ADR 0375](../decisions/0375-a-local-service-keeps-clients-receipts-and-journal-in-its-own-database.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `LOCAL_SERVICE_MIGRATIONS` | const | the tables, as one run for `runSqliteMigrations(db, …)` with a ledger of its own |
| `createLocalClientStore` / `LocalClientStore` / `LocalClientStoreConfig` | function / _types_ | clients and their policies: `connect`, `authenticate`, `requestPolicy`, `accept`, `deny`, `setPolicy`, `rename`, `revoke`, `waitForDecision`; a policy that `widens` the current one waits for the owner |
| `createLocalAccessStore` / `LocalAccessStore` / `LocalAccessStoreConfig` / `AccessClients` | function / _types_ | the rights of the programs: `use` and `find` before an action, `ask` and `waitForAnswer` for a program, `accept`, `deny`, `allow`, `adds` and `revoke` for the owner, `watch` and `watchOverview` as live feeds, `close` before the server stops (→ [guide](../guide/local-service.md#rights), [ADR 0428](../decisions/0428-a-right-is-data-of-one-shape.md)) |
| `AccessUse` / `AccessAsk` / `AccessAnswer` / `AccessGiven` | _types_ | a right that is used now, with its `signal`, `run`, `follow` and `end`; what a program asks for; what the owner answers and gives, with `confirmedBy` for how they said yes |
| `AccessHolders` | _type_ | whose rights are asked for: one ID, or a program followed by its project and its machine, of which one is enough |
| `connectLocalService` / `LocalServiceConfig` / `LocalServiceConnection` / `LocalServiceContracts` / `LocalServiceClients` | function / _types_ | a program's side: typed clients over the socket, its key in a private file, waiting while the service starts; opens nothing before the first call |
| `programKeyPath` | function | the key file of a program in a folder, for any name the owner can read |
| `LocalClient` / `LocalClientConnection` / `LocalClientRequest` | _types_ | one client, what `connect` answers (the key is shown once), a request for a wider policy |
| `LocalClientRequestStateSchema` / `LocalClientRequestState` / `LocalClientNameSchema` | schema / _type_ | `waiting`, `accepted`, `denied`, `expired`, `replaced`, `revoked`; a client's name |
| `LocalClientErrorCode` | _type_ | the codes of the `AppError` the store throws |
| `createCommandReceipts` / `CommandReceipts` / `CommandReceiptsConfig` | function / _types_ | `run` carries out one command once for a client and its request ID; `recover` settles what a restart left open |
| `sendCommand` / `SendCommandOptions` / `SentCommand` | function / _types_ | the program's half of a command that runs once: it makes the request ID and asks again with it when the answer was lost |
| `requireConfirmation` / `CONFIRMATION_HEADER` | function / const | refuses a call with `409 CONFIRMATION_REQUIRED` and its reasons until a person has confirmed it |
| `keepServiceLogShort` / `ServiceLogOptions` | function / _type_ | the service cuts its own log, which launchd never does; one that cannot be cut goes to `onError` and does not end the service |
| `keepAwake` | function | keeps the computer from falling asleep until the returned function is called, on macOS and on Linux with systemd |
| `onWake` / `WakeOptions` | function / _type_ | calls a listener after the computer slept |
| `CommandCall` / `RunningCommand` / `CommandOutcome` / `CommandRecovery` | _types_ | what is run, `sent()` and `failed()` for the code that runs it, how it ended, what a restart left |
| `CommandRequestIdSchema` / `CommandReceiptErrorCode` | schema / _type_ | the request ID for a contract's input; `REQUEST_ID_REUSED` and `COMMAND_RECEIPTS_FULL` |
| `createActivityJournal` / `ActivityJournal` / `ActivityJournalConfig` | function / _types_ | `begin` before a call runs, `finish` after it, `list` by page, `recover` after a restart |
| `ActivityStart` / `ActivityOrigin` / `ActivityEntry` / `ActivityQuery` / `ActivityPage` / `ActivityUse` | _types_ | what is written, where the caller says it comes from, what is read back, how often a right was used |
| `ActivityKindSchema` / `ActivityKind` / `ActivityOutcomeSchema` / `ActivityOutcome` | schema / _type_ | `read` or `change`; `running`, `succeeded`, `rejected`, `failed`, `unknown` |
| `SERVICE_INTERRUPTED` | const | the code of a command or call whose process stopped before its end was written |

## `stitchkit/local-service/contract`

What a local service and its programs say about [rights](../guide/local-service.md#rights). It loads in a browser. → [ADR 0428](../decisions/0428-a-right-is-data-of-one-shape.md)

| Export | Kind | Summary |
|--------|------|---------|
| `defineAccess` / `AccessConfig` / `AccessDeclaration` | function / _types_ | from the places and the abilities of a product: the `schemas` of its contract, and `action` for the words |
| `AccessAbilities` / `AccessAbility` / `AccessAction` / `AccessNeed` | _types_ | the abilities by name, their titles, the words of each action, and an ability together with one of its own actions |
| `AccessWant` / `AccessTerm` / `AccessGrant` / `AccessGrantView` | _types_ | one thing to do in one place; for how long; a right; a right with whether it is `open` and how often it was `used` |
| `AccessRequest` / `AccessRequestState` / `AccessState` | _types_ | a request, where it stands, and rights with requests together |
| `accessErrors` / `AccessErrorCode` | const / _type_ | the refusals, as `defineErrors` gives them: `ACCESS_REQUIRED`, `ACCESS_OVER_MACHINE`, `ACCESS_IN_USE`, `ACCESS_REVOKED`, `ACCESS_EXPIRED`, `ACCESS_NOT_FOUND`, `ACCESS_TERM_PAST`, `ACCESS_REQUESTS_FULL` |

## `stitchkit/program`

The folders of an installed program and its settings. Bun or Node, Linux or macOS (→ [guide](../guide/program.md), [ADR 0393](../decisions/0393-a-program-has-one-place-for-its-files-and-its-settings.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `programFolders` / `ProgramFolders` / `ProgramFoldersOptions` / `ProgramKind` | function / _types_ | `config`, `data`, `state`, `cache`, `libexec` and `socket(name)` of a program of one account or of a machine service |
| `defineSettings` / `DefineSettingsOptions` / `SettingDefinition` / `SettingVerdict` | function / _types_ | settings described once: schema, default, what each one changes, a check of the machine before a write, its `title` and `place` in a window, and whether a change `opens` more rights; `file` keeps them in a JSON file the program already has |
| `SettingKindSchema` / `SettingKind` / `SettingPartSchema` / `SettingPart` / `SettingPlace` | schemas / _types_ | which field a window draws for a value, with its bounds; what a list, a record or an object holds, as one flat list; the page and the section → [guide](../guide/program.md#in-a-window) |
| `ProgramSettings` / `AnyProgramSettings` / `SettingValues` / `SettingSchemas` | _types_ | `read`, `list`, `plan` and `change`, and `changeOthers` for what else the file holds; the second one is for a command or a window, where names are known only at run time |
| `SettingChange` / `SettingAssignment` / `SettingNote` | _types_ | a new value, one entry of an object, or a return to the default; and why it is made |
| `SettingsOutcome` / `SettingChanged` / `SettingState` / `SettingRecord` | _types_ | what was changed, how a setting is shown, and a line of the journal |
| `SettingsError` / `SettingsErrorCode` | class / _type_ | `BROKEN_FILE`, `BAD_VALUE`, `UNKNOWN_SETTING`, `REFUSED`, `OPENS_MORE`, `NOT_WRITTEN` |
| `moveProgramFolders` / `MoveProgramFoldersOptions` / `ProgramFolderMove` / `MovedProgramFolders` | function / _types_ | one move out of older folders: copied, compared, and the old files kept for a time |

## `stitchkit/program/folders`

Where a program keeps its files, for one that needs nothing else of `stitchkit/program`, such as a client that looks
for the socket of a service. The exports are the same ones, and neither the settings nor Zod load with them
([guide](../guide/program.md#folders), [ADR 0437](../decisions/0437-a-small-client-takes-only-the-parts-it-uses.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `programFolders` / `ProgramFolders` / `ProgramFoldersOptions` / `ProgramKind` | function / _types_ | the folders of [`stitchkit/program`](#stitchkitprogram) |

## `stitchkit/service-host`

Peer-free server-only host supervision primitives built on `stitchkit/files` and `stitchkit/process` (→ [ADR 0309](../decisions/0309-service-host-supervision-primitives.md)).

### Verified artifacts & versioned activation

| Export | Kind | Summary |
|--------|------|---------|
| `verifyArtifactDirectory` | function | verify an immutable artifact directory against `manifest.json` (no symlinks/special files, exact inventory, SHA-256 with `fileIdentity` stability check, optional domain requirements) |
| `activateVersionedArtifact` / `rollbackVersionedArtifact` | function | install into `releases/<key>/` and atomically switch or roll back the `current` symlink with mandatory artifact verification; every release file and directory is fsynced before `current` names it, and the switch itself after |
| `computeArtifactManifestDigest` | function | compute canonical SHA-256 digest of a verified manifest |
| `ArtifactManifestSchema` / `ArtifactManifest` / `ArtifactFileEntrySchema` / `ArtifactFileEntry` | schema / _type_ | strict Zod v4 schemas and types for `manifest.json` and file inventory entries |
| `ArtifactVerificationError` / `ArtifactErrorCode` | class / _type_ | typed verification, activation and rollback error with closed error codes |
| `ARTIFACT_MANIFEST_FILENAME` / `DEFAULT_ARTIFACT_MAX_FILE_BYTES` / `DEFAULT_ARTIFACT_MAX_FILES` | const | default manifest filename and read/file count ceilings |
| `VerifyArtifactOptions` / `VerifiedArtifact` / `VerifiedArtifactFile` / `ActivateVersionedArtifactOptions` / `ActivatedArtifactResult` / `RollbackVersionedArtifactOptions` / `RollbackArtifactResult` | _types_ | verification, activation and rollback configuration and result shapes |

### Signed release manifests (Ed25519)

| Export | Kind | Summary |
|--------|------|---------|
| `manifestSigningPayload` | function | serialize a plain-object release manifest to bounded canonical JSON (UTF-16 sorted keys, no whitespace, rejects own `__proto__`, `-0`, non-finite numbers, cycles, accessors and non-plain objects with `CanonicalJsonError`); pass only the signed payload (omit detached `signature` and mutable URLs) |
| `signManifest` | function | sign a plain-object manifest's canonical JSON payload with an Ed25519 PKCS#8 private key (PEM or DER) under a trimmed safe `keyId` |
| `verifyManifestSignature` | function | verify a detached Ed25519 signature over a plain-object manifest against a pinned trust root without throwing; fails closed on every verdict other than `'valid'` |
| `freezeManifestTrustRoot` | function | validate a trust root with `ManifestTrustRootSchema` and return an immutable null-prototype snapshot with cached parsed Ed25519 keys |
| `ManifestSignatureSchema` / `ManifestSignature` | schema / _type_ | strict Zod v4 schema and type for a detached Ed25519 manifest signature (`algorithm`, safe `keyId`, canonical 64-byte base64 `signature`) |
| `ManifestTrustRootSchema` / `ManifestTrustRoot` | schema / _type_ | strict Zod v4 schema and type for non-empty pinned Ed25519 public keys by `keyId` (SPKI PEM or canonical 32-byte raw base64) |
| `ManifestSigningKey` / `SignManifestOptions` / `VerifyManifestSignatureOptions` / `ManifestSignatureVerdict` | _types_ | private Ed25519 key material (`string \| Uint8Array`), signing/verification options, and the closed 8-value verification verdict union |

### Linux `systemd` supervision

| Export | Kind | Summary |
|--------|------|---------|
| `renderSystemdServiceUnit` / `renderSystemdTimerUnit` | function | render strictly escaped `.service` (including `StartLimitIntervalSec`, `SuccessExitStatus`, `TimeoutStartSec`, `DynamicUser`, `Nice`, `IOSchedulingClass`, sandboxing directives, `BindReadOnlyPaths` and `ReadWritePaths`) and `.timer` units (`%`, `$`, `\`, `"`, injection rejection, explicit `allowHomeSpecifier`) |
| `checkSystemdUnit` / `checkSystemdTimerPair` / `systemdUnitActive` / `systemdMainPid` | function | inspect unit or `.service` + `.timer` pair digests, `systemctl show` state, active/enabled status, MainPID and foreign `<unit>.d/*.conf` drop-ins across `UnitPath` even when `LoadState=not-found` (with `acceptDropIns` only one that sets `ExecStart=` is foreign); `missing` only when nothing else answers for the name — a vendor, transient or generated unit loaded with no file at `unitPath` is `fragment-mismatch`; `FragmentPath` is compared with `unitPath` after resolving links in their directories (`fragmentIsUnitPath`), so a unit under a linked directory is ours |
| `installAndStartSystemdUnit` / `reloadSystemdUnit` / `installSystemdTimerPair` | function | apply, enable and reload `.service` units (with stability-window MainPID monitoring) or `.service` + `.timer` pairs (enabling/starting only the `.timer`, never starting the companion `.service`) with automatic rollback (refused with `FOREIGN_FRAGMENT` before any write when systemd loads a unit from elsewhere; `rolledBack: true` only when every rollback step succeeded, enablement included; a relative or unnormalised unit path is `INVALID_CONFIG`) |
| `createDefaultSystemdHostAdapter` | function | default Linux adapter backed by `runNativeCommand`, `readRegularFile` and `writeFileAtomic`; runs `/usr/bin/systemctl` with a declared environment (`PATH=/usr/sbin:/usr/bin:/sbin:/bin`, `HOME`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`) |
| `SystemdScopeSchema` / `SystemdScope` / `SystemdServiceUnitConfigSchema` / `SystemdServiceUnitConfig` / `SystemdBindReadOnlyPath` / `SystemdTimerUnitConfigSchema` / `SystemdTimerUnitConfig` | schema / _type_ | strict Zod v4 schemas and types for `system`/`user` `.service` and `.timer` configuration and `BindReadOnlyPaths=` and `ReadWritePaths=` entries |
| `buildBunProgram` / `BuildBunProgramOptions` / `BuiltBunProgram` / `BunProgramPlugin` / `BunProgramTarget` | function / _types_ | one file from a Bun program, for a Mac or for Linux, that reads no `bunfig.toml`, `.env`, `tsconfig.json` or `package.json` where it starts, with the native addon of StitchKit in it, `files` under names of their own and the [threads](../guide/local-service.md#start-a-thread-in-it) its code starts; `guard` puts the small owner-loss guard [beside it](../guide/local-service.md#give-it-a-small-guard); on a Mac `signing` signs it and its addons under an identifier of its own ([guide](../guide/local-service.md#build-the-program)); `bytecode` and `splitting` make it [start faster](../guide/local-service.md#make-it-start-faster), and `plugins` takes those of Bun; `inputs` of the answer names every file in it |
| `BunProgramError` | class | the refusal of `buildBunProgram`: `INVALID_CONFIG`, `COMPILE_FAILED`, `CANCELLED` or `TIMEOUT` |
| `embeddedFile` | function | a file that `files` of `buildBunProgram` put into this program, by its name; `undefined` when there is none |
| `installProgram` / `InstallProgramOptions` / `InstalledProgram` | function / _types_ | install or update a program that nobody signed, in one step; a process of the previous build goes on with it |
| `ServiceProcesses` | _type_ | what the processes of a service are called, for `processes` of `createSystemdService` and `createMacosService` |
| `ServiceReady` | _type_ | the question `ready` of `createSystemdService` and `createMacosService` asks: it gets a signal and `{ owns }`, and answers `current` or `outdated`, or rejects while nobody answers |
| `createSystemdService` / `SystemdService` / `SystemdServiceOptions` / `SystemdServiceStatus` | function / _types_ | a service that systemd keeps running for the machine or for one user, with the calls of `createMacosService`: `install`, `restart`, `stop`, `status` (including `stopped`, the one owner-stopped rule shared with `keepStopped` and `servicePart`), `owns`, `isCurrent`, `uninstall`; `processes` gives the service and its helpers names of their own; the program and the unit from before come back when a changed one does not answer, drop-ins of the owner stay, and `install({ keepStopped: true })` starts nothing that was stopped ([guide](../guide/local-service.md#run-it-on-linux)) |
| `createProductPause` / `servicePart` / `ProductPause` / `ProductPauseOptions` / `ProductPausePart` / `PausableService` / `ProductPauseResult` / `ProductResumeResult` / `ProductPauseRecordSchema` / `ProductPauseRecord` / `ProductPauseError` / `ProductPauseErrorCode` | functions / schema / class / _types_ | pause and resume a product's service and app parts around data backup or restore: writes a `0600` record atomically under `withExclusiveLock` before stopping any part, keeps owner-stopped parts stopped (`status().stopped`), merges repeat `pause()` calls without losing prior entries, resumes from standing definitions and waits for readiness before removing the record, and fails loudly on corrupt records or unknown part names ([guide](../guide/local-service.md#pause-a-product-while-its-data-is-copied), [ADR 0413](../decisions/0413-product-pause-records-before-stopping.md)) |
| `explainHostRefusal` / `HostRefusalHints` / `HostRefusalCode` | function / _types_ | runs a command that changes the service or the app of this machine, and makes a refusal of macOS, launchd or systemd an `AppError` with its words and the next step (→ [guide](../guide/local-service.md#give-the-service-commands)) |
| `SystemdUnitError` / `SystemdUnitErrorCode` | class / _type_ | typed systemd inspection/apply/rollback error; `MANAGER_UNREACHABLE`, `NOT_INSTALLED`, `FOREIGN_OWNER` and `NOT_READY` come from `createSystemdService` |
| `SystemdCommandResult` / `SystemdHostAdapter` / `CheckSystemdUnitOptions` / `SystemdUnitCheckStatus` / `SystemdUnitCheckResult` / `SystemdUnitQueryOptions` / `ApplySystemdUnitOptions` / `SystemdApplyResult` / `CheckSystemdTimerPairOptions` / `SystemdTimerPairCheckResult` / `InstallSystemdTimerPairOptions` / `SystemdTimerPairInstallResult` | _types_ | adapter, inspection, query, apply and timer-pair contracts |
| `ServiceHostPathState` | _type_ | what `inspectPath` of a `SystemdHostAdapter` or `LaunchdHostAdapter` finds at a path by `lstat`: `missing`, `file` with its `mode`, `symlink` with its `target`, or `other`. An apply or reload refuses a link or a non-regular node at `unitPath`/`plistPath` with `FOREIGN_FRAGMENT` before any write, and a rollback restores the file's previous mode; `canonicalPath(path)` resolves the links in a path's directories (last component as given) for the comparison with the path a manager reports |

### macOS `launchd` supervision

| Export | Kind | Summary |
|--------|------|---------|
| `renderLaunchdPlist` | function | render XML-escaped launchd `.plist` rejecting NUL/control characters and malformed env keys, including `AssociatedBundleIdentifiers`, `LimitLoadToSessionType`, `ExitTimeOut` (`exitTimeoutSec`), `StartInterval` (`startInterval`), and `StartCalendarInterval` (`startCalendarInterval` single dict or array) |
| `lintLaunchdPlist` / `readLaunchdPlist` / `PLUTIL_PATH` | function / const | validate plist XML via `/usr/bin/plutil -lint` and read plist dictionaries via `/usr/bin/plutil -convert json` (guarding `Code=257` permission errors) |
| `parseLaunchctlPrint` / `isLaunchdStartingState` / `resolveLaunchdDomain` / `inspectLaunchdJob` / `bootoutLaunchdJob` | function | parse top-level `launchctl print` properties (`state`, `jobState`, `program`, `workingDirectory`, `arguments`, `pid`, `runs`, `path`, `lastExitCode`, `lastExitCodeRaw`, `lastTerminatingSignal`, `properties`), classify transitional startup states (`spawning`, `xpcproxy`, `spawn scheduled`), resolve active launchd domains (`system` for root, `gui/<uid>` with fallback to `user/<uid>`), inspect jobs, and unload via `launchctl bootout` with settle polling across `gui/<uid>`, `user/<uid>`, `system`, or `'auto'` domains |
| `reloadLaunchdJob` | function | reload via optional `plutil -lint` + `bootout` + settle + `bootstrap` (never `kickstart -k`) in an explicit (`gui/<uid>`, `user/<uid>`, `system`), `'auto'`, or UID-derived domain, checking `expectedProgram` and stability with automatic rollback; a job of the label loaded from another plist is refused with `FOREIGN_FRAGMENT` before `bootout`, and a relative or unnormalised `plistPath` with `INVALID_CONFIG`; the plist launchd names is compared with `plistPath` after resolving links in their directories (`/private/tmp` for `/tmp` on macOS); a link at `plistPath` itself is still refused |
| `createDefaultLaunchdHostAdapter` | function | default macOS adapter backed by `runNativeCommand`, `readRegularFile` and `writeFileAtomic` |
| `LaunchdKeepAliveSchema` / `LaunchdSessionTypeSchema` / `LaunchdSessionType` / `LaunchdCalendarIntervalSchema` / `LaunchdCalendarInterval` / `LaunchdPlistConfigSchema` / `LaunchdPlistConfig` | schema / _type_ | strict Zod v4 schemas and types for launchd plist and `StartCalendarInterval` configuration |
| `LaunchdJobError` / `LaunchdJobErrorCode` | class / _type_ | typed launchd error with rollback metadata |
| `LaunchdDomain` / `LaunchdDomainTarget` / `ResolveLaunchdDomainOptions` / `LaunchdJobInspection` / `LaunchdCommandResult` / `LaunchdHostAdapter` / `InspectLaunchdJobOptions` / `BootoutLaunchdJobOptions` / `LintLaunchdPlistOptions` / `ReadLaunchdPlistOptions` / `ReloadLaunchdJobOptions` / `LaunchdReloadResult` | _types_ | domain target, resolver, adapter, plist lint/read, bootout, inspection and reload contracts |

### Live process & Unix-socket identity

| Export | Kind | Summary |
|--------|------|---------|
| `verifySupervisedProcess` | function | verify live PID birth identity, `exe`/`argv` and optional listening Unix socket ownership (the listener bound to the path's filesystem node, read with `ss`, among the sockets in `/proc/<pid>/fd/*`; an unlinked name another process took over, or a socket published by hard link under a second name, is judged by the node, not the name), re-confirming `probeProcessOwner` and re-snapshotting `/proc/net/unix` across in-process reloads to close PID-reuse TOCTOU races; `expectedExe` matches the kernel's fully resolved executable path (`resolveExecutablePath` of the adapter), so a path through a link names the same program |
| `parseProcNetUnixListeningSockets` | function | extract listening Unix sockets (`St=01`, `SO_ACCEPTCON`, non-zero inode) preserving spaces and `@abstract` names |
| `createDefaultProcessIdentityAdapter` | function | default Linux `/proc` adapter backed by `observeProcessInstance` and `probeProcessOwner`; a `socketPath` check requires iproute2 `ss` at `/usr/bin/ss` or `/usr/sbin/ss` (never looked up on `PATH`) and answers `socket-unverifiable` without it; a socket counts only where `/proc/net/unix` and `ss` agree on it (an `@abstract` name too), and a line of either table that is not a record — a socket name holding a line break — makes the check `socket-unverifiable` |
| `ProcNetUnixSocket` / `ProcessIdentityAdapter` / `ArgvMatchMode` / `VerifySupervisedProcessOptions` / `SupervisedProcessUnavailableReason` / `SupervisedProcessConflictReason` / `SupervisedProcessVerification` | _types_ | socket record, adapter, options and `verified` / `runtime-unavailable` / `runtime-conflict` discriminated union |

### In-process config reloader

| Export | Kind | Summary |
|--------|------|---------|
| `startConfigReloader` / `createJsonConfigSource` | function | in-process supervisor that hears of a changed config from its source, validating new config before stopping the active handle, with 1-slot coalescing, broken-digest deduplication, rollback on start failure, a retry with a growing pause (`backoff`) while nothing is running or the source cannot be read, no timer otherwise, one `stop` per handle even when it outlives its timeout, and `ShutdownTarget` compatibility for `bindProcessSignals`; with `update` a change goes to the running handle, see below (→ [ADR 0312](../decisions/0312-daemon-reloader-event-loop-delay-and-lock-diagnosis.md), [ADR 0431](../decisions/0431-a-running-service-may-take-its-new-config-in-place.md), [ADR 0439](../decisions/0439-whoever-changes-something-tells-of-it.md)) |
| `ConfigReloader` / `ConfigReloaderOptions` / `ConfigReloaderUpdate` / `ConfigReloaderShutdownOptions` / `ConfigReloaderShutdownResult` / `ConfigReloaderStatus` / `ConfigReloaderState` / `ConfigReloaderPhase` / `ConfigReloaderError` / `ConfigReloaderClock` / `ConfigSource` / `ConfigSourceReading` / `JsonConfigSourceOptions` | _types_ | reloader handle, options, source contract (`read`, and `watch` that tells of a change), status, phase, error and shutdown types |
| `DEFAULT_CONFIG_UPDATE_TIMEOUT_MS` | const | how long `update` may take unless `updateTimeoutMs` says otherwise, 10 seconds |

A restart closes the connections of everyone, also when one line of the config changed. `update` gives the change to the running handle instead:

```ts
await startConfigReloader({
  source: createJsonConfigSource({ path, schema: BrokerConfig }),
  start: (config, signal) => startBroker(config, signal),
  stop: (broker) => broker.close(),
  update(broker, { next, previous }) {
    if (next.port !== previous.port) return 'restart';
    broker.setGrants(next.grants);
    return 'applied';
  },
});
```

| What `update` does | What the reloader does |
|----------|------------------------|
| answers `applied` | the handle goes on; the new config and its digest are the active ones, a later rollback returns to them, and `reloads` and `onReload` count it like any reload |
| answers `restart` | stops the handle and starts another, as without `update`. Answer it before you change anything |
| throws, or passes `updateTimeoutMs` | reports `onError` with the phase `update`, then restarts. A handle that took half of a change must not go on, because the change may take rights away |

`update` gets a validated config and never runs beside `start` or another `update`. A shutdown waits for it and then stops the handle. When its time is up its `signal` aborts and the handle is stopped, so an `update` that waits for something must watch the signal.
| `DEFAULT_CONFIG_START_TIMEOUT_MS` / `DEFAULT_CONFIG_STOP_TIMEOUT_MS` | const | default 30 s start timeout and 10 s stop timeout |

## `stitchkit/service-host/macos`

Peer-free server-only evolving entrypoint for macOS signed `.app` bundles (including inside-out multi-component signing, entitlements isolation audits, and atomic signed `.dmg` packaging), LaunchServices maintenance, and TCC responsibility inspection (→ [ADR 0313](../decisions/0313-service-host-macos-signed-bundles-and-launch-services.md), [ADR 0352](../decisions/0352-macos-bundle-swap-launchservices-and-test-isolation.md), [ADR 0353](../decisions/0353-macos-multi-component-signing-and-atomic-dmg-builder.md)).

### Code signing, entitlements & `.dmg` packaging

| Export | Kind | Summary |
|--------|------|---------|
| `findDeveloperIds` / `resolveSigningIdentity` / `signBundle` / `verifySignedBundle` | function | fail-closed Developer ID Application discovery, optional `teamId` filtering/pinning, signing (hardened runtime + `--timestamp` by default, explicit `--timestamp=none` when `timestamp: false`, optional `identifier`/`keychain`, refusing ad-hoc `'-'`), and full-chain `codesign --verify --strict` + `-dvvv` verification |
| `parseDeveloperIdsOutput` / `parseCodesignDetails` | function | pure parsers for `security find-identity` and `codesign -dvvv` stderr metadata |
| `parseCodesignEntitlements` / `readSignedEntitlements` / `DEFAULT_FORBIDDEN_MACOS_ENTITLEMENTS` | function / const | strict XML 1.0 entitlements plist parser, `/usr/bin/codesign -d --entitlements - --xml` reader, and default forbidden entitlement list (`com.apple.security.cs.allow-dyld-environment-variables`) |
| `signMultiComponentAppBundle` / `verifyMultiComponentAppBundle` | function | inside-out (deepest-first, outer `.app` last, never `--deep` during signing) Developer ID signing and verification for multi-component `.app` bundles with staged `0o600` per-helper entitlements, exact entitlements isolation audits, and optional post-sign execution smoke (→ [ADR 0353](../decisions/0353-macos-multi-component-signing-and-atomic-dmg-builder.md)) |
| `buildSignedDmg` / `verifySignedDmg` / `MACOS_DMG_FORMATS` | function / const | atomic `.dmg` packager staging `appPath` into a same-volume `*.noindex` directory with optional `/Applications` symlink, `hdiutil create` (`'UDZO' \| 'ULFO' \| 'UDBZ'`), Developer ID signing, pre-publish Apple-anchored `codesign --verify`, O(1)-memory SHA-256, and atomic `rename` with `finally` cleanup; `window` gives the image its look in Finder (→ [guide](../guide/local-service.md#give-the-disk-image-a-window)) |
| `MacosDmgWindow` | _type_ | the window of a `.dmg`: `size`, the places of `app` and `applications`, `iconSize`, `background` |
| `MacosCodesignError` / `MacosCodesignErrorCode` / `MacosDmgError` / `MacosDmgErrorCode` | class / _type_ | typed signing/verification and `.dmg` staging/packaging errors |
| `DeveloperIdIdentity` / `ParsedCodesignDetails` / `VerifiedBundleSignature` / `CodesignEntitlementValue` / `FindDeveloperIdsOptions` / `ResolveSigningIdentityOptions` / `SignBundleOptions` / `VerifySignedBundleOptions` / `ReadSignedEntitlementsOptions` / `AppBundleComponentSmoke` / `AppBundleSigningComponent` / `SignedAppBundleComponentResult` / `SignMultiComponentAppBundleOptions` / `SignMultiComponentAppBundleResult` / `VerifyMultiComponentAppBundleOptions` / `VerifyMultiComponentAppBundleResult` / `MacosDmgFormat` / `VerifySignedDmgOptions` / `VerifiedDmgSignature` / `BuildSignedDmgOptions` / `BuildSignedDmgResult` | _types_ | identity, parsed details, entitlements, multi-component signing/smoke, and `.dmg` options and verified results |

### Apps and services

| Export | Kind | Summary |
|--------|------|---------|
| `buildMacosApp` / `BuildMacosAppOptions` / `BuiltMacosApp` | function / _types_ | build and sign an `.app` from Swift sources or around a finished program (→ [guide](../guide/local-service.md#run-it-on-a-mac)) |
| `MacosSwiftProgram` / `MacosBuiltProgram` / `MacosLauncherProgram` / `MacosLauncherCommands` / `MacosAppHelper` / `MacosArchitecture` | _types_ | the main program: Swift sources, a finished file, or a launcher that starts the program of a service outside the app, with the `commands` and the `programIdentifiers` written into it; further programs inside the app, `arm64` or `x86_64` |
| `notarizeMacosApp` / `NotarizeMacosAppOptions` / `NotaryCredentials` / `NotarizedMacosApp` | function / _types_ | have Apple check a signed `.app`, `.dmg` or bare program, wait, attach the answer and verify it; a keychain profile or an App Store Connect key |
| `installMacosApp` / `InstallMacosAppOptions` / `InstalledMacosApp` | function / _types_ | install or update a signed app from a directory, a `.zip` or one carried in the program, `{ embedded: 'Home.app.zip' }`; the new app is copied and verified before the running one quits, and a failure after that starts the previous one again with `open`; without `teamIdentifier` it is the developer of the running program |
| `readMacosSignature` / `MacosSignature` | function / _type_ | the identifier and the Team ID a file, an app or a running process is signed with; by default this process |
| `inspectMacosApp` / `uninstallMacosApp` / `MacosAppPlace` / `MacosAppStatus` | function / _types_ | read and remove an installed app; another product at its place is refused, and under a changed `HOME` there is no app in `/Applications` |
| `macosAppPart` / `MacosAppPausePartOptions` | function / _type_ | wraps a macOS `.app` as a `ProductPausePart` for `createProductPause`: detects running instances with `inspectMacosApp`, quits with the shared `installMacosApp` quit path, and restarts quietly via `startMacosAppQuietly` without raising a window |
| `macosServiceAppPath` | function | where the app of a service stands: `~/.local/libexec/<name> Service.app` |
| `MacosAppExtension` | _type_ | one of the `extensions` of `buildMacosApp`, such as the widgets of the app: its Swift sources, its extension point, `Info.plist` entries and entitlements ([guide](../guide/local-service.md#build-an-app)) |
| `MacosScheduledServiceOptions` / `MacosServiceSchedule` | _types_ | `schedule: { everySeconds, atLoad? }` of `createMacosService`, in the place of `ready`: launchd starts the program from time to time and it has no process in between ([guide](../guide/local-service.md#start-it-from-time-to-time)) |
| `createMacosService` / `MacosService` / `MacosServiceOptions` / `MacosServiceStatus` / `MacosServiceApp` / `MacosEarlierProgram` | function / _types_ | a launchd service with a signed app out of the person's sight, or in a signed file of its own with `program.path`: `install`, `restart`, `stop`, `status`, `owns`, `isCurrent`, `app`, `uninstall`; `install` moves it from an earlier place, `movedFrom` names one that was not its own app; `umask` closes its files to other accounts; `runAs` runs it for the whole machine under an account of its own; `associatedApp` names the app macOS shows it under; `processes` gives the service and its helpers names of their own in the list of processes; `ready` may answer `outdated`, and `installation` tells two checkouts apart; `earlierInstallations` takes over the marks of earlier versions; an update that does not answer is replaced by the build from before |
| `buildSwiftProgram` / `BuildSwiftProgramOptions` | function / _type_ | a program that is no app, from the same Swift sources with flags of its own |
| `installMacosProgram` / `InstallMacosProgramOptions` | function / _type_ | install or update a signed program that is no app; its copy is checked before it takes the place, and a file there that another developer signed, or nobody, is refused with `FOREIGN_OWNER` |
| `createMacosWindowAsks` / `MacosWindowAsks` / `MacosWindowAsksOptions` / `MacosWindowAsk` / `MacosWindowShown` / `MacosWindowTold` | function / _types_ | the service's side of a command that shows a person a place in the window of its app: `show`, `listen`, `tell` ([guide](../guide/local-service.md#show-a-place-in-the-window)) |
| `askMacosWindow` / `AskMacosWindowOptions` | function / _type_ | the command's side: asks the window and starts an app that is closed, behind whatever a person does |
| `findMacosWindowItem` / `MacosWindowItem` | function / _type_ | the one item a person or an agent named in words, or the only one when nothing was named; none or several are refused with what there is |
| `runMacosAppLive` / `RunMacosAppLiveOptions` / `MacosLiveApp` / `MacosLiveEvent` | function / _types_ | run an app from its Swift sources during development and show every edit in it, by new function bodies or a new start in the same place |
| `keepMacosAppLive` / `KeepMacosAppLiveOptions` / `MacosInstalledApp` / `MacosInstalledLiveEvent` | function / _types_ | keeps the installed app the same as a checkout: every edit is compiled into a new build of the whole app, signed, and taken over by the running process with its window; needs `macosInstalledLiveSources()` of `stitchkit-macos` |
| `createMacosOwnerAsks` / `MacosOwnerAsks` / `MacosOwnerAsksOptions` / `MacosOwnerQuestion` / `MacosOwnerDecision` | function / _types_ | asks the owner through the signed app and holds the call until there is an answer; opens a closed app, shows one question at a time and takes an answer only from the app at its place |
| `MacosOwnerPhone` / `MacosOwnerPhoneOptions` / `MacosOwnerPhoneQuestion` | _types_ | with the option `phone` the owner may answer from an iPhone: `phone.challenge` gives the bytes it shows and signs, `phone.confirm` has the app check the signature for one action, `phone.end` closes the question ([guide](../guide/local-service.md#let-a-phone-answer)) |
| `verifyPeerApp` / `VerifyPeerAppOptions` / `VerifiedPeerApp` | function / _types_ | check that a running process is the app of a bundle identifier and a Team ID; with the `pidVersion` of `unixPeerOf`, that it still runs the program that connected |
| `MacosAppError` / `MacosAppErrorCode` | class / _type_ | `INVALID_CONFIG`, `COMMAND_FAILED`, `SOURCE_MISSING`, `FOREIGN_OWNER`, `STILL_RUNNING`, `NOT_INSTALLED`, `NOT_READY`, `FOREIGN_HOME`, `BUILD_NOT_STARTED`, `NOTARIZATION_REFUSED`, `NOTARIZATION_PENDING`; `owner` with `FOREIGN_OWNER`, `earlierIsBack` with `NOT_READY`, `submissionId` with the two of notarization |
| `PlistValue` | _type_ | a value of an `Info.plist` entry: text, flag, number, list or dictionary |

### Hardened C11 `.app` launcher & bundle install

| Export | Kind | Summary |
|--------|------|---------|
| `renderMacosLauncherSource` / `compileMacosLauncher` | function | generate C11 launcher source (byte-array encoded parameters, `posix_spawn`, `getppid() == 1`, strict syscall checks) and compile via `/usr/bin/clang` |
| `LAUNCHER_EXIT_NOT_LAUNCHD` / `LAUNCHER_EXIT_FOREIGN_PROGRAM` / `MacosLauncherConfigSchema` / `MacosLauncherConfig` / `MacosLauncherError` / `MacosLauncherErrorCode` / `CompileMacosLauncherOptions` / `CompileMacosLauncherResult` | const / schema / class / _types_ | exit code `78` (not started by launchd) and `77` (a program of another developer, or a command the launcher was not built with), launcher config schema, error and compiler options/result |
| `renderBundleInfoPlist` / `computeBundleSpecDigest` / `BUNDLE_SPEC_DIGEST_PLIST_KEY` | function / const | render bundle `Contents/Info.plist` with canonical `StitchkitBundleSpecDigest` for drift detection |
| `MacosBundleInfoPlistConfigSchema` / `MacosBundleInfoPlistConfig` / `MacosBundleDigestInput` | schema / _types_ | strict bundle Info.plist schema and digest input |
| `ensureSignedBundle` / `replaceAppBundle` / `resolveMacosBundleStagingRoot` / `swapDirectoriesDarwin` / `createDefaultMacosBundleHostAdapter` / `createDefaultMacosBundleSwapAdapter` | function | off-Applications same-volume staging (`~/Library/Caches/<bundleId>/install.noindex` with sibling fallback), composable `.app` replacement with canonical LaunchServices ordering, `beforeSwap` right before the exchange and `afterSwap` right after it, APFS case-only rename, `RECOVERY` marker refusal, atomic `renameatx_np(..., RENAME_SWAP)` via Darwin N-API, same-team pinning, and idempotent signed launcher installation (→ [ADR 0352](../decisions/0352-macos-bundle-swap-launchservices-and-test-isolation.md)) |
| `MACOS_BUNDLE_RECOVERY_MARKER` / `MacosBundleInstallError` / `MacosBundleInstallErrorCode` / `MacosBundleHostAdapter` / `MacosBundleSwapAdapter` / `ResolveMacosBundleStagingRootOptions` / `MacosBundleStagingRoot` / `ReplaceAppBundlePhase` / `ReplaceAppBundleOptions` / `ReplaceAppBundleResult` / `EnsureSignedBundleOptions` / `EnsureSignedBundleResult` | const / class / _types_ | recovery marker filename (`'RECOVERY'`), install/rollback error (with `RECOVERY_REQUIRED` and `recoveryMarkerPath`), injectable adapters, staging/swap options, and results |

### Apple squircle `AppIcon.icns`

| Export | Kind | Summary |
|--------|------|---------|
| `assertSafeSvg` / `renderAppleSquircleSvg` / `assertValidIcnsBytes` / `generateAppIconIcns` | function | strict SVG allowlist validation, Apple 824×824 squircle framing, `.icns` validation and 10-slot iconset generation via AppKit/`sips`/`iconutil`; a tile whose corners are not transparent is refused |
| `APPLE_ICON_CANVAS_PX` / `APPLE_ICON_TILE_PX` / `APPLE_ICON_INSET_PX` / `APPLE_ICON_CORNER_RADIUS_PX` / `APPLE_ICONSET_SLOTS` | const | Apple icon grid geometry constants and `.iconset` slot definitions |
| `AppleIconsetSlot` / `MacosIconSourceSchema` / `MacosIconSource` / `RenderAppleSquircleSvgOptions` / `GenerateAppIconIcnsOptions` / `GenerateAppIconIcnsResult` / `MacosIconError` / `MacosIconErrorCode` | schema / class / _types_ | icon source schema, options, result and error |

### LaunchServices (`lsregister`) & TCC responsibility

| Export | Kind | Summary |
|--------|------|---------|
| `registerBundle` / `forgetRegistration` / `isHostLaunchServicesDisabled` / `scanLsregisterDump` / `forgetStaleRegistrations` / `forgetBuildTree` / `createLsregisterDumpParser` / `parseLsregisterDump` | function | `lsregister` registration, `-10814`-aware unregistration, host `lsregister` test-isolation predicate (`STITCHKIT_DISABLE_HOST_LSREGISTER`), streaming O(1)-RAM dump scanning, and protected stale/build-tree cleanup |
| `LSREGISTER_PATH` / `MACOS_DISABLE_LSREGISTER_ENV` / `KLS_APPLICATION_NOT_FOUND_ERR` / `DEFAULT_LSREGISTER_DUMP_MAX_BYTES` / `DEFAULT_MAX_UNREGISTRATIONS` | const | `lsregister` binary path, host-isolation env var name, `-10814` code and safety ceilings |
| `LsregisterBundleRecord` / `ForgetRegistrationResult` / `ForgetStaleRegistrationsResult` / `LaunchServicesBundleOptions` / `ScanLsregisterDumpOptions` / `ForgetStaleRegistrationsOptions` / `ForgetBuildTreeOptions` / `MacosLaunchServicesError` / `MacosLaunchServicesErrorCode` | class / _types_ | LaunchServices record, options, results and errors |
| `inspectResponsibleProcess` / `verifyProcessSubtreeResponsibility` / `collectProcessSubtreePids` / `parsePsPidPpidTable` / `isExecutableInsideBundle` / `createDefaultMacosResponsibilityAdapter` | function | macOS TCC responsibility inspection via Darwin N-API (`responsibility_get_pid_responsible_for_pid` + `proc_pidpath`) with `observeProcessInstance` TOCTOU re-check and BFS process subtree verification |
| `PsProcessEntry` / `MacosResponsibilityStatus` / `MacosResponsibilityReason` / `ResponsibleProcessInspection` / `SubtreeResponsibilityVerification` / `MacosResponsibilityAdapter` / `InspectResponsibleProcessOptions` / `VerifyProcessSubtreeResponsibilityOptions` | _types_ | responsibility inspection and subtree verification contracts |
| `CLANG_PATH` / `CODESIGN_PATH` / `HDIUTIL_PATH` / `ICONUTIL_PATH` / `OSASCRIPT_PATH` / `PS_PATH` / `SECURITY_PATH` / `SIPS_PATH` / `canonicalizeMacosPath` / `normalizeMacosSyntheticPath` / `isPathWithinDirectory` / `createDefaultMacosCommandRunner` / `MacosCommandOptions` / `MacosCommandResult` / `MacosCommandRunner` | const / function / _types_ | absolute macOS utility paths, synthetic `/var`/`/tmp` path helpers and injectable command runner; the default runner passes a declared environment only (fixed `PATH`; `HOME`, `TMPDIR`, `DEVELOPER_DIR`, `SDKROOT`, `TOOLCHAINS` when set; the call's `env` on top) |


## `stitchkit/service-host/macos/contract`

What a service and its Mac app say to each other: a command that shows a person
[a place in the window](../guide/local-service.md#show-a-place-in-the-window), and
[a question to the owner](../guide/local-service.md#ask-the-owner-through-the-app). It loads in a browser.

| Export | Kind | What it is |
|---|---|---|
| `defineMacosWindow` / `MacosWindowOptions` | function / _type_ | from the screens of a product, the fields of a place and the fields of an open thing: the schemas `screen` and `place`, and the `endpoints` `show`, `asks` and `tell`, which the product puts under its own prefix and scope |
| `macosOwnerEndpoints` / `MacosOwnerAskState` / `MacosOwnerAnswer` | const / _types_ | `asks` and `answer`: the question that stands, and what the owner said; the product puts them under its own prefix and scope |
| `macosOwnerErrors` / `MacosOwnerErrorCode` | const / _type_ | why the owner could not be asked: `OWNER_APP_MISSING`, `OWNER_APP_SILENT`, `OWNER_APP_REQUIRED`, `OWNER_NOT_ASKED` |
| `macosOwnerPhoneChallengeSchema` / `macosOwnerProofSchema` / `macosOwnerPhoneDecisionSchema` | consts | for the operations a phone calls: the bytes it shows and signs, its answer, and what came of it |
| `MacosOwnerPhoneChallenge` / `MacosOwnerProof` / `MacosOwnerPhoneDecision` / `MacosOwnerChallenge` / `MacosOwnerPhoneCheck` / `OWNER_PHONE_SIGNED_AS` | _types_ / const | their types; what stands in the bytes; the signature the app checks; the words that stand before the signed bytes |
| `MACOS_WINDOW_STANDS` / `MacosWindowStands` | const / _type_ | where the window stands: `front`, `behind`, `minimized`, `elsewhere`, `closed` |
| `macosWindowErrors` / `MacosWindowErrorCode` | const / _type_ | the refusals, as `defineErrors` gives them: `APP_NOT_OPEN`, `APP_SILENT`, `APP_NOT_STARTED`, `WINDOW_BUSY`, `WINDOW_ELSEWHERE`, `ITEM_NEEDED`, `ITEM_NOT_FOUND`, `ITEM_NOT_CLEAR` |

## `stitchkit/service-host/work`

Work launched in its own boundary with a declared owner. Guide: [Work in its own boundary](../guide/native-io.md#work-in-its-own-boundary). → ADR 0332

| Export | Kind | Summary |
|--------|------|---------|
| `startDetachedCommand` / `DetachedCommandOptions` | function / type | starts a command that outlives this process and its service, such as an updater that stops it, and resolves with its PID; `executable`, `args`, `cwd`, `env`, `envPolicy` and `rights` as in `NativeCommandOptions`, and `outputPath`, the file it writes to |
| `launchWork` | function | launches a command in its boundary through the one native-command owner and resolves once its root is observed there; throws `WorkLaunchError` and starts nothing outside the asked boundary |
| `WorkLaunchInput` / `WorkLaunchCommand` | type | `{ owner, placement, command }`; `command` is `NativeCommandOptions` without `group`, `ownerLoss` and `onLeaderStarted` |
| `WorkLaunch` | type | `origin` (what the variable holds), `unit` (`{ manager, name }` or `null`), `root` (`{ pid, instance }`), `result` (settles like `runNativeCommand`) and `stop()` (ends the whole boundary) |
| `workCommand` | function | the same placement as argv and environment for any spawner; a scope gets `STITCHKIT_WORK_ORIGIN` in `env`, a process root writes it itself |
| `WorkCommandInput` / `WorkCommand` | type | `{ owner, placement, executable, args?, env, rights? }` → `{ executable, args, env, work, unit }` |
| `probeWorkBoundary` / `WorkBoundaryAvailability` | function / type | whether this host can make a placement, without launching: `available`, or `unavailable` with `reason` and `cause` |
| `checkWorkMembership` / `WorkMembership` / `WorkMembershipUnavailableReason` | function / type / type | asks the boundary whether a pid belongs to it: `member` (`via` `cgroup`, `root`, `process-group` or `ancestry`), `outside` with what was observed, `gone`, or `unavailable` (`platform-unsupported`, `proc-unreadable`, `cgroup-v2-required`, `root-unobservable`, `process-table-failed`) |
| `inheritedWork` | function | the `WorkRef` the current process is proven to run in, or `null`; throws when the variable is unreadable or the boundary cannot be asked |
| `readWorkOrigin` / `WORK_ORIGIN_ENV` | function / const | parses `STITCHKIT_WORK_ORIGIN` from an environment: `null` when absent, `WorkLaunchError('origin-unreadable')` when it does not parse or is of another version |
| `WorkOriginSchema` / `WorkOrigin` | schema / type | `{ v: 1, work, boundary }` — the value of the variable |
| `WorkBoundarySchema` / `WorkBoundary` | schema / type | `{ kind: 'transient-scope', manager, unit }` or `{ kind: 'process-root', root: { pid, instance } }` |
| `WorkOwnerSchema` / `WorkOwner` | schema / type | the owner record: `launcher`, `id`, `label`, and `project`, `agent`, `parent` as a value or `null`; no optional field |
| `WorkRefSchema` / `WorkRef` | schema / type | `{ launcher, id }` — a pointer to one owner record |
| `WorkAgentSchema` / `WorkAgent` | schema / type | `{ harness, model, address }` of the agent that asked for the work |
| `WorkPlacement` / `WorkScopePlacement` / `WorkScopeLimits` | type | `{ kind: 'transient-scope', manager: 'system' \| 'user', slice: 'caller' \| '<name>.slice', limits? }` or `{ kind: 'process-root' }`; limits `memoryMaxMb`, `memorySwapMaxMb`, `cpuQuotaPercent`, `cpuWeight`, `runtimeMaxSeconds` become unit properties |
| `workUnitName` | function | `<launcher>-<id>.scope` for a `WorkRef`; one way only |
| `WorkLaunchError` / `WorkLaunchErrorReason` | class / type | `reason` is `origin-unreadable`, `platform-unsupported`, `systemd-unavailable`, `systemd-too-old` (older than 236), `manager-unreachable`, `manager-unauthorized` (the system manager for a non-root caller), `user-manager-unreachable`, `slice-unresolvable`, `unit-exists`, `scope-refused`, `root-unobservable`, `root-unobserved`, `membership-unavailable` or `stop-failed`; `cause` holds what the host answered |


## `stitchkit/telegram`

Peer-free server-only Telegram platform primitives — the Bot API's own
protocols and the jobs every bot rewrote around them. Importing this resolves no
bot library; `stitchkit/application/grammy` remains the lifecycle adapter for an
injected grammY bot. → ADR 0143, ADR 0201, ADR 0274 — [guide](../guide/telegram.md)

| Export | Kind | Summary |
|--------|------|---------|
| `verifyTelegramInitData` | function | verify a Mini App `initData` signature against the bot token in constant time, before reading anything out of it |
| `VerifyTelegramInitDataOptions` | _type_ | raw `initData`, bot token, optional `maxAgeSeconds` bound and injected clock |
| `TelegramInitDataVerification` | _type_ | `{ valid: true, data }` or a refusal carrying its reason |
| `TelegramInitData` | _type_ | verified `user`/`receiver` as `TelegramUser`, `authDate`, `ageSeconds`, `queryId`, `startParam`, `chatType`, `chatInstance` and every signed pair in `raw` |
| `parseTelegramUser` / `TelegramUser` | function / _type_ | Telegram's `snake_case` user — grammY's `ctx.from`, a Bot API `User`, a Mini App `user` — as the one camelCase record initData returns too; `undefined` when it is not a user |
| `TelegramInitDataRefusal` | _type_ | `missing-hash` / `signature-mismatch` / `malformed` / `expired` — an expired string is not a forged one |
| `classifyTelegramSendFailure` | function | name a refused Bot API send and separate "retry this send" from "stop addressing this recipient" |
| `TelegramSendFailure` | _type_ | reason, `status`, Telegram-stated `retryAfterSeconds`, `retryable`, `recipientUnreachable` and which evidence produced the answer |
| `createTelegramBotTransport` / `TelegramBotTransportOptions` | function / _type_ | a `fetch` for the Bot API senders that connects before it writes, so a failure before the first byte is `TelegramNotDispatchedError`; connection attempt and budget, answer timeout and size, injectable resolver and socket factory — [guide](../guide/telegram.md#a-transport-that-knows-whether-a-request-left) |
| `TelegramFetch` / `TelegramBotTransportOpen` / `TelegramBotTransportResolve` / `TelegramBotTransportSocket` | _types_ | the `(url, init) => Promise<Response>` the senders take; the transport's socket factory, resolver and the structural socket it needs (a Node `net.Socket` or `tls.TLSSocket` fits) |
| `TelegramNotDispatchedError` / `TelegramNotDispatchedStage` | class / _type_ | a request that provably never left (`lookup`, `connect` or `request`), so repeating it cannot duplicate a message |
| `TelegramSendFailureReason` / `TELEGRAM_SEND_FAILURE_REASONS` | _type_ / constant | `blocked-by-user` / `user-deactivated` / `chat-not-found` / `not-started` / `bot-to-bot-disabled` / `thread-not-found` / `topic-closed` / `rate-limited` / `message-invalid` / `server-error` / `not-dispatched` / `unknown`, and the same as a list; a `Record<TelegramSendFailureReason, …>` over them fails to compile when a reason is added |
| `TELEGRAM_FORUM_TOPIC_ICON_COLORS` / `TELEGRAM_FORUM_TOPIC_NAME_MIN` / `TELEGRAM_FORUM_TOPIC_NAME_MAX` / `TelegramForumTopicIconColor` / `TelegramForumTopicIconColorSchema` / `validateTelegramForumTopicName` | constants / _type_ / schema / function | the six RGB icon colors and `1..128` character name bounds accepted by Telegram's `createForumTopic`, with strict validation before any Bot API call |
| `TELEGRAM_FORUM_TOPIC_ICONS` / `TELEGRAM_FORUM_TOPIC_ICON_KEYS` / `TelegramForumTopicIconKey` / `TelegramForumTopicIconKeySchema` / `TelegramForumTopicIconEntry` / `TelegramForumTopicIconInput` / `resolveTelegramForumTopicIconId` | constants / _types_ / schema / function | complete typed catalog of all 112 official free Telegram forum topic icons (`getForumTopicIconStickers`) with fail-closed resolution by semantic key (`'folder'`, `'megaphone'`, `'fire'`, ...), catalog emoji (with `U+FE0F` variation-selector normalization), or raw numeric `custom_emoji_id` |
| `getTelegramForumTopicIconStickers` / `GetTelegramForumTopicIconStickersInput` / `TelegramForumTopicIconStickerSchema` / `TelegramForumTopicIconSticker` | function / schema / _types_ | live budgeted `getForumTopicIconStickers` call returning Zod-validated `{ emoji, customEmojiId, fileId, width, height }` entries |
| `createTelegramForumTopic` / `ensureTelegramForumTopic` / `editTelegramForumTopic` / `CreateTelegramForumTopicInput` / `EnsureTelegramForumTopicInput` / `EnsureTelegramForumTopicResult` / `EditTelegramForumTopicInput` / `TelegramForumTopicSchema` / `TelegramForumTopic` / `TelegramForumTopicStore` | functions / schema / _types_ | create, edit (`name`, typed `icon`, `iconCustomEmojiId`, or `clearIcon: true`), or single-flight ensure a forum topic per `(store, chatId, key)` through `callTelegramBotApi` and `telegramOutboundBudget`; existing stored bindings are returned untouched (preserving owner renames), and `replaceThreadId` recovers from `thread-not-found` without creating duplicates |
| `buildTelegramMediaGroupBatches` / `sendTelegramMediaGroups` / `TELEGRAM_MEDIA_GROUP_MIN_ITEMS` / `TELEGRAM_MEDIA_GROUP_MAX_ITEMS` / `TelegramMediaGroupItem` / `TelegramMediaGroupItemType` / `TelegramCaptionParseMode` / `TelegramMediaGroupBatchOptions` / `TelegramMediaGroupBatchMethod` / `TelegramMediaGroupBatch` / `SendTelegramMediaGroupsInput` / `TelegramMediaGroupBatchResult` / `TelegramMediaGroupSendResult` | functions / constants / _types_ | chunk attachments into Telegram `sendMediaGroup` albums of `2..10` items (routing single items and 1-item tails to `sendPhoto`/`sendVideo`/`sendDocument`/`sendAudio`), attach batch caption only to the first item, auto-wire `attach://` multipart files, and send through `callTelegramBotApi` + `telegramOutboundBudget` |
| `createTelegramSendLedger` / `memoryTelegramSendLedgerStore` / `sqliteTelegramSendLedgerStore` / `telegramSendFingerprint` / `TELEGRAM_SEND_LEDGER_STATES` / `TelegramSendLedger` / `TelegramSendLedgerConfig` / `TelegramSendLedgerStore` / `SqliteTelegramSendLedgerStoreConfig` / `TelegramSendLedgerRecord` / `TelegramSendLedgerState` / `TelegramSendLedgerTransition` / `TelegramSendLedgerClaim` / `TelegramSendLedgerExecuteInput` / `TelegramSendLedgerExecuteResult` / `TelegramSendLedgerError` / `TelegramSendLedgerRefusal` | functions / constant / class / _types_ | idempotent outbound send ledger keyed by `requestId` + SHA-256 `fingerprint` through `prepared -> sending -> completed \| failed \| unknown`; replays cached receipts on identical `completed` retries, refuses mismatched `requestId` reuse (`request-reused`) and blind retries from `sending`/`unknown`, transitions crash-orphaned `sending` rows to `unknown` on `recover()`, and supports explicit idempotent `reconcileCompleted(requestId, fingerprint, receipt)` for `unknown -> completed` |
| `telegramOutboundBudget` / `TelegramOutboundBudget` / `TelegramOutboundBudgetConfig` / `TelegramOutboundBudgetStats` / `TelegramOutboundCallOptions` / `TelegramOutboundChatOptions` / `TelegramOutboundLane` | function / _type_ | one token-wide outbound budget: one object per token in the process, strict 24 messages/s by default, weighted albums and multi-message copies, fail-closed method costing (only methods classified in `FREE_METHODS` cost zero; every unknown Bot API method costs one message and on 429 pauses its `chat_id` or the token), an `interactive` lane granted before `bulk`, `run(method, payload, signal, send, { lane, maxWaitMs })` as the transformer adapter (a 429 on a counted call pauses its `chat_id` whether `send` throws it or resolves with the Bot API's `{ ok: false, … }` body, and refusals from `tokenPauseChats` chats pause the token), `pause`/`pauseAfter` for 429, `waitUntilResumed` for non-send retries and `stats`; it paces and never retries, and no public value carries the token |
| `openTelegramAnswer` / `telegramDraftId` / `TelegramAnswer` / `TelegramAnswerConfig` / `TelegramAnswerCall` / `TelegramAnswerMessage` / `TelegramAnswerView` / `TelegramAnswerShowOptions` | functions / _types_ | grow a streaming Telegram reply over `telegramOutboundBudget` via message edits (`view: { kind: 'message' }`) or `sendRichMessageDraft` (`view: { kind: 'draft', draftId, canStop }`, 10 s heartbeat, `<tg-thinking>` pill), then deliver all final HTML parts in `finish` with restart reuse (`sent`/`remember`), `shown`, 429 chat pausing, deleted-message resend and `telegramHtmlText` plain-text fallback on malformed markup; `telegramDraftId(key)` derives a deterministic positive 31-bit `draft_id` |
| `runTelegramBroadcast` | function | a resumable broadcast by `name` under a state `directory`: audience and journal durably recorded, pacing at `ratePerSecond` (25), exact retry delays within the finite declared budget, injected classifier, uncertain send outcomes never replayed, `dryRun`, one fenced runner per name |
| `TelegramBroadcastConfig` / `TelegramBroadcastSend` / `TelegramBroadcastReport` / `TelegramBroadcastRunOutcome` / `TelegramBroadcastOutcome` / `TelegramBroadcastRecipient` | _type_ | `name`, `directory`, `recipients()`, `send({ recipient, attempt })`, `maxAttempts`, `signal`, `onProgress`; counts `delivered` / `unreachable` / `failed` / `uncertain` / `pending` and `finished` / `stopped` / `halted` / `dry-run` |
| `TelegramBroadcastFailureSchema` / `TelegramBroadcastFailure` | schema / _type_ | injected `classify` answers retry-after/transient/permanent/ambiguous; exact provider delay is bounded by `maxRetryDelayMs` without shortening, unknown outcome remains uncertain and is never replayed |
| `telegramBroadcastSender` / `TelegramBroadcastSenderConfig` / `TelegramBroadcastMessage` | function / _type_ | the standard `send`: `sendMessage` with a text or `copyMessage` of a prepared message, through the Bot API |
| `createTelegramOperatorChannel` | function | the operator chat, apart from the journal: `post(text, topic?)` returns at once and never throws; paced sends into forum topics, 429 honoured, oldest dropped on overflow, `drain(signal)` and `close()` for the way down; `maxQueued`/`maxAttempts` that are not positive safe integers (`TypeError`) and a `minIntervalMs` outside 0…2147483647 ms (`RangeError`) are refused at creation |
| `TelegramOperatorChannelConfig` / `TelegramOperatorChannel` / `TelegramOperatorMessage` / `TelegramOperatorDrop` / `TelegramChatId` | _type_ | `chatId`, `topics`, `send`, `maxQueued`, `minIntervalMs`, `maxAttempts`, `maxRetryAfterMs` (the longest `retry_after` waited, default 60 000 ms), `onDropped`, `sensitivePatterns` and `sensitiveValues` (a bot token is always masked), `dedupe`; a drop is `overflow` / `refused` / `attempts` / `closed` / `repeated` / `over-budget` / `flood-wait` with its classification |
| `createTelegramOperatorDedupe` / `TelegramOperatorDedupeVerdict` | function / _type_ | the channel's dedupe window alone, for a sender with its own bot and retry: `(text, topic?)` → `{ send: true, text }` with the held-back counts, or `{ send: false, reason: 'repeated' \| 'over-budget' }` |
| `TelegramOperatorDedupe` | _type_ | `windowMs` (10 min): one message per `fingerprint` per window, the next one sent carries `repeatedLine(count)`; `maxPerWindow` (20) across fingerprints, the overflow counted onto the next one sent with `overBudgetLine(count)`; `now` |
| `telegramOperatorSender` / `TelegramOperatorSenderConfig` | function / _type_ | the standard `send`: `sendMessage` into the chat and topic, plain text unless `parseMode`; with `'HTML'` the markup is cleaned and cut by what it shows, so the channel's cut never leaves a tag open |
| `createTelegramLocalFiles` | function | files the local Bot API server wrote under `<root>/<token>/`: `resolve(file_path)` and `remove(file_path)` only inside the bot's directory, judged on real paths so a link is judged by where it leads; `check()` for readiness. Recommended root variable: `BOT_API_FILES_ROOT` |
| `TelegramLocalFilesConfig` / `TelegramLocalFiles` / `TelegramLocalFilesCheck` / `TelegramLocalFileError` / `TelegramLocalFileRefusal` | _type_ / class | `root`, `token`; refusals `root-not-absolute` / `bot-directory-unavailable` / `outside-bot-directory` / `missing` / `not-a-file`, never carrying the path or the token |
| `createTelegramApiRoute` / `TELEGRAM_CLOUD_API_ROOT` / `TELEGRAM_LOCAL_FILE_LIMIT_BYTES` / `TELEGRAM_CLOUD_FILE_LIMIT_BYTES` / `TELEGRAM_UPDATE_BOUND_METHODS` / `TelegramApiRoute` / `TelegramApiRouteConfig` / `TelegramApiRouteState` / `TelegramApiRouteTarget` / `TelegramApiRouteCallOptions` / `TelegramApiRouteCallResult` / `TelegramUpdateBoundMethod` | function / constants / _types_ | local-first Bot API route (`local -> cloud`) with TTL-cached `getMe` probes (`aliveMs`/`retryMs`/`probeTimeoutMs`), `fileLimitBytes`, `readTelegramVoiceWaveformSupport`, `onStateChange`, failover strictly pre-dispatch or on `TelegramNotDispatchedError`, and pinned `callUpdateBound` for `getUpdates`/`deleteWebhook`/`getWebhookInfo`/`getFile`/`answerCallbackQuery` — [guide](../guide/telegram.md#local-first-bot-api-route-and-file-downloads) |
| `downloadTelegramBotFile` / `DEFAULT_TELEGRAM_FILE_DOWNLOAD_MAX_BYTES` / `DownloadTelegramBotFileOptions` / `DownloadedTelegramBotFile` / `DownloadedTelegramBotFileToDisk` / `TelegramFileDownloadError` / `TelegramFileDownloadRefusal` | function / constant / class / _types_ | calls `getFile` through `callTelegramBotApi` and reads via `createTelegramLocalFiles` (with optional `removeAfterRead`) or `<apiRoot>/file/bot<token>/<file_path>`, returning bytes in memory or streaming directly to `destinationPath` with atomic rename and staging cleanup on error, enforcing `maxBytes` on metadata, `Content-Length`, and streamed bytes, refusing redirects, and redacting bot tokens on every error |
| `readTelegramVoiceWaveform` / `ReadTelegramVoiceWaveformOptions` | function / _type_ | the packed waveform `sendVoice` takes, from a mono 16-bit little-endian PCM side copy of the recording, read in chunks; `signal` stops it between chunks; an empty or cut file is refused with `TelegramVoiceWaveformError` (`stitchkit/telegram/voice`), never named in it — [guide](../guide/telegram.md#voice-waveforms) |
| `hasMp4Faststart` / `probeTelegramVideo` / `prepareTelegramVideo` / `prepareTelegramVoice` / `ProbeTelegramVideoOptions` / `TelegramVideoProbe` / `PrepareTelegramVideoOptions` / `PreparedTelegramVideo` / `PrepareTelegramVoiceOptions` / `PreparedTelegramVoice` / `TelegramMediaError` / `TelegramMediaRefusal` | functions / class / _types_ | peer-free video and voice preparation over optional `ffmpeg`/`ffprobe`: streaming ISO BMFF `moov`-before-`mdat` check (`hasMp4Faststart`), display-oriented `ffprobe` inspection with SAR and both `side_data_list.rotation` and `tags.rotate` (`probeTelegramVideo`), conditional lossless `-movflags +faststart` remux + bounded `cover`/`thumbnail` rendering with `dispose()` (`prepareTelegramVideo`), and non-destructive voice duration + packed waveform generation (`prepareTelegramVoice`) — [guide](../guide/telegram.md#preparing-video-and-voice-for-delivery) |
| `callTelegramBotApi` / `TelegramBotApiCall` / `TelegramBotApiFile` / `TelegramBotApiError` | function / _type_ / _type_ / class | one Bot API method over `fetch`; sends `application/json` by default (including when `files` is omitted or empty) and `multipart/form-data` when `files` has entries (`Blob`/`File`, `{ bytes, filename, contentType? }`, or disk-streaming `{ path, filename, contentType? }` without RAM buffering); supports per-call `responseTimeoutMs`, keeps `error_code`, `description` and `parameters` for the classifier, and never names the URL in errors |
| `TELEGRAM_BOT_TOKEN_PATTERN` / `redactTelegramBotToken` | constant / function | the secret half of a bot token — the bot's id before the colon is not matched; `redact` and every logger on it mask it already, `redactTelegramBotToken(text)` masks every token in a string to `123456:[redacted]` |
| `claimTelegramWebhook` | function | set the webhook only where it already points here, or by naming the host it is taken from; confirm Telegram holds it; pending updates kept unless `dropPendingUpdates` |
| `ClaimTelegramWebhookConfig` / `TelegramWebhookConfig` / `TelegramWebhookClaim` | _type_ | `token`, `url`, `secret`, `apiRoot`, `fetch`, `signal`; `takeoverFrom` (a host, or `'none'`), `allowedUpdates`, `maxConnections`, `dropPendingUpdates`; the claim's tagged `url`, `takenFrom`, `pendingUpdates` |
| `TelegramWebhookClaimError` / `TelegramWebhookRefusal` / `TELEGRAM_WEBHOOK_NONE` | class / _type_ / constant | `owned-elsewhere` / `other-secret` / `not-confirmed` with `ownerHost` — a host, never a path; `'none'` names no webhook |
| `telegramWebhookUrl` | function | the address with an `owner` tag derived from the secret: equal for one secret, different for another, the path untouched |
| `checkTelegramWebhook` / `TelegramWebhookState` | function / _type_ | whether the webhook still points here: `owned`, `ownerHost`, `pendingUpdates`, Telegram's `lastError` |
| `receiveTelegramWebhook` / `ReceiveTelegramWebhookOptions` / `TelegramUpdateAcceptance` | function / _type_ | one webhook `Request`: 403 without the secret (compared in constant time), 405 for another method, 400 for no update, 200 once `accept` recorded it |
| `createTelegramUpdateIntake` | function | webhook updates recorded before Telegram is answered and handled after: chat order kept, other chats alongside up to `maxConcurrent`, a renewed lease and immutable fence per attempt, a sweep that takes over what a restart or a dead process left, retries, `maxAttempts`, optional recoverable exhaustion delivery, finished updates remembered `retainMs` to refuse repeats; at least once |
| `TelegramUpdateIntakeConfig` / `TelegramUpdateAttemptIntakeConfig` / `TelegramUpdateIntakeOptions` / `TelegramUpdateIntake` / `TelegramUpdateEnvelope` / `TelegramUpdateFailure` / `TelegramUpdateStoreStep` | _type_ | `store`, unchanged `handle(update)` or attempt-aware `handleAttempt(update, context)` (a grammY `BotError` is unwrapped), shared `retry`, `maxAttempts` (5), `leaseMs` (120 000), `pendingGraceMs` (60 000), `sweepEveryMs` (30 000), `retainMs` (24 h), `maxConcurrent` (32), `onFailure`, durable `handleExhaustion`, `onExhaustionFailure`, `onStoreError`, `now`; `accept(body)`, `start()`, `sweep()`, `idle()`, `close()` |
| `TelegramUpdateAttemptContext` / `TelegramUpdateAttemptIdentity` / `TelegramUpdateOwnershipLostError` | _type_ / class | immutable `{ updateId, attempt, claimId }` fence plus `ownerLost`; the persisted opaque claim token prevents a stale capability from matching after prune/re-add, while a store check in the consumer's DB transaction fences a domain write |
| `TelegramUpdateExhaustion` / `TelegramUpdateExhaustionFailure` / `StoredTelegramUpdateExhaustion` / `TelegramUpdateExhaustionQuery` | _type_ | a terminal update/attempt/error retained in the update store until `handleExhaustion` resolves; ordered `{ limit, afterUpdateId? }` pages prevent a failing first batch from starving later rows; delivery failures are observational and leave it due |
| `TelegramUpdateStore` / `StoredTelegramUpdate` / `TelegramUpdateState` / `TelegramUpdateSettlement` / `TelegramUpdateClaimOptions` / `TelegramUpdateDueQuery` | _type_ | the base store an intake runs on: `add`, `claim`, `renew`, `settle`, `due`, `prune`, each atomic on one record — a claim takes `pending`, a due `failed` or a lapsed `processing`; renew and settle only by the attempt holding it; `due` returns one page and continues strictly after `afterUpdateId` |
| `TelegramUpdateFencedStore` / `TelegramUpdateDurableStore` | _type_ | reference-store capabilities: `claimOwned` creates and returns the persisted identity, `renewOwned`, `owns(identity, at)` and `settleOwned(identity, settlement)` act only on that exact unexpired claim; `exhaust`, `dueExhaustions`, `acknowledgeExhaustion` keep a final consumer obligation in the same row until exact acknowledgement |
| `memoryTelegramUpdateStore` | function | the store in this process's memory — tests, or a bot that accepts losing unhandled updates to a restart |
| `sqliteTelegramUpdateStore` / `SqliteTelegramUpdateStoreConfig` / `TelegramSqliteDatabase` | function / _type_ | the store in SQLite over the handle the application opened — `bun:sqlite` `Database` or `node:sqlite` `DatabaseSync`; `table` (default `telegram_updates`) created when missing |
| `postgresTelegramUpdateStore` / `PostgresTelegramUpdateStoreConfig` / `TelegramPostgresQuery` | function / _type_ | the store in Postgres over the client the application holds, as one `query(text, parameters)` returning rows — Bun `sql.unsafe`, Prisma `$queryRawUnsafe`, `pg` `pool.query`; each rule one conditional statement; `table`, `createTable` (default `true`) |
| `postgresTelegramUpdateStoreDdl` | function | the table, idempotent `claim_id` upgrade and index as a DDL statement for a migration, safe to run twice; required before fenced methods when `createTable: false`, while legacy base methods remain compatible with the prior table |
| `checkTelegramUpdateStore` | function | put any store through every rule, each on a fresh store from `make`, concurrent claims included; resolves with the violations, empty when it keeps them |
| `TELEGRAM_WIDGET_LIMITS` | constant | Bot API 10.4 widget limits, sizes in UTF-8 bytes: `htmlBytes` 32768, `compressedHtmlBytes` 4096 after zlib level 9 (checked with the runtime's zlib, an estimate of Telegram's), `dataBytes` 1024 for `chat_data`, `public_data` and an answer, `queryDataBytes` 64, `answerWindowMs` 15 000 — [guide](../guide/telegram.md#widgets) |
| `TelegramWidgetHtmlSchema` / `TelegramWidgetDataSchema` | schema | widget HTML (1–32768 bytes, at most 4096 compressed) and widget data (0–1024 bytes), counted in UTF-8 bytes; NUL and an unpaired surrogate are refused, an empty data string is a value |
| `TelegramWidgetMessageSchema` / `TelegramWidgetMessage` | schema / _type_ | the message `sendWidget` returns — `message_id`, `chat`, `widget` with `html` and its data; parsed loosely, so fields Telegram adds pass through |
| `TelegramWidgetQuerySchema` / `TelegramWidgetQuery` | schema / _type_ | `Update.widget_query`: `id`, `from`, `chat` with `message_id` or `inline_message_id`, `chat_instance`, `type` (`data` / `sign_data` / `sent_transaction`), `data` of 1–64 bytes, `widget_id` |
| `parseTelegramWidgetQuery` / `TelegramWidgetQueryParse` | function / _type_ | read `update.widget_query`: `{ query }`, or `{ id, error }` for a query that does not parse — its id is enough to answer it with a refusal — or `undefined` without an id; `TelegramWidgetQueryParse<Query>` is the same result for another query type |
| `TelegramSharedWidgetQuerySchema` / `TelegramSharedWidgetQuery` | schema / _type_ | `Update.shared_widget_query`, a query from a forwarded shared widget: `id`, `from`, `type`, `data` of 1–64 bytes and the shared widget's `widget_id` — no chat and no message |
| `parseTelegramSharedWidgetQuery` | function | read `update.shared_widget_query` as `parseTelegramWidgetQuery` reads `update.widget_query`: `{ query }`, `{ id, error }` or `undefined` |

---

## `stitchkit/telegram/grammy`

The token's outbound budget as one grammY client transformer, the widget
methods over the same client, and the signal bridge in both directions. Server-only, Bun or Node. `grammy` appears in the
declarations and is never imported at run time — the bot brings it. → ADR 0274 —
[guide](../guide/telegram.md#one-token-one-outbound-budget), [widgets](../guide/telegram.md#widgets), [signals](../guide/telegram.md#cancelling-a-grammy-call)

| Export | Kind | Summary |
|--------|------|---------|
| `telegramAnswerCall` | function | `telegramAnswerCall(bot.api)`: the `call` of `openTelegramAnswer` over a grammY client and its transformers; with `telegramBudgetTransformer` of the same budget installed a message is still counted once |
| `telegramBudgetTransformer` | function | `bot.api.config.use(telegramBudgetTransformer(budget))`: every Bot API call runs under the token's `telegramOutboundBudget`; a 429 that comes back as a response pauses the token, a cancellation before the request was handed on throws `TelegramNotDispatchedError`, a cancellation in flight stays the client's own error; it never retries |
| `telegramWidgetApi` / `TelegramWidgetApi` | function / _type_ | `telegramWidgetApi(bot.api)`: `sendWidget`, `sendSharedWidget`, `editMessageWidgetData`, `editSharedWidgetData` and `answerWidgetQuery` through the client's `api.raw`, so its transformers — the outbound budget among them — run each call; input over a limit throws `ZodError` before any request, an already aborted signal throws `TelegramNotDispatchedError`, a request is handed on once and never repeated, `message is not modified` is success, and an unexpected successful answer is an error whose outcome is unknown |
| `TelegramSendWidgetParams` / `TelegramEditMessageWidgetDataParams` / `TelegramAnswerWidgetQueryParams` | _type_ | the methods' Bot API parameters by their Bot API names; `is_shared: true` creates a shared widget, whose message must carry `widget.id`; an edit names `chat_id` with `message_id` or `inline_message_id`, and `chat_data` or `public_data` (`''` removes it, an omitted field keeps it) |
| `TelegramSendSharedWidgetParams` / `TelegramEditSharedWidgetDataParams` | _type_ | `sendSharedWidget` sends an existing shared widget by `widget_id` again, costs one message, and its message must carry that id; `editSharedWidgetData` changes `public_data` (`''` removes it) of every message with the widget, with an optional `cache_time` of 5–3600 s, and costs no message |
| `TelegramWidgetCallOptions` | _type_ | `signal` for one call: aborted before the request leaves, the call is not dispatched |
| `grammySignal` | function | `api.sendMessage(chat, text, undefined, grammySignal(signal))`: a platform `AbortSignal` as the `abort-controller` signal grammY declares, the one cast of that boundary; aborted in flight the call fails as grammY's `HttpError`, already aborted it throws `TelegramNotDispatchedError` and nothing is sent; `undefined` in is `undefined` out |
| `platformSignal` / `PlatformSignal` | function / _type_ | `platformSignal(request)` exposes a transformer's signal as a native `AbortSignal` for composition. Native signals and `undefined` pass through. Call `release()` in `finally` to detach from a polyfill. |

---

## `stitchkit/telegram/html`

Telegram's HTML parse mode as a tree: any markup in, markup Telegram accepts
out, cut to its limits by what the reader sees. No peer and no DOM — the same
parse serves a server send and a browser preview. → ADR 0213 —
[guide](../guide/telegram.md#message-markup)

| Export | Kind | Summary |
|--------|------|---------|
| `parseTelegramHtml` | function | markup into nodes Telegram accepts: synonyms renamed (`strong` → `b`), block tags into line breaks, a link only with an `http`/`https`/`tg`/`mailto` `href`, an element where Telegram forbids it kept as text, a closing tag closing what is open inside it; never throws |
| `TelegramHtmlNode` / `TelegramHtmlElement` / `TelegramHtmlTextNode` / `TelegramHtmlTag` / `TelegramHtmlStyle` | _type_ | text nodes hold decoded text; elements `b` `i` `u` `s` `tg-spoiler` `code`, `a` with `href`, `pre` with `language`, `blockquote` with `expandable`, `tg-emoji` with `emojiId`, `tg-time` with `unix` and `format` |
| `renderTelegramHtml` | function | nodes back to markup Telegram parses into exactly them |
| `sanitizeTelegramHtml` | function | any markup as markup Telegram accepts — `renderTelegramHtml(parseTelegramHtml(markup))` |
| `splitTelegramHtml` / `TelegramHtmlLimitOptions` | function / _type_ | parts within `limit` visible characters (default 4096), cut at a paragraph, a line, a space, else anywhere but inside a character or a custom emoji; an element across a cut is closed and reopened with its attributes; nothing visible is no parts; a custom emoji or time longer than `limit` is a `RangeError` |
| `truncateTelegramHtml` / `TelegramHtmlTruncateOptions` | function / _type_ | one part: cut to `limit` with `ellipsis` (`…`) inside it, still valid |
| `telegramHtmlText` | function | the text a reader sees, entities decoded |
| `checkTelegramHtml` / `TelegramHtmlCheck` / `TelegramHtmlProblem` | function / _type_ | the first thing Telegram would refuse, unrepaired — `bare-character` / `unsupported-tag` / `unmatched-end-tag` / `unclosed-tag` — and the visible text before it |
| `escapeTelegramHtml` | function | `&`, `<`, `>` and `"` escaped for Telegram's HTML |
| `TELEGRAM_TEXT_LIMIT` / `TELEGRAM_CAPTION_LIMIT` | constant | 4096 and 1024, counted after the markup is parsed, in UTF-16 code units |
| `markdownToTelegramHtml` | function | GitHub-flavored Markdown into canonical Telegram HTML (`b`/`i`/`u`/`s`/`tg-spoiler`/`code`/`pre`/`blockquote`/`a`), GFM tables in `<pre>`, headings, lists/checkboxes, `<details>`/`<summary>`, valid Telegram entities, unclosed fences as plain text; emphasis keeps to word boundaries (`2*3*4`, `snake_case` stay text), a refused link stays its source text; every output passes `checkTelegramHtml` and is a `sanitizeTelegramHtml` fixed point |
| `splitTelegramMarkdown` / `TelegramMarkdownSplitOptions` | function / _type_ | splits text that stays Markdown along line boundaries within `limit` UTF-16 code units of Markdown (default `TELEGRAM_TEXT_LIMIT`), closing and reopening fenced code blocks and repeating a table's header across chunks without empty orphan fences; for Telegram HTML convert first and cut with `splitTelegramHtml` |
| `TelegramMarkdownSplitError` / `TelegramMarkdownSplitRefusal` | class / _type_ | typed refusal (`invalid-limit` / `line-exceeds-limit`) carrying `reason`, `limit` and optional `lineLength` |
| `splitTelegramText` / `TelegramPlainTextSplitOptions` | function / _type_ | splits plain text within `limit` UTF-16 code units (default `TELEGRAM_TEXT_LIMIT`), preferring newline then whitespace boundaries, preserving UTF-16 surrogate pairs, and emitting zero empty chunks |

---

## `stitchkit/telegram/voice`

The waveform of a voice message — the bars under its play button — as one format for the server
that packs it and the page that draws it. No peer, no file, no network. →
[guide](../guide/telegram.md#voice-waveforms)

| Export | Kind | Summary |
|--------|------|---------|
| `packTelegramVoiceWaveform` | function | the 100 loudest absolute samples of 100 equal parts (`0`–`32768`) into the base64 of 63 bytes `sendVoice` takes: 5-bit levels packed little-endian, scaled like Telegram Desktop by 1.8 × the mean peak, never below a floor of 2500, so silence stays zero and a quiet recording stays low |
| `unpackTelegramVoiceWaveform` | function | the levels of a waveform, `0`–`31`, one per 5 bits: 100 from a packed one, as many as it holds from one Telegram drew |
| `readTelegramVoiceWaveformSupport` / `TelegramVoiceWaveformSupport` | function / _type_ | from a `getMe` result of any shape: `supported` only when the server declares `supports_voice_waveform` and `voice_waveform_version` 1; `version` as declared, `null` when none (the public Bot API) |
| `TelegramVoiceWaveformError` / `TelegramVoiceWaveformRefusal` | class / _type_ | `peak-count` / `peak-value` / `malformed` / `empty-pcm` / `truncated-pcm` |
| `TELEGRAM_VOICE_WAVEFORM_SAMPLES` / `TELEGRAM_VOICE_WAVEFORM_MAX_LEVEL` / `TELEGRAM_VOICE_WAVEFORM_VERSION` | constant | 100 parts, levels up to 31, field version 1 |

---

## `stitchkit/telegram/screens`

A bot's menus as declared screens over grammY: a screen says what the chat
should show, and the runtime decides what to send, edit and delete. Server-only,
Bun or Node; `grammy` and `zod` appear in the declarations, and nothing imports
grammY at run time — the bot's own `ctx.api` and a grammY `StorageAdapter` are
the whole dependency. → ADR 0211 — [guide](../guide/telegram-screens.md)

| Export | Kind | Summary |
|--------|------|---------|
| `telegramScreens` | function | `telegramScreens<Ctx>()` — the root the bot's screens are declared from; the context type is named once |
| `TelegramScreensRoot` / `ScreenScope` | class | `screen(path, options?)`, `group(prefix, { params?, id? })`, and on the root `create(config)` |
| `ScreenGroupBuilder` / `ScreenBuilder` / `ScreenBodyBuilder` | class | the chain: `load` (first or never) → `action` / `on` → `view`, which ends the declaration |
| `ScopeOptions` / `ScreenOptions` / `ParamsSchemaFor` / `ActionInputSchema` | _type_ | a group's `params` schema and `id`; a screen's explicit `id`; the schema a path's params accept; an action's flat input schema |
| `TelegramScreen` / `AnyTelegramScreen` | class / _type_ | a declared screen, typed by its context, params, data and actions |
| `ScreenLoadContext` / `ScreenActionContext` / `ScreenInputContext` / `ScreenViewContext` | _type_ | `ctx`, `params`, `data`; an action's `input`; an input's `message`, `text` and `pending(text)`; a view's `act` buttons |
| `ScreenParams` / `ScreenParamValue` / `ScreenPathParams` / `ScreenLinkArgs` | _type_ | params parsed from the path literal (or its schema); the argument a `link` or `go` takes — required exactly when the path has params |
| `ScreenActions` / `ScreenActionButtons` / `NoActionInput` | _type_ | action name → input; `act.<name>(label, input?)` typed by the action's schema |
| `ScreenInputKind` / `ScreenInputOptions` | _type_ | `text` `rich` `photo` `video` `animation` `document` `audio` `voice` `video_note` `sticker` `location` `contact`; `keepMessage` leaves the user's message (default: deleted before the handler) |
| `ScreenHandlerResult` / `ScreenOutcome` / `ScreenOutcomeBuilders` / `ScreenInputOutcomeBuilders` | _type_ / class | what a load, action or input answers: `stay()`, `go(screen, params?)`, `back()`, `toast(text, { alert? })` (≤ 200 characters), `notice(content, { expiresInMs? })`; `void` is `stay()`; after input there is no press, so no `toast` |
| `ScreenNavigation` / `ScreenToast` / `ScreenNotice` / `NoticeOptions` | _type_ | the parts of an outcome; a notice without `expiresInMs` is a receipt the screen moves below, with it a remark under the screen that removes itself |
| `ViewMessage` / `ScreenViewResult` / `TextViewMessage` / `RichViewMessage` / `RichUploadViewMessage` / `PhotoViewMessage` / `VideoViewMessage` / `AnimationViewMessage` / `DocumentViewMessage` / `AudioViewMessage` / `ScreenMediaKind` | _type_ | one message or several; exactly one content (`text`, `rich`, `richUpload`, or a media file id or URL with `caption`), plus `keyboard`, `key` and `linkPreview`; `richUpload` is `{ contentKey, build }` — `build` returns a grammY `InputRichMessage` with its files for each send or content edit |
| `link` / `back` / `ScreenButton` | function / class | a button to a screen with its params; a button to the parent screen |
| `Keyboard` / `KeyboardRow` / `KeyboardButton` / `PlainKeyboardButton` / `ButtonLabel` | _type_ | rows of screen buttons and plain Telegram buttons without `callback_data`; `false`, `null` and `undefined` are skipped; a label is text or `{ text, style?, icon_custom_emoji_id? }` |
| `html` / `TelegramHtml` / `HtmlTag` / `HtmlValue` / `TelegramText` | function / class / _type_ | Telegram HTML with every interpolation escaped; `html.raw()` for markup already safe, `html.join()`; a plain string is always escaped (`escapeTelegramHtml` is `stitchkit/telegram/html`'s) |
| `ActionValue` | _type_ | what a button can carry: a string, a finite number, a boolean or `null` |
| `TelegramScreensConfig` | _type_ | `screens`, `storage`, `chatKey` (default `screens:<chat id>`), `callbackPrefix` (default `~`), `chats` (`'private'` by default, or `'all'`), `onStale`, `onError`, `onEvent`, `clock` |
| `TelegramScreens` / `OpenArgs` / `OpenOptions` | _type_ | `bot.use(screens)`; `open(ctx, screen, params?, { previous: 'keep' \| 'delete' })`; `button(link(…))` for a message the screens do not own; `close()` cancels expiry timers |
| `ScreenStaleContext` / `ScreenStaleReason` / `ScreenErrorContext` / `ScreenTrigger` | _type_ | a press nothing can answer — `malformed` / `forged` / `inaccessible` / `unknown-token` / `unknown-screen` / `invalid-params` / `unknown-action` / `invalid-input`; an error with its trigger `open` / `press` / `input` |
| `ScreenEvent` / `ExecutionReport` | _type_ | `transition` (trigger, path templates, duration, messages sent / edited / kept / deleted), `state-discarded`, `message-kept`, `sweep-failed`; never message text |
| `ScreenChatState` / `ScreenChatStateSchema` / `TelegramScreenStorage` | _type_ / schema | one record per chat — the shown view and expiring remarks, no message text; any grammY `StorageAdapter<ScreenChatState>` |
| `createScreenTestChat` / `ScreenTestChat` / `TestChatOptions` / `TestChatMessage` / `TestChatCall` / `TestMessageKind` | function / _type_ | a chat with the application's own `Bot` and no Telegram: `send`, `sendPhoto`, `press(label)`, `pressData`, `failNext`, `deleteByUser`, `restart(bot)`; `messages`, `calls`, `answers` |

---

## `stitchkit/tracking`

Browser-safe visitor-tracking mechanics, with no event vocabulary of their own
and no React. The React wrapper (a provider and a hook, ~40 lines) is the
application's — it owns the router and the session. It imports no `zod`: the wire
shapes are `stitchkit/tracking/contract`, the server half is
`stitchkit/tracking/server`. → ADR 0166, ADR 0280 — [guide](../guide/tracking.md)

| Export | Kind | Summary |
|--------|------|---------|
| `createTrackingClient` | function | the client: visit lease and renewal, pending queue, synchronous identity from reserved sequences, outbox and flush lease, delivery, the string-body page-leave beacon plus a queued copy, visible time, scroll milestones, declarative clicks, heartbeats |
| `TrackingClient` / `TrackingClientConfig` | _type_ | `track` / `onNavigate` / `start` / `visitId` / `browserStreamId` / `attribution`, and the host, `buildId`, `builtin` names, `bootstrap`, `deliver`, optional `decorate` (your `eventExtras` on every minted event), `unload` / `unloadUrl`, `outbox`, `onUnauthorized`, `onVisit`, `onFailure`, `isAction`, `clickIdParams` (ordered application-defined marker names; no values retained), `clickAttributes`, `hrefPolicy` (`path-only` by default; `full` retains click query/fragment before `decorate`), `scrollMilestones`, `batchSize`, periods and limits |
| `TrackFn` / `EventsWithMetadata` / `EventsWithoutMetadata` | _type_ | `track(type)` / `track(type, metadata)` typed by the application's metadata map, and the two halves of that map |
| `BuiltinTrackingEventTypes` / `CONVENTIONAL_TRACKING_EVENT_TYPES` | _type_ / const | the application's names for the events the client emits itself; the conventional `PAGE_VIEW` … `INTERACTION` set |
| `browserTrackingHost` / `TrackingHost` / `TrackingPageContext` | function / _type_ | everything the client takes from a browser tab behind one interface — page context, visibility, scroll depth, events, intervals, clocks, storage — so a test or a non-tab host can supply its own |
| `createTrackingOutbox` / `TrackingOutbox` / `TrackingOutboxOptions` / `TrackingOutboxHealth` | function / _type_ | the tab-shared outbox: `streamId`, `reserveSequences`, `enqueue`, `acquireLease` / `releaseLease` (short, released on leave), `readBatch`, `acknowledge`, `health`; bounded by count and age |
| `TrackingOutboxStorage` / `TrackingOutboxMeta` / `TrackingOutboxEvents` / `TrackingOutboxRecord` / `TrackingQueuedEvent` | _type_ | one atomic, all-or-nothing `transact` over a key/value store and an event store (`readonly` for pure reads) — the contract an adapter implements |
| `indexedDbOutboxStorage` / `memoryOutboxStorage` | function | the IndexedDB adapter (one `readwrite` transaction per `transact`) and the in-memory one for tests and degraded mode |
| `createSequenceReserve` / `SequenceReserve` / `SequenceReserveOptions` | function / _type_ | a block of reserved numbers spent synchronously — `take` / `refill` / `shared` — with a per-tab fallback when the source fails |
| `deliverTrackingBatch` / `TrackingDeliveryOptions` / `TrackingDeliveryOutcome` | function / _type_ | one batch, one bounded retry on `0` / `5xx`; `delivered` / `failed` / `auth-invalidated` (on `401` / `403`) with an optional `onUnauthorized` recovery |
| `sendUnloadBeacon` | function | `sendBeacon` with a **string** body — the `text/plain` request a dying document can still complete; `false` without the API |
| `createVisibleTimeMeter` / `VisibleTimeMeter` / `VisibleInterval` / `VisibleHeartbeat` / `VisibleTimeMeterOptions` | function / _type_ | additive visible time — `checkpoint` / `cut` / `heartbeat`, each interval with its own id; a hidden heartbeat carries no interval |
| `scrollDepthPercent` / `createScrollMilestones` / `ScrollMilestones` | function / _type_ | depth as a percentage of the scrollable range; milestones fired once each per page |
| `createOncePerPage` / `OncePerPage` | function / _type_ | one fact per key per page within a window — the guard a twice-mounted component cannot keep itself |
| `resolveAttribution` / `ResolveAttributionInput` / `ResolvedAttribution` / `AttributionStorage` | function / _type_ | persisted first-touch with TTL, raw current-touch on each capture; actual UTM, referrer and optional `clickId` name from `clickIdParams`; `storage: null` collects without persistence; no channel inference |
| `parseUtmFromSearch` | function | reads only `utm_*`, preserving case and whitespace up to 200 characters per field; any tag is sufficient, no source required |
| `redactTrackingText` / `redactTrackingValue` | functions | mask passwords, sign-in credentials and signed launch data in text or a value of any shape; the key stays, and navigation and campaign parameters are untouched |
| `resolveTrackedClick` / `ResolveTrackedClickOptions` / `TrackedClick` / `TrackedClickAttributes` / `ClickTarget` | function / _type_ | `data-track` → click, `data-track-action` → interaction, a link to another origin → outbound; attribute names configurable; `hrefPolicy: 'full'` retains query/fragment (default `path-only` omits them), URL credentials excluded; `leavesPage` says which path to send on |

---

## `stitchkit/tracking/contract`

The wire shapes of tracking, for a server and a shared contract. It brings `zod`, so
browser code that only sends events does not import it. → ADR 0280

| Export | Kind | Summary |
|--------|------|---------|
| `createTrackingContract` / `TrackingContractConfig` / `TrackingContractEndpoints` | function / _type_ | `bootstrap` (`POST /visit`) and `track` (`POST /events`, `safelistedBody`) from the application's event types, scope and optional extras |
| `createTrackingSchemas` / `TrackingSchemas` / `TrackingSchemasConfig` | function / _type_ | every schema of one surface — `event`, `request`, `response`, `disposition`, `entry`, `bootstrap` — from `eventTypes`, optional `eventExtras`, `buildIdPattern`, `maxEventsPerBatch` |
| `TrackingEventEnvelope` / `TrackingEventShape` | _type_ | `eventId`, `visitId`, `browserStreamId`, `browserSequence`, `type`, `page`, `metadata`, `clientTimestamp` |
| `TrackEventsRequest` / `TrackEventsResponse` / `TrackEventsResponseSchema` | _type_ / schema | a batch (`buildId`, `events`; attribution travels with the visit bootstrap) and its answer (`accepted`, `dispositions`) |
| `TrackingDisposition` / `TrackingDispositionSchema` / `TrackingDispositionStatus` / `TrackingDispositionStatusSchema` | _type_ / schema | `accepted` / `duplicate` / `identity-invalid` / `excluded-bot` — every one terminal |
| `VisitEntryContext` / `VisitEntryContextShape` / `VisitBootstrapResponse` / `VisitBootstrapResponseSchema` | _type_ / schema | what a browser reports to open a visit (lineage, landing, referrer, UTM, display, screen, `buildId`, outbox health) and the lease it gets back |
| `TrackingOutboxState` / `TrackingOutboxStateSchema` | _type_ / schema | `available` / `unavailable` |
| `UtmData` / `UtmDataSchema` / `AttributionData` / `AttributionDataSchema` | _type_ / schema | campaign tags and a touch (UTM, referrer, landing page) |
| `DEFAULT_BUILD_ID_PATTERN` | const | `dev` or a git SHA |
| `PerformanceSampleSchema` / `PerformanceSample` / `PerformanceVitalsSchema` / `PerformanceVitals` | schemas / _types_ | one page load's wire shape; a metric that did not arrive is `null` |
| `summarizePerformanceMetric` / `PerformanceMetricSummary` | function / _type_ | sample count, p75, and a p95 only from 100 samples |

## `stitchkit/tracking/performance`

| Export | Kind | Summary |
|--------|------|---------|
| `createPerformanceCollector` / `PerformanceCollector` / `PerformanceCollectorConfig` | function / _types_ | Web Vitals of this page after load: an `early` sample and a `final` beacon to `url`, undelivered ones kept for the next page; inert for a lab agent |
| `PerformanceHost` / `VitalsLibrary` / `VitalsMetric` / `VitalsObserver` | _types_ | the seams of the collector: the page, and the part of `web-vitals` it uses |
| `isLabUserAgent` | function | whether an agent admits to being a lab run or a crawler |

## `stitchkit/tracking/user-agent`

The browser, the OS and the device a User-Agent string names, in the spellings
applications already store. A pure function for a browser or a server; the rules
are ported from the MIT-licensed `ua-parser-js` 1.0.42. → ADR 0368

| Export | Kind | Summary |
|--------|------|---------|
| `describeUserAgent` | function | browser and OS name, version and major (the version up to its first dot); device type, vendor and model — `null` where the string carries none; `bot`, what `isBotUserAgent` decides; loads no `zod` |
| `UserAgentDescription` / `UserAgentDescriptionSchema` | _type_ / schema | the description, for a contract that sends or stores it |
| `UserAgentDeviceType` / `UserAgentDeviceTypeSchema` | _type_ / schema | `mobile`, `tablet`, `console`, `smarttv`, `wearable`, `xr`, `embedded`; a description holds `null` when the agent names none |

## `stitchkit/tracking/server`

The decisions a tracking backend makes, without the storage it makes them
over. The application reads visits and stored hashes from its database, hands
them here and writes what comes back; `issueVisitLease` runs the visit
algorithm over a store the application implements. → ADR 0166

| Export | Kind | Summary |
|--------|------|---------|
| `dispositionTrackingBatch` / `DispositionInput` / `DispositionResult` / `DispositionEvent` / `KnownVisit` | function / _type_ | decide a batch: bot → all `excluded-bot`; wrong lineage or owner → `identity-invalid`; stored id → `duplicate` (+ `conflicts` when the hash differs); rest `accepted`; anonymous visits an identified caller may `adopt` |
| `issueVisitLease` / `IssueVisitLeaseOptions` / `IssuedVisitLease` | function / _type_ | under the lineage lock: continue the named or latest active visit (adopting an anonymous one when `ownership: 'adopting'`), else end what is open and start a new one; a bot gets a lease no store holds |
| `TrackingVisitStore` / `FindActiveVisitQuery` / `ActiveVisit` / `VisitActor` / `VisitOutboxHealth` / `VisitOwnership` | _type_ | the six-method store the application implements over its database — `withLineageLock`, `findActive`, `touch`, optional `adopt`, `endOpen`, `create` — and the shapes it exchanges |
| `activeIntervalOf` / `ActiveTimeInterval` / `ActiveIntervalOptions` | function / _type_ | the visible-time interval an event carries, dated by the server clock; `null` for an unshaped or implausible one |
| `hashTrackingEvent` | function | `sha256(JSON.stringify(parsedEvent))` — the stored payload hash, unsorted on purpose so it matches what applications already hold |
| `isBotUserAgent` / `DEFAULT_BOT_USER_AGENT_PATTERN` | function / const | crawlers, monitors and `headlesschrome` are not visitors |
| `trackingTelemetryHealth` / `TrackingOutboxReport` / `TrackingTelemetryHealth` | function / _types_ | `ok`, `degraded` or `unknown` from outbox reports; a lifetime `dropped` counts only by what it grew over `baselines` |
| `createPresenceRegistry` / `PresenceRegistry` / `PresenceEntry` | function / _type_ | who is here now, in this process: `touch` / `snapshot(filter)` / `presentVisitOf` with a 45 s TTL |

---

## `stitchkit/release`

A page follows the release it was built for. The server keeps a marker of the
current frontend build and names it on every response (`X-Build-Id`) and every
socket connection; the browser compares that to its **own** build id and
reloads under a declared policy. Reading the build id and sending the deploy
signal stay with the application. → ADR 0167 — [guide](../guide/release.md)

| Export | Kind | Summary |
|--------|------|---------|
| `createReleaseMarker` / `ReleaseMarker` / `ReleaseMarkerConfig` / `ReleaseRefresh` | function / _type_ | `current()`, `refresh()` → `{ changed, buildId }`, `subscribe`; built on an application `read` that returns `null` where there is no release; a bad value or a throwing subscriber goes to `onError`, never out |
| `RELEASE_HEADER` | const | `X-Build-Id` — set on every response of a handler configured with `release`, exposed through CORS by default |
| `createReleaseWatcher` / `ReleaseWatcher` / `ReleaseWatcherConfig` / `ReleaseReloadPolicy` | function / _type_ | `observe(buildId)` against the bundle's own id; `immediate` / `when-hidden` / `on-navigation` with `maxDeferMs`; one reload per id, remembered across it; `navigated`, `stale`, `dispose`, `onStale` |
| `browserReleaseHost` / `ReleaseWatcherHost` | function / _type_ | visibility, timer and reload behind one interface — a test supplies its own |
| `bindReleaseToSocketServer` / `observeReleaseFromSocket` | function | the socket channel: each connection re-reads and hears the build, everyone hears a change; the client hands the event to the watcher |
| `ReleaseSocketServer` / `ReleaseSocketEmitter` / `ReleaseSocketListener` / `ReleaseSocketOptions` | _type_ | the structural slices of a Socket.IO server and client the bindings use — no peer import |

---

## `stitchkit/voice`

Isomorphic, dependency-free mechanics of a live voice conversation: sentence and phrase
cutting, speech queues, barge-in and floor arbitration, two-strike silence timers, tape-backed
playout with pause/resume rewind and exact spoken-text tracking, acoustic double-talk echo
learning, and voice failover. Recognition, synthesis providers, the microphone and the player
remain application-owned. See the [voice guide](../guide/voice.md).

| Export | Kind | Summary |
|--------|------|---------|
| `SentenceCutter` / `SentenceCutterOptions` / `SentenceCutterClauseAfter` | class / _type_ | `next(text, final)` returns the sentences finished since the previous call of the reply streamed so far — never inside a fenced code block, never at `3.5` or `d. h.`; optional `clauseAfter` (`first`, `later`) cuts early at `, ; : — –` before a visible non-digit word, `maxLength` caps unpunctuated spans; `reset()` starts a new turn |
| `speakableText` | function | the visible text of Markdown without delimiters, link and image addresses, bare addresses, empty parentheses left after address removal, fenced code blocks or tables |
| `SpeechQueue` / `SpeechQueueOptions` | class / _type_ | speak sentences in order with `lookahead` (default 1) synthesised while one plays; `close()` finishes the queue, `cancel()` aborts the playing sentence and every synthesis; a failed sentence is reported to `onError` and skipped |
| `LIVE_VOICE_PHASES` / `LiveVoicePhase` | constant / _type_ | `opening`, `idle`, `hearing`, `thinking`, `speaking` |
| `DEFAULT_VOICE_DIALOG_TIMING` / `VoiceDialogTiming` / `VoiceDialogLine` / `VoiceDialogDecision` / `VoiceDialogDecisionSubsystem` / `VoiceDialogActiveReply` | constant / _types_ | domain-free live conversation timing defaults, transcript lines, active reply state, and structured telemetry decisions |
| `VoiceAudioSink` / `VoiceAudioPlayResult` / `VoiceDialogAudioEvents` / `VoiceDialogVoice` / `VoiceDialogVoiceSession` / `VoiceDialogVoiceHandlers` / `VoiceDialogVoiceOpenOptions` / `VoiceDialogSpeech` / `VoiceDialogAnswerSpeech` / `VoiceDialogSpeechMarks` / `VoiceDialogSpokenAnswer` | _types_ | output audio sink, streaming synthesis session, stage latency marks, and exact spoken-vs-said settlement contracts |
| `takeDialogPhrases` / `DEFAULT_VOICE_DIALOG_PHRASE_OPTIONS` / `VoiceDialogPhraseOptions` / `stripDialogRemarks` / `dialogWordsOf` / `countDialogRoleWords` / `asksQuestion` | functions / constant / _type_ | live phrase cutting (early first clause, bounded unpunctuated spans), streaming stage-remark stripping, hyphen-aware word counting, and question detection |
| `isEchoOf` / `afterEcho` / `DEFAULT_ECHO_FUNCTION_WORDS` / `EchoMatchOptions` | functions / constant / _type_ | order- and content-word-aware lexical echo detection and prefix stripping with parameterized function-word sets |
| `createVoiceDialogFloor` / `CreateVoiceDialogFloorOptions` / `VoiceDialogFloor` / `VoiceDialogFloorVerdict` | function / _types_ | simultaneous-start floor arbitration keeping the floor for the initiating side up to `floorKeepMs` |
| `createVoiceDialogBargeIn` / `CreateVoiceDialogBargeInOptions` / `VoiceDialogBargeIn` / `VoiceDialogBargeInTiming` / `VoiceDialogTurnEndAction` / `VoiceDialogWordsInput` / `cuttableReply` / `DEFAULT_BACKCHANNEL_WORDS` / `DEFAULT_BACKCHANNEL_HUMS` / `DEFAULT_NON_CUTTABLE_REPLY_KINDS` | functions / constants / _types_ | pause/resume barge-in, echo stripping, disproved-sound suppression, and parameterized backchannel arbitration over active speech |
| `resolveTurnOverActive` / `ResolveTurnOverActiveInput` / `turnOverAnswer` / `isGreetingOverlapHello` / `GreetingOverlapOptions` / `DEFAULT_GREETING_OVERLAP_SINGLE_WORDS` / `DEFAULT_GREETING_OVERLAP_TWO_WORD_PHRASES` / `heardReplyLines` / `HeardReplyLinesOptions` | functions / constants / _types_ | opening-greeting overlap absorption, unheard reply superseding, early-word queueing, and spoken-only conversation history projection |
| `createVoiceDialogSilence` / `CreateVoiceDialogSilenceOptions` / `VoiceDialogSilence` / `VoiceDialogSilenceTiming` / `VoiceDialogSilenceTimeout` | function / _types_ | two-strike silence timer (`reprompt` then `farewell`) with bounded VAD grace and capped progressing-interim extension |
| `createVoiceDialogAnswerAudio` / `VoiceDialogAnswerAudio` / `VoiceAnswerPiece` / `phraseStartOf` / `spokenTextOf` | functions / _types_ | rewindable PCM16 answer tape and word-boundary spoken-text calculation from played sample offsets |
| `createVoiceDialogPlayout` / `CreateVoiceDialogPlayoutOptions` / `VoiceDialogPlayout` | function / _types_ | tape-backed audio playout with bounded startup prebuffer, gapless `extendVoice`, exact pause/resume rewind (phrase restart past `phraseRestartPauseMs`), and line-cut handling |
| `createVoiceDialogLinks` / `CreateVoiceDialogLinksOptions` / `VoiceDialogLinks` / `VoiceDialogLink` / `VoiceDialogLinkOpenOptions` / `VoiceDialogAnswerInternals` | function / _types_ | streaming voice session pool with warmup, interruption discard, and draining language switches |
| `createVoiceDialogSpeech` / `CreateVoiceDialogSpeechOptions` | function / _type_ | end-to-end streaming speech pipeline connecting phrase cutting, session pooling, playout, stall watchdog, air-time tracking, and spoken-text settlement |
| `createPhraseDialogVoice` / `CreatePhraseDialogVoiceOptions` / `VoicePhraseSynthesizer` / `DEFAULT_PHRASE_RETRY_DELAYS_MS` / `isRetryableVoiceError` / `withVoiceDialogFailover` | functions / constant / _types_ | phrase-at-a-time fallback voice with bounded transient retries and automatic primary-to-fallback failover preserving begun phrases and replaying owed phrases |
| `createDoubleTalkDetector` / `CreateDoubleTalkDetectorOptions` / `DoubleTalkDetector` / `DoubleTalkSettings` / `DEFAULT_DOUBLE_TALK_SETTINGS` / `DOUBLE_TALK_BLOCK_MS` / `DoubleTalkFrame` / `DoubleTalkPath` | function / constants / _types_ | 20 ms envelope-correlation acoustic double-talk detector learning echo delay/gain, relearning delay shifts, ignoring echo-canceller leak bursts, and tracking recent far/echo levels |
| `rmsOf` / `levelAt` / `pcm16Samples` / `pcm16Bytes` | functions | PCM16 byte/sample conversions and windowed-sinc band-limited RMS measurement across mismatched sample rates |
| `LiveSpeechSttEvent` / `LiveSpeechTranscriptEvent` / `LiveSpeechUtteranceEndEvent` / `LiveSpeechNoticeEvent` / `LiveSpeechErrorEvent` / `LiveSpeechCloseEvent` / `LiveSpeechWord` / `LiveSpeechSttStream` / `LiveSpeechTtsEvent` / `LiveSpeechTtsAudioEvent` / `LiveSpeechTtsUtteranceEndEvent` / `LiveSpeechTtsErrorEvent` / `LiveSpeechTtsCloseEvent` / `LiveSpeechTtsStream` / `LiveStreamWebSocket` | _types_ | provider-agnostic live STT and TTS stream event unions, handles with disconnect text preservation, and minimal injectable WebSocket interface |

---

## `stitchkit/voice/deepgram`

Isolated server entrypoint for accounted Deepgram live streaming STT over `SpendGateway.beginStream`.
See the [voice guide](../guide/voice.md#live-provider-channels-deepgram-and-elevenlabs).

| Export | Kind | Summary |
|--------|------|---------|
| `createDeepgramStreamOpener` / `DeepgramStreamFactoryDeps` / `OpenDeepgramStreamInput` / `DeepgramLiveSocket` / `DeepgramWebSocketOpener` | function / _types_ | opens an accounted Deepgram `/v1/listen` WebSocket stream via `SpendGateway.beginStream`, sending KeepAlive while idle, preserving heard text on disconnect, and settling billed seconds on close or error |
| `DeepgramStreamTranscriptEvent` / `DeepgramWordsSpan` / `DeepgramStreamCloseInfo` | _types_ | typed Deepgram `Results` frame, word time span, and close summary alongside unified `LiveSpeechSttEvent` delivery |

---

## `stitchkit/voice/elevenlabs`

Isolated server entrypoint for accounted ElevenLabs Scribe realtime/HTTP STT and Text-to-Dialogue
live streaming TTS over `SpendGateway`. See the [voice guide](../guide/voice.md#live-provider-channels-deepgram-and-elevenlabs).

| Export | Kind | Summary |
|--------|------|---------|
| `createElevenLabsScribeOpener` / `ElevenLabsScribeDeps` / `OpenElevenLabsScribeInput` / `ElevenLabsScribeSocket` / `ElevenLabsScribeCloseInfo` / `ElevenLabsScribeWebSocketOpener` | function / _types_ | opens an accounted ElevenLabs Scribe Realtime STT WebSocket via `SpendGateway.beginStream` with header authentication, disconnect text preservation, unified `LiveSpeechSttEvent` emission, and streamed-second spend settlement |
| `DEFAULT_ELEVENLABS_SCRIBE_MODEL` / `ElevenLabsScribeAudioFormatSchema` / `ElevenLabsScribeAudioFormat` / `ElevenLabsScribeCommitStrategySchema` / `ElevenLabsScribeCommitStrategy` / `ElevenLabsScribeMessage` / `ElevenLabsScribeWord` / `ParsedScribeFrame` / `parseScribeFrame` / `liveScribeKeyterms` / `normalizeScribeQueryLanguage` | constants / schemas / functions / _types_ | Scribe Realtime wire frame parser, schemas, language query normalizer, and 100-term / 1000-char keyterm filter |
| `transcribeWithElevenLabsScribe` / `DEFAULT_ELEVENLABS_SCRIBE_HTTP_MODEL` / `ElevenLabsScribeHttpInput` / `ElevenLabsScribeHttpResult` / `ElevenLabsScribeHttpWord` / `sanitizeElevenLabsKeyterms` | functions / constant / _types_ | accounted Scribe v2 HTTP batch transcription via `SpendGateway.fetchFor` with keyterm sanitization and automatic retry without keyterms on HTTP 400/422 |
| `createElevenLabsDialogueOpener` / `ElevenLabsDialogueDeps` / `OpenElevenLabsDialogueInput` / `ElevenLabsDialogueSocket` / `ElevenLabsDialogueAudio` / `ElevenLabsDialogueCloseInfo` / `ElevenLabsWebSocketOpener` / `ElevenLabsDialogueFormatSchema` / `ElevenLabsDialogueFormat` | function / schema / _types_ | opens an accounted ElevenLabs Text-to-Dialogue live TTS WebSocket via `SpendGateway.beginStream`, sending credentials in the initial frame, refunding unsynthesized characters on refusal, and settling character spend on close or error |
| `createElevenLabsDialogVoice` / `CreateElevenLabsDialogVoiceOptions` | function / _type_ | adapts an ElevenLabs Text-to-Dialogue opener directly into `stitchkit/voice`'s `VoiceDialogVoice` contract |

---

## `stitchkit/xlsx`

| Export | Kind | Summary |
|--------|------|---------|
| `renderXlsx` | function | a workbook from rows and typed columns as XLSX bytes; deterministic, no formula in the file |
| `XLSX_MEDIA_TYPE` | constant | the media type for `defineExportOperation` and a download response |
| `XlsxCellError` | class | a value of the wrong type, or one Excel cannot hold exactly, with the cell's address |
| `XlsxWorkbookSchema` / `XlsxWorkbook` / `XlsxSheetSchema` / `XlsxColumnSchema` / `XlsxColumn` | schemas / _types_ | the workbook, its sheets and the six column types |

## `stitchkit/sync`

The client half of an offline-first sync, with no driver and no domain: it runs in a browser, in
Hermes and in Bun. What an entity contains and how it merges stays with the application. See the
[sync guide](../guide/sync.md).

| Export | Kind | Summary |
|--------|------|---------|
| `decideOutboxBatch` / `OutboxPage` / `OutboxPolicy` / `OutboxRow` / `OutboxBatchDecision` | function / _types_ | `decideOutboxBatch(rows, { now, policy, previous })` — which outbox rows leave next: FIFO across pages through `previous`, a row ripe when no earlier unresolved row shares one of its `keysOf(row)` (default entity and id) and a waiting row holding all its keys, `confirmed` rows skipped, a sent row again after `retryAfterMs`, exact UTF-8 bytes of the message, `blockedKeys`, `full` and `nextWakeMs` |
| `OutboxSetAside` | _type_ | what a `quarantined` or `held` row does to the rows after it: `holds-keys` (default) keeps them waiting for a person, `releases-keys` lets them go |
| `OutboxQuarantine` / `OutboxQuarantineReason` | _types_ | a row that cannot be sent: `invalid_json`, `invalid_change`, `payload_too_large`; it holds its keys unless the policy releases them |
| `acknowledgeableOutboxIds` | function | the attempted rows a late acknowledgement may settle — not set aside, not already confirmed |
| `replaceableOutboxRow` | function | a row may be replaced (another edit folded in) only while it never left: `pending`, no `sentAt`, no attempt |
| `coveredOutboxIds` | function | `coveredOutboxIds(rows, cursor)` — confirmed rows the cursor now covers, which leave the outbox and the overlay; one without a version leaves at once |
| `deriveOverlay` / `applyOverlay` / `OverlayInput` / `OverlaySpec` / `Overlay` / `PendingUpdate` | functions / _types_ | `deriveOverlay(pending, { current, spec })` — pending local edits on top of a remote row until acknowledged; a key without a value erases nothing: with a local row its current values of the touched fields win, without one the payload does |
| `decideRemoteRow` / `TombstoneSource` / `RemoteRowDecision` | function / _types_ | a local delete wins (`skip`), a remote one yields to a live row (`resurrect`) |
| `staleAfterFullSync` / `FullSyncSets` / `orphansOf` | functions / _type_ | `staleAfterFullSync({ local, server, protectedIds })` — what a completed snapshot makes stale, minus what is protected; `server` is the rows marked with the snapshot's id in `apply`, kept with the rows so a snapshot continued after a restart names them all; `orphansOf(children, { ids, of })` — children whose parent is gone |
| `dependentRowVisible` | function | a child of a parent deleted in this page, or tombstoned and not brought back by it, is hidden |
| `createSyncSession` / `SyncSessionPorts` / `SyncSession` | function / _types_ | the cursor session: one at a time, paging by `nextCursor` or, in a full snapshot, by `nextToken`, catch-up, a deferred or server-forced full snapshot that saves where it began and catches up from there, `rebasePending` after it, a full snapshot at once on `stale_cursor`, the same page again after a dropped transport, a generation check after every wait; ports may be synchronous or asynchronous |
| `SyncSnapshotResume` | _type_ | `{ snapshot, token, from }` or `{ snapshot, after, from }` — where an interrupted full snapshot stands, by token or by version, the version it began at and its id, which `apply` and `rebasePending` name; `saveProgress` saves it and `readCursor` returns it to continue the snapshot after a restart |
| `SYNC_STALE_CURSOR` | constant | `'stale_cursor'`, the refusal code that makes the session load a full snapshot and keep the outbox |
| `Eventually` | _type_ | a result now or later |
| `SyncSessionLog` / `SyncSessionDiagnostics` / `SyncFailure` | _types_ | the log port, the readiness view and the last failure with its count |
| `DEFAULT_SYNC_RETRY` | constant | the pause between failed sessions: 2 s doubling to 60 s, no jitter |
| `SYNC_CHANGE_OUTCOMES` / `SyncChangeOutcome` | constant / _type_ | `applied`, `replayed`, `terminal_rejected`, `retryable_failed` |
| `classifyChangeResults` / `ClassifiedChangeResult` / `SyncChangeAction` / `SyncResultReading` | function / _types_ | each push result read on its own, with an `action`: `acknowledge` an applied or replayed change (with the `version` it got, when the server names it), `retry` a failure, `hold` a rejection (unless `rejected: 'acknowledge'`), a failure after `holdAfterFailures` (`failuresOf` gives the count) and an unknown outcome once it came back `holdAfter` times (`unknownOutcomesOf`) |
| `SyncChangeResultSchema` / `SyncChangeResult` / `SyncPushResultSchema` / `syncPushRequestSchema` / `SyncPushLimits` | schemas / _types_ / function | the push wire: any outcome string and code, results read one by one, the request around the app's change schema with required `maxChanges` and `maxBytes` |
| `SyncPageRequestSchema` / `SyncPageRequest` / `SyncPageHeaderSchema` / `SyncPageHeader` | schemas / _types_ | the page wire and the types inferred from it; the header is extended by the app with its rows |
| `mergeStreamCursors` / `SyncStreamPage` | function / _type_ | one cursor over several streams: the lowest last version of a stream that was cut; spreads into a page header, and a stream cut without a version is refused |

## `stitchkit/sync/postgres`

The server half, inside the application's own transaction. See the [sync guide](../guide/sync.md).

| Export | Kind | Summary |
|--------|------|---------|
| `postgresSyncStore` / `PostgresSyncStoreConfig` / `PostgresQuery` / `PostgresSqlParameter` | function / _types_ | the store over the app's `transaction` and `query(tx, text, parameters)`; `prefix`, `createTables`, `startAfter`, `lockTimeoutMs` |
| `postgresSyncStoreDdl` | function | the counters, feed and ledger tables for a migration; safe to run twice |
| `memorySyncStore` / `MemorySyncStoreConfig` / `MemorySyncTransaction` | function / _types_ | the same rules in one process: transactions one at a time on a working copy, readers see only what committed, a nested transaction is refused |
| `SyncServerStore` / `SyncPrune` | _types_ | `transaction`, `allocateVersions`, `publish`, `push`, `changesAfter`, `prune({ before, scope? })` |
| `SyncPushRequest` / `SyncPushOutcome` / `SyncPushChangeResult` / `SyncApply` / `SyncApplyDecision` | _types_ | a push from an authenticated replica, the app's decision per change (a rejection rolls back what `apply` wrote and is recorded on its own), the results with the newest `version` an applied or replayed change took, the effects returned after commit, and the `failures` with their causes for the server's log |
| `SyncFeedEntry` / `SyncFeedChange` / `SyncFeedPage` / `SyncFeedRead` | _types_ | one feed row per entity, a page, and a read (`limit`, `full`) |
| `createSyncServerStore` / `SyncStoreBackend` / `SyncLedgerKey` / `SyncLedgerRecord` | function / _types_ | the rules built once over a store an app writes for another database |
| `syncChangeFingerprint` | function | SHA-256 over a change's canonical JSON |
| `checkSyncStore` | function | the rules every store keeps; `[]` when all hold |

---

## `stitchkit/postgres`

Server-only, peer-free PostgreSQL application helpers. `postgresConnectionConfig`
surgically strips `?options=` from `DATABASE_URL` and merges URL options, config options,
custom parameters, `searchPath`, and `timeZone` (default `'UTC'`) in startup-packet order
for `PrismaPg` and `pg.Pool` without rewriting unrelated parameters or importing `pg`.
`withSerializedPrismaTransactions` wraps any Prisma SQL driver adapter factory
(such as `new PrismaPg(...)`) without importing `@prisma/adapter-pg` or `pg`, so statements inside
each interactive transaction reach its single PostgreSQL connection one at a time while queries
outside transactions and separate transactions stay parallel across the pool. See
[ADR 0344](../decisions/0344-peer-free-prisma-transaction-serialization.md).

```ts
import { PrismaPg } from '@prisma/adapter-pg';
import {
  postgresConnectionConfig,
  withSerializedPrismaTransactions,
} from 'stitchkit/postgres';

const adapter = withSerializedPrismaTransactions(
  new PrismaPg(postgresConnectionConfig(env.DATABASE_URL)),
);
const prisma = new PrismaClient({ adapter });
```

| Export | Kind | Summary |
|--------|------|---------|
| `postgresConnectionConfig` | function | build a `pg.PoolConfig` / `PrismaPg`-compatible config from a connection string or plain config object, stripping `?options=` surgically from the URL, validating raw fragments against `pg_split_opts` boundaries, and appending `parameters`, `searchPath` and `timeZone` (default `'UTC'`; `null` omits) so later startup flags win |
| `PostgresConnectionConfig` | _type_ | minimal `{ connectionString, options? }` shape accepted and returned by `postgresConnectionConfig`, structurally compatible with `pg.PoolConfig` without importing `pg` |
| `PostgresConnectionOptions` | _type_ | structured session options for `postgresConnectionConfig` (`timeZone`, `searchPath`, `parameters`) |
| `withSerializedPrismaTransactions` | function | wraps a Prisma SQL driver adapter factory (`connect` and optional `connectToShadowDb`) so `queryRaw`, `executeRaw`, `commit`, `rollback` and savepoints inside each interactive transaction execute in strict FIFO order without overlapping on one connection; idempotent and fails fast with `TypeError` on non-factory inputs (such as a raw `pg.Pool`) |
| `PrismaDriverAdapterFactory` | _type_ | minimal structural Prisma SQL driver adapter factory (`provider`, `adapterName`, `connect`, optional `connectToShadowDb`) accepted by `withSerializedPrismaTransactions` |
| `PrismaDriverAdapter` | _type_ | minimal structural connected Prisma SQL driver adapter (`startTransaction`) |
| `PrismaDriverTransaction` | _type_ | minimal structural interactive transaction handle (`queryRaw`, `executeRaw`, `commit`, `rollback` and optional savepoints) |
| `runRollbackTransaction` / `InteractiveTransactionClient` / `PlannedRollback` / `TransactionRollback` / `RollbackTransactionResult` | function / _types_ | peer-free planned-rollback interactive transaction helper (`return rollback(value)`) for dry-run and stop-on-first-failure flows without swallowing real database errors |

---

## `stitchkit/env`

Browser and server. An application's environment declared once as Zod schemas and loaded the same way in
every role **without writing `process.env`**. One module serves a server and a browser bundle: variables
whose name starts with `clientPrefix` and the `shared` ones are read in the browser from its bundle, the
`fromPage` ones from the page the server renders, every other variable only on the server, and reading a server variable in the browser is refused by name. An empty value is unset
in every layer; a refusal lists every problem with a typed `reason`, and a secret variable's without its
schema's message. The module imports no Node built-in; a server reads its file with
[`stitchkit/env/file`](#stitchkitenvfile). Guide: [Environment](../guide/env.md). See
[ADR 0363](../decisions/0363-the-environment-is-declared-once-and-loaded-without-writing-process-env.md).

```ts
import { z } from 'zod';
import { defineEnv, secret } from 'stitchkit/env';

export const env = defineEnv(
  {
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: z.url(),
    SESSION_SIGNING_KEY: secret(z.string().min(32)),
    NEXT_PUBLIC_API_URL: z.url(),
  },
  { clientPrefix: 'NEXT_PUBLIC_', shared: ['NODE_ENV'] },
).load(); // in the browser: the values loadEnvForBundler's define wrote into the bundle
```

| Export | Kind | Summary |
|--------|------|---------|
| `defineEnv` / `EnvSidesOptions` | function / _type_ | declare the variables as name → Zod schema, and `{ clientPrefix, shared }`: a name with the prefix is a browser variable, a `shared` one (declared, without the prefix) is read on both sides; refuses a name that is not a variable name, `toJSON` or a name every object inherits (`constructor`), a value that is not a Zod schema, an empty prefix and a browser variable marked `secret()`; `fromPage` names variables the browser reads from the page the server renders (`pageScript()`) instead of the bundle — refused when undeclared, prefixed, `shared` or `secret()` |
| `EnvDefinition` | _type_ | the immutable definition: `shape` (the schemas, frozen, in declaration order), `pick(names)`, `extend(more)` — a shape, or another definition with its rules and `shared` (refuses dropping a `secret()` mark and a different prefix), `requireTogether(names)`, `requireWhen(condition, names)`, `check(names, passes, message)` — a relation between parsed values, checked when each is valid itself, `parse(environment)`, `load(options)`, `handle(options)`, `secretNames()`, `pageScript({ environment, file })` — the script that brings the `fromPage` variables to the page, read and checked on the server, escaped so a value cannot end its element; refused in a browser and without `fromPage` variables |
| `EnvShape` / `EnvValues` / `EnvSource` / `EnvCondition` / `EnvConditionValue` | _types_ | the schemas by name; the frozen loaded values inferred from them; raw values as `process.env` holds them; a `requireWhen` condition — a variable's name (set) or `{ NAME: value }` compared with the parsed value |
| `EnvLoadOptions` / `EnvLoadFile` | _types_ | where `load` reads: on the server `environment` in place of `process.env` and `file: { values, precedence: 'file' \| 'environment' }` — what `readEnvFile` returns; in the browser the values a bundler wrote in from `loadEnvForBundler`'s `define`, or the runtime's `process.env` where none were; on the server the bundled values win for a browser variable; `isServer` (absent: a server has no `document`); `skipValidation` returns the raw values unchecked, secrets hidden, server variables still refused in the browser |
| `EnvHandle` / `EnvHandleOptions` | _types_ | `handle(options)` loads as `load` does into `env` — one frozen object answering every declared variable from the current load, secrets masked when shown — and `override(values)`: loads again with `values` over every other source (`undefined` or `''` unsets), schemas and rules applied, a refused override changing nothing, and returns the restore function; overrides add up. `override` throws unless the options say `allowOverride: true`, the setting of a test run; `values` is typed by the declared names, and an undeclared one that a wider type lets through is refused |
| `EnvError` / `EnvIssue` / `EnvVariableIssueReason` / `EnvFileIssueReason` | class / _types_ | the refusal: `issues` with `reason` `missing`, `invalid`, `required-together`, `required-when`, `check`, `server-only` (by `name`) or `file-missing`, `file-unreadable`, `file-invalid` (by `file`); a secret variable's problem reads `is not valid`, another's message has the raw value replaced; no Zod error as cause; `EnvError.is(error)` and brand-backed `instanceof EnvError` identify instances across duplicate module copies, bundle chunks and realms via a non-enumerable own `Symbol.for('stitchkit.EnvError')` brand while rejecting prototype-delegated fakes |
| `secret` | function | mark a variable's schema secret, kept on schemas built on or around it (wrappers, refinements, either side of a pipe, union options, `z.lazy()`); with the shared secret-name rule it decides `secretNames()` and the `[redacted]` the loaded object shows to `JSON.stringify`, `console.log` and `util.inspect` |

## `stitchkit/env/file`

Server-only. Reads one environment file for `load({ file })`, and gives a bundler's config the
environment it builds with.

```ts
import { loadEnvForBundler, readEnvFile } from 'stitchkit/env/file';

export const env = applicationEnv.load({ file: readEnvFile(new URL('../.env', import.meta.url)) });

// next.config.ts
const { define } = loadEnvForBundler(siteEnv, { file: readEnvFile(new URL('../../.env', import.meta.url)) });
export default { compiler: { define } };
```

| Export | Kind | Summary |
|--------|------|---------|
| `readEnvFile` / `EnvFileOptions` | function / _type_ | `readEnvFile(path, { required, precedence })` reads one environment file (`path` absolute or `file:` URL, followed through a link) with the strict grammar Bun, Node and `dotenv` agree on — a line they read differently is refused as `file-invalid` by its number; byte order mark dropped, 256 KiB limit, UTF-8 only — into `{ values, precedence }`, what `load({ file })` takes; `required` (default `false`) refuses a missing file, `precedence` (default `'environment'`) says which side wins |
| `parseEnvFileText` / `EnvFileTextOptions` | function / _type_ | `parseEnvFileText(text, { source })` reads environment-file text that arrived without a file by the same grammar, byte order mark dropped, into frozen assignments; a refused line throws `EnvError` `file-invalid` naming `source` and the line number, never the line's text |
| `loadEnvForBundler` / `EnvBundlerOptions` / `EnvForBundler` | function / _types_ | in a bundler's config: loads the definition as a server does from `file` and `environment` (absent: `process.env`), refusing it before anything else; writes the declared values it read into `process.env` (nothing with `environment` given, nothing undeclared); `values` — declared variables the config computes, such as a build id — win over the file and the process; returns `{ env, define }` — `define` the browser and shared values, never `fromPage` ones, as one entry for Next.js `compiler.define` or Vite `define` |

---

## `stitchkit/spoken-commands`

What a product can be asked for by voice, for the product and for the assistant that reads it.
Brings `zod`; calls no model. → ADR 0420 — [guide](../guide/spoken-commands.md)

| Export | Kind | Summary |
|--------|------|---------|
| `spokenCommand` / `SpokenCommandConfig` / `SpokenCommand` / `SpokenNamed` / `SpokenCall` / `CheckedSpokenSlots` | function / _types_ | one command: `when` it is asked for, `not` what sounds like it, English `phrases`, `effect`, `confirm`, `available`, `slots`, and `run`, which gets what the slots declare and returns a code with English text and data — [guide](../guide/spoken-commands.md#declare-a-command) |
| `spokenSlot` / `SpokenSlot` / `SpokenSlotConfig` / `SpokenDependentSlotConfig` / `NamedOption` / `OneSlot` / `OneOfSlot` / `NumberSlot` / `NumberOfSlot` / `WordsSlot` / `SlotBase` / `SlotValue` | const / _types_ | what can be named: `one` of a live list, `oneOf` a list another slot decides, a `number` or `numberOf` within bounds, free `words`; each may be `optional` |
| `createSpokenCommands` / `SpokenCommandsConfig` / `SpokenCommands` | function / _types_ | the commands of one product: `list()`, `run()`, `changed()`, `handlers` for `implement`, `close()` — [guide](../guide/spoken-commands.md#the-list-follows-what-is-there) |
| `createSpokenCommandsContract` / `SpokenCommandsEndpoints` | function / _type_ | the contract every product serves: `list` (`GET /spoken/commands`), `run` (`POST /spoken/run`), `watch` (`GET /spoken/watch`, a live feed); HTTP only — [guide](../guide/spoken-commands.md#serve-it) |
| `spokenErrors` | const | `SPOKEN_COMMAND_GONE`, `SPOKEN_NAME_GONE`, `SPOKEN_NUMBER_REFUSED`, `SPOKEN_NAMING_INVALID`, with typed `details` — [guide](../guide/spoken-commands.md#when-a-call-is-refused) |
| `SpokenManifestSchema` / `SpokenManifest` / `SpokenCommandManifest` / `SpokenSlotManifest` / `SpokenOption` / `SpokenRange` / `SpokenRevision` / `SpokenRunInput` / `SpokenAnswer` | schema / _types_ | what goes over the wire: the list, a call and its answer |

---

## `stitchkit/fields`

Values with a type, and the fields a person describes for them. It loads in a browser; brings `zod`.
→ ADR 0442 — [guide](../guide/fields.md)

| Export | Kind | Summary |
|--------|------|---------|
| `VALUE_TYPES` / `ValueType` / `TONES` / `Tone` | const / _types_ | the seven types of a value and the six tones of a mark — [guide](../guide/fields.md#the-types-of-a-value) |
| `ValueSchema` / `Value` / `FileAt` / `Words` | schema / _types_ | one value with its type, read strictly: for what you write yourself |
| `readValue` | function | a value another program told: what does not hold is left out alone, a type nobody knows is a text of its words, `undefined` says nothing |
| `readFields` / `FieldsHeader` / `Field` / `FieldOption` / `FieldView` | function / _types_ | `fields` and `view` of a header, with every mistake at once — [guide](../guide/fields.md#the-fields-a-person-describes) |
| `FIELD_PROBLEM_CODES` / `FieldProblemCode` / `FieldProblem` | const / _types_ | what is wrong and where: `level`, `code`, `path` from the header and `args` with the word that was meant |
| `readAs` | function | a value read as the type of its field, or `undefined` when that would lose something — [guide](../guide/fields.md#read-a-value-by-its-field) |
| `addDecimal` | function | the exact sum of two decimals, texts or numbers |
| `sameWord` / `wordKey` | functions | whether two words are one, and the same rule as a key for a `Map` |
| `fileLook` / `FileLook` / `FILE_LOOKS` | function / _type_ / const | what a file is laid out as: `picture`, `film`, `sound`, `pages`, `text` or `other` — [guide](../guide/fields.md#words-and-files) |

---

## `stitchkit/program-host`

What a program in which agents work and the host that shows it say to each other. It loads in a browser;
brings `zod`. → ADR 0438 — [guide](../guide/program-host.md)

| Export | Kind | Summary |
|--------|------|---------|
| `createProgramHost` / `ProgramHostConfig` / `ProgramHost` / `ProgramCall` / `ProgramPage` / `ProgramState` | function / _types_ | the handlers of a program for its host, `changed()` and `close()`; it opens no server — [guide](../guide/program-host.md#answer-the-host) |
| `ProgramHostAsks` / `ProgramOpenAsk` / `ProgramAnswer` / `ProgramConfirmation` / `ProgramOwner` / `ProgramOwnerQuestion` | _types_ | the questions of a program: which stand, what the owner is asked, and `take`, which carries the answer out — [guide](../guide/program-host.md#ask-the-person) |
| `programActivityEndpoints` | function | the operations about actions, for a contract with the prefix `activity`: `follow`, `waiting`, `list`, `picture`, `sound`, `show`, `open`; takes the schemas of an action and of the list, so a program can extend them |
| `programAskEndpoints` | const | the operations about questions, for a contract with the prefix `access/ask`: `show`, `decide`, `challenge` |
| `programPermissionEndpoints` / `ProgramHostPermissions` / `ProgramPermissionSchema` / `ProgramPermission` / `ProgramConversationSchema` / `ProgramConversation` / `ProgramRevokedSchema` | const / _types_ / schemas | what an agent may do without asking again, told in the state of its conversation, and `revoke` for a contract with the prefix `access/permission` — [guide](../guide/program-host.md#what-is-allowed-already) |
| `ProgramEntrySchema` / `ProgramEntry` / `ProgramResultSchema` / `ProgramResult` | schema / _types_ | what an agent did or does, and what came of it |
| `ProgramAskSchema` / `ProgramAsk` / `ProgramWaitingSchema` / `ProgramWaiting` | schema / _types_ | what an agent asks its person for, and every conversation in which somebody is asked |
| `ProgramGrantOfferSchema` / `ProgramGrantOffer` / `ProgramGrantChoiceSchema` / `ProgramGrantChoice` / `programGrantProblem` | schema / _types_ / function | the next times too: what is offered, what was chosen, and why a choice is not one that was offered — [guide](../guide/program-host.md#the-next-times-too) |
| `ProgramListInputSchema` / `ProgramListInput` / `ProgramPictureSchema` / `ProgramPicture` / `ProgramSoundSchema` / `ProgramSound` / `ProgramShownSchema` | schema / _types_ | the rest of what goes over the wire about actions |
| `ProgramDecideInputSchema` / `ProgramDecideInput` / `ProgramDecidedSchema` / `ProgramDecided` / `ProgramDecisionSchema` / `ProgramDecision` | schema / _types_ | the answer of a person, and what became of it; only `confirmed` allows anything |
| `strictProgramAnswers` / `lenientProgramAnswers` | const | `state`, `waiting` and `page` as they are checked, and as a host reads them — [guide](../guide/program-host.md#the-hosts-side) |
| `BroughtSchema` / `Brought` / `BroughtInputSchema` / `BroughtRecordSchema` / `BroughtRecord` | schema / _types_ | what a program brings into a conversation, as it is read, sent and kept — [guide](../guide/program-host.md#what-a-program-brings) |
| `BroughtMessagesSchema` / `BroughtMessages` / `BroughtMessageSchema` / `BroughtMessage` / `BroughtAttachmentSchema` / `BroughtAttachment` | schema / _types_ | messages of people in one chat |
| `BroughtCardSchema` / `BroughtCard` / `BroughtPartSchema` / `BroughtPart` | schema / _types_ | a card made of words, facts, a bar, pictures or a list |
| `BroughtActionSchema` / `BroughtAction` / `BroughtOpenSchema` / `BroughtOpen` / `BroughtWordsSchema` / `BroughtWords` / `placeOf` / `picturesOf` | schema / _types_ / functions | what the agent can do next, where a person comes to, and the pictures that belong to it |
| `ProgramDeclarationSchema` / `ProgramDeclaration` | schema / _type_ | the file of a program as its host reads it: with a `socket` it says its `contract` |
| `resolveConversationId` / `ProgramSession` | function / _type_ | the conversation of the agent that started a command, from its environment and from what the host knows of its session — [guide](../guide/program-host.md#whose-conversation-it-is) |
| `programHostErrors` / `ProgramHostErrorCode` | const / _type_ | `PROGRAM_CALLER_REFUSED`, `PROGRAM_PICTURE_GONE`, `PROGRAM_GRANT_REFUSED`, `PROGRAM_ASK_NOT_SIGNABLE` |
| `ProgramIdSchema` / `ProgramId` / `ProgramWordsSchema` / `ProgramWords` | schema / _types_ | the name a program gives to an action, and words in one or several languages |

---

## `stitchkit/geo`

Server-only managed GeoIP generations. Applications own database acquisition,
licensing and domain mapping; the optional MaxMind peer is loaded only when its
adapter is used.

| Export | Kind | Summary |
|--------|------|---------|
| `createGeoIpResolver` / `GeoIpResolver` / `GeoIpResolverOptions` / `GeoIpSnapshot` | function / _type_ | public-IP lookup over one stable reader generation; unavailable start, last-known-good degraded reload and cleanup are explicit states; re-reads changed files every 60 s (`reload`) and refuses files built over 8 days ago or in the future (`freshness`) unless told otherwise; a refused file is not reopened until it changes; `required: true` makes `start()` reject without databases; the snapshot names the serving files and `reloadErrorSince` — [guide](../guide/geo.md#freshness-and-reloads) |
| `createMaxMindGeoIpLoader` / `MaxMindGeoIpLoaderOptions` / `MaxMindGeoIpPaths` | function / _type_ | lazy optional-peer loader accepting mutually exclusive `city` or `country` plus optional `asn`, with stable before/after file revision checks; refuses wrong or blank declared types (`City`, `Country`, `ASN`), reports each file's build date, and drops reader references on `close()` |
| `GeoIpReader` / `GeoIpReaderLoader` / `GeoIpDatabase` | _type_ | peer-neutral reader/generation seam for adapters and tests; `GeoIpDatabase` is one file of a generation: `path`, declared `type`, vendor `builtAt` |
| `GeoAttribution` / `mapGeoIpRecord` | _type_ / function | strict readonly sparse City, Country and ASN snapshot: continent, located and registered country as separate facts, GeoNames IDs, first region/city/postal, coordinates/timezone, `accuracyRadiusKm`, autonomous system and all source languages in five `localizedNames` groups; Country databases omit city and coordinate fields; each malformed field is omitted on its own; custom resolver mappers remain app-owned — [guide](../guide/geo.md#lookups) |
| `detectMachineCountry` / `createMachineCountryDetector` / `MachineCountryDetector` / `DetectMachineCountryOptions` / `MachineNetworkAddress` / `MachineNetworkInterfaces` | function / _type_ | offline self-detection of the current host's country: checks non-internal public NIC IPs against the bundled PDDL `server-country` database first (works even in `Etc/UTC`), then resolves the system IANA timezone through `zone.tab` (with TTL caching and immediate refresh on timezone change), or returns `{ country: null, source: null }` — [guide](../guide/geo.md#offline-machine-and-server-country) |
| `lookupServerCountry` / `LookupServerCountryOptions` / `ServerCountryDatabaseOptions` / `serverCountryDatabasePath` / `SERVER_COUNTRY_EMBEDDED_FILE` | function / const / _type_ | offline ISO-2 country lookup for a public IPv4/IPv6 literal or hostname using the bundled zero-dependency PDDL `server-country` MMDB reader; rejects private/loopback/CGNAT/link-local/ULA/malformed inputs; exports the embedded-file key and disk path for `buildBunProgram` |
| `MachineCountrySchema` / `MachineCountry` / `MachineCountrySourceSchema` / `MachineCountrySource` / `machineShortName` / `countryCodeToFlag` | schema / function / _type_ | paired `{ country, source }` contract schema plus pure `machineShortName(id)` (`'m5'` → `'M5'`) and `countryCodeToFlag(code)` (`'AM'` → `'🇦🇲'`) helpers shared with `stitchkit/geo/contract` |

## `stitchkit/geo/contract`

Browser-safe geo schemas and pure formatting helpers, for shared contracts and UIs. Brings `zod`.

| Export | Kind | Summary |
|--------|------|---------|
| `GeoAttributionSchema` / `GeoAttribution` | schema / _type_ | the strict readonly Zod owner of the snapshot `stitchkit/geo` resolves — [guide](../guide/geo.md#lookups) |
| `MachineCountrySchema` / `MachineCountry` / `MachineCountrySourceSchema` / `MachineCountrySource` | schema / _type_ | strict readonly union of `{ country: 'XX', source: 'ip-database' | 'time-zone' }` and `{ country: null, source: null }` |
| `machineShortName` / `countryCodeToFlag` | function | pure machine identifier formatter (`id.trim().toUpperCase()`) and ISO 3166-1 alpha-2 to emoji flag converter (`null` on invalid codes) |

---

## `stitchkit/oauth`

Browser-safe, provider-neutral Authorization Code + PKCE transaction mechanics. Navigation,
token exchange, identity and sessions remain application-owned. See the [OAuth guide](../guide/oauth.md).

| Export | Kind | Summary |
|--------|------|---------|
| `createAuthorizationCodeClient` / `AuthorizationCodeClient` / `AuthorizationCodeClientConfig` | function / _type_ | begin one S256 authorization request and consume its versioned pending transaction exactly once |
| `BeginAuthorizationCodeInput` / `BeginAuthorizationCodeResult` / `ConsumeAuthorizationCodeInput` / `ConsumedAuthorizationCode` | _type_ | inputs and safe protocol result around caller-validated context |
| `AuthorizationCodeStorage` / `AuthorizationCodeCrypto` | _type_ | injected browser capabilities; neither is read at module initialisation |
| `AuthorizationCodeClientError` / `AuthorizationCodeClientErrorCode` | class / _type_ | fixed safe failure codes for configuration, context, storage, transaction and state failures |
| `safeInternalReturnPath` | function | accept only a single-slash current-origin path without backslashes or ASCII controls |

---

## `stitchkit/google`

Server-only Google code exchange and verified OIDC identity. This entry requires the optional
`google-auth-library` peer. See the [OAuth guide](../guide/oauth.md).

| Export | Kind | Summary |
|--------|------|---------|
| `createGoogleOidcClient` / `GoogleOidcClient` / `GoogleOidcClientConfig` | function / _type_ | exact-redirect, deadline-bounded code exchange and verified identity projection |
| `ExchangeGoogleAuthorizationCodeInput` / `GoogleOidcIdentity` / `GoogleOidcClaims` | _type_ | callback input, provider-neutral result and verifier seam claims |
| `GoogleOidcExchangeInput` / `GoogleOidcTokenTransport` / `GoogleOidcIdTokenVerifier` | _type_ | injectable transport and verifier boundaries used by production and deterministic tests |
| `GoogleOidcError` / `GoogleOidcErrorCode` | class / _type_ | safe `MISCONFIGURED`, `INVALID_CREDENTIAL` or retryable `UPSTREAM_UNAVAILABLE` failure |

---

## `stitchkit/apple`

Server-only Apple Sign-In OIDC ID-token verification, client-secret JWT signing, authorization code
exchange, and token revocation. Requires the optional `jose` (`^6.1.0`) peer while keeping `jose`
types internal to the leaf. See [ADR 0359](../decisions/0359-auth-crypto-primitives-apple-oidc-and-trust-fence-guards.md).

| Export | Kind | Summary |
|--------|------|---------|
| `createAppleOidcClient` / `AppleOidcClient` / `AppleOidcClientConfig` | function / _types_ | JWKS ID-token verification with configurable asymmetric algorithm allowlist, constant-time nonce checks, client-secret JWT generation, code exchange and revocation |
| `VerifyAppleIdTokenInput` / `AppleOidcIdentity` / `AppleOidcLocalJwks` | _types_ | discriminated `rawNonce` (SHA-256) / `expectedNonce` verify input, verified Apple identity (normalizing string/boolean claims), and offline local JWKS seam |
| `AppleOidcSigningConfig` / `AppleOidcFetch` / `ExchangeAppleAuthorizationCodeInput` / `AppleTokenResponse` / `RevokeAppleTokenInput` | _types_ | ES256 client-secret signing config, custom fetch seam, authorization code exchange response, and token revocation input |
| `AppleOidcError` / `AppleOidcErrorCode` | class / _type_ | safe `MISCONFIGURED`, `INVALID_CREDENTIAL` or retryable `UPSTREAM_UNAVAILABLE` failure |
| `AppleEndpointRefusal` | class | what Apple answered, as the `cause`: `status` and `error`, never what was sent |

---

## `stitchkit/declaration`

Zod-only, dependency-free. The **project declaration**: the single
machine-readable statement a repository makes about itself, read by the project,
by the scaffolder that writes the first copy, and by whatever builds a source and
binds the artifact into a deployment. It ships from the framework so those
readers cannot hold different copies of the same schema.

`identity` identifies the repository-local buildable source/artifact, not a product project, checkout
or harness workspace. Product↔repository membership is explicit and many-to-many, owned by an
external registry; dependency edges do not establish membership. Private companion context is never
required in this public schema. See [identity boundaries](../guide/declaration.md#identity-is-not-product-membership).

**Declaring yourself is optional.** A project with no `project.json` is a
complete project: nothing else in the framework imports this entrypoint, no
build, test or start path looks for a declaration, and its absence is never an
error or a warning.

The rule the schema exists to hold: **a declaration must be complete and
meaningful when no machine exists**. A field that cannot be filled in without
knowing where the code will run is a binding supplied by the deployment, not a
declaration made by the repository.

**Structure is the guarantee**: nothing here requires a value of the place. A
command is `executable` plus an `args` array, no part may be an absolute path or
carry an inline value (`--port=8080` must be `['--port', '8080']`), paths are
repository-relative, bindings are named by variable and never valued, and a
listener's variables must exist in `env.variables` with matching shapes.

**Hygiene is the filter**: every remaining free string is checked against
`namesAMachine` — a scheme, a protocol-relative host, an absolute or
home-relative path, a Windows drive, a `host:port` pair, a bare IPv4 literal —
and a number after a port flag is refused. It catches known shapes; it is not a
secret scanner, and a secret or hostname written as a plain argument passes.

Unknown keys are **refused**, not stripped. A key one reader does not recognise
is a disagreement between programs that never meet, and discarding it silently
is how a partially understood declaration becomes a running, wrong deployment.

| Export | Kind | Summary |
|--------|------|---------|
| `ProjectDeclarationSchema` / `ProjectDeclaration` | schema / _type_ | the declaration, version 2: `schemaVersion`, `kind`, `identity`, optional `starter: { version }`, `roles`, `build`, `requires`, `release`, `env` |
| `parseProjectDeclaration` | function | parse a declaration, refusing an unrecognised `schemaVersion` **before** any field is read; returns `ProjectDeclaration` (version 2 only) |
| `declareEnvVariables` | function | describe an environment definition (`defineEnv(...)` from `stitchkit/env`) as `env.variables` entries in declaration order — name, shape, `required`, `secret` exactly for the names in its `secretNames()`, enum members; refuses by name a variable the declaration has no shape for (a union, an array, a lower-case name). It reads the definition by its structure (`shape`, `secretNames()`), so neither entrypoint imports the other |
| `PROJECT_DECLARATION_SCHEMA_VERSION` | constant | the declaration format this build reads and writes (`2`) — the number a reader refuses on |
| `namesAMachine` | function | why a string names a particular machine, or `undefined` — the one predicate every free string is checked against |
| `findProjectRole` | function | the role with a given name, or `undefined` |
| `ProjectIdentitySchema` / `ProjectIdentity` | schema / _type_ | `slug`, `name` and a per-locale `description` (version lives solely in the root `package.json`) |
| `ProjectRoleSchema` / `ProjectRole` | schema / _type_ | one runnable role: a `workingDirectory` inside the source, `commands` for each mode it runs in — `development`, `production` or both, never none — an optional `listener`, and `drainFloorMs` |
| `ProjectCommandSchema` / `ProjectCommand` | schema / _type_ | `executable` plus `args` — argv, never a shell string |
| `ProjectRoleCommandSchema` / `ProjectRoleCommand` | schema / _type_ | a command run under a supervisor: additionally never a script runner, because a launcher duplicates the shutdown signal |
| `ProjectListenerSchema` | schema | `portVariable`, `bindVariable` and `readinessPath` — **absent means the role has no listener at all** |
| `ProjectRunModeSchema` | schema | the run modes a role declares commands for |
| `ProjectBuildSchema` | schema | build `command`, the set of `artifacts` it produces — more than one path is normal — and any declared data `inputs` |
| `ProjectBuildInputSchema` / `ProjectBuildInput` | schema / _type_ | data the build may read: a `name`, a frozen export `path` inside the source, and the `sha256:` `digest` that pins its bytes. **Absent `inputs` means the build reads no data** — an answer, not a gap |
| `ProjectRequirementSchema` / `ProjectRequirementPhaseSchema` | schema | something the code needs but does not provide, and the `phases` — `release`, `start` — it is needed in |
| `ProjectReleaseSchema` / `ProjectMigrationsSchema` | schema | what must happen once before roles start; migrations are declared as `engine`, `root` and `lockfile` — **bytes, not a command to run** |
| `ProjectEnvVariableSchema` / `ProjectEnvVariable` / `ProjectEnvShapeSchema` | schema / _type_ | a variable a deployment must supply: `name`, `shape` (`string`, `integer`, `number`, `boolean`, `url`, `enum`), `required`, `secret` — whether its value must never be shown — and `members` for an enum |
| `ProjectSlugSchema` | schema | lowercase hyphen-separated identity everything else is named after |
| `ProjectDescriptionSchema` | schema | description per locale tag |
| `RepositoryPathSchema` | schema | a path inside the source — absolute, `..`, `~` and Windows paths are refused |
| `BindingVariableSchema` | schema | the NAME of an environment variable a deployment fills in |

Version handling is **fail-closed**: an unrecognised `schemaVersion` is refused,
never assumed compatible, and refused before any field is read so a newer
declaration reports as a version this build cannot serve rather than as a list of
unrecognised keys. Version 1 is read for one release only, because a deployment
reads the declaration of every project it serves at the release it brings back
([ADR 0369](../decisions/0369-the-declaration-states-secrecy-and-any-number-in-version-2.md)).

To compose a stricter declaration, build on the exported member schemas — for
example `ProjectDeclarationSchema.safeExtend({ identity: … })`, which keeps the
boundary refinements in force. `ProjectDescriptionSchema` is a record, so narrow
it by replacing the field rather than extending it.

---

## `stitchkit/node`

Server-only, for Node ≥ 22.3 (Bun ≥ 1.4 uses `stitchkit/server`). The runtime-agnostic
core plus a Node HTTP adapter — [ADR 0013](../decisions/0013-runtime-agnostic-core.md),
[deployment guide](../guide/testing-and-deployment.md#deploy-on-node). Re-exports the
runtime-agnostic pieces of `stitchkit/server` and the error helpers.

| Export | Kind | Summary |
|--------|------|---------|
| `serveNode` | function | build the router and start a Node HTTP server (via `srvx`), on a TCP port or a Unix socket |
| `unixPeerOf` / `UnixPeer` | function / _type_ | the process that sent a request over the socket of `serveNode({ unix })`, also one of another user, read from the kernel on Bun: `pid`, `uid`, `executable`, `name` and on macOS `pidVersion`; `undefined` when it is not known |
| `loopbackPeerOf` / `LoopbackConnection` / `LoopbackPeer` | function / _types_ | the process that opened a loopback TCP connection (same as `/server`); on Node only on Linux |
| `UnixListenConfig` / `NodeUnixListenConfig` | _type_ | a socket path, or `{ path, mode }` (same as `/server`); for `serveNode` also `allowedUids`, the users whose programs may connect |
| `defineOpaqueToken` / `definePrefixedApiKey` / `createPasswordHasher` / `createSecretCipher` / `createSignedTokenCodec` / `defineSignedCookie` / `generateOneTimeCode` / `createOneTimeCodeCodec` / `createHmacRequestSigner` / `createReplayGuard` / `createOAuthTransactionCookie` / `createRefreshRotation` | functions | Node-clean mirror of all server security primitives from `stitchkit/server` without `@types/bun` |
| `createTrustFence` / `createTrustFenceFromEnv` / `trustedBrowserAuthorities` / `isLoopbackAddress` / `createHttpRateLimitHook` / `createRateLimiter` / `defineCookie` / `parseCookies` / `serializeCookie` / `composeLifecycleHooks` | functions | Node-clean mirror of `TrustFence`, cookie helpers, rate limiter, and lifecycle hook composition |
| `createHandler` | function | the router as a bare `(req) => Response` (same as `/server`) |
| `createLocalHostGuard` / `LocalHostGuard` / `LocalHostGuardConfig` / `LocalHostRefusal` | function / _types_ | the local-host guard for `serveNode` (same as `/server`) |
| `secretsEqual` | function | constant-time secret comparison for `serveNode` (same as `/server`) |
| `createLocalHostClients` / `DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER` / `HostClient` / `LocalHostClientData` / `LocalHostClients` / `LocalHostClientsConfig` / `LocalHostClientsSetup` | function / const / _types_ | multi-window local-host client identity, `sendTo`, `callerFromRequest`, and departure hooks for `serveNode` (same as `/server`) |
| `extractReportedClient` / `ReportedClient` / `ReportedClientField` / `ReportedClientOptions` | function / _types_ | extract sanitized caller-supplied attribution headers tagged `verified: false` for local control sockets (same as `/server`) |
| `createLocalControlJournal` / `LocalControlJournal` / `LocalControlJournalConfig` / `LocalControlJournalEntry` / `LocalControlJournalEntrySchema` | function / _types_ / schema | append-only `0600` metadata-only JSONL call journal with serialized `.1` rotation and bounded `maxPendingWrites` backpressure queue (same as `/server`) |
| `createLocalControlGuard` / `LocalControlGuard` / `LocalControlGuardConfig` | function / _types_ | local control-socket fetch guard with header, body, concurrency, and journal limits (same as `/server`) |
| `createLocalConsentKeyIssuance` / `LocalConsentAuthorization` / `LocalConsentDecision` / `LocalConsentKeyConfig` / `LocalConsentKeyIssuance` / `LocalConsentKeyRequest` / `LocalConsentKeyRequestSchema` / `LocalConsentQuestion` | function / _types_ / schema | fail-closed native-consent program key issuance route plus `guardWhileConsentPending` (same as `/server`) |
| `createSocketIOServer` | function | the typed Node Socket.IO server (`io` + `attach`; no Bun engine declarations) |
| `createUnixClientTransport` | function | the same fail-closed Bun/Node Unix client adapter with HTTP/1.1 keep-alive pooling exported by `stitchkit/server` (including optional `expectedOwnerUid`, `rejectWorldAccessible`, and `withOptions`) |
| `implement` / `createImplement` / `createScopedImplement` / `createScopedImplementRegistry` / `createMultipartStream` | function | bind a contract to typed handlers, optionally typed per endpoint scope (same as `/server`) |
| `NodeServerConfig` | _type_ | config for `serveNode` |
| `NodeServerHandle` | _type_ | managed Node handle (`url`, `port`, `runtime`, `status`, `shutdown`) |
| `NodeRuntimeServer` | _type_ | concrete `srvx/node` runtime escape hatch |
| `NodeSocketLifecycle` | _type_ | Bun-free Socket.IO lifecycle accepted by `serveNode` |
| `NodeUpgrade` / `NodeUpgradeHandler` | _types_ | what `serveNode({ onUpgrade })` hands over for a connection that leaves HTTP: the `request`, the `socket` with the first bytes in it, and the `peer` the kernel named — [guide](../guide/local-service.md#know-the-program-that-calls) |
| `HandlerConfig` / `ServiceDef` / `RawRoute` / `RawRouteContext` | _type_ | runtime-neutral handler types; raw routes default their host server to `unknown` and may declare stable `serviceName` / `action` observability identity |
| `SocketIORequestPolicy` / `SocketIOServerConfig` / `SocketIOPeerLoaders` / `SocketIOServerHandle` | _type_ | runtime-neutral handshake policy, config, optional-peer loaders and the Bun-free Node handle with `io`, `attach` and lifecycle |
| `UnixClientTransportConfig` / `UnixClientRequestOptions` / `UnixClientTransport` | _type_ | Unix socket bounds, optional `expectedOwnerUid` / `rejectWorldAccessible`, per-request limit overrides (`withOptions`), explicit response-body mode and owned Fetch-compatible handle |
| `UnixResponseBodyMode` | _type_ | finite cumulative `bounded` mode or explicit pull-driven `streaming` mode |
| `UnixClientTransportError` / `UnixClientTransportErrorCode` | class / _type_ | stable failure plus a `DeliveryState`; no cross-transport fallback |
| `createSafeFetch` / `SafeFetch` / `SafeFetchOptions` / `SafeFetchLookup` / `SafeFetchError` / `SafeFetchErrorReason` | function / class / _types_ | the same SSRF-guarded, DNS-pinned outbound `fetch` primitive, options, lookup seam and typed refusal class exported by `stitchkit/server` — [ADR 0349](../decisions/0349-public-ssrf-safe-fetch-primitive.md) |
| `AppError` + `badRequest` / `unauthorized` / `forbidden` / `notFound` / `conflict` / `rateLimited` | — | error helpers (same as `/contract`) |

---

## `stitchkit/cli`

Server-only. Composes contract/runtime managed operations and CLI-only native
commands into one command-line program. Light by design: needs neither the MCP
SDK nor the `ai` peer.

| Export | Kind | Summary |
|--------|------|---------|
| `createCli` | function | build and run a CLI from contracts; a runtime catalogue field conflicting with reserved/global argv options disables only that entry, retained in help with its reason; invocation returns `CLI_COMMAND_UNAVAILABLE` before side effects — [guide](../guide/cli.md#when-one-runtime-command-cannot-be-represented-in-argv) |
| `startCliStep` | function | tell the environment that started an agent what one command did, for a program that reads its command line itself; `createCli` tells it by itself |
| `CliStep` | _type_ | a step that has begun: `succeed(output?)`, `refuse(failure?)` or `fail(failure?)` ends it, and the end of the process otherwise |
| `CliStepFailure` | _type_ | `code`, `reason` (one line for a person, in one wording or one per language) and `output`, each optional |
| `CliStepOptions` | _type_ | `program`, `operation`, and optionally `shown`, `input`, `effect` and the `schemas` its holes are checked by |
| `defineCliCommand` | function | define one Zod-typed CLI-only executable command with optional validated-result presentation/exit policy |
| `defineCliResult` | function | type a managed command's `present` / `exitCode` policy against its output schema, for `CliConfig.results` — [guide](../guide/cli.md#the-same-policy-for-a-managed-command) |
| `parseCliArgs` | function | argv → typed tool args against a schema, in the grammar `createCli` reads a command with (`--bool=maybe` on a pure boolean is a `CliArgumentError`; a line asking for help or `--schema` is answered before arguments it cannot read, with empty `toolArgs`); inline `--field:=JSON` assigns a whole JSON value, including null, while ordinary string flags remain lexical; optional `separatedBefore` marks token boundaries left by stripped options so surrounding tokens are never glued; named array options together with bare positionals require an explicit `positionals` policy, a list of fields or `'required-first'` as in `commandSettings` (advanced) |
| `scanCliInvocation` | function | single-pass CLI invocation scanner returning framework flags, application globals, selected command, command tokens, top-level help/version state, and an optional `error?: CliArgumentError` field on malformed flag syntax (returning `command: undefined` and `commandTokens: []` instead of throwing) — [guide](../guide/cli.md#global-flags), [ADR 0327](../decisions/0327-cli-option-projections-return-errors-as-fields.md) |
| `routeCliArgv` | function | select the command using the framework's option grammar before catalogue discovery (thin projection over `scanCliInvocation`); takes `{ defaultCommand?, separatedBefore? }` and carries `separatedBefore` onto `commandArgv`; a line `createCli` refuses before a command runs (`--` before the command, `--json=maybe`, a repeated framework option) comes back with `error` and an empty `commandArgv`, unless help, `--version` or `--schema` answers it — [guide](../guide/cli.md#global-flags) |
| `extractCliGlobalOptions` | function | lift the application's own global options out of argv before routing (thin projection over `scanCliInvocation`); never throws on malformed flag syntax — returns `{ argv: [], globals, error }` when a global or framework flag is malformed or breaks a boolean boundary (non-framework option boundaries return in `separatedBefore`) — [ADR 0327](../decisions/0327-cli-option-projections-return-errors-as-fields.md) |
| `coerceJsonArgs` | function | the second half of `parseCliArgs` — parse array/object values a consumer sends itself, including discovered MCP object guards restored from JSON Schema, without the `stitchkit/tools` barrel |
| `CliArgumentError` | class | the refusal `parseCliArgs` and the view flags raise; a CLI reports it and exits `2`. `unknownOption` is the name of an option the command does not have, `reason` the message without the value it quotes |
| `renderCliView` | function | compute an aggregate over a result (`--count-by`, `--sum`, `--top`, `--table`) — [guide](../guide/cli.md#aggregate-views) |
| `createCliProfileStore` | function | named `0600` credential profiles resolved by name or `.default` pointer (`getDefault`/`setDefault`/`clearDefault`, opt-in `defaultPolicy: 'first-write'`), with the never-substitute rule built in — [guide](../guide/cli.md#named-profiles) |
| `confirmInTerminal` / `ConfirmInTerminalOptions` | function / _type_ | wraps the client's `fetch`: a call refused with `CONFIRMATION_REQUIRED` is asked about in the terminal and sent again |
| `readSecret` / `readSecretFile` / `ReadSecretOptions` / `ReadSecretFileOptions` / `SecretInputStream` | functions / _types_ | read a secret from a TTY in raw mode without echo (restoring terminal mode in `finally`) or piped stdin, or from a `0600` regular file via `O_NOFOLLOW | O_NONBLOCK` — [guide](../guide/cli.md#native-binary-commands) |
| `defineLocalKeyInitCommand` / `LocalKeyInitCommandConfig` / `LocalKeyInitOutput` / `LocalKeyInitOutputSchema` | function / _types_ / schema | native CLI command requesting a consent-gated local program key over a `0600` Unix control socket without retries and saving it to a `0600` profile without printing the secret |
| `defineSettingsCommand` / `SettingsCommandOptions` / `SettingsCommandOutputSchema` | function / _type_ / schema | `<program> settings` over [`defineSettings`](../guide/program.md#the-command): show, change with `--why`, `--reset`, `--dry-run` |
| `defineShownCommand` / `ShownCommandOptions` | function / _type_ | `<program> shown`: the description of every tool as JSON, without network and key, from `services`, `runtimeTools` or the `tools/list` results the program keeps (`listed`) — [guide](../guide/cli.md#tell-a-person-about-a-call-through-mcp) |
| `defineRegisterCommand` / `defineUninstallCommand` / `ProgramCommandsOptions` / `UninstallCommandOptions` | functions / _types_ | `<program> register-program`, which the installer and the update start, and `<program> uninstall` (→ [guide](../guide/products.md#say-that-the-program-is-here)) |
| `defineStatusCommand` / `StatusCommandOptions` | function / _type_ | `<program> status --brief --json` for a program without a background process: version, build, servers, MCP. Exit code 0 in every state (→ [guide](../guide/products.md#answer-status---brief---json)) |
| `profileServers` / `ProfileServersConfig` | function / _type_ | the servers in a profile store for that answer: address, whether a key is kept, which is chosen. Never the key |
| `CliProfileError` | class | an `AppError` refusing a named profile that is missing, unreadable or shared between users |
| `renderCliInstaller` | function | generate the one-line installer from a build manifest, with the URL and digest substituted; `afterInstall` is what the installed program is started with — [guide](../guide/cli.md#distribution-and-self-update) |
| `checkCliUpdate` | function | bounded, interval-limited, never-throwing check for a newer published build |
| `applyCliUpdate` | function | stream-download to disk, verify the decompressed digest without buffering full binaries in RAM, and replace the binary by atomic rename; supports opt-in `zstd --patch-from` binary `delta` delivery with transparent full-asset fallback, and with `partialPath` continues interrupted downloads via `Range`/`If-Range` (redownloading once from zero if the continued file fails its checks) |
| `assertCliPublishable` | function | refuse republishing one version from a different commit — takes one manifest or every manifest already published, because the promise a version makes does not stop at a channel boundary |
| `rollbackCliUpdate` / `CliRollbackConfig` / `RolledBackCliUpdate` | function / _types_ | put the kept previous build back synchronously in bounded streaming chunks, digest-checked first and written by the same atomic rename the update uses |
| `signCliManifest` / `verifyCliManifest` / `cliManifestSigningPayload` | function | Ed25519 over `{name, version, commit, builtAt, assets[]}` — every asset's digest included, so the chain closes on the file that executes |
| `cliSignatureAccepted` / `CliSignatureVerdict` | function / _type_ | `valid` \| `unenforced` \| `missing` \| `unknown-key` \| `invalid`; `unenforced` keeps an unpinned build updating while making the absence of a check visible |
| `CliTrustRoot` / `CliTrustRootSchema` / `CliSigningKey` / `CliBuildSignature` / `CliBuildSignatureSchema` | _types_ / schemas | the keys a build trusts, by id (validated non-empty Ed25519 SPKI PEM or canonical 32-byte base64 via `CliTrustRootSchema`), and the detached signature a manifest carries |
| `selectCliBuildAsset` | function | the asset for one target, or `undefined` |
| `currentCliBuildTarget` | function | `{ platform, arch }` of the running process |
| `formatCliBuildStamp` | function | one line saying what the running build is |
| `compareCliVersions` | function | compare two versions, or `undefined` when they are not comparable |
| `CliBuildManifestSchema` / `CliBuildManifest` | schema / _type_ | name, version, commit, build time and assets |
| `CliBuildAssetSchema` / `CliBuildAsset` | schema / _type_ | one download; `size` and `sha256` describe the **decompressed** bytes |
| `CliBuildTargetSchema` / `CliBuildTarget` | schema / _type_ | `{ platform, arch }` |
| `CliBuildStampSchema` / `CliBuildStamp` | schema / _type_ | the version/commit/build time carried inside a binary |
| `CliInstallerConfig` | _type_ | manifest, binary name, default install directory, and an optional `asset` — omit it for one script that selects the target by `uname` |
| `CliUpdateCheckConfig` / `CliUpdateCheck` | _type_ | check inputs, and its four answers — `skipped`, `current`, `outdated`, `unknown` |
| `CliUpdateApplyConfig` / `CliUpdateDeltaConfig` / `AppliedCliUpdate` | _types_ | apply inputs — including `verify`, run on an executable candidate beside the target before the backup and the replacement, within `verifyTimeoutMs`; `timeoutMs` (default 30 minutes) and `idleTimeoutMs` (default 30 s of silence when `timeoutMs` is not declared); `partialPath` for a resumable download; opt-in `delta` (`boolean \| CliUpdateDeltaConfig`) for `zstd --patch-from` binary deltas — and the replaced path, byte count, digest, and `delivery` (`'full' \| 'delta'`) |
| `CliProfileStore` / `CliProfileStoreConfig` / `CliProfileDefaultPolicy` / `ResolvedCliProfile` | _type_ | the profile store (`getDefault`/`setDefault`/`clearDefault`), its directory/schema/hint/default-policy config (`'explicit' \| 'first-write'`), and one resolution |
| `CliResultView` | _type_ | the requested view — `count`, `sum`, or `records` (ordered and/or table-rendered) |
| `CliViewOutput` | _type_ | a JSON value, or the one human-facing text shape |
| `CliGlobalOptionsParse` | _type_ | `{ argv, globals, separatedBefore?, error? }` returned by `extractCliGlobalOptions` (`error` holds any `CliArgumentError` with `argv: []`; `separatedBefore` is present when a lifted global separated an option from a value-shaped token; a `--` before the command stays in `argv`) |
| `CliArgvRoute` | _type_ | `{ command, commandArgv, topLevelHelp, version, error?, separatedBefore? }` returned by `routeCliArgv` (`separatedBefore` indexes `commandArgv`, for `parseCliArgs`) |
| `CliRouteOptions` | _type_ | `{ defaultCommand?, separatedBefore? }` accepted by `routeCliArgv`; `separatedBefore` is the set `extractCliGlobalOptions` returned |
| `CliInvocationScanOptions` / `CliInvocationScan` / `CliFrameworkOptions` | _types_ | options (`appGlobals`, `defaultCommand`), full scan output (`framework`, `globals`, `command`, `commandTokens`, `separatedBefore`, `topLevelHelp`, `helpFilter`, `version`, `error?`), and parsed framework flags returned by `scanCliInvocation` |
| `pollUntilDone` | function | the generic `--wait` poller (advanced) |
| `emitResult` | function | write a pretty or compact `ToolResult` record to stdout/stderr + exit code (advanced) |
| `cliExitCode` | function | the exit code a result earns, from the same table, without writing anything — so an in-process run and the printed path cannot disagree |
| `createCliInvoker` / `CliInvoker` / `CliInvokerConfig` / `CliInvocationResult` / `CliInvokerCommand` / `cliInvocationResult` | function / _types_ | compile the managed surface once and run parsed calls against it in process — no argv round-trip, no child process, no writing |
| `defineCliStreamCommand` / `CliStreamCommandConfig` / `CliStreamAnswer` / `CliStreamHooks` / `runCliStream` | function / _types_ | one operation per JSON line of stdin, answered with the same `id`; a bad line answers and the stream continues |
| `defineCliBatchCommand` / `CliBatchCommandConfig` | function / _type_ | the same loop, resumable: a recorded line replays, a line whose content changed under the same id is refused |
| `readCliCheckpoint` / `writeCliCheckpoint` / `CliCheckpoint` / `CliCheckpointEntry` | function / _types_ | the batch's record — id plus a digest of the line, written by atomic rename after every line |
| `DEFAULT_EXIT_CODES` | const | the default `ToolResult.code` → exit-code map |
| `CliConfig` | _type_ | config for `createCli`; `title` is the name of the program for a person; `instructions` says how to work with the program above the commands of `--help`; `defaultCommand`, `globalOptions`, and `commandSettings` define the shared command presentation and result policy |
| `CliCommandName` / `CliCommandSettings` | _types_ | command identifier key and per-command `{ aliases?, positionals?, wait?, result?, passthrough? }` settings map for `CliConfig.commandSettings` |
| `CliPresentationPolicyConfig` | _type_ | shared command presentation-policy subset of `CliConfig` |
| `CliSurfaceSource` | _type_ | static service/runtime array or `(auth, globals) => TValue[]` factory receiving parsed auth and application globals |
| `RuntimeToolDefinition` | _type_ | neutral heterogeneous runtime-tool registration; an inline handler is contextually typed, and handlers execute through the schema-validating managed runner |
| `RuntimeToolDefinitionWithOutput` | _type_ | strict neutral managed definition with schema-derived handler input/output, the same declaration `stitchkit/tools` constructs with presenters |
| `RuntimeToolDefinitionWithoutOutput` | _type_ | strict neutral managed void definition without an output contract or transport presenters |
| `CliCommandDefinition` | _type_ | native command definition union |
| `CliCommandDefinitionBase` | _type_ | native command name, description and input schema, whether it only reads (`effect`) what a person may see of a call (`shown`) and whether it keeps a server and so is no step (`serves`) |
| `CliCommandDefinitionWithOutput` | _type_ | native command with validated declared output and typed optional `present` / successful `exitCode` callbacks |
| `CliCommandDefinitionWithoutOutput` | _type_ | native void command without an output contract |
| `CliResultPolicy` | _type_ | `present` / successful `exitCode` callbacks of one command, typed against its validated result; `CliConfig.results` holds one per managed command |
| `CliCommandContext` | _type_ | parsed input, framework run options, the application's `globals` and the `CliCommandWriters` |
| `CliCommandWriters` | _type_ | stdout/stderr writers of a command, and `stdoutWhileOpen(text)`, which answers `false` when nobody reads the output any more |
| `CliRunOptions` | _type_ | parsed global flags (`--json` compacts success/error records, `--wait`, `--schema`, …) |
| `ParsedCliArgs` | _type_ | result of `parseCliArgs` |
| `CliWaitConfig` | _type_ | per-command `--wait` polling config; optional `failed(result)` maps a terminal domain failure to `WAIT_FAILED` and a non-zero exit |
| `ExitCodeMap` | _type_ | `ToolResult.code` → process exit code |
| `PollParams` | _type_ | params for `pollUntilDone` |
| `CliWriters` | _type_ | stdout/stderr sinks for `emitResult` |
| `EmitOptions` | _type_ | options for `emitResult` |

---

## `stitchkit/cli/publish`

Build, source verification and distribution-route tooling, evolving. Publishes a
CLI distribution into a local application-owned directory, derives deterministic
versions from git shipping-input history, verifies clean source roots, and
serves verified channel manifests, immutable assets and `install.sh` over
`RawRoute[]`; the manifest, signatures, installer and updater it writes for stay
in `stitchkit/cli` — [guide](../guide/cli.md#publishing-a-complete-version),
[ADR 0245](../decisions/0245-cli-publication-is-an-evolving-leaf.md).

| Export | Kind | Summary |
|--------|------|---------|
| `publishCli` | function | optional bounded builder/admission over one immutable name/version/commit stamp; commit verified assets before the manifest pointer, recover exact completed versions, retain verified history |
| `CliPublicationOptions` | _type_ | identity, storage root, base URL, targets, limits, retention, the `admit` and `build` callbacks, optional signing and trust |
| `CliPublicationPhase` | _type_ | the step `admit` is asked about — `prepare`, `build`, `commit` or `promote` |
| `CliPublicationResult` | _type_ | `published` or `existing`, with the manifest ready to serve |
| `deriveCliVersionFromShippingInputs` | function | derive `major.minor.<count>` from `packageJsonPath` at `<commit>` and the full git commit count touching `shippingPaths`; accepts worktree or bare repository roots and refuses shallow clones, subdirectories, non-bare `.git` dirs and non-commit SHAs |
| `CliShippingVersionOptions` | _type_ | options for `deriveCliVersionFromShippingInputs` (`repository`, `commit`, `packageJsonPath`, `shippingPaths`, `timeoutMs`, `signal`) |
| `cliShippingInputsChanged` | function | return `true` when any path in `shippingPaths` differs between `previousCommit` and `nextCommit` using `git diff --no-ext-diff --quiet` |
| `CliShippingInputsChangedOptions` | _type_ | options for `cliShippingInputsChanged` (`repository`, `previousCommit`, `nextCommit`, `shippingPaths`, `timeoutMs`, `signal`) |
| `assertCleanCliSource` | function | verify a clean git root matching optional `expectedCommit`, optional `untrackedPaths` globs and optional `servingSource` realpath; returns verified 40-hex `HEAD` |
| `CleanCliSourceOptions` | _type_ | options for `assertCleanCliSource` (`repository`, `expectedCommit`, `untrackedPaths`, `servingSource`, `timeoutMs`, `signal`) |
| `createCliDistributionRoutes` | function | portable `RawRoute[]` (`GET` only) serving verified signed channel manifests (`no-store`), immutable versioned manifests and descriptor-streamed binary assets, opt-in on-demand `zstd --patch-from` binary deltas (`/:version/:asset/delta/:baseSha256`), and `install.sh`; returns `CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE` (`503`, `x-stitchkit-cli-distribution-state: unpublished`) only for a missing channel manifest and fails closed with `503` (`x-stitchkit-cli-distribution-state: unavailable`) on all configuration, path, integrity and signature faults |
| `CliDistributionRoutesOptions` | _type_ | options for `createCliDistributionRoutes` (`root`, `name`, `trust`, `channels`, `installerChannel`, `basePath`, `binaryName`, `installDir`, `afterInstall`, `maxManifestBytes`, `serviceName`, `onUnavailable`, `deltas`) |
| `CliDistributionDeltasOptions` | _type_ | opt-in on-demand `zstd --patch-from` delta route and cache configuration (`cacheDir`, `maxRatio`, `maxConcurrent`, `encodeTimeoutMs`, `zstdPath`, `maxCachedDeltas`) |
| `CliDistributionUnavailableEvent` | _type_ | diagnostic event passed to `onUnavailable` with `route` (`'manifest' \| 'version-manifest' \| 'asset' \| 'installer' \| 'delta'`), `channel`, optional `version`/`asset`, inline `reason`, optional `verdict` and `error` |
| `CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE` | constant | frozen canonical HTTP response contract (`status: 503`, `header: 'x-stitchkit-cli-distribution-state'`, `headerValue: 'unpublished'`, `body: 'No verified CLI build is published'`) emitted only when a channel has no published manifest yet (`reason: 'missing'`) |
| `CliDistributionUnpublishedResponse` | _type_ | readonly wire-contract type of `CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE` |
| `isCliDistributionUnpublishedResponse` | function | synchronous, body-free predicate matching the exact `503` + `x-stitchkit-cli-distribution-state: unpublished` contract without consuming `response.body`, returning `false` for all fault and generic `503` responses |

---

## `stitchkit/react`

Browser- and server-render-safe React data-layer helpers. Needs the
`@tanstack/react-query` and `react-query-kit` peers.

| Export | Kind | Summary |
|--------|------|---------|
| `createCursorQuery` | function | a cursor-paginated infinite query — [guide](../guide/client.md#cursor-pagination) |
| `apiErrorRetry` | function | build a bounded network/HTTP-status retry predicate using cross-bundle `ApiError.is` — [guide](../guide/react.md#api-error-retries) |
| `createQueryClientFactory` | function | request-local SSR QueryClient through a supplied cache adapter plus a factory-local browser singleton — [guide](../guide/react.md#query-client-per-runtime) |
| `browserGcTime` | function | inactive query lifetime in milliseconds on the client and Infinity for request-local SSR |
| `createCacheBridge` | function | sync socket events into the Query cache — [guide](../guide/realtime.md#cache-bridge) |
| `createRealtimeCacheBridge` | function | the same bridge fed by a **validated realtime contract**; the payload comes from the contract's args tuple instead of inferring `never` |
| `createEntityCacheHandlers` | function | created/updated/deleted cache handlers for one entity — [guide](../guide/realtime.md#entity-cache-handlers) |
| `EntityCacheConfig` | _type_ | config for `createEntityCacheHandlers` |
| `EntityCacheMembership` / `EntityCacheMembershipPolicy` | _type_ | per-exact-query `include | exclude | unknown` filter decision and unknown invalidation policy |
| `EntityCacheTotalPolicy` / `EntityCacheTotalDeltaInput` | _type_ | evidence-aware reconciliation of numeric totals on paginated cache shapes |
| `EntityCacheHandlers` | _type_ | the `{ created, updated, deleted }` handlers it returns |
| `EntityCacheEvent` | _type_ | discriminated created/updated/deleted input for dynamic cache keys |
| `EntityCacheKey` | _type_ | static `QueryKey` or event-aware key factory |
| `EntityCacheListConfig` | _type_ | list shape, scoped key, insertion/missing-update policy and one ordering: `compare` (the whole array is sorted again after a create or update) or `insertCompare` (only a row entering the list is placed; every other row stays, and an updated row keeps its place) |
| `EntityCacheListShape` | _type_ | `array \| paginated \| infinite-array \| infinite-paginated` |
| `DeletedPayload` | _type_ | a `deleted` event payload — the entity or a bare `{ id }` |
| `CursorQueryConfig` | _type_ | config for `createCursorQuery` |
| `ApiErrorRetryConfig` | _type_ | retry attempts, excluded application codes, inclusive status ranges and network policy |
| `QueryClientFactoryConfig` / `QueryClientServerCache` | _type_ | TanStack config, mutation observer, retry policy and request-cache adapter |
| `QueryRetryValue` | _type_ | TanStack's accepted query retry value retained by the factory pass-through |
| `CacheBridge` | _type_ | the `createCacheBridge` handle |
| `CacheBridgeConfig` | _type_ | config for `createCacheBridge` |
| `RealtimeCacheBridgeConfig` | _type_ | config for `createRealtimeCacheBridge` — same fields, a `ValidatedRealtimeSocket` in place of the raw socket |
| `CacheBridgeContext` | _type_ | the `ctx` a bridge handler receives |
| `CacheBridgeHandler` | _type_ | one event-to-cache handler |
| `CacheBridgeHandlers` | _type_ | the handler map |
| `CacheBridgeSocket` | _type_ | the minimal emitter a bridge accepts |

---

For the rationale behind these APIs — why `Bun.serve` and not a framework, why
two context types, why thin wrappers — see the
[Architecture Decisions](../decisions/).

### Watched handles in the query cache

`CacheBridgeConfig.watched` accepts `WatchCacheBinding` entries with `handle`,
`queryKey` and optional `state(frame)` observer. Include the session in query keys.
`CacheBridgeConfig.session` fences events and removes bound queries when that login
ends. Watch loss marks a query stale without triggering an independent refetch;
recovery belongs to the watched read.

## `stitchkit/react/keyboard`

Browser-only, headless keyboard handling for React: which part of a screen gets a
key, and lists the arrows move through with real focus. Needs the `react` peer;
no component, no styles, no router — see the [keyboard guide](../guide/keyboard.md).

| Export | Kind | Summary |
|--------|------|---------|
| `useKeyLayer` | hook | put a layer on the window's one key stack; registration, options and cleanup follow the browser layout-effect phase, before later layout effects in the caller; asked `overlay` → `local` → `route` → `zone` → `global`, innermost first within a kind |
| `useEscapeLayer` | hook | an `overlay`, `local` or `route` layer for Escape: one press closes one level |
| `useNavZone` | hook | a list zone — roving tab stop, arrows move DOM focus, select, highlight or focus mode, cross-axis enter/exit, boundaries, `ignore` for a key the application is using; props carry no key without a value; `role: 'none'` omits roles, `aria-orientation` and `aria-selected`, preserving native link/button semantics |
| `nextZoneIndex` | function | where a move lands in a list of a given length: an index, `'before-start'` or `'after-end'` |
| `isKeyFieldTarget` | function | whether a key was pressed in a field or a `data-local-keys` area, the test layers use |
| `KeyLayerOptions` | _type_ | `kind`, `onKey`, `active`, `scope`, `fields`, `phase` — `'capture'` is for a `local` layer only: it hears a key before the element that has focus does, as a menu over a text field must, and a key it takes goes no further |
| `KeyLayerPhase` | _type_ | `'bubble' \| 'capture'` |
| `KeyLayerKind` | _type_ | `'overlay' \| 'local' \| 'route' \| 'zone' \| 'global'` |
| `EscapeLayerOptions` | _type_ | `kind`, `onEscape`, `active`, `scope` |
| `NavZoneOptions` | _type_ | `items`, `value`, `onChange`, `mode` (`select` or `highlight`), `orientation`, `role`, `loop`, `onEnter`, `onExit`, `onBoundary`, `active`, `outside` (`'focus'` or `'move'`: what the first arrow does when focus is in no zone), `label`, `onReveal`, `ignore` |
| `FocusZoneOptions` | _type_ | the options of a zone whose items choose for themselves: `mode: 'focus'`, no `onChange`, an optional `value`; the arrows move focus and Enter stays with the focused element |
| `ZoneOptions` | _type_ | `NavZoneOptions` or `FocusZoneOptions` — what `useNavZone` takes |
| `ZoneKeyEvent` | _type_ | the key an `ignore` callback is asked about: `key`, modifiers, `target`, `repeat`, `isComposing`, `defaultPrevented` |
| `mergeRefs` | function | one ref callback for several refs — the zone's `ref` beside a drag handle's or your own; spread the zone's props, then set `ref: mergeRefs(props.ref, other)` |
| `openedByKeyboard` | function | whether the element with focus right now shows a focus ring — call it in the handler that opens a menu, before focus moves, to decide whether the first item takes focus |
| `NavZone` | _type_ | what `useNavZone` returns — `zoneProps`, `itemProps(id)`, `element`, `current`, `focus(id?)` |
| `NavZoneProps` / `NavZoneItemProps` | _type_ | the props spread on the zone's element and on each item |
| `NextZoneIndexInput` | _type_ | `length`, `index`, `move`, `loop` |
| `ZoneItemId` | _type_ | an item id — `string \| number` |
| `ZoneChangeCause` | _type_ | `'arrow' \| 'confirm'` |
| `ZoneMove` | _type_ | `'next' \| 'previous' \| 'first' \| 'last'` |
| `ZoneOrientation` | _type_ | `'vertical' \| 'horizontal'` |

## `stitchkit/react/keyboard/testing`

Keyboard layers and zones without a DOM, a browser or React: fakes for the
window, elements and key events, and the two engines the hooks are made of.
Peer-free. A test builds the layers a screen declares, presses keys on elements
and reads who heard what — see the [keyboard guide](../guide/keyboard.md#testing-without-a-dom).

| Export | Kind | Summary |
|--------|------|---------|
| `createKeyboardTestBed` | function | a fresh stack, window, element factory and key factory: `stack.add(layer)`, `press(key, { target })`, `element({ parent, field, zone, inert, hidden })`, `key(name)` for a zone, and `listening` |
| `KeyboardTestBed` / `TestElement` / `TestElementInit` / `TestKeyEvent` / `TestKeyInit` | _type_ | the test bed, an element (also a zone item: it counts `focus()` and scrolling), what builds one, and a key event with `defaultPrevented` |
| `createKeyLayerStack` / `KeyLayerStack` / `KeyLayerHandle` / `KeyLayerState` / `KeyListenerTarget` / `LayerKeyEvent` / `LayerScope` | function / _type_ | the layer stack the hooks put on the window, over any listener target and elements that have `contains`, `closest`, `isConnected` |
| `createNavZone` / `NavZoneController` / `ZoneItemElement` | function / _type_ | a zone controller without React: `keyDown`, `keyFromOutside`, `focused`, `focus`, `update`, `current`, `pointedItem`, `subscribe` |

## `stitchkit/agent-runtime/sandbox`

Optional server-only namespace sandbox. Exports:
`createSandboxCodingTools` composes the existing coding profile over a handle's
host-only `SandboxCodingBinding`, with shared authorization, command collection and lifecycle.
`createBubblewrapSandboxBackend`, `createSandboxSession`, `SandboxError`,
`SandboxCommandSchema`, `SandboxNetworkPolicySchema`, `SandboxStateSchema`,
`AgentSandboxGradeSchema`, `AgentSandboxRestrictionSchema`,
`probeAgentProcessSandbox`, `missingSandboxRestrictions`, `recordAgentSandboxProbe`.
Its types are `AgentSandboxGrade`, `AgentSandboxRestriction`, `BubblewrapSandboxConfig`, `SandboxBackend`, `SandboxCommand`,
`SandboxCreateInput`, `SandboxDriver`, `SandboxHandle`, `SandboxNetworkPolicy`,
`SandboxPrewarmInput`, `SandboxProcess`, `SandboxRunOptions`, `SandboxSession`,
and `SandboxState`. `createProcessSandbox`, `probeProcessSandbox`, and `buildSeatbeltProfile` provide a reusable fail-closed OS process sandbox wrapper for long-lived streaming stdio/IPC processes (`workspace-strict` and `workspace-readonly` profiles with real workspace paths, explicit `writableDirs`, `readOnlyPaths`, `denyPaths`, `unixSockets`, `network` policy, `envAllowlist`, `homeDir`, Linux `bwrap` and macOS Seatbelt `sandbox-exec`, throwing `SandboxError('SANDBOX_UNAVAILABLE', ...)` rather than falling back silently; its `wrapCommand` fits `AcpDriverConfig.wrapCommand`, `CodexDriverConfig.wrapCommand`, `ClaudeSdkDriverConfig.wrapCommand`, and `ClaudeCliDriverConfig.wrapCommand`). Its schemas and types are `ProcessSandboxSpecSchema`, `ProcessSandboxSpec`, `ProcessSandboxProfileSchema`, `ProcessSandboxProfile`, `ProcessSandboxNetworkSchema`, `ProcessSandboxNetwork`, `ProcessSandboxReadPolicySchema`, `ProcessSandboxReadPolicy`, `ProcessSandboxInMountDenyPolicySchema`, `ProcessSandboxInMountDenyPolicy`, `ProcessSandboxBackendKindSchema`, `ProcessSandboxBackendKind`, `ProcessSandboxUnixSocketSchema`, `ProcessSandboxUnixSocket`, `ProcessSandboxProbeResultSchema`, `ProcessSandboxProbeResult`, `ProcessSandboxProbeOptions`, `ProcessSandboxCommandSpec`, and `ProcessSandbox`.

For strict deny-all-reads command execution shared across file tools and OS-sandboxed commands, use `createWorkspacePathPolicy` (`WorkspacePathPolicyConfig`, `WorkspacePathPolicy`, `WorkspaceSecurityScan`, defaults `DEFAULT_PRIVATE_DIRECTORIES`, `DEFAULT_PRIVATE_FILES`, `DEFAULT_PRIVATE_SUFFIXES`, `DEFAULT_PUBLIC_ENV_TEMPLATES`), `buildSandboxedCommandEnv` (`SandboxedCommandEnvOptions`, `DEFAULT_SANDBOX_INHERITED_ENV_KEYS`, `defaultSandboxScratchDir`), and `createCommandSandbox` (`CommandSandboxConfig`, `AgentCommandSandbox`, `probeCommandSandboxGrade`, `formatSandboxGrade`). `ProcessSandboxSpec` accepts optional `readPolicy: 'allowlist'` (default `'default-allow'`), `inMountDenyPolicy: 'mask'` (default `'refuse'`), and `denyWritePaths` so existing callers keep their previous behavior unchanged while strict command sandboxes deny reads outside admitted roots on both macOS Seatbelt and Linux Bubblewrap.

The [sandbox guide](../guide/sandbox.md) specifies lifecycle,
network enforcement, gateway credentials and platform/resource boundaries.

## `stitchkit/agent-runtime/realtime`

Optional evolving Socket.IO server binding.
`bindAgentHarnessRealtime` takes `(harness, socket, config)` and returns an
`AgentHarnessRealtimeBinding`: `close()` for its subscriptions and control connections, without closing
socket or harness, and `revoke(conversationId, matches?)`. `AgentHarnessRealtimeConfig` requires
`authorize({ identity, request, source, signal })`: return `{ context }` after verifying the session
principal, conversation, operation, files and metadata, or `null`. Identity is `socket.data` from the
application's verified handshake. Every request is authorized on arrival. The events of an
attached conversation are delivered under the grant the latest successful request created, so a
token stream costs no authorization call per event. `revoke` drops the grant of every matching
socket; the next event is re-authorized (`source: 'delivery'`, an `operation: 'snapshot'` request),
and a refusal or failure detaches the conversation and sends an `access-denied` delivery, which
turns the browser controller into an `error` state. Without a `revoke` call a grant lasts until the socket disconnects or the conversation
is detached; this fail-open default is deliberate, so call `revoke` whenever access to a conversation may
have been withdrawn. An authorization that began before a `revoke` never restores the grant. Observe access does
not grant mutation (`LEASE_REQUIRED`); multiple authorized `control` attachments may write concurrently while write and approval policy remain in `authorize` and the harness.

`maxPendingEvents` and `maxPendingAttachments` forward to the canonical control server;
`maxPendingRequests` bounds in-flight authorization/control requests per socket (32);
`authorizationTimeoutMs` bounds all attempts for one decision (10000 ms). Honor its AbortSignal.
A matching revoke during a check discards the answer and retries with the same request.
Keep side effects idempotent. Three invalidated attempts cancel a request (`REQUEST_CANCELLED`)
or discard buffered events and request a snapshot (`resync-required`, reason `authorization-changed`).
`onError` receives internal errors. A hook failure or timeout still denies access.
Event overflow closes the socket. Explicitly reconnect the
application transport. A transport's Engine.IO payload limit remains application-owned.

## `stitchkit/agent-runtime/react`

Optional evolving React peer leaf. `useAgent` takes a controller and subscribes through
`useSyncExternalStore`, returning the same `AgentControllerState` as `getSnapshot()`.
Create and close the controller at application/session scope. Multiple components can
observe it; StrictMode and unmount release only the component's own subscription.

## `stitchkit/process`

Native POSIX Bun/Node command execution and in-process managed sidecar subprocesses. See [native IO](../guide/native-io.md).

| Export | Kind | Purpose |
|---|---|---|
| `managedSubprocessResource` | function | `ManagedResource` for `createApplication` supervising one in-process sidecar subprocess over `streamNativeCommand` with mandatory `ownerLoss: 'terminate'`, `group: 'own'`, `envPolicy: 'declared-only'` default, concurrent `stdout`/`stderr` drain, readiness gating before downstream `start()`/`activate()`, exponential backoff, crash-loop breaker (`windowMs` + `consecutiveFailures`), optional `ActivityProjection` publication, and deadline-clamped process-group stop ([ADR 0350](../decisions/0350-managed-subprocess-resource-supervisor.md)) |
| `ManagedSubprocessResource` | type | `ManagedResource` returned by `managedSubprocessResource`, publishing `ManagedSubprocessHandle` from `start()` for typed `context.use(...)` |
| `ManagedSubprocessResourceConfig` | type | configuration for `managedSubprocessResource` (`id`, static or factory `command`, `dependsOn`, `required`, `readiness`, `backoff`, `crashLoop`, `stop`, `drainTimeoutMs`, `cleanupTimeoutMs`, `activity`, `onOutput`, `onStateChange`, `onError`) |
| `ManagedSubprocessCommandSpec` / `ManagedSubprocessCommandSpecSchema` | type / schema | strict command spec (`executable`, `args`, `cwd`, `env`, `envPolicy`) refusing supervisor-owned keys by name |
| `ManagedSubprocessReadinessConfig` / `ManagedSubprocessReadinessProbeContext` | type | sequential readiness probe configuration (`probe`, `timeoutMs`, `intervalMs`, `probeTimeoutMs`) and per-attempt context (`pid`, `generation`, `attempt`, `signal`) |
| `ManagedSubprocessCrashLoopPolicy` / `ManagedSubprocessCrashLoopPolicySchema` | type / schema | crash-loop thresholds (`maxRestarts`, monotonic `windowMs`, `stableAfterMs`) |
| `ManagedSubprocessStopPolicy` / `ManagedSubprocessStopPolicySchema` | type / schema | graceful stop policy (`target` defaulting to `'leader'` to keep the owner-loss guard alive through grace, `signal`, `graceMs`) |
| `ManagedSubprocessHandle` | type | published handle (`id`, `getSnapshot()`, `subscribe()`) read by dependants via `context.use(...)` |
| `ManagedSubprocessSnapshot` / `ManagedSubprocessSnapshotSchema` | type / schema | frozen observable snapshot (`id`, `state`, group-leader `pid`, `generation`, `restarts`, `consecutiveFailures`, `breakerOpen`, `startedAt`, `readyAt`, `lastExit`) |
| `ManagedSubprocessState` / `ManagedSubprocessStateSchema` | type / schema | closed lifecycle state union (`idle`, `starting`, `running`, `restarting`, `stopping`, `stopped`, `failed`) |
| `ManagedSubprocessExit` / `ManagedSubprocessExitSchema` | type / schema | observed exit record (`exitCode`, `signal`, `at`) captured from `onLeaderSettled` |
| `ManagedSubprocessOutputChunk` | type | binary output chunk (`stream`, `bytes`, `generation`, `attempt`) delivered to `onOutput` |
| `MANAGED_SUBPROCESS_ACTIVITY_STAGES` / `ManagedSubprocessActivityStage` / `ManagedSubprocessActivityStages` / `ManagedSubprocessActivityConfig` | const / type | default `ActivityProjection` stage tuple (`['starting', 'running', 'restarting']`) and custom stage mapping config |
| `ManagedSubprocessError` / `ManagedSubprocessErrorCode` / `ManagedSubprocessErrorCodeSchema` | class / type / schema | cross-chunk branded error (`STARTUP_EXITED`, `READINESS_TIMEOUT`, `CRASH_LOOP_OPEN`, `ALREADY_STARTED`, `COMMAND_FAILED`) with `static is` and `Symbol.hasInstance` |
| `runNativeCommand` | function | caller-lifetime streaming or explicitly bounded binary capture |
| `isProcessRunning` | function | whether a process with this number runs now, of any account; one that has exited and waits for its parent does not |
| `runTextCommand` / `TextCommandOptions` / `TextCommandResult` | function / _type_ | `runNativeCommand` for a command that answers in text: `stdout` and `stderr` as strings, 1 MiB unless `maxOutputBytes` says otherwise, `stdin` as a string too, and a refusal for any end that `exitCodes` does not name (→ [guide](../guide/native-io.md#a-command-that-answers-in-text)) |
| `TextCommandError` | class | that refusal: `code: 'COMMAND_FAILED'`, `executable`, the whole `result`, and the last words of the command in `message` |
| `TextCommandLimitError` | class | the refusal of a command stopped by its time or its output: a `NativeCommandError` with `COMMAND_LIMIT` and `reason`, plus `executable` and the `result` until then |
| `createOperationProcesses` | function | run contract operations in one-call child processes: `unary` / `stream` return contract handlers bounded by `maxConcurrent`, `maxResponseBytes` and `timeoutMs` — [guide](../guide/native-io.md#a-contract-operation-in-a-process-of-its-own) |
| `runOperationProcess` | function | the child side: read one call from stdin, run it against `implement(contract, handlers)` services, write the answer |
| `OperationProcessesConfig` | _type_ | the child command and the three bounds of `createOperationProcesses` |
| `OperationProcesses` | _type_ | `unary(contract, key)`, `stream(contract, key)` and the `active` count |
| `OperationCallContext` | _type_ | what a process-operation handler reads of its call: `params`, `input` and the caller's `signal` |
| `OperationProcessService` | _type_ | what `runOperationProcess` reads of a service; the result of `implement` fits |
| `OperationProcessIo` | _type_ | injectable call source, writer and stop signal of `runOperationProcess` |
| `serviceHelper` | function | how a service starts itself again as one of its helpers: `{ executable, args }` for `runNativeCommand`; under `createMacosService` with `processes` the process is called `<product>-<role>`; a helper that runs somebody else's code is started with [`rights: 'own'`](../guide/local-service.md#start-code-that-is-not-yours) |
| `nativeOwnerLossGuardBinaryPath` / `nativeOwnerLossGuardSourcePath` / `OWNER_LOSS_GUARD_ENV` | functions / constant | locates the shipped standalone POSIX C11 `owner-loss-guard` binary (`linux-x64`/`linux-arm64` static musl, `darwin-arm64`/`darwin-x64`) and its C11 source (`native-guard/owner_loss_guard.c`), plus the `STITCHKIT_OWNER_LOSS_GUARD` override environment variable; sibling `<program>-guard` and standalone `${STITCHKIT_SERVICE_PROGRAMS}-guard` binaries are discovered automatically without matching the host binary inode; a host built into one file finds the package in a `node_modules` above it, and warns once with the code `STITCHKIT_OWNER_LOSS_GUARD_MISSING` when there is none |
| `serviceSearchPath` / `ServiceSearchPathOptions` | function / _type_ | the `PATH` of a service: `first`, the folders of `homeDirectory`, Homebrew on a Mac and the system (→ [guide](../guide/local-service.md#find-the-programs-of-the-person)) |
| `streamNativeCommand` | function | starts a command under the same group ownership, stop policy and bounds as `runNativeCommand` and returns `stdout` / `stderr` as `ReadableStream<Uint8Array>`, `result` and `stop()`; a slow reader slows the child, a cancelled stream drops its bytes, a failed command errors both streams |
| `NativeCommandStream` | type | what `streamNativeCommand` returns: `stdout`, `stderr`, `result` (its buffers are empty) and `stop()` |
| `NativeCommandStreamOptions` | type | `NativeCommandOptions` without `capture`, `onOutput` and `stdio`, which the streams own |
| `NativeCommandOptions` | type | executable/args, env policy, signal/deadline, `stdin` (`Uint8Array \| ReadableStream<Uint8Array>`) bounded by `maxStdinBytes` (default 1 MiB), bytes sink, finite cleanup limits, the `stop` policy and `descendants` (`'terminate-after-leader'`, the default: stop the group after the leader exits, or `'leave'`); `stdio` (`'pipe'`, or `'inherit'` for the caller's descriptors, refusing the pipe-only options) and `group` (`'own'`, or `'caller'`: joins the caller's process group, stops only the leader, refuses `descendants`, `ownerLoss` and a group stop); `ownerLoss: 'terminate'` (optional Linux/Darwin Bun/Node guard: kernel channel EOF after abrupt caller death KILLs its owned group, unsupported platforms refuse); `onLeaderStarted({ pid })` (once after the group leader exists; the package guard's PID under `ownerLoss`), `drainTimeoutMs` (bound on the pipes staying open after the leader exited, `COMMAND_CLEANUP`); an unknown key is refused by name, a removed one (`killGraceMs`) with its replacement |
| `NativeCommandStopPolicy` | type | how a cancelled command stops: `target` `'group'` (signal every member) or `'leader'` (signal only the leader; its exit ends the grace), `signal` (default `SIGTERM`), `graceMs` (at most one hour) before KILL to the group, and `killOn`, an `AbortSignal` that skips the grace; default `{ target: 'group', signal: 'SIGTERM', graceMs: 100 }` |
| `NativeCommandResult` | type | observed nullable exit code/signal, `descendantsStopped` (members left in the group after the leader exited were stopped) and captured stdout/stderr bytes |
| `NativeCommandError` | class | COMMAND_LIMIT with machine reason `deadline`, `output-budget` or `stdin-budget`; COMMAND_UNAVAILABLE / COMMAND_CLEANUP have no limit reason; COMMAND_CLEANUP means the command's resources were not proven closed, either past `cleanupTimeoutMs` after a stop or past `drainTimeoutMs` after the leader exited, and `cause` holds that bound's failure. Preserves internal cause and existing constructor; caller-created limits without supplied reason remain unclassified |

| `NativeCommandSettlement` | type | `exit` (the leader ended on its own), `stopped` (the command was stopped and the leader's exit after the stop observed: the stop's `cause` with `exitCode`/`signal`) or `error` (no exit observed), including synchronous native launch failure; `onLeaderSettled` runs once before drain, bounded by cleanupTimeoutMs, with a cancellable settlement signal; schema/pre-abort refusal creates no settlement obligation |
| `observeProcessInstance` / `ProcessInstanceObservation` | function / type | Linux/Darwin lifetime observation; observed identity or unavailable with its original cause, never guessed absence |
| `ProcessInstanceSchema` / `ProcessInstance` | schema / type | platform, boot ID, namespace and process start identity from the shared native reader |
| `probeProcessOwner` / `ProcessOwnerEvidence` | function / type | compare lifetimes on one caller-established machine; matched, boot change, reused PID, gone, legacy or unavailable with cause |

## `stitchkit/process/bootstrap`

Narrow startup entry for single-file and compiled standalone executables (`bun build --compile`, including `--bytecode`) that lazy-import `stitchkit/process` or `stitchkit/service-host/work`.

| Export | Kind | Purpose |
|---|---|---|
| `bootstrapPackageProcess` | function | call before application argv routing; returns `true` only when the package owns this invocation — the owner-loss guard of `runNativeCommand`, or a process root of `stitchkit/service-host/work` that could not become its command — so the application skips its dispatcher while preserving a lazy import of the full runner; a helper with `rights: 'own'` that kept the rights of its service ends here with 126 |

## `stitchkit/files/atomic`

A file replaced in one step, for a program that needs nothing else of `stitchkit/files`. The exports are the same
ones, and neither Zod nor the managed files load with them ([guide](../guide/native-io.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `writeFileAtomic` / `writeFileAtomicSync` | functions | replace a file so that a reader sees the old bytes or the new ones; [`stitchkit/files`](#stitchkitfiles) has the details |
| `WriteFileAtomicOptions` / `WriteFileAtomicOwner` | _types_ | mode, owner and what happens to a file that exists |
| `AtomicFilePublicationError` | class | the file is in its place and something after that failed |
| `isAtomicStagingName` / `sweepAtomicStaging` / `SweepAtomicStagingOptions` | functions / _type_ | find and remove what a killed process left behind |

## `stitchkit/files/packaging`

`stitchkit/files/packaging` owns `createNativePackaging` and the types
`NativePackagingOptions`, `NativePackagingAsset`, `NativePackagingPlugin`, `NativePackagingResult`,
and for a standalone executable `NativePackagingEmbeddedOptions`, `NativePackagingEmbeddedAsset`,
`NativePackagingEmbeddedResult`. `inspectNativeArtifact` classifies a built artifact's bytes by the
loader it carries as a `NativeArtifactLoader`: `packaged`, `unpackaged` or `no-loader`. The plugin
fails a build whose entry imports the default loader of another `stitchkit` installation, naming
both versions and roots.
It resolves the installed package's target/version, reads each selected addon once and checks it
against the `size` and `sha256` published in the package's `native-assets.json` (`formatVersion: 2`,
written when StitchKit is built). Call it once per build and reuse the result.
`platform`, `architecture`, `delivery`, `entryPath` and `assetPath` are the explicit inputs of
companion delivery; embedded delivery takes `platform`, one `architecture` and `delivery` only, and
refuses a path. `assetPath` accepts one template, `[hash]`, replaced by the first 16 hex digits of
the addon's published SHA256;
`platform` is the closed set `'darwin'`, and another name is a type error and a schema refusal.
The result is `ready` with verified assets and a structural Bun plugin, or `unsupported` /
`missing` / `mismatch` with the safe code `NATIVE_TARGET_UNSUPPORTED`, `NATIVE_ASSET_MISSING` or
`NATIVE_ASSET_DIGEST_MISMATCH`. A `mismatch` names the first differing `architecture` with
`expected` (published) and `actual` (installed) `{ size, sha256 }`.
Malformed options, a manifest of another `formatVersion` and other filesystem errors throw rather
than masquerade as missing.
Companion accepts a single `architecture` string with an `assetPath` string, or an architecture
array with an exact per-architecture `assetPath` map. `NativePackagingOptions<true>` and
`NativePackagingResult<true>` describe the array form; default types preserve single-target signatures.
A ready array-form result carries the architecture array; `NativePackagingAsset<true>` identifies
each asset architecture. A single-target asset has four fields: `outputPath`, the verified `bytes`,
and the published `size` and `sha256`.
Targets must be unique; entry and all asset paths must be disjoint. One lazy loader chooses only
the actual runtime architecture, with no fallback.
Companion mode places external addons relative to the emitted entry; embedded mode gives
Bun compile the verified bytes of the matching addon, and its asset (`bytes`, `size`, `sha256`)
has no `outputPath`, because nothing is written beside the executable. Keep companion JS builds
without splitting, preserve every output, and write each asset's `bytes` to its `outputPath`.
This evolving entrypoint is a build dependency; runtime imports do not reach it.
The detailed recipe is in [native IO](../guide/native-io.md#public-native-packaging).

It also owns the two builds of a client — one self-contained file, and a typed npm package:

| Export | Kind | Summary |
|--------|------|---------|
| `buildClientArtifact` | function | bundle a client entry into one self-contained file with its SHA-256 and refuse forbidden modules in the graph — [guide](../guide/native-io.md#a-client-as-one-self-contained-file) |
| `ClientArtifactOptions` | _type_ | entry, output file, runtime, forbidden modules, `executables.bun`, deadline and signal |
| `ClientArtifact` | _type_ | the built file, its SHA-256 and size, and the bundled modules |
| `buildClientPackage` | function | build one graph with external peers and dependencies, install the archive, import it in the target runtimes and typecheck it under Bundler and NodeNext. Optionally bundle selected installed entries for browsers with Bun and load them in Node's VM — [guide](../guide/native-io.md#what-the-proof-runs), [ADR 0331](../decisions/0331-a-client-package-is-one-module-graph-proven-installed.md) |
| `checkClientPackage` | function | the same build and proof without `outDir`, and no archive is left: for the checks of a project — [guide](../guide/native-io.md#a-typed-client-as-an-npm-package) |
| `ClientPackageOptions` | _type_ | name, version, `entries` by subpath, `tsconfig`, peers and dependencies, forbidden modules, runtime, output directory, `manifest`, extra `files`, `exportedFiles` (`./package.json` and packed files a consumer imports by subpath), `replaceModules` (a module built from given contents), `proof` (consumer sources, required and distinct exports, type packages, optional `browserEntries` selected from `entries`, optional `allowPrerelease` matching strict SemVer 2.0.0 prereleases of named externals by their `major.minor.patch` base release when the declared range carries no prerelease comparator on that tuple), `executables`, deadline and signal |
| `ClientPackageManifest` | _type_ | descriptive `package.json` fields of the package; a field the build writes itself is refused |
| `ClientPackage` | _type_ | archive digest and size, packed file digests, bundled modules, exports, shared names, runtimes, resolutions and resolved files. Optional `proof.browser` reports `entries`, `target: 'browser'` and `execution: 'node:vm'` |
| `ClientPackageError` | class | the refusal of a client package: a closed `reason` and `details` naming the file, specifier, package or names |
| `ForbiddenModule` | _type_ | a package name or subpath, a source path fragment or a `RegExp` over module paths |
| `ForbiddenModuleError` | class | a forbidden JS or declaration import. `module`, `importedBy` and `rule` identify the match. The installed browser graph also names its selected `subpath`. For declarations the importer is relative to the archive root |

## `stitchkit/handler`

Portable Fetch handler and `postMessage` bridge host without Node built-ins; usable in browsers, edge runtimes and React Native / Hermes (→ [A host inside React Native](../guide/server.md#a-host-inside-react-native), [ADR 0307](../decisions/0307-a-handler-runs-without-node-and-a-bridge-carries-requests.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `createHandler` | function | build a Fetch `(req) => Promise<Response>` contract router without Node built-ins |
| `implement` / `createImplement` | function | bind typed contract handlers (`ImplementOptions`, `MissingHandlerPolicy`) |
| `createErrorHook` | function | build a composable error hook (`ErrorHookBase`, `ErrorHookConfig`, `ErrorCodeMapping`, `ResolvedError`) |
| `serveBridge` | function | serve a `FetchHandler` over a string-only `postMessage` bridge port with origin trust, optional constant-time secret, `maxFrameBytes` before `JSON.parse` and `maxInFlight` |
| `BridgeHostConfig` / `BridgeHostHandle` / `BridgeHostPort` / `BridgeHostStats` / `BridgeInboundMessage` | _types_ | configuration, handle, port, diagnostic counters and inbound container message for `serveBridge` |
| `AppError` / `badRequest` / `unauthorized` / `forbidden` / `notFound` / `conflict` / `rateLimited` / `isStitchErrorCode` / `STITCH_ERROR_STATUS` / `StitchErrorCode` | class / function / const / _type_ | shared error vocabulary re-exported for portable handlers |
| `CorsConfig` / `CorsOriginDecision` / `CorsOriginPolicy` | _types_ | CORS configuration and per-request origin decision types |
| `FetchHandler` / `HandlerConfig` / `Handlers` / `LifecycleHooks` / `LoggingConfig` / `LogOutcome` / `RawRoute` / `RawRouteContext` / `RouteGroup` / `RouteGroupHooks` / `ServiceDef` / `StitchLogger` | _types_ | portable handler, lifecycle hook, raw route and logger types |

## `stitchkit/http`

| Export | Kind | Summary |
|--------|------|---------|
| `parseCookieHeader` / `readCookie` | functions | ordered pairs or one selected value, with optional raw comparison for forwarding |
| `cacheHeaders` / `CachePolicy` | function / _type_ | explicit public, private or no-store HTTP policy in seconds |
| `conditionalResponse` | function | [conditional GET and HEAD](../guide/server.md#dynamic-http-responses) after access checks and representation selection |
| `weakETag` | function | a portable weak `ETag` from representation content (`string` / `Uint8Array`) or from size + mtime |
| `forwardToApi` / `createApiProxy` / `ApiProxyConfig` / `ForwardToApiOptions` / `ProxyFetch` / `DEFAULT_PROXY_REQUEST_HEADERS` / `DEFAULT_PROXY_RESPONSE_HEADERS` | functions / _types_ / consts | pure Web-Fetch and RN/Hermes-safe allowlist reverse proxy forwarding allowlisted headers (`sec-fetch-site`, `authorization`, `cookie`, `origin`), preserving multiple `Set-Cookie` headers, rewriting same-origin `Location`, and blocking `//` SSRF, `//` open redirects, and hop-by-hop headers. `trustedProxies` passes [the address of the visitor](../guide/server.md#the-visitor-behind-a-web-role) |

An HTTP-only entrypoint for browsers, React Native/Hermes and servers. It exports the same `createClient`, `createClients`, `createHttpClient`, URL builders, client configuration types, `ApiError`, `readContractIdentity` (with its `ContractIdentity` result) and the stream line errors `StreamLineLimitError` / `StreamTruncatedLineError` as the root, without loading its optional Socket.IO graph, plus the `postMessage` bridge `ClientFetch` adapter and envelope schemas. Import shared contracts from `stitchkit/contract`.

```ts
import { createClients, createHttpClient } from 'stitchkit/http';
import { defineContract } from 'stitchkit/contract';
```

### JSON POST clients

| Export | Kind | Summary |
|--------|------|---------|
| `createJsonPostClients` | function | project a scoped registry of static JSON POST operations into an SDK with an explicit signal argument — [guide](../guide/client.md#static-json-post-sdks) |
| `JsonPostClients` | _type_ | named SDK surface for a registry, preserving each method's wire input and result |
| `JsonPostAdapter` | _type_ | callback with namespace, name, endpoint, input, options and a bound `call`. For compatible schemas, `await op.prepare()` returns a validation error or a zero-argument call bound to the parsed input and signal |

### Bridge client & wire envelope

| Export | Kind | Summary |
|--------|------|---------|
| `createBridgeFetch` | function | adapt a string-only `BridgeClientPort` or Expo DOM `BridgeInvoke` function into a `BridgeFetch` (`ClientFetch & { close() }`) for `createClient` / `createHttpClient` — [guide](../guide/server.md#a-host-inside-react-native) |
| `BridgeFailureError` | class | transport-level `TypeError` with `code: BridgeFailureCode` raised when the host replies with a `failure` frame |
| `BRIDGE_ORIGIN` / `DEFAULT_BRIDGE_MAX_FRAME_BYTES` | const | synthetic bridge base origin (`http://bridge.invalid`) and default 1 MiB frame byte limit |
| `BridgeClientPort` / `BridgeInvoke` / `BridgeFetch` / `BridgeFetchOptions` / `BridgeDropReason` | _types_ | window-side port, async invoke seam, closeable fetch handle, options and dropped-frame reasons |
| `BridgeFrameSchema` / `BridgeFrame` | schema / _type_ | discriminated union of v1 bridge wire frames (`request`, `abort`, `response`, `failure`, `hello`) |
| `BridgeRequestFrameSchema` / `BridgeRequestFrame` | schema / _type_ | window-to-host request frame |
| `BridgeAbortFrameSchema` / `BridgeAbortFrame` | schema / _type_ | window-to-host cancellation frame |
| `BridgeResponseFrameSchema` / `BridgeResponseFrame` | schema / _type_ | host-to-window response frame |
| `BridgeFailureFrameSchema` / `BridgeFailureFrame` | schema / _type_ | host-to-window transport failure frame |
| `BridgeHelloFrameSchema` / `BridgeHelloFrame` | schema / _type_ | host-to-window startup / restart announcement frame |
| `BridgeFailureCodeSchema` / `BridgeFailureCode` | schema / _type_ | closed failure codes (`refused`, `unsupported`, `frame-too-large`, `host-busy`, `duplicate-id`, `host-error`) |
| `BridgeHeaderEntrySchema` / `BridgeHeaderEntry` | schema / _type_ | `[name, value]` header pair preserving repeated `Set-Cookie` entries |

## `stitchkit/streams`

Bytes read up to a limit, for a program that needs no client. The exports are the same ones as in `stitchkit`, and
neither the contract client nor Zod load with them ([guide](../guide/client.md#any-byte-source),
[ADR 0437](../decisions/0437-a-small-client-takes-only-the-parts-it-uses.md)).

| Export | Kind | Summary |
|--------|------|---------|
| `parseNDJSON` / `ParseNDJSONOptions` | function / _type_ | the values of newline-delimited JSON from a `Response`, a web stream or an async iterable |
| `createNDJSONDecoder` / `NDJSONDecoder` | function / _type_ | the same for a source that hands over bytes through a callback |
| `parseSSE` / `ParseSSEOptions` | function / _type_ | the data of server-sent events |
| `readBoundedBody` / `BoundedBodyOptions` | function / _type_ | a whole body as bytes, never past `maxBytes` plus one chunk |
| `StreamLineLimitError` / `StreamTruncatedLineError` | classes | a line past its limit, and a source that ended inside one |
| `StreamByteSource` | _type_ | what these functions read |

## `stitchkit/unix-client`

Calls to a service over a Unix socket, for a program that has no server of its own. The same exports as in
`stitchkit/server` and `stitchkit/node`, without the server beside them ([guide](../guide/client.md#unix-domain-sockets),
[ADR 0433](../decisions/0433-a-unix-client-loads-without-the-server.md)).

It brings no types of a runtime with it, as `stitchkit/server` does with those of Bun. A project that had them only from
there names its own in `tsconfig.json`: `"types": ["bun"]` or `["node"]`.

| Export | Kind | Summary |
|--------|------|---------|
| `createUnixClientTransport` | function | a `fetch` over one socket path on Bun and Node: it checks the directory and the owner before each connection, keeps connections open and never falls back to TCP |
| `UnixClientTransport` / `UnixClientTransportConfig` / `UnixClientRequestOptions` / `UnixResponseBodyMode` | _types_ | the transport, its limits, the limits of one call and how an answer is bounded |
| `UnixClientTransportError` / `UnixClientTransportErrorCode` | class / _type_ | a failed call: its `code`, and in `delivery` whether the service may have received it |

## `stitchkit/realtime`

[`defineSnapshot`](../guide/realtime.md#one-way-snapshots) takes a path, schema and optional byte limit and
returns a `SnapshotDefinition` for one complete JSON value per text frame.
`serveSnapshot` attaches a source and a bounded writer to an authorized connection.
`subscribeSnapshot` validates incoming values for one session and resolves with a
`SnapshotEnd` reason when the session ends.

Hermes-safe realtime clients reuse the root transport and contract implementation. Both
`createRealtimeClient` and `createSocketIOClient` require `peers.client` here; no default
computed import enters this graph. Root clients retain their optional lazy runtime loader.

```ts
import { createRealtimeClient, defineRealtimeContract } from 'stitchkit/realtime';
const client = createRealtimeClient(contract, {
  url,
  peers: { client: () => import('socket.io-client') },
});
```

`bindRealtimeClient`, `RealtimeClientTransport`, `BoundRealtimeClient` and
`BindRealtimeClientOptions` are the root's one binding, exported here too: a native app
binds a contract to a socket it already holds, so watched reads and an agent controller
share one connection without the root entry entering the bundle.

```ts
import { bindRealtimeClient, createSocketIOClient } from 'stitchkit/realtime';
const socket = createSocketIOClient({ url, peers: { client: () => import('socket.io-client') } });
const watch = bindRealtimeClient(watchContract, socket);
```

Native consumers import HTTP factories, `ApiError`, `createUrlBuilder`,
`contractEndpointMatchers` and `uploadInChunks` from `stitchkit/http`; schema factories,
`ContractDef` and `paginatedSchema` from `stitchkit/contract`; realtime factories,
`RealtimeClient`, `defineRealtimeContract`, `InferRealtimeEventMap`, `createRetainedTopics`
and `RetainedTopics` from `stitchkit/realtime`. `createQueryClientFactory` remains in
`stitchkit/react`. Shared modules must use the same public leaves throughout their graph.

### Account device presence and remote command bus

Share one realtime connection across account-scoped online device presence, live capability state
slots (media playback, active reading, relay status) and targeted remote commands with structured
acknowledgements (`ok`, `DEVICE_OFFLINE`, `FORBIDDEN`, `TIMEOUT`, `UNSUPPORTED_CAPABILITY`,
`HANDLER_ERROR`, `INVALID_COMMAND`, `DISCONNECTED`). Mount the server side with
`bindDevicePresence` from `stitchkit/server`.

| Export | Kind | Summary |
|--------|------|---------|
| `createDevicePresenceContract` / `DevicePresenceContract` / `DevicePresenceContractOptions` / `DevicePresenceCapabilityDef` / `DevicePresenceCapabilityMap` / `DevicePresenceCapabilityKey` / `DevicePresenceCapabilityResult` / `DevicePresenceEventNames` / `DevicePresenceSchemas` | function / _types_ | capability-driven strict Zod contract (`{ [capability]: { state, command, result?, serverOnly? } }`) generating namespaced wire events and schemas; a `serverOnly` capability is commanded by `DevicePresenceServer.sendCommand` alone, a device's command to it is refused with `FORBIDDEN` |
| `createDevicePresenceClient` / `DevicePresenceClient` / `DevicePresenceClientConfig` / `DevicePresenceSubscriber` / `DevicePresenceSendCommandInput` / `DevicePresenceCommandHandler` / `DevicePresenceCommandContext` | function / _types_ | typed browser / native client over `RealtimeClientTransport` with `subscribe`, `publishState`, `sendCommand`, `onCommand`, automatic re-announce and local state republication after reconnect |
| `createDevicePresenceRelayAdapter` / `DevicePresenceRelayAdapter` / `DevicePresenceRelayAdapterConfig` / `DevicePresenceRelayStateSource` / `DevicePresenceRelayStateSchema` / `DevicePresenceRelayState` | function / schema / _types_ | connects a desktop or mobile relay host's lifecycle state to a presence capability slot over the shared socket |
| `DevicePresenceIdentitySchema` / `DevicePresenceIdentity` / `DevicePresenceErrorCodeSchema` / `DevicePresenceErrorCode` | schemas / _types_ | strict device identity metadata and closed error code vocabulary |
| `DevicePresenceDevice` / `DevicePresenceSnapshot` / `DevicePresenceStates` / `DevicePresenceStatesInput` / `DevicePresenceAnnouncePayload` / `DevicePresenceAnnounceAck` / `DevicePresenceStateUpdatePayload` / `DevicePresenceStateUpdateAck` / `DevicePresenceCommandRequest` / `DevicePresenceCommandDelivery` / `DevicePresenceCommandResult` | _types_ | inferred account presence snapshot, state update and targeted remote command wire payloads |
| `DEFAULT_DEVICE_PRESENCE_PREFIX` / `DEFAULT_DEVICE_PRESENCE_COMMAND_TIMEOUT_MS` / `DEFAULT_DEVICE_PRESENCE_REQUEST_TIMEOUT_MS` | consts | default event namespace prefix and timeout bounds |

## `stitchkit/device-relay`

Peer-free, browser- and Hermes-safe User Device Relay over realtime. Multiplexes unary Fetch RPCs
and credit-paced resumable cursor streams over a single outbound realtime connection from a user's
desktop machine to a multi-tenant backend hub.

| Export | Kind | Summary |
|--------|------|---------|
| `createDeviceRelayHub` / `DeviceRelayHub` / `DeviceRelayHubConfig` / `DeviceRelayFetchOptions` / `DeviceRelayStreamOpenOptions` | function / _types_ | backend hub binding authenticated `(accountId, deviceId)` sockets with conservative heartbeat leases, strict owner-only default access (`FORBIDDEN` for foreign accounts), Fetch-compatible `createRelayFetch`, and `openRelayStream` (with optional `share: true` fan-out that closes upstream when the last subscriber leaves) |
| `DeviceRelayRealtimeServer` / `DeviceRelayServerConnection` / `DeviceRelayRawSocket` / `DeviceRelayDeviceAuthInput` / `DeviceRelayAuthenticatedDevice` / `DeviceRelayAccessRequest` | _types_ | peer-free structural server contracts satisfied directly by `bindRealtimeServer(deviceRelayRealtimeContract, io)` |
| `createDeviceRelayAgent` / `DeviceRelayAgent` / `DeviceRelayAgentConfig` / `DeviceRelayAgentState` / `DeviceRelayRpcAllowRule` / `DeviceRelayAgentStreamInput` / `DeviceRelayUpstreamFrame` | function / _types_ | desktop-side relay agent with default-deny local allowlists (`allowRpc`, `allowStreamTopics`), credit-paced stream pumping, bounded payloads, and non-retryable auth refusal handling |
| `createMemoryRelayBroker` / `RelayBrokerPort` / `RelayBrokerInstanceHandler` / `RelayBrokerStreamHandle` / `RelayBrokerStreamSink` | function / _types_ | multi-replica routing port (`RelayBrokerPort`) and in-memory default broker (`createMemoryRelayBroker`) |
| `DeviceRelayStream` / `DeviceRelayStreamFrame` | _types_ | async-iterable cursor stream handle and yielded frame shape |
| `deviceRelayRealtimeContract` | const | namespaced Zod-validated `RealtimeContract` (`stitchkit.relay.*` hello, heartbeat, unary RPC and cursor stream frames) |
| `DeviceRelayError` / `DeviceRelayErrorCodeSchema` / `DeviceRelayErrorCode` / `isDeviceRelayRetryableCode` / `isRetryableDeviceRelayError` | class / schemas / functions | typed relay error vocabulary separating retryable transport/offline faults from non-retryable refusals and carrying a `DeliveryState` in `delivery` |
| `DeviceRelayStateSchema` / `DeviceRelayState` / `DeviceRelayStatusSchema` / `DeviceRelayStatus` / `DeviceRelayOfflineReasonSchema` / `DeviceRelayOfflineReason` | schemas / _types_ | live presence snapshot, status (`online`, `offline`) and offline transition reasons (`disconnected`, `lease-expired`, `replaced`, `closed`) |
| `DeviceRelayHelloSchema` / `DeviceRelayHello` / `DeviceRelayHelloAckSchema` / `DeviceRelayHelloAck` / `DeviceRelayHeartbeatSchema` / `DeviceRelayHeartbeat` / `DeviceRelayHeartbeatAckSchema` / `DeviceRelayHeartbeatAck` | schemas / _types_ | handshake registration and lease renewal wire frames |
| `DeviceRelayRpcRequestSchema` / `DeviceRelayRpcRequest` / `DeviceRelayRpcCancelSchema` / `DeviceRelayRpcCancel` / `DeviceRelayRpcResponseSchema` / `DeviceRelayRpcResponse` / `DeviceRelayHeaderEntrySchema` / `DeviceRelayHeaderEntry` / `DeviceRelayBodyEncodingSchema` / `DeviceRelayBodyEncoding` | schemas / _types_ | unary HTTP-over-realtime request, cancel and response wire frames |
| `DeviceRelayStreamOpenSchema` / `DeviceRelayStreamOpen` / `DeviceRelayStreamOpenAckSchema` / `DeviceRelayStreamOpenAck` / `DeviceRelayStreamCreditSchema` / `DeviceRelayStreamCredit` / `DeviceRelayStreamCloseSchema` / `DeviceRelayStreamClose` / `DeviceRelayStreamEventSchema` / `DeviceRelayStreamEvent` / `DeviceRelayJsonValueSchema` / `DeviceRelayJsonValue` | schemas / _types_ | cursor stream open, ack, credit, close and event wire frames |
| `DEVICE_RELAY_ORIGIN` / `DEFAULT_DEVICE_RELAY_LEASE_TTL_MS` / `DEFAULT_DEVICE_RELAY_HEARTBEAT_INTERVAL_MS` / `DEFAULT_DEVICE_RELAY_RPC_TIMEOUT_MS` / `DEFAULT_DEVICE_RELAY_MAX_REQUEST_BYTES` / `DEFAULT_DEVICE_RELAY_MAX_RESPONSE_BYTES` / `DEFAULT_DEVICE_RELAY_MAX_STREAM_FRAME_BYTES` / `DEFAULT_DEVICE_RELAY_MAX_IN_FLIGHT_RPCS` / `DEFAULT_DEVICE_RELAY_MAX_CONCURRENT_STREAMS` / `DEFAULT_DEVICE_RELAY_MAX_BUFFERED_FRAMES` | consts | declared default bounds and synthetic path-parsing origin |

## `stitchkit/ai`

Peer-free, browser- and server-safe three-layer AI Gateway (`Provider -> Capability -> Task Route`)
separating provider transports, narrow capability contracts (`tts`, `stt`, `text`), and independent
per-task routing with honest cost tracking and metadata-driven parameter validation. See the
[AI Gateway guide](../guide/ai-gateway.md).

| Export | Kind | Summary |
|--------|------|---------|
| `createAiGateway` / `AiGateway` / `AiGatewayConfig` | function / _types_ | top-level facade composing `ProviderRegistry` and `AiTaskRouter` with `registerProvider`, `listModels`, `resolveRoute`, `updateRouting`, `getRouting`, `synthesize`, `transcribe`, `generateText`, and narrow task ports (`forTtsTask`, `forSttTask`, `forTextTask`) |
| `createProviderRegistry` / `ProviderRegistry` / `ProviderModelFilter` / `providerSupportsCapability` | functions / _types_ | Layer 1 provider registry storing named `AiProvider` adapters, capability lookup, fail-closed duplicate detection, and unified `listModels` aggregation |
| `createAiTaskRouter` / `AiTaskRouter` / `AiTaskRouterConfig` / `AiTaskRouteOverride` / `ResolvedAiTaskRoute` / `AiTaskCallOptions` / `AiModelInfoResolver` | function / _types_ | Layer 3 task router resolving `override -> task -> capability default`, enforcing fail-closed provider/capability checks, optional metadata-driven parameter validation, timeout/abort bounds, and `onCall` spend/audit emission |
| `AiProvider` / `AiProviderCapabilities` / `SpeechSynthesizer` / `AudioTranscriber` / `TextGenerator` / `AiCallOptions` / `AiCallResultMeta` | _types_ | Layer 1 & Layer 2 provider and narrow capability interfaces with uniform `provider`, `model`, `usage` and honest `cost` metadata |
| `AiSpeechRequest` / `AiSpeechResult` / `AiSpeechAudioFormat` / `AiTaskSpeechInput` / `AiTaskSpeechSynthesizer` | _types_ | provider-agnostic and task-bound text-to-speech request/result/port shapes |
| `AiAudioSource` / `AiTranscriptionRequest` / `AiTranscriptionResult` / `AiTranscriptionSegment` / `AiTranscriptionWord` / `AiTaskTranscriptionInput` / `AiTaskAudioTranscriber` | _types_ | provider-agnostic and task-bound speech-to-text request/result/port shapes |
| `AiTextRequest` / `AiTextResult` / `AiTaskTextInput` / `AiTaskTextGenerator` | _types_ | provider-agnostic and task-bound text generation request/result/port shapes |
| `validateAiModelParams` / `assertAiModelParams` | functions | metadata-driven parameter validator checking `supportedParameters`, `voiceInput`/`voices`, `responseFormats`, `speedRange`, and `languages` against `AiModelInfo.capabilities` without string-matching model identifiers |
| `AiGatewayError` / `AI_GATEWAY_ERROR_CODES` / `AiGatewayErrorCodeSchema` / `AiGatewayErrorCode` / `AiGatewayErrorDetails` / `isAiGatewayError` | class / const / schema / function / _types_ | typed fail-closed error hierarchy (`ROUTE_NOT_FOUND`, `PROVIDER_NOT_FOUND`, `PROVIDER_ALREADY_REGISTERED`, `CAPABILITY_NOT_SUPPORTED`, `INVALID_ROUTE_CONFIG`, `INVALID_MODEL_PARAMS`, `INVALID_REQUEST`) |
| `AI_CAPABILITIES` / `AiCapabilitySchema` / `AiCapability` / `AiProviderIdSchema` / `AiProviderId` / `AiTaskIdSchema` / `AiTaskId` / `AiModelIdSchema` / `AiModelId` | const / schemas / _types_ | browser-safe identifier and capability Zod schemas (`tts`, `stt`, `text`, `embedding`, `image`, `video`) |
| `AiRouteParamsSchema` / `AiRouteParams` / `AiTaskRouteSchema` / `AiTaskRoute` / `AiCapabilityDefaultsSchema` / `AiCapabilityDefaults` / `AiRoutingConfigSchema` / `AiRoutingConfig` / `AiRouteSourceSchema` / `AiRouteSource` | schemas / _types_ | browser-safe strict Zod schemas for per-task routes, capability defaults and routing tables |
| `AiCostSchema` / `AiCost` / `AiUsageSchema` / `AiUsage` / `AiCallStatusSchema` / `AiCallStatus` / `AiCallRecordSchema` / `AiCallRecord` | schemas / _types_ | honest cost discriminated union (`reported`, `free`, `pending`, `unpriced`), usage counters, and `onCall` audit telemetry schemas |
| `AiModelVoiceInputModeSchema` / `AiModelVoiceInputMode` / `AiModelSpeedRangeSchema` / `AiModelSpeedRange` / `AiModelCapabilitiesSchema` / `AiModelCapabilities` / `AiModelInfoSchema` / `AiModelInfo` / `AiParamValidationIssueSchema` / `AiParamValidationIssue` | schemas / _types_ | normalized model catalog and parameter validation issue schemas |
| `AiSpeechFormatSchema` / `AiSpeechFormat` / `AiSpeechTurnSchema` / `AiSpeechTurn` / `AiTtsParamsSchema` / `AiTtsParams` / `AiSttParamsSchema` / `AiSttParams` / `AiTextMessageSchema` / `AiTextMessage` / `AiTextResponseFormatSchema` / `AiTextResponseFormat` / `AiTextParamsSchema` / `AiTextParams` | schemas / _types_ | typed capability-specific parameter schemas for `tts`, `stt` and `text` routes |

## `stitchkit/ai/openrouter`

Built-in peer-free OpenRouter `AiProvider` adapter over StitchKit's OpenRouter transport and
catalog primitives (`tts`, `stt`, `text`, plus live speech and general model discovery). See the
[AI Gateway guide](../guide/ai-gateway.md).

| Export | Kind | Summary |
|--------|------|---------|
| `createOpenRouterAiProvider` / `OpenRouterAiProviderOptions` | function / _types_ | creates an `AiProvider` delegating `tts` to `openRouterAudioSpeech`, `stt` to `openRouterAudioTranscription`, `text` to `openRouterProvider` + `completeText` (with optional `access` policy), and `listModels` to OpenRouter's live speech and general catalogs with honest `reported`/`pending`/`unpriced` cost tracking and direct `apiKey` or `SpendGateway.fetchFor('openrouter')` auth |
