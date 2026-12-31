# Typed client

From a contract, `createClient` builds a fully-typed client — one method per
endpoint, arguments and result inferred from the schemas. There is no codegen
step: the types come straight from the contract import.

## `createHttpClient`

The HTTP client is the transport. It wraps [`ky`](https://github.com/sindresorhus/ky)
and adds cookie auth, SSR cookie forwarding, error parsing into `ApiError`, a
`401 → unauthorized` event stream and safe transport retry.

```ts
import { contractEndpointMatchers, createHttpClient } from 'stitchkit'
import { publicAuth } from '../shared/contracts'

const http = createHttpClient({
  baseUrl: '/api',
  suppressUnauthorizedFor: contractEndpointMatchers(publicAuth, ['complete', 'verify']),
})
```

The returned `ConfiguredHttpClient` keeps that `baseUrl` as a readonly public
field. Besides executing requests, it can therefore seed contract URL builders
without repeating transport configuration.

### `HttpClientConfig`

| Field | Default | Purpose |
|-------|---------|---------|
| `baseUrl` | — | URL prefix for every request |
| `timeout` | `30000` | request timeout, ms |
| `credentials` | `'include'` | fetch credentials mode |
| `retry` | 2 retries after the initial GET; network errors only | transport retry policy |
| `headers` | — | extra headers — an object, or a function re-run per request |
| `suppressUnauthorizedFor` | `[]` | exact contract-derived operation matchers whose expected 401 does not emit `unauthorized` |
| `parseError` | built-in | map an error body to `{ code, message, details, hint }` |
| `trace` | `false` | emit a W3C `traceparent` header on every request |
| `propagateDeadline` | `false` | explicitly opt into emitting the relative `x-stitchkit-timeout-ms` remaining budget header on outbound requests (never auto-enabled by `timeout` or contract `endpoint.timeout`) |
| `unix` | — | dial a unix domain socket instead of TCP (Bun only, see below) |

`headers` as a function is the hook for runtime tokens — a bearer token or any
short-lived credential — re-evaluated on every request.

Expected 401 policy is explicit and contract-driven. Name the operations you
mean with `contractEndpointMatchers(contract, ['login'])`, or omit the second
argument to select every HTTP operation in that contract. Pass the same
`ContractClientConfig` as the typed client when routes use a static or dynamic
`pathPrefix`; dynamic matchers require `stripPrefixKeys`, so the helper can
compile the prefix structure without a concrete tenant id.

**Matching is by PATH, not by operation.** Each named operation compiles to its
path pattern, matched exactly by segments including params and trailing
wildcards — so a shared *prefix* never suppresses a neighbour, but two
operations on the **same path** are one matcher. If `login` is `POST /session`
and `session` is `GET /session`, naming `login` suppresses the expected-401
signal for both, and a real expired session stops raising `unauthorized`. Give
an operation you must distinguish a path of its own, or narrow the policy with
your own `(pathname) => boolean`.

### Unix domain sockets

The same typed client dials a local daemon's socket file through an explicit,
owned Bun/Node transport ([server side](server.md#local-daemon-over-a-unix-socket)):

```ts
import { createHttpClient } from 'stitchkit'
import { createUnixClientTransport } from 'stitchkit/unix-client'

const transport = createUnixClientTransport({
  socketPath: '/run/my-daemon.sock',
  maxRequestBytes: 4 * 1024 * 1024,
  maxResponseBytes: 16 * 1024 * 1024,
})
const http = createHttpClient({
  baseUrl: 'http://my-daemon', // URL/Host source; never dialled as TCP
  fetch: transport.fetch,
  retry: { limit: 0 },
})
const daemon = createClient(daemonContract, http)

// At application shutdown:
await transport.close()
```

`stitchkit/unix-client` works on Bun and Node and loads no server, so a small program or a command stays
small. `stitchkit/server` and `stitchkit/node` export the same transport for a program that serves too.

`baseUrl` stays required because it supplies the URL and `Host` header. The
adapter structurally owns dispatch: relative and absolute redirects use the same
socket, and a missing socket cannot fall through to that host over TCP. Both the Bun raw-socket lane and the Node `http.Agent` lane pool HTTP/1.1
keep-alive connections up to `maxConnections`, destroying every active and idle
socket on `close()`. On Bun, idle sockets are evicted on peer close or after a
4 s idle TTL (clamped to the server's `Keep-Alive: timeout`); on Node,
keep-alive pooling and server `Keep-Alive: timeout` handling are delegated to
`node:http.Agent`. Before dialling a new connection, `createUnixClientTransport`
checks that `socketPath`
is at most **103 UTF-8 bytes**, that its parent directory is a real directory
(not a symlink) owned by the expected OS user with `(mode & 0o022) === 0`, and
that the target is a non-symlink socket owned by that same user — refusing
violations with a non-retryable `UnixClientTransportError`
(`code: 'UNIX_TARGET_REFUSED'`, `delivery: 'not-dispatched'`). Reused pooled
connections skip redundant per-request `lstat` calls until a fresh connection is
dialled. By default the expected owner is the current process UID
(`process.getuid()`); pass `expectedOwnerUid` (for example `0` for a root-owned
system daemon socket accessed via group permissions) to pin a different POSIX
owner UID explicitly while keeping every symlink, socket-type and
directory-write check intact. Pass `rejectWorldAccessible: true` to also refuse
socket files with world permission bits set (`(mode & 0o007) !== 0`) on the
socket inode (preserving `0o755` parent directories where allowed). Defaults are
16 MiB request/response bodies, 64 KiB headers, 30 s to response headers, eight
connections and five redirects. The limit on headers is the transport's own: when an operation
declares a longer `timeout`, give the transport a `headersTimeoutMs` at least as long, or the
call ends at 30 s.

`maxHeaderBytes` is enforced before exposing a response. Bun's owned parser
counts the complete response head in wire bytes, including the status line and
terminating blank line. Node passes the same configured integer unchanged to
`http.request({ maxHeaderSize })`, so its native parser's documented header-size
accounting is authoritative there. Exceeding either ceiling yields
`UNIX_HEADERS_TOO_LARGE` with `delivery: 'response-received'`. A stalled body
pauses its socket, and resuming preserves the exact chunked body.

`UnixClientTransportError` carries a stable `code` and `delivery`:
`not-dispatched`, `possibly-dispatched` or `response-received`. Only the first
proves that the remote operation did not begin; StitchKit never silently retries
an ambiguous write. Response consumption/cancellation belongs to the operation,
and `close()` interrupts active work and destroys owned connections.

**A caller's cancellation reaches the server on both lanes.** The transport picks
a raw-socket lane under Bun and `node:http` elsewhere, and both propagate
`AbortSignal` the same way: aborting the request tears the connection down, and
the handler's `ctx.signal` fires — measured at roughly 300 ms for a 200 ms abort
over either lane, matching plain TCP. `close()` is a different thing: it ends the
*transport*, not one request, and a request-level abort does not close it.

The one way to see cancellation appear not to work is to pass the signal to the
plain callable — `api.thing(args, { signal })` — where options are ignored in
silence. See [per-call cancellation](#per-call-cancellation): `withOptions` is the
only door.

The response total is a unary-body policy, not a stream-buffer measurement. A
long-lived NDJSON/SSE client opts into streaming explicitly instead of choosing
an arbitrarily large integer:

```ts
const streamTransport = createUnixClientTransport({
  socketPath: '/run/my-daemon.sock',
  responseBodyMode: 'streaming',
})
const streamClient = createClient(streamContract, {
  baseUrl: 'http://my-daemon',
  fetch: streamTransport.fetch,
})
```

`streaming` removes only the cumulative lifetime response limit. It cannot be
combined with `maxResponseBytes`; request/header/connection bounds, socket
pause/resume, cancellation and strict HTTP framing remain active. The stream
descriptor's `maxFrameBytes` bounds each protocol frame, and the application
still owns any queue it builds after consuming those frames. When different
operations over the same socket need different body caps, header timeouts, or
`responseBodyMode`, derive scoped `ClientFetch` handles with
`transport.withOptions(options)` (`UnixClientRequestOptions`) instead of
creating separate transports:

```ts
const uploadFetch = transport.withOptions({
  maxRequestBytes: 64 * 1024 * 1024,
  headersTimeoutMs: 60_000,
})
const streamFetch = transport.withOptions({ responseBodyMode: 'streaming' })
```

Derived handles validate their overrides eagerly, propagate them across
redirects, and share the parent transport's keep-alive pool and `close()`
lifecycle. The adapter never infers this policy from `Content-Type`. → ADR 0125.

The legacy `createHttpClient({ unix: '/absolute/path' })` spelling remains a
Bun-only convenience **without** socket-owner/directory verification or
structured `delivery` outcome classification. On a non-Bun runtime it now
refuses before dispatch instead of ignoring the selection and dialing TCP.
`unix` and an injected `fetch` are mutually exclusive; use
`createUnixClientTransport` as the primary client for portable, owner-checked
dispatch and explicit lifecycle ownership. → ADR 0116.

`trace: true` mints a fresh root trace per request. The stitchkit server
[continues an inbound `traceparent`](./observability.md#trace-context), so the
browser call, the HTTP handler and every nested tool call share one trace id
end-to-end. A `traceparent` you set yourself (via `headers`) always wins.

Retry is deliberately conservative: only a connection that never landed (a
network error), only on idempotent `GET`. A server that *responded* with a 5xx
is the data layer's call (TanStack Query), not the transport's — retrying in
both places multiplies attempts. `retry.limit` counts retries after the initial
attempt, so the default `2` permits at most three total attempts. The default
`statusCodes: []` does not replay HTTP responses; explicit `methods` or
`statusCodes` expand that policy when a project has a proven idempotent case.

Inside Next.js 16 server rendering, the first attempt still uses Next's normal
request memoization. If Ky authorizes a retry after a network rejection,
StitchKit passes that retry's current `Request.signal` in the second fetch
argument and materializes the current Request as URL + init. Next 16.3 otherwise
merges `init` into a Request before its dedupe layer and loses the explicit
signal opt-out. The retry therefore performs a new network attempt instead of
returning the cached rejection. When a retried request carries a body (for
example an `idempotent: true` `POST` or `PUT` with JSON or `FormData`),
StitchKit copies its headers and buffers the body into concrete `ArrayBuffer`
bytes instead of forwarding `Request.body` as a `ReadableStream` with
`duplex: 'half'`, so browser HTTP/1.1 transports (Chromium, WebKit) deliver the
retry intact. Calls whose method is not retried pass `retry: { limit: 0 }` so Ky
does not clone the `Request`, keeping the body as direct bytes in browser
DevTools Protocol and Playwright `request.postData()`. This adapter does not broaden retry policy: POST,
unconfigured HTTP statuses, cancellation and exhausted budgets retain the rules
above.

## `createClient`

```ts
import { createClient } from 'stitchkit'
import { users } from '../shared/contracts'

export const api = createClient(users, http)

await api.list()                   // GET    /users
await api.create({ name: 'Max' })  // POST   /users      body: { name }
await api.get({ id: '1' })         // GET    /users/1
await api.update({ id: '1', name: 'M' })  // PUT /users/1  body: { name }
await api.delete({ id: '1' })      // DELETE /users/1
```

The client follows response presence from the contract, not from the HTTP
status or a truthy runtime value. An endpoint with nullable `output` resolves
JSON `null` as `null`; an endpoint without `output` resolves `undefined`,
including an explicitly declared empty `200` or `205`. A missing body for a
declared output (`204` or `Content-Length: 0`), or a non-empty body for an
endpoint with no output, fails loudly with `ApiError('RESPONSE_CONTRACT_MISMATCH')`
(`status: 0`, `retryable: false`, `details: { operation, responseReceived: true, issues }`)
instead of changing the typed result.

Validation runs in one direction — and reads tolerances asymmetrically
([ADR 0356](../decisions/0356-tolerant-client-response-reading-and-contract-mismatch.md)).
The server remains a strict producer against the author's original schemas, while
the client (`createClient`, `implementRemote`, and contract stream items) reads
responses with unknown object keys stripped recursively at every nesting level
(arrays, tuples, records, unions, discriminated unions, intersections, wrappers,
pipes, `z.lazy`, and getter-recursive objects) so a newer server can add fields
without breaking an older client. Declared field types, required fields, enums,
`.refine()`, `.loose()`, and `.catchall()` rules are still enforced strictly.
Any remaining schema mismatch becomes `ApiError('RESPONSE_CONTRACT_MISMATCH')`
with the operation name, `responseReceived: true`, `retryable: false`, and up to
20 structured `{ path, code, message }` issues (with the `ZodError` kept on
`cause` in-process). Malformed non-JSON bodies and chunked empty `200` responses
without `Content-Length: 0` remain transport `UNKNOWN_ERROR` failures.

Arguments are **not** checked against `input` or `params` before the request is
sent. A value the contract forbids travels to the server and comes back as a
`VALIDATION_ERROR` — `400`, naming every offending field in the `message` and
again in `details.issues` as `{ path, code, message }`. That holds for a JSON
body, a query string and a path parameter alike, so a rejected argument always
costs a round trip.

It is tempting to close that gap locally: the schemas are on the contract object,
and `input` is the very Zod object the server validates with, so parsing it before
the call looks free. **It is not, and it fails in the direction that breaks
working code.** A call's arguments and the server's `input` are not the same
value, for two independent reasons.

An argument object is typed as the intersection of `params`, `input` and any
multipart fields, so `input` covers one factor of it. Parsed over the whole
object it silently strips the keys it does not own — or, being `.strict()`,
refuses them:

```ts
// params: { id }, input: z.object({ text }).strict()
contract.endpoints.update.input.safeParse({ id: 'item-1', text: 'hello' })
// → refused: unrecognized_keys: ["id"]     the server accepts this call
```

And on a query string or a multipart body the wire carries strings while the
caller holds live values, so a coercing schema answers differently on each side:

```ts
// input: z.object({ flag: z.coerce.boolean() })
api.list({ flag: false })
// local  safeParse({ flag: false })   → false
// server safeParse({ flag: 'false' }) → true      z.coerce.boolean()('false') is true
```

And a plain JSON body is not the safe exception it looks like, because it still
crosses `JSON.stringify`. A schema holding any type that does not survive that
round trip — `z.date()`, `z.map()`, `z.set()`, `z.bigint()`, `z.instanceof(...)`,
or `NaN` / `Infinity` inside a `z.number()` — agrees locally and refuses on the
server:

```ts
// input: z.object({ when: z.date() }), POST, no path params
check({ when: new Date() })   // accepted: a live Date
// server                     // refused: expected date, received string
```

This one fails in the safe direction — nothing valid is blocked — but "safe" is
about traffic, not about diagnostics. The check stays silent exactly where it
promised to speak: the refusal then arrives from the server, through a different
path and without the field names the local gate would have given. A gate that
lets through what it was added to catch is not a cheap gate, it is a quiet one.

One schema, one call, opposite answers — inside a single release, with no version
skew involved. Argument validation therefore stays on the server, which is the
only side that sees what was actually sent. A rejected argument costs a round
trip, and the refusal names every offending field.

An explicit contract `HEAD` operation is exposed like any other typed method.
Because HEAD endpoints are `rawResponse`, it resolves to the untouched
`Response`, giving the caller direct access to status and headers without JSON
parsing:

```ts
const response = await assets.head({ name: 'clip.mp4' })
console.log(response.headers.get('content-length'))
```

Each call takes one argument object. The client routes each field by the
contract:

- a **path param** (`:id`) is substituted into the URL,
- a named terminal wildcard (`/*filePath`) consumes that field and preserves its
  path segments (`{ filePath: 'a/b' }` → `/a/b`, not `/%2Fa%2Fb` or a query field),
- for `GET` / `DELETE`, the remaining fields become the **query string**
  (arrays become repeated keys),
- for `POST` / `PUT` / `PATCH`, they become the **JSON body**,
- a single `multipart.files` field is a `Blob` (web / Bun) or platform
  `FileDescriptor` (`{ uri, name, type }`, React Native / Expo); a multiple
  field is an array and is appended under the same form field name in order.
  The exported `MultipartFile` / `FileDescriptor` types let you annotate your
  own upload helpers.

### Per-call cancellation

Every endpoint callable exposes a `withOptions` method accepting required
`ClientRequestOptions`. The ordinary callable contains only contract arguments,
so it can be passed directly to callback APIs such as `react-query-kit` without
mistaking their callback context for StitchKit transport options.

**That safety has a cost worth knowing before it bites you.** `api.thing(args,
{ signal })` — the shape everyone reaches for first — is not an error: the second
argument is ignored, in silence, and the request runs to completion while the
caller believes it was cancelled or bounded. TypeScript refuses the extra
argument at a typed call site and says nothing at an untyped one, which is where
the mistake actually happens. Nothing can catch it at runtime **on the bare
callable**: probing its second argument is exactly what the callback safety above
forbids, since reading a foreign object's `signal` may execute someone else's
getter. So the rule is simply this — **per-call options only ever go through
`withOptions`**, and a cancellation that appears to do nothing is the first thing
to check.

`withOptions` itself is guarded, because there the count settles it without
reading anything. Its arity depends on the endpoint — one argument when there is
no contract input, two when there is — and a call carrying more throws a
`TypeError` naming the endpoint and the correct shape. That guard exists because
the silent version of this mistake is expensive: the options are dropped, the
request goes out uncancelled, the caller still receives `REQUEST_ABORTED`
(cancellation is decided from the signal it was handed, not from what the
transport did), and the server runs the operation to its own deadline. Every
symptom then points at the transport, and the investigation goes there.

```ts
const controller = new AbortController()

const pending = api.upload.withOptions(
  { file: selectedFile, title: 'Draft' },
  { signal: controller.signal },
)

controller.abort()
await pending
```

Caller cancellation and the endpoint/client timeout are composed; whichever
fires first owns the result. Both the bare-fetch and Ky-backed clients expose
the same client-only errors:

| Failure | `ApiError.code` | `status` |
|---------|-----------------|----------|
| arguments refused before sending | `VALIDATION_ERROR` | `0` |
| caller `AbortSignal` | `REQUEST_ABORTED` | `0` |
| endpoint/client timeout | `REQUEST_TIMEOUT` | `0` |
| other transport failure | `UNKNOWN_ERROR` | `0` |

`status: 0` is what separates a refusal made here from one made by the server:
the same `VALIDATION_ERROR` arrives with `400` when the server refused, and
`details.issues` is the same `{ path, code, message }` array either way, so one
rendering serves both. A refusal raised here is always a **rejection** — on both
transports, for every call shape — and it never reaches the server. The client
refuses this way for a missing path param, a missing scoped prefix key, a
non-flat field in a `GET` input, and a missing or invalid multipart file. → ADR
0148.

Abort and timeout do not emit `network_error` and are not retried. The same
options work for query, JSON, multipart and raw-response calls. A body call
also takes `onUploadProgress` — see [Upload progress](#upload-progress).

An injected transport failure is normalized to `UNKNOWN_ERROR` while its exact
object remains available as `ApiError.cause`. This is how a bounded adapter can
preserve facts the generic client cannot invent — for example a Unix transport's
`not-dispatched`, `possibly-dispatched` or `response-received` state. Never replay
an effect from `UNKNOWN_ERROR` alone; inspect the owned adapter's cause and retry
only when it proves that dispatch did not happen.

The same evidence survives when caller abort or the request deadline wins the
race: the public code remains `REQUEST_ABORTED` or `REQUEST_TIMEOUT`, while
the exact rejection produced by the transport remains in `ApiError.cause`.
That cause is internal diagnostic data — it is not included by JSON/string
rendering — so delivery state and trace metadata remain available without
putting transport payloads or credentials in a client-facing error.

For an endpoint without contract arguments, pass only the options object:

```ts
await api.health.withOptions({ signal: controller.signal })
```

### Deadline budget propagation

To avoid wasted work after a caller gives up, the client can opt into sending its remaining
monotonic budget as a relative integer millisecond header (`x-stitchkit-timeout-ms`,
`DEADLINE_BUDGET_HEADER`):

```ts
// Client-wide opt-in (applies to every call unless overridden with `propagateDeadline: false`):
const http = createHttpClient({ baseUrl: '/api', propagateDeadline: true })
await api.reports.generate.withOptions({ id }, { timeout: 5_000 })
await api.reports.generate.withOptions({ id }, { timeout: 5_000, propagateDeadline: false })

// Or opt in on a single call when the client keeps the default `propagateDeadline: false`:
await api.reports.generate.withOptions({ id }, { timeout: 5_000, propagateDeadline: true })
```

Deadline propagation is **explicit opt-in** (`false` by default) in both `createHttpClient` and
`createClient` (→ ADR 0337). Setting `config.timeout`, a contract endpoint's `timeout`, or a
per-call `timeout` bounds only the local client deadline and never adds `x-stitchkit-timeout-ms`
on the wire (avoiding unexpected CORS preflights against third-party origins or custom allowlists).
Precedence is symmetric across both client transports:
`options.propagateDeadline ?? config.propagateDeadline ?? false`. When enabled, each transport
retry recomputes the remaining budget before sending instead of replaying the original full
timeout. When an explicit `x-stitchkit-timeout-ms` header is already set on the request, the
client preserves it. On the server, `createHandler` / `createServer` clamps that budget against
the endpoint's declared `timeout` and exposes `ctx.remainingTimeoutMs?.(reserveMs?)` (see
[HTTP server](./server.md#inbound-deadline-budgets)).

### Upload progress

A call with a body can report it leaving:

> **In a browser or React Native, do not give the client its own `fetch` for
> a call you want counted.** Without one the count comes from
> `XMLHttpRequest` upload events; with one the body is streamed to it, which a
> browser may buffer (and report at once) and React Native refuses.

```ts
await api.recordings.upload.withOptions(
  { file, title: 'Take 3' },
  {
    signal,
    onUploadProgress: ({ sentBytes, totalBytes, attempt }) => {
      bar.value = sentBytes / totalBytes
    },
  },
)
```

- `sentBytes` counts bytes of the encoded body handed to the network — not
  bytes the server accepted. `totalBytes` is the encoded length, multipart
  boundaries included. The first report is `0`, values only grow, and the last
  one of an attempt equals `totalBytes`.
- A transport retry (`HttpClientConfig.retry`) counts again from `0` under the
  next `attempt`.
- Without the option nothing changes: the request takes the path it always did.
- A `GET`, `HEAD`, `DELETE` or streaming endpoint refuses the option with a
  `TypeError` at the call — it has no body to count, or a live response the
  browser route would buffer. A listener that throws does not fail the upload.

Fetch has no upload event, so the count comes from one of three routes, chosen
per call:

| Where the client runs | Route | What counts |
|---|---|---|
| Bun, Node, SSR, an injected `fetch`, a unix socket | the body is encoded once and sent as a stream of 64 KiB pieces with an exact `content-length` | a piece counts when the transport pulls it |
| a browser on its own fetch | `XMLHttpRequest`, handed the body as the client built it — the `FormData` itself, so the browser streams a file from disk; the same headers, credentials, errors, cancellation and timeout | `xhr.upload` progress events; a `FormData`'s `totalBytes` comes with the first one |
| React Native / Expo on its own fetch | the platform's `XMLHttpRequest`, handed the body as the client built it — the `FormData` itself, so a `{ uri, name, type }` file streams from disk; the same errors, cancellation and timeout | `xhr.upload` progress events; a `FormData`'s `totalBytes` comes with the first one |

The browser route exists because a streaming request body is not portable:
Chromium sends one only over HTTP/2 and Safari not at all. Two consequences of
XHR: `credentials: 'omit'` is refused (XHR cannot drop same-origin cookies),
and the response is read whole before the call resolves. An injected `fetch`
always takes the stream route — it owns the I/O, and a transport that buffers
the stream before sending reports the whole body at once.

React Native is recognised by `navigator.product === 'ReactNative'`. Its
credentials follow its own fetch: `include` and `omit` set `withCredentials`,
anything else keeps the platform default. An injected `fetch` there is refused
with a `TypeError` at the call: React Native cannot stream a request body, so
there is nothing to count.

On the stream route a counted body is encoded in memory once; the XHR routes
never read it, so a large file in a browser or a WebView costs no memory of the
page. A file larger than one request belongs in
[chunked uploads](#chunked-uploads), whose parts are sized for it.

### Injected delivery adapters

`ClientFetch` is the narrow composition seam for application-owned delivery.
The contract still owns operation identity, request serialization and response
validation; the adapter owns I/O, bounds and dispatch certainty:

```ts
import { type ClientFetch, createClient } from 'stitchkit'

const delivery: ClientFetch = async (input, init) => {
  // Fixed deployment destination and policy are chosen here, not by caller data.
  return boundedFetch(input, { ...init, signal: init?.signal })
}

const query = createClient(queryContract, {
  baseUrl: 'https://service.internal',
  fetch: delivery,
})
const work = createClient(requestWorkContract, {
  baseUrl: 'https://service.internal',
  fetch: delivery,
})
```

The same adapter accepts unrelated contract shapes without learning their DTOs
or operation inventory. `createClient` chooses method/path from the contract,
forwards `.withOptions(..., { signal })` and validates the response through the
endpoint's output schema. A caller payload cannot replace the configured base URL
or reserved operation path.

It does **not** filter your arguments down to the declared ones. Keys the contract
does not declare are consumed for the path where they belong there and otherwise
sent as they are — `api.list({ q: 'hello', note: 'internal' })` puts
`?q=hello&note=internal` on the wire, and the server drops `note` only because its
schema is not `.strict()`. Nothing was validated away on this side: pass the
object the contract declares, not a wider one it happens to contain.

Contract metadata describes an effect; it does not authorize one. Authentication,
scope and destination policy remain in the application/server boundary. A
response schema mismatch (after stripping unknown object keys) throws
`ApiError('RESPONSE_CONTRACT_MISMATCH')` with `retryable: false` and
`details.responseReceived: true` — it is never retried automatically by HTTP
transport retry or `apiErrorRetry` (`stitchkit/react`), and `implementRemote`
projects it as `502 RESPONSE_CONTRACT_MISMATCH` (`retryable: false`) rather than
`500 INTERNAL_SERVER_ERROR`. A timeout means the caller stopped waiting, not
that the remote effect did not run.

Published declarations are checked from a clean tarball under both bundler and
NodeNext resolution. The HTTP-only NodeNext proof uses `skipLibCheck: false` and
installs no Socket.IO peer. → ADR 0120.

### Many contracts at once

```ts
import { createClients } from 'stitchkit'

export const api = createClients({ users, posts, billing }, http)
await api.users.list()
await api.posts.create({ title: 'Hi' })
```

When contracts use different path-prefix rules, route the same registry by the
scope already declared in each contract. An array composes contracts with
different scopes into one logical namespace:

```ts
const api = createScopedClients(
  { auth: [publicAuth, authenticatedAuth], widgets },
  http,
  {
    public: {},
    user: {},
    tenant: {
      stripPrefixKeys: ['tenantId'],
      pathPrefix: ({ tenantId }) => `tenants/${tenantId}`,
    },
  },
)

await api.auth.login()
await api.auth.me()
await api.widgets.list({ tenantId: 't1' })
```

Every scope present in the registry needs a config. Unknown/missing scopes and
duplicate method names inside a composed namespace fail before a request runs.

`createClients` builds one typed client per contract from a registry — list the
contracts once, get the whole API typed. It accepts the same optional scoped
config as `createClient`, so a whole registry can share one resource prefix:

```ts
const tenantApi = createClients({ users, posts }, http, {
  stripPrefixKeys: ['tenantId'],
  pathPrefix: ({ tenantId }) => `tenants/${tenantId}`,
})
```

Every method now requires `tenantId`, and the callback sees it as a `string`.
The batch form delegates to the same single-contract client runtime, including
HTTP exposure filtering, multipart, raw responses and output validation.

## Chunked uploads

A file larger than one request goes as three calls of the application's own
contract — open, parts, finish — driven by `uploadInChunks` on the client and
held by `createChunkSpool` (`stitchkit/files`) on the server. The contract stays
the application's: its fields, its limits, what happens to the finished file.

```ts
// shared: one part size for both halves
export const CHUNK_BYTES = 4 * 1024 * 1024

// contract
init: {
  method: 'POST', path: '/uploads', desc: 'Open an upload',
  input: z.object({ uploadId: z.string(), totalBytes: z.number(), chunkCount: z.number(), name: z.string() }),
  output: z.object({ finished: Accepted.optional() }),
},
chunk: {
  method: 'PUT', path: '/uploads/:uploadId/chunks/:index', desc: 'Send one part',
  params: z.object({ uploadId: z.string(), index: z.coerce.number() }),
  multipart: { files: { bytes: {} } },
  output: z.object({ state: z.enum(['stored', 'repeated']) }),
},
finalize: {
  method: 'POST', path: '/uploads/:uploadId/finalize', desc: 'Assemble the file',
  params: z.object({ uploadId: z.string() }),
  output: Accepted,
},
```

```ts
// server
import { createChunkSpool } from 'stitchkit/files'

const spool = createChunkSpool({
  directory: env.UPLOAD_SPOOL_DIR,
  chunkBytes: CHUNK_BYTES,
  maxFileBytes: 1024 * 1024 * 1024,
  meta: z.object({ name: z.string() }),
})

implement(contract, {
  init: async ({ input, ctx }) => {
    const done = await findFinished(input.uploadId) // the app's own record
    if (done) return { finished: done }
    await spool.open({ owner: ctx.user.id, ...input, meta: { name: input.name } })
    return {}
  },
  chunk: async ({ params, files, ctx }) => ({
    state: await spool.put({ owner: ctx.user.id, ...params, bytes: files.bytes }),
  }),
  finalize: async ({ params, ctx }) => {
    const key = { owner: ctx.user.id, uploadId: params.uploadId }
    const file = await spool.assemble(key) // file.stream(), file.chunkPaths, file.meta
    const accepted = await store(file)
    await spool.discard(key)
    return accepted
  },
})
```

```ts
// client — Bun, Node, a browser or React Native
import { uploadInChunks } from 'stitchkit'

const accepted = await uploadInChunks({
  file,
  chunkBytes: CHUNK_BYTES,
  signal,
  onProgress: ({ sentBytes, totalBytes }) => draw(totalBytes ? sentBytes / totalBytes : 1),
  init: async (start, options) => {
    const opened = await api.uploads.init.withOptions({ ...start, name: file.name }, options)
    return opened.finished ? { finished: opened.finished } : undefined
  },
  chunk: (part, options) => api.uploads.chunk.withOptions(part, options),
  finalize: (upload, options) => api.uploads.finalize.withOptions(upload, options),
})
```

The rules the two halves share:

- **The client mints the upload id** (default `crypto.randomUUID()`, fresh per
  call), so a repeated `init` is the same upload. The spool keys it by `owner`
  too — the same id from another owner is another upload. To resume after the
  app restarts instead of sending the file again, pass a stable `uploadId` —
  the id of the app's own job or attempt.
- **The file is anything with `size` and `slice(start, end)`** (`ChunkSource`).
  A `Blob` is one; so is a platform file that is not a DOM `Blob`, such as an
  Expo `File`, passed without a cast. A part's `bytes` is what `slice`
  returns, so the part call hands it to the client as the multipart file.
- **A part is idempotent.** The spool keeps a size+sha256 receipt per index:
  the same bytes again answer `'repeated'`, other bytes `UPLOAD_CONFLICT`
  (409). So the driver repeats `init` and a part on a failure that may pass — no
  answer (network, timeout), `429`, `5xx`, an error its server marked `retryable` —
  up to `retries` times (default 3) with a doubling pause from `retryDelayMs`
  (default 1 s). A refusal is final. When the three calls go over a transport of your
  own, say which of its errors may pass: `isRetryable: (error) => error instanceof LinkLost`.
  It replaces this rule, and a cancelled upload is not repeated whatever it says.
- **An empty file is `init` and `finalize` without a part**: `chunkCount` is `0`,
  and the assembled stream ends at once. Refuse it in `init` if your product
  has no use for one.
- **`finalize` is never repeated.** After it the application owns the file and
  the parts are gone; a lost answer is recovered by `init` returning
  `{ finished }`, which the driver hands back without sending a byte.
- **Cancellation is checked between parts**, so a cancelled upload never
  reaches `finalize`.
- **`concurrentParts` sends several parts side by side**, one by default. Each
  part is repeated on its own, and `finalize` waits for all of them. A part that
  fails for good stops the others, so pass `options.signal` on to your call. The
  file is still read in order, for example to hash it on the way. The spool
  takes parts in any order; a server of your own has to do so too.
- **Every part but the last is exactly `chunkBytes`** and `chunkCount` must add
  up; the spool refuses anything else with a 4xx `AppError`
  (`ChunkSpoolErrorCode`), which a handler can let through as the client's
  typed error. An application that maps error codes onto its own must map
  these too — `isChunkSpoolErrorCode` / `CHUNK_SPOOL_ERROR_CODES` from
  `stitchkit/files` — or a refusal reaches its client as an unknown 500.
- **Progress counts file bytes**, inside a part too — the driver passes
  `onUploadProgress` into the part call, so the [upload
  progress](#upload-progress) route of the client applies. A repeated part
  counts again from its start; with several `concurrentParts` the number waits
  there instead and never goes back.
- The first writer of a part wins across processes: its data file is named by
  its hash and its receipt is published by an exclusive link. `sweep()` removes
  uploads untouched for `staleAfterMs` (default 24 h); run it on a schedule.

Part size is a latency decision: every part costs a round trip, so on a
200 ms link a smaller part buys smoother progress at the price of a slower
upload. `concurrentParts` takes most of that price back, and holds as many parts
in memory at once.

## Calls that never got an answer

A connection that drops after the request left and before an answer came — a host process that
restarted, a reset loopback socket — leaves the caller not knowing whether the call ran. A response
of any status is an answer and is never repeated. A network failure is repeated only when sending the
call twice is safe, using explicit `idempotent` first and then the single canonical
`isReadOnlyOperation` rule shared with MCP `readOnlyHint` and CLI refused views
([MCP & agents → `readOnlyHint`](./mcp-and-agents.md#saying-which-tools-only-read--readonlyhint)):

| endpoint | repeated after a network failure |
| --- | --- |
| `idempotent: true` | yes, whatever the method or `effect` |
| `idempotent: false` | never, even a `GET` or `effect: 'read'` |
| `effect: 'write'` (with `idempotent` unset) | never, even a `GET` / `HEAD` |
| `tool.annotations.readOnlyHint: false` or `destructiveHint: true` (with `idempotent` unset) | never, even a `GET` / `HEAD` |
| `effect: 'read'` or `tool.annotations.readOnlyHint: true` (with `idempotent` unset) | yes, even on `POST` |
| `GET` / `HEAD` (with `idempotent`, `effect` and hints unset) | yes |
| any other method (with `idempotent`, `effect` and hints unset) | never |

Both clients read the rule from the endpoint itself: the bare `createClient(contract, { baseUrl })`
repeats up to `retry.limit` times (default 2) with a short doubling pause, and a client on
`createHttpClient` passes the resolved replay flag (`true` / `false`) to its own transport retry
while leaving ordinary unflagged `GET`/`HEAD` and non-`GET`/`HEAD` endpoints to respect
`createHttpClient({ retry: { methods } })`. A call that is not
repeated fails with the network error, and its outcome is unknown: the server may have run it.
Declare `idempotent: true` on a write that is safe twice — a `PUT` of a whole value, a delete, a
write keyed by an idempotency key — and it survives a restart of the server it talks to.

A `fetch` of your own may know that the same call would fail again, because it was refused before it left.
It says so with a field of its own on the error it throws, `retryable: false`:

```ts
throw Object.assign(new Error('This machine may not be called'), { retryable: false })
```

Such a call is sent once, on both clients. The `ApiError` you get has `retryable: false` too and your error
in its `cause`, so `apiErrorRetry`, a live feed and a chunked upload do not repeat it either. Leave the field
out for what may pass by itself, such as a machine that is away: a live feed then goes on trying. Only `false`
is read. A write is never repeated because of it.

## Static JSON POST SDKs

Use `createJsonPostClients` from `stitchkit/http` when an SDK needs a second positional
argument for cancellation. Ordinary client methods still ignore a callback's extra
arguments. This factory uses the same scoped registry and dispatches through the original
`withOptions`. Each adapter invocation sees the exact endpoint, wire input and signal.

```ts
import { createJsonPostClients, type ClientConfig, type JsonPostClients } from 'stitchkit/http'
import { registry } from './contracts'

export function sdk(config: ClientConfig): JsonPostClients<typeof registry> {
  return createJsonPostClients(registry, config, { account: {}, admin: {} }, async op => {
    if (op.namespace === 'account' && op.name === 'grants') {
      const { limit } = op.endpoint.input.parse(op.input)
      if (limit > 100) throw new Error('Choose a smaller page')
      return op.call({ limit })
    }
    try {
      return await op.call()
    } catch {
      throw new Error('Request failed')
    }
  })
}
```

In this example `account.grants` takes `z.object({ limit: z.number().default(20) })`.
Both `account.grants()` and `account.grants({}, { signal })` work. A required wire
field stays required. Narrow the operation before replacing the input with `op.call(wire)`.

For one policy across different methods, prepare the call inside the operation. For
example, a page method can default `limit` to 20 while an item method requires a string
`id`. The same adapter handles both without dispatching on the name.

```ts
import type { JsonPostAdapter } from 'stitchkit/http'

const checked: JsonPostAdapter<typeof registry> = async op => {
  const prepared = await op.prepare()
  if (!prepared.success) throw new Error('Invalid input')
  return prepared.call()
}
```

`prepare()` runs the input schema's `safeParseAsync` once if present. It sends nothing.
On failure, `prepared.error` is the Zod error and there is no call. On success,
`prepared.call()` takes no arguments and forwards the parsed value with the original
signal. Aborting before dispatch still prevents a request. The server validates as usual.

TypeScript permits preparation when every possible parsed value fits that method's
wire input. Narrow a mixed registry first. For example, if the schema turns a string into
a number, use `op.call()` to forward the original string. Type compatibility alone cannot
prove that a transform is safe to repeat on the server. Use preparation only for schemas
that accept their own normalized JSON.

The adapter decides whether to parse, reject, forward, retry or redact errors.
Each `call()` invokes the underlying
`withOptions` once. The transport's cancellation and retry policies still apply.
`call(wire, { signal })` replaces the original arguments. Only `signal` is exposed.
Use an object for the wire input. A top-level array is not a request argument object.
Keep the named return type on an exported SDK to avoid expanding the registry in its declarations.

Give each contract scope a configuration. A static `pathPrefix` is allowed. Bound
arguments, dynamic prefixes and stripped keys are refused. Arrays compose a namespace,
and methods hidden from HTTP stay hidden. The factory refuses an HTTP operation with
path parameters (including inferred ones), multipart, streaming, raw body, raw response
or a method other than POST. Group these operations separately and use the ordinary client.

## Contract URL builders

Browser-native consumers such as `<img src>`, downloads and navigation need a
URL, not a fetched response. `createUrlBuilder` derives those URLs from the same
contract path planner used by both typed-client transports:

```ts
import { createScopedUrlBuilders, createUrlBuilder, createUrlBuilders } from 'stitchkit'

const mediaUrls = createUrlBuilder(media, http, {
  stripPrefixKeys: ['tenantId'],
  pathPrefix: ({ tenantId }) => `tenants/${tenantId}`,
})

const src = mediaUrls.file({
  tenantId: 't_123',
  fileId: 'f_456',
  thumbnail: true,
})

// Body and multipart fields are intentionally absent: only the URL-bound
// params are accepted by URL functions.
const formAction = mediaUrls.replace({ tenantId: 't_123', fileId: 'f_456' })
const beaconUrl = mediaUrls.track({ tenantId: 't_123' })

const urls = createUrlBuilders({ media, exports }, http)
```

When contracts use different dynamic prefixes, route the registry by the same
literal `contract.meta.scope` model as `createScopedClients`:

```ts
const urls = createScopedUrlBuilders(
  {
    assets: publicAssets,
    media: [tenantFiles, tenantMetadata], // one composed namespace
  },
  http,
  {
    public: {},
    tenant: {
      stripPrefixKeys: ['tenantId'],
      pathPrefix: ({ tenantId }) => `tenants/${tenantId}`,
    },
  },
)

urls.assets.logo()
urls.media.file({ tenantId: 't1', fileId: 'f' })
```

Every reachable scope needs a config. A missing config or duplicate method in a
composed namespace fails while the registry is built; URL generation itself
continues to use the same request planner as `createClient`.

Every HTTP-exposed endpoint appears on a URL builder, including body, multipart
and raw-response operations. Path and scoped-prefix keys are consumed by the
path. `GET` and `DELETE` input becomes the query string, including repeated keys
for arrays; body-method input and multipart files are not URL arguments and are
never serialized into the URL. Passing such a field through an untyped boundary
fails before a URL is returned.

Building a URL is synchronous and performs no request, auth event, header
resolution or output validation. A `ConfiguredHttpClient` created by
`createHttpClient` supplies its base URL; custom transports can pass an explicit
`{ baseUrl: 'https://api.example.com' }` instead. Relative bases produce relative
URLs.

## `ApiError`

On native Bun, both client paths disable Bun's separate socket idle timer while preserving
the framework deadline and caller signal. A long declared deadline therefore remains the
request policy. Explicit or patched fetch implementations, including Next, keep their own
transport behavior; Node and browsers receive no Bun-specific fetch options. Raw responses
and contract streams retain their existing header timeout and caller-owned body lifetime.
See [Bun's idle timeout contract](https://bun.sh/reference/globals/BunFetchRequestInit/timeout).

A non-2xx response is thrown as an `ApiError`:

```ts
import { ApiError } from 'stitchkit'

try {
  await api.get({ id: 'missing' })
} catch (err) {
  if (ApiError.is(err)) {
    err.code     // 'NOT_FOUND'
    err.status   // 404
    err.message  // 'Note not found'
    err.details  // structured details, if any
    err.hint     // optional hint
    err.retryable // optional explicit recommendation, true or false
    err.traceId  // x-request-id — correlate this failure with backend logs
    err.cause    // concrete injected transport failure, when delivery failed
  }
}
```

`traceId` is present when the server returned `x-request-id`. A network error,
timeout or abort without an HTTP response cannot carry one. Cross-origin
browser code can read it through StitchKit's default CORS expose list; a custom
`cors.exposeHeaders` policy must keep `x-request-id` exposed.

The error model is shared with the server — see [Auth & errors](./auth-and-errors.md).

`retryable` preserves an explicit boolean in the server error envelope; an absent declaration
remains absent. What a server says there does not change the HTTP transport retry policy; what
[a `fetch` of your own](#calls-that-never-got-an-answer) says does. The existing
seventh constructor argument remains `ErrorOptions`, including `cause`; the optional
retryability argument is eighth. Closed error/frame schemas must accept the new optional
field before their producer declares it.

### Read a refusal the operation declared

When an endpoint declares `refuses` ([Auth & errors](./auth-and-errors.md#the-codes-an-operation-refuses-with)),
every client method carries `refusal(error)`. It returns the rejection as one of
that operation's refusals — `code` narrowed to the declared codes plus the
framework codes (`STITCH_ERROR_STATUS`) and the client's own (`CLIENT_ERROR_CODES`),
`details` typed by the declared code's schema — or `undefined` for anything else:

```ts
try {
  await api.sleep({ id })
} catch (error) {
  const refusal = api.sleep.refusal(error)
  switch (refusal?.code) {
    case 'NOT_IDLE':
      return showBusy()
    case 'MIN_AWAKE':
      return showMinimum(refusal.details.minimum) // number, from the schema
    case 'REQUEST_TIMEOUT':
      return retryLater()
  }
  throw error
}
```

`undefined` covers an error that is no `ApiError`, a code the operation did not
declare (a newer server, another vocabulary) and details its schema refuses — the
client never hands back a type the value does not have. Comparing with a code the
operation did not declare does not type-check. An endpoint without `refuses` still
reads the framework and client codes.

## Which contract does the server speak

A client is built from one version of a contract and a server from another
whenever the two are deployed separately. Three facts then look alike unless
they are told apart: the server has no such operation, the operation ran and
found nothing, and the field is simply absent.

**An operation the server cannot route is `UNKNOWN_OPERATION`.** A server
answers an unmatched route with `404 UNKNOWN_OPERATION`
(`details: { method, path }`), never `NOT_FOUND` — that code is a handler
saying its object does not exist. A contract client adds the operation it was
calling, and reads the router's `405` for its own call the same way, because it
always calls with the method its contract declares. The router's `405` carries
`details: { method, path, allow }`; a `METHOD_NOT_ALLOWED` a handler throws
itself has no `allow` list and stays `METHOD_NOT_ALLOWED`.

```ts
try {
  await api.search({ query })
} catch (error) {
  if (error instanceof ApiError && error.code === 'UNKNOWN_OPERATION') {
    // error.details.operation === 'records.search' — this server predates it
  }
}
```

**The fingerprint says so before the call.** `contractFingerprint(contracts)`
(`stitchkit/contract`) is a synchronous digest of the operations HTTP carries —
method, route and the JSON Schemas of params, input, output and stream item —
with one digest per operation under `operations['prefix.key']`. It is the same
value in every process and runtime. A server answers its own through an
ordinary contract it mounts by choice, and a client reads both sides in one
call, over HTTP or a Unix socket alike:

```ts
// server: the list to mount, with the identity of exactly that list
import { withContractIdentity } from 'stitchkit/server'
createServer({ services: withContractIdentity(services) })

// client (`stitchkit/http` exports the same function for React Native/Hermes)
import { readContractIdentity } from 'stitchkit'
const { client, server } = await readContractIdentity(contracts, config)
if (server === undefined) {
  // the server does not answer its identity: it predates it or did not mount it
} else if (server.operations['records.search'] === undefined) {
  // this server has no `records.search`
} else if (server.operations['records.get'] !== client.operations['records.get']) {
  // `records.get` has another schema there: a missing field may be "not sent yet"
}
```

Both fingerprints arrive as a value; a difference never throws. StitchKit
computes the two identities and compares nothing — what a mismatch means is the
application's decision. The client's fingerprint is computed locally and is not
sent to the server. The identity operation is public and lists operation names,
which is why it is mounted explicitly. Routing alone cannot always tell the
cases apart — a new `GET /records/search` reaches an older server's
`GET /records/:name` and comes back `NOT_FOUND` — so a client that must know
reads the fingerprint rather than inferring from a refusal.

What the fingerprint covers is what constrains a value. An endpoint's `desc`, a
field's `.describe()` or `.meta()` annotations, and the order of an object's
fields do not move it; a type, a constraint, a required field, a method or a
route does. It does not cover a stream's wire framing or format, `multipart`,
`rawResponse` and `contentType`, and it cannot tell apart types JSON Schema has
no word for — a `Date` and a `bigint` both read as "anything". Two different schemas registered
under one `.meta({ id })` are refused by Zod's own conversion, here as in OpenAPI. The digest
identifies, it does not authenticate: it is not a cryptographic hash.

## Auth events

The HTTP client emits events your app can react to globally:

```ts
const unsubscribe = http.subscribe((event) => {
  if (event.type === 'unauthorized') redirectToLogin()  // a non-suppressed 401
  if (event.type === 'network_error') showOfflineBanner()
})

http.logout()            // mark logged out — suppresses further unauthorized events
http.resetLogoutState()  // clear it after a fresh login
```

## Server-side rendering

For SSR, forward the incoming request's cookies so the API call runs as the
logged-in user:

```ts
http.setServerContext(request.headers.get('cookie') ?? '')
```

## A bare fetch client

If you do not need cookie auth, retry or the event stream, pass a plain config
instead of an `HttpClient` — `createClient` then builds a minimal `fetch`-based
client:

```ts
const api = createClient(users, {
  baseUrl: 'https://api.example.com',
  headers: () => ({ Authorization: `Bearer ${token()}` }),
  onError: (status, body) => console.warn(status, body),
})
```

## `ContractClientConfig` — per-tenant / resource-scoped clients

`createClient` takes an optional **third** argument that prepends a dynamic
segment to every URL — the client half of a multi-tenant API
([Route groups → param prefixes](./server.md#param-prefixes-resource-scoped-paths)):

```ts
interface ContractClientConfig {
  /** Prepended to every request URL. A function is called per request with the
   *  call's argument object, so the prefix can depend on the arguments. */
  pathPrefix?: string | ((args: { [K in ConsumedKey]: string }) => string)
  /** Argument keys consumed by `pathPrefix` — stripped from the query/body so
   *  they are not also sent there (the endpoint's own path `:params` are
   *  stripped automatically; list any *extra* keys here). */
  stripPrefixKeys?: string[]
  /** Arguments given once for every call — see "Bound arguments" below. */
  bound?: Record<string, unknown>
}
```

A per-tenant client — `tenantId` goes into the URL, not the body:

```ts
const widgets = createClient(widgetsContract, http, {
  stripPrefixKeys: ['tenantId'],
  pathPrefix: ({ tenantId }) => `tenants/${tenantId}/`,
})

widgets.list({ tenantId: 't_123' })            // GET  /tenants/t_123/widgets
widgets.create({ tenantId: 't_123', name: 'A' }) // POST /tenants/t_123/widgets  body: { name }
```

"Keys it consumes" = a key the `pathPrefix` function reads (here `tenantId`).
List it in `stripPrefixKeys` so it lands in the URL **and is removed from the
query/body** — otherwise it would be sent twice. Endpoint path `:params` are
stripped for you; only extra prefix keys need listing.

### Bound arguments

A client that always calls with the same value — a site that knows its `slug` for the whole page
load, a tenant-scoped service — states the value once in `bound`. The key leaves the arguments of
every method, in the type and at the call, and a method whose every argument is bound is called
with none:

```ts
// site contract: GET /:slug/session, GET /:slug/courses/:courseSlug, POST /:slug/orders { item }
const site = createClient(siteContract, http, { bound: { slug } })

site.session()                  // GET  /api/site/acme/session
site.course({ courseSlug })     // GET  /api/site/acme/courses/intro
site.order({ item: 'book' })    // POST /api/site/acme/orders   body: { item }
site.session.withOptions({ signal })
site.course({ slug, courseSlug }) // type error: `slug` is not an argument any more
```

- The value travels where the caller's argument would: a path parameter, a key `pathPrefix`
  consumes, a query parameter of a `GET` / `DELETE`, a body or multipart field.
- An endpoint receives a bound key only if it declares it — as a path parameter, a prefix key, or a
  field of its `params` / `input` object schema. A bound `lang` reaches the operations whose input
  has `lang` and is not added to the others.
- A bound value wins over the same key passed by an untyped caller.
- `createClients`, `createScopedClients` (per scope), `createUrlBuilder`, `createUrlBuilders` and
  `createScopedUrlBuilders` take the same option. A URL builder binds what a URL carries: path and
  prefix keys, and the input of a `GET` / `DELETE`.
- Write the object in place (`{ bound: { slug } }`): the keys are read from its type, so a value
  typed `Record<string, string>` names no key and binds nothing in the types.

## React data layer

stitchkit does not ship a hook engine. Pair the typed client with
[`react-query-kit`](https://github.com/liaoliao666/react-query-kit) — wrap the
client methods directly:

```ts
import { createQuery, createMutation } from 'react-query-kit'
import { api } from './api'

export const useUsers      = createQuery({ queryKey: ['users'], fetcher: () => api.list() })
export const useCreateUser = createMutation({ mutationFn: api.create })
```

Generated methods intentionally keep their ordinary call signature limited to
contract variables. Use `api.create.withOptions(variables, { signal })` only for
an imperative call that needs per-request cancellation.

### Cursor pagination

For a cursor-paginated list, `createCursorQuery` is the canonical helper:

```ts
import { createCursorQuery } from 'stitchkit/react'
import { api } from './api'

export const useFeed = createCursorQuery({
  queryKey: ['feed'],
  endpoint: api.feed,     // the contract method
})
```

It injects `cursor` from the page param and bakes in `getNextPageParam` /
`initialPageParam` — an infinite hook is just `queryKey + endpoint`. The page
size is the server's call (the contract's `limit` default); the client never
sends one. The result keeps the full `react-query-kit` surface (`.getKey()`,
`useSuspenseInfiniteQuery`, every option). The endpoint must return the
`{ items, nextCursor }` envelope — see [Contracts → pagination](./contracts.md#pagination).

## Contract-first streams

When an endpoint declares `stream`, `createClient` returns a schema-derived
owned iterator rather than an untyped `Response`:

```ts
const Progress = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('line'), text: z.string() }),
  z.object({ kind: z.literal('complete'), count: z.number().int() }),
])

const contract = defineContract({ prefix: 'reports' }, {
  watch: {
    method: 'GET', path: '/:id/watch', desc: 'Watch one report',
    params: z.object({ id: z.string() }),
    stream: {
      item: Progress,
      format: 'ndjson',                 // default; `sse` is also supported
      maxFrameBytes: 64 * 1024,         // default 256 KiB
      terminal: z.object({ kind: z.literal('complete') }).loose(),
    },
  },
})

const stream = await createClient(contract, http).watch({ id: 'r-1' })
for await (const item of stream) console.log(item) // inferred from Progress
```

The iterator validates every frame and item. Normal completion requires the
wire `end` frame and, when declared, at least one matching terminal item; EOF is
`STREAM_TRUNCATED`, and a missing terminal is `STREAM_TERMINAL_MISSING`.
`return()`/`break`, caller abort, producer failure and optional `lifetimeMs`
converge on the request operation. See the
[server half](./server.md#contract-first-streams). → ADR 0117.

The request deadline bounds the wait for response headers. Once headers arrive,
that timer is cleared, while the caller signal remains attached to the response
body until it ends or is cancelled. This is the same for a Fetch-config client,
`createHttpClient`, the Bun-only `unix` convenience and an injected portable
Unix transport. Cancelling a quiet stream therefore releases its server source
and transport connection instead of only settling the local iterator.

A stream is read from any response whose `body` has `getReader()`, not only from
the global `Response` class: a `fetch` of another runtime — `expo/fetch` in
React Native, which answers with its own `FetchResponse` — streams the same way.
A response without a readable body is refused with `Streaming endpoint did not
return a Response`.

An established NDJSON protocol may keep its item schema as the complete wire
frame. This mode requires a terminal item because an unwrapped response has no
separate safe error/end envelope:

```ts
stream: {
  item: Progress,
  framing: 'item',
  completion: 'terminal',
  terminal: z.object({ kind: z.literal('complete') }).loose(),
  finalLine: 'require-newline',
}
```

The matching terminal item ends the operation. Before `next()` returns that
item, the client aborts the owned request and cancels its body reader; trailing
frames are not read. EOF first is `STREAM_TERMINAL_MISSING`. The defaults remain
`framing: 'envelope'`, `completion: 'stream-end'` and `finalLine: 'allow'`.
→ ADR 0126.

## SSE

For a streaming endpoint, consume the response with `parseSSE`:

```ts
import { parseSSE } from 'stitchkit'

const res = await fetch('/api/chat/stream', { method: 'POST', body })
for await (const event of parseSSE(res)) {
  console.log(event.data)
}
```

The server side is [`streamSSE`](./server.md#sse-streaming), or
[`sseRoute`](./server.md#long-lived-subscriptions) for a subscription that stays
open. One line is bounded by `maxLineBytes` (default 1 MiB), UTF-8 is decoded
strictly and malformed input throws. Supply `onParseError` only when
skip-and-report is an explicit application policy.

## NDJSON

`parseNDJSON` reads a newline-delimited JSON body — the client half of
[`ndjsonRoute`](./server.md#long-lived-subscriptions):

```ts
import { parseNDJSON } from 'stitchkit'

const subscription = new AbortController()
const res = await fetch('/api/events/subscribe', { signal: subscription.signal })
for await (const event of parseNDJSON(res)) {
  console.log(event)
}

// ...to unsubscribe:
subscription.abort()
```

**Use the `AbortController` for a subscription.** Leaving the loop with `break`
cancels the body, and on a stream that ends that is enough — but it is not a
reliable way to tell the *server* you are gone: measured against Bun today, the
source stayed alive for seconds after a client-side cancel. Aborting the request
reaches [`context.signal`](./server.md#long-lived-subscriptions) on the other
end at once, which is what actually ends the work.

**Blank lines are skipped**, and that is the contract rather than a
convenience: a long-lived stream must send something while it is idle or
intermediaries drop it, and an empty line is the natural pulse for this framing.
Writing the rule down on both sides is what stops it being a verbal agreement —
the server's keep-alive and the reader's skip are one decision with two
implementations. One line is bounded by `maxLineBytes` (default 1 MiB), UTF-8 is
decoded strictly and malformed input throws. Passing `onParseError` explicitly
selects tolerant skip-and-report behaviour.

Set `finalLine: 'require-newline'` when the final newline is part of the
protocol's truncation proof. The default `allow` continues to accept one valid
final JSON document without a newline.

### Any byte source

`parseNDJSON` (and `parseSSE`) read more than a `Response`: a `ReadableStream<Uint8Array>`
(a fetch body, a Bun child's `stdout`) or any `AsyncIterable<Uint8Array>` (a Node child's
`stdout`). `signal` stops reading and cancels or returns the source:

```ts
import { parseNDJSON } from 'stitchkit'

const child = Bun.spawn(['worker'], { stdout: 'pipe' })
for await (const progress of parseNDJSON(child.stdout, {
  maxLineBytes: 64 * 1024,
  finalLine: 'require-newline',
})) report(progress)
```

A source that hands over bytes through a callback — a `Bun.listen` or `Bun.connect` socket's
`data` handler — uses `createNDJSONDecoder`, the same reader driven by pushes:

```ts
import { createNDJSONDecoder } from 'stitchkit'

const decoder = createNDJSONDecoder<ControlRequest>({ maxLineBytes: 16 * 1024 })
Bun.listen({
  unix: socketPath,
  socket: {
    data(socket, bytes) {
      for (const request of decoder.push(bytes)) handle(socket, request)
    },
  },
})
```

Use one decoder per connection. Lines are split in bytes and decoded only once complete, so a
character split across chunks is never torn. A line that crosses `maxLineBytes` throws
`StreamLineLimitError` (`limitBytes`, `lineBytes`) at the chunk that crossed it: the reader
retains at most the limit, however long the line. With `finalLine: 'require-newline'`, a source
that ends inside a line throws `StreamTruncatedLineError` (`lineBytes`) instead of yielding the
fragment as a value — the right policy for a socket or a child process, where a missing newline
means the writer died. Both errors extend the `RangeError` / `SyntaxError` they replace, and
both are exported from `stitchkit` and `stitchkit/http`, so a React Native client checks a contract
stream's failure without importing the root entry.

A program that only reads takes `parseNDJSON`, `createNDJSONDecoder`, `parseSSE`, `readBoundedBody` and
these errors from `stitchkit/streams`. They are the same functions, without the client and Zod.

## Reading a body up to a byte limit

`readBoundedBody` (from `stitchkit` or `stitchkit/http`) reads a request or response body, a
`ReadableStream<Uint8Array>` or any `AsyncIterable<Uint8Array>`, and never reads past
`maxBytes` plus one chunk. Whoever owns the boundary picks the two errors, so a body that is too
large and a read that was cancelled stay different outcomes:

```ts
import { readBoundedBody } from 'stitchkit'

const bytes = await readBoundedBody(request.body, {
  maxBytes: 64 * 1024,
  signal: request.signal,
  limitError: (observedBytes) => new PayloadTooLarge(observedBytes),
  abortError: (reason) => new ClientGone({ cause: reason }),
})
```

- The source is cancelled when the limit is crossed and when `signal` aborts. A read that never
  settles does not hold the call after an abort, and an abort is honoured before the first read
  (even for a `null` body).
- A body of exactly `maxBytes` is read; one more byte calls `limitError` with the bytes seen so far
  (the chunk that crossed the limit included).
- A `null` body, such as a request without one, is an empty result.
- Without `abortError` the signal's own reason is thrown.
- `maxBytes` is a positive safe integer.

## Resumable streams

A stream that survives a dropped connection needs four things beyond opening it:
re-open, back off before retrying, resume from where it stopped rather than
restart, and stop for good on a terminal item. `resumableIterator` owns those
four; your code keeps every decision that is about your data.

```ts
import { resumableIterator } from 'stitchkit'

for await (const event of resumableIterator<Event, string>({
  async open(cursor) {
    const url = cursor ? `/api/events?after=${cursor}` : '/api/events'
    return parseNDJSON(await fetch(url, { signal }))
  },
  advance: (event) => event.id,          // what "where it stopped" means
  isTerminal: (event) => event.done,     // which item ends the stream
  retry: { minDelayMs: 500, maxDelayMs: 30_000, jitter: 0.5 },
  signal,
  onAttempt: ({ number, delayMs, error }) => log.warn({ number, delayMs, error }),
})) {
  render(event)
}
```

`open` receives the cursor produced by the last **delivered** item, so a source
that fails after three items re-opens after the third, not from the beginning.
A source that simply ends without a terminal item is treated as a dropped
connection — that is the case a hand-written loop usually mistakes for
completion, and it is why the stream stops resuming.

**Jitter is not a detail.** Without it every consumer that lost the same server
retries at the same instant and the fleet arrives together on a server that has
just come back. The randomisation only ever *shortens* a delay, so `maxDelayMs`
stays a real ceiling. `createBackoff({ minDelayMs, maxDelayMs, jitter })` is the
same policy as a standalone value — `next()` and `reset()` — when you need the
delays without the iterator.

A delivered item resets the backoff, so a stream that reconnects, works for an
hour and drops again starts its next retry at `minDelayMs` rather than the
ceiling it reached last time. Aborting the signal ends the iteration promptly,
including in the middle of a wait.

## Operations belong to a login lifetime

Use `createSessionScope` when a client can log out or switch accounts. The scope is
host-owned and context is immutable. Replace it for **every** login, even to the
same account. Capture once for an entire compound operation:

```ts
import { createClient, createSessionScope } from 'stitchkit'

const sessions = createSessionScope<{ accountId: string }>()
const operation = sessions.replace({ accountId: 'account-a' })
const client = createClient(contract, {
  baseUrl,
  fetch: operation.bindFetch(fetch, () => ({ Authorization: tokenFor(operation) })),
})
const value = await operation.run(() => client.read())
operation.deliver(() => applyResult(value))
```

Capture before the first request, keep the same operation for a second request or
one explicitly allowed auth retry, and guard the **actual** final transport send
or local state change. An async delivery callback needs another check after its
await; `deliver` itself is synchronous. Guard error delivery too. Cancellation is
additional protection and cannot undo server effects. `SessionExpiredError` means
discard the stale operation, not refresh a new user's credentials. For raw/stream
responses, guard each consumed chunk and final delivery; `run` returning a stream
does not mean its future contents have been consumed.

`createSessionCredentials({ scope, refresh, storage, refreshAhead, onEvent })` coordinates
the same scope. `login(context, credentials)` creates a generation, `restore()` reads
`storage.read()` on startup (`present`, `absent`, or `unreadable` — never clearing storage or
scope when a keychain/store read fails), `read(operation)` resolves only that generation's
credentials, and concurrent `refresh(operation)` calls share one flight. Passing
`refresh(operation, { rejected })` after a late `401` returns the current credentials without
rotating again when another refresh already replaced them.

Enable proactive refresh with `refreshAhead` and compute expiry from `expires_in` in local
clock milliseconds at receipt time (avoiding clock-skew traps from a server's `exp`). If you
only hold a JWT, decode its payload `exp * 1000` in three lines:

```ts
import { createSessionCredentials, createSessionScope } from 'stitchkit'

interface Credentials {
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiresAt: number // Date.now() + expires_in * 1000 when issued
}

const scope = createSessionScope<{ accountId: string }>()
const auth = createSessionCredentials({
  scope,
  refreshAhead: {
    expiresAt: (credentials) => credentials.expiresAt, // or null when unknown
    leadMs: 60_000,
    cooldownMs: 30_000,
  },
  refresh: async (credentials, signal) => {
    const res = await postRefresh(credentials.refreshToken, { signal })
    return {
      accessToken: res.accessToken,
      refreshToken: res.refreshToken,
      expiresAt: Date.now() + res.expiresIn * 1000,
    }
  },
  storage: {
    read: () => keychain.read(),
    write: (session, credentials) => keychain.write({ session, credentials }),
    clear: () => keychain.clear(),
  },
  onEvent: (event) => {
    if (event.type === 'refresh-rejected') void auth.logout()
  },
})

// Startup: distinguish unreadable storage from an absent session.
const restored = await auth.restore()
if (restored.status === 'present') startApp(restored.operation)

// Wakeup (visibilitychange, AppState foreground, online): refresh if a timer was missed.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    try {
      void auth.refreshIfDue(scope.capture()).catch(() => undefined)
    } catch {
      // Signed out — scope.capture() throws SessionExpiredError synchronously.
    }
  }
})
```

For a JWT without `expires_in`, derive `expiresAt` in three lines:

```ts
const jwtExpiresAt = (jwt: string): number | null => {
  const payload = jwt.split('.')[1]
  if (!payload) return null
  const { exp } = JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/')))
  return typeof exp === 'number' && Number.isInteger(exp) && exp > 0 ? exp * 1000 : null
}
```

`logout()` invalidates memory immediately, cancels active timers and resolves after its
ordered storage clear (or a newer login superseding that clear). `login()` still rejects on
storage errors, and a failed login leaves nobody signed in: it clears the stored session it
replaced, so a restart does not restore it (when that clear fails too, the rejection is an
`AggregateError` of both, caused by the login failure). A post-rotation write failure inside `refresh()` keeps the issued credentials
in memory, resolves `refresh()`, emits `storage-failed` and retries persistence every
`storageRetryMs` (default 5 s) while refusing to rotate again until the previous rotation is
persisted. For rotating refresh tokens with a server replay window, keep
`refreshTimeoutMs + retry.minDelayMs` (default 30 s + 30 s) and `storageRetryMs` (default 5 s)
below the server's replay window so a lost answer or failed write retries inside that window.

Refresh network work never holds the storage queue. The coordinator classifies **refresh-endpoint**
failures (`401` and `403` → `rejected` by default, stopping proactive refresh and throwing
`SessionRefreshRejectedError` without clearing storage or scope; override with
`classifyRefreshFailure` if needed). Application-command failures remain the host's decision:
do not replay a multi-step callback or assume a `403` from an application endpoint means the
session expired.

This is per-instance coordination. Route all writes through it; shared tabs or processes need
storage-level locking/CAS because proactive refresh makes multi-tab overlap regular. Replace
the local session counter and refresh queue when adopting these primitives instead of retaining
two independent lifetimes.
