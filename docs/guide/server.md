# HTTP server

stitchkit serves contracts on `Bun.serve()` directly — no Hono, no Elysia, no
Express. You bind a contract to handlers with `implement()`, then mount the
result on `createServer()`.

## Swift clients

`generateSwiftSDK` turns contracts into the files of a Swift client: its calls, a
`Codable` type for every schema, and nothing to install. Generate them into a
directory of their own and compare it with the checked-in files in CI. The input is the same contracts
passed to `implement` and the same [snapshot declaration](realtime.md#one-way-snapshots)
used by the socket owner.

```ts
import { readdir, rm } from 'node:fs/promises'
import { generateSwiftSDK } from 'stitchkit/server'
import * as contracts from './contracts'

const { catalog, jobs, sessionAddress, state } = contracts
const selection = {
  services: {
    catalog: { contract: catalog, operations: ['read'], projections: { read: ['title'] } },
    jobs: { contract: jobs },
  },
  types: { SessionAddress: sessionAddress },
  schemas: contracts,
  events: { state },
}
const directory = 'Sources/Generated'
const present = await readdir(directory).catch(() => [])
if (process.argv.includes('--check')) {
  const check = Object.fromEntries(
    await Promise.all(present.map(async (name) => [name, await Bun.file(`${directory}/${name}`).text()])),
  )
  generateSwiftSDK({ ...selection, check })
} else {
  const files = generateSwiftSDK(selection)
  for (const name of present) if (!files[name]) await rm(`${directory}/${name}`)
  for (const [name, source] of Object.entries(files)) {
    const path = `${directory}/${name}`
    // The compiler takes up again what was written, so a file that stays the same is left alone.
    if (!present.includes(name) || (await Bun.file(path).text()) !== source) await Bun.write(path, source)
  }
}
```

The directory belongs to the generator: the script deletes what is no longer
generated, and the check names every file that is missing, differs or is left over.
List the directory in the project and not its files: a group of types with more than
2000 lines is written to several files, such as `API+SharedTypes010.swift`. A type
stays in its file while the contract grows, and a file that is full splits alone.

| Option | What it does |
|---|---|
| `services` | Contracts by the property they get on the client. Without `operations`, everything the contract serves over HTTP. `projections` keeps the named top-level fields of a response |
| `types` | Swift names for schemas, wherever they are used |
| `schemas` | The module your schemas are exported from. Types inside others take the name of their export |
| `namespace` | The enum the contract's types are nested in, `API` by default |
| `access` | `internal` by default, for files compiled into the application. `public` for a library of its own |
| `hashable` | `false` leaves `Hashable` out of structs and unions, for a faster release build |
| `events` | One-way snapshot routes |
| `unixSocket` | Adds `StitchUnixSocketTransport` |
| `serviceCalls` | Adds `StitchServiceTransport` for a connection that [knows services by name](#over-a-connection-that-knows-services-by-name) |
| `ownerCheck` | Adds `StitchOwnerCheck.pass(reason:)`: Touch ID, Face ID or the device's password |
| `check` | Fails when the given files are not what would be generated |

### Calls

```swift
let client = StitchClient(baseURL: URL(string: "https://example.com")!) { request in
    var request = request
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    return request
}
let item = try await client.catalog.read(params: .init(id: "42"))
let job = try await client.jobs.start(input: .init(name: "backup"), timeout: 5)
```

An operation key becomes a method: `session.sleep-idle` is `sessionSleepIdle`.
A call waits as long as the operation's contract `timeout`, 30 seconds without
one, unless the call passes its own; `.infinity` waits forever. Cancelling the
task ends the exchange and throws `CancellationError`. A timeout works by
cancelling, so an `authorize` that ignores cancellation delays it.

When the network fails before any answer, the client sends a repeatable
operation up to two more times within the same timeout. Repeatable is what the
TypeScript client repeats: an operation marked `idempotent`, or one that only
reads. `StitchClient(transport:retries:)` changes the number.

An input asks only for what the caller decides. Optional fields default to
absent. A required nullable field has no default, so `null` is said out loud.
Where a field is both optional and nullable, `nil` leaves it out and
`.some(nil)` sends `null`. An answer has the same field, `T??`, and says which of
the two came: a change may leave a field out for "as before" and send `null` for
"no longer known". `row.owner ?? nil` reads both as one `nil`. Strings and numbers with a single accepted value are
written by the initializer. A boolean one, such as `confirm: z.literal(true)`,
is asked for: it states something the caller has to mean.

### Types

One schema is one Swift type across every selected contract. Schemas are
compared by what Swift sees, so two copies that differ in a length limit are the
same type. A type is named, in this order, after:

1. its name in `types`, or the schema's own `.meta({ id })`;
2. the operation it belongs to: `JobsStartInput`, `JobsStartOutput`,
   `JobsWatchItem`. These names always exist. When two operations answer with
   one type, one of the names is a `typealias`;
3. its export in `schemas`, without a trailing `Schema`: `PlanLimitsSchema` is
   `PlanLimits`. An export with one field is passed over, and so are two exports
   of one shape;
4. the field it stands under, when it is used in several places. If different
   shapes share that word, the most used one gets it;
5. the place it stands in: `JobsStartOutputOwner`.

The last three depend on what is selected and exported. Name the types your
application writes down in `types`, and nothing will rename them.

| Contract | Swift |
|---|---|
| Object | `struct` with a memberwise `init` |
| String enum | `enum` with `allCases` and `unrecognized(String)` |
| Union | `enum` with a payload per variant and `unrecognized(StitchJSON)` |
| `z.record(…)`, `z.looseObject({})` | `[String: Value]` |
| `z.unknown()`, `z.json()` | `StitchJSON` |
| Integer, other number | `Int64`, `Double` |

A union has to be decidable from the JSON: by a literal or enum field, by a
required field only one variant has, or by the JSON type. Prefer a literal: a
newer server may add a field to one variant that marks another, and such a value
arrives as `unrecognized`. A field or case Swift cannot spell gets a trailing
underscore, `self_` or `none_`.

A `date-time` stays a string, as it was sent. `Date(stitch: job.startedAt)`
reads it.

The client keeps reading a newer server. It skips fields it does not know and
keeps unknown enum values and union variants in `unrecognized`. They encode back
as they arrived. It also reads an older server, as long as what that one does not send yet is optional
in the contract, so add a field to an answer as an optional one. A literal is a promise, not a list: an answer with another value
in its place is `undecodable`, inside lists and dictionaries as well.

Tuples, recursive schemas other than `z.json()`, objects that mix declared fields with a typed rest,
queries that are not one object, multipart, raw and SSE responses are refused. The error names the field, as in
`jobs.start.input.steps[].range`. Constraints such as string patterns stay with
the server.

### Errors

| `StitchClientError` | What happened |
|---|---|
| `server(StitchServerError)` | The server refused: `status`, `code`, `message`, `retryable`, `hint`, `details`, `requestId` |
| `http(status:)` | A refusal without the contract's error body, from a proxy for example |
| `unreachable` | No connection was made and nothing of the call was sent |
| `interrupted` | The connection ended before the whole answer. The server may have acted |
| `timedOut(after:)` | No answer in time, whether the client or the server noticed it first |
| `undecodable(operation:path:reason:)` | The answer does not match the contract. `path` is like `sessions[3].name` |
| `invalidRequest` | The call was not sent |

A code is a value, not a string to spell. Those the contract declares in
`refuses` and those of the framework have names, and a code this file does not
know still arrives:

```swift
do {
    _ = try await client.jobs.start(input: .init(name: "backup"))
} catch StitchClientError.server(let refusal) where refusal.code == .quotaExceeded {
    show(refusal.message)
}
```

### Streams

A contract `stream` in NDJSON is an `AsyncThrowingStream`. The request goes out
when the first item is asked for. Heartbeats are skipped, and an error frame
throws the same `StitchClientError.server`, with a nil `status`. Cancelling the
task closes the connection. So does leaving the loop, once nothing else holds
the stream. As with any `AsyncThrowingStream`, the loop of a cancelled task may
end without an error. A stream has one reader: a second one gets
`invalidRequest`, and cancelling it ends the stream for both. Open a stream per
reader.

An open stream that sends nothing, not even a heartbeat, for 30 seconds is
`interrupted`: otherwise a laptop that slept would wait for a server that is
long gone. The limit is three heartbeats when those are longer. `silence:`
changes it for one call. It counts only while the client waits for bytes.

A slow reader slows the server down instead of filling memory. The Foundation of
Linux cannot pause a transfer, so there a reader 64 MiB behind is `interrupted`.
On Apple platforms a debug build reads a stream slowly, at a few megabytes a
second; an optimized one was measured at 164.

```swift
for try await event in client.jobs.watch() {
    switch event {
    case .progress(let progress): show(progress)
    case .done: break
    case .unrecognized: continue
    }
}
```

### Transport

`StitchClient(transport:)` takes any `StitchTransport`: one method that sends a
`StitchRequest` and returns the status, headers and body stream. The client owns
timeouts, status codes and decoding. When `streams` is set, take from the
connection only what is read: the answer may be faster than its reader. `StitchURLSessionTransport` is the default.
It follows redirects itself, and on Linux the delegate of a given session is not
called.
A proxy in between has to keep the `Content-Type` of a stream: without one,
`URLSession` on Apple platforms holds the first bytes back and does not slow the
server down for a slow reader.

With `unixSocket: true` the file also has HTTP over a Unix socket, for a server
that opens no port:

```swift
let client = StitchClient(transport: StitchUnixSocketTransport(path: "/run/app.sock"))
```

#### Over a connection that knows services by name

A phone may reach its service through a relay that signs in with a key and calls a named service instead of
an address. Say which services it carries, and what they are called there:

```ts
generateSwiftSDK({ services: { jobs: { contract: jobsContract } }, serviceCalls: { jobs: 'app.jobs' } })
```

```swift
let client = StitchClient(transport: StitchServiceTransport(open: relay.open))
```

Calls, refusals, timeouts and streams are then the same as over HTTP. The connection is one function with
types of Foundation only, so its package needs to know nothing of this client:

```swift
func open(
    service: String, operation: String, payload: Data, streams: Bool, timeout: TimeInterval
) async throws -> (status: Int, body: AsyncThrowingStream<Data, any Error>)
```

| The function | What the caller gets |
|---|---|
| returns a status outside 200–299, for a stream too | The refusal in `body`, as `server` or `http` |
| throws `URLError(.cannotConnectToHost)`: nothing was sent | `unreachable` |
| throws `URLError(.timedOut)`: no answer in time | `timedOut` |
| throws `URLError(.networkConnectionLost)`, also while `body` is read: the connection ended, or a stream reached its longest time | `interrupted` |
| throws another error of its own | That error, and nothing is repeated |

Cancelling the task, and letting go of `body` before its end, have to end the call on the other side. When
`streams` is set, take from the connection only what is read.

A named call has only a body. An operation that is no `POST` or has path parameters is refused when the
client is generated. A [live feed](live.md#in-swift) is opened again by itself after its stream was closed;
any other stream ends, and the application opens it again.

### Previews and tests

Every operation is also a value: `API.JobsService.start` knows its method, path
and timeout. `StitchStubTransport` answers by it, with the contract's own types:

```swift
let client = StitchClient(transport: StitchStubTransport()
    .on(API.JobsService.list) { _ in .init(jobs: []) }
    .on(API.JobsService.start) { _ in throw StitchServerError(status: 429, code: .quotaExceeded) }
    .on(API.JobsService.watch) { _ in [.done(.init())] })
```

A stream may also answer with an `AsyncThrowingStream`, which can stay open or
throw a `StitchServerError`. The rest of the client is the real one. An operation without an answer is
`invalidRequest`.

### Snapshots

`StitchSnapshotClient(transport:)` watches the routes in `events` through a
`StitchURLSessionTransport`, and is generated only with them. `stateRequest()`
supplies the authorized WebSocket request. Use `watchState(next:)` inside an
application task. Cancel and await that task before changing sessions. Socket
closure, failed decoding or cancellation ends the subscription. The application
owns reconnect and login.

When a receive fails, the client reads the HTTP status and WebSocket close
code from the task before cleanup. It omits response bodies, close reasons
and transport error details. No session delegate is required.

| What happened | What the caller receives |
|---|---|
| Upgrade refused | `StitchSnapshotEnded(httpStatus: 403, closeCode: nil)` for a 403 |
| Peer closed the socket | `StitchSnapshotEnded` with the close code reported by Foundation and the HTTP status when available (usually 101) |
| Transport ended without a code | `StitchSnapshotEnded` with a nil close code |
| Invalid JSON, incompatible data or a binary message | `StitchClientError.undecodable` |
| Application cancelled a pending receive | `CancellationError` |
| Application authorization or `next` threw | The application's error |

Use the status and code to apply your own session policy. An absent value
means Foundation supplied no value. A transport can also supply a generic
close code. For example, Swift 6.4 on Linux reports 1003 for several
application-defined codes. Verify the codes on each target platform before
using them to decide whether to sign in again.

### Checking the generated client

The files need Swift 6.1 and compile with `-swift-version 6 -warnings-as-errors`,
also in a module that is on the main actor by default. Decoding never runs there.

Build time follows the number of operations: select the ones the application
uses. A release build of 104 operations took 50 seconds as `internal` and 103 as
`public` on one Linux machine, because the compiler drops what is not used, and
37 without `Hashable`.

A debug build works on several files at once and repeats those that changed. For
33 000 lines of types on eight cores it took 8 seconds, and 5 after one more type;
as one large file they took 34 and 33. A release build reads the whole module and
gains nothing from it: 43 seconds both ways.

[One test](../../packages/core/tests/swift-client.test.ts) compiles it and runs
it against a real server over TCP, a Unix socket and WebSocket. It needs
`swiftc`, or an image that has it:

```sh
cd packages/core
STITCHKIT_SWIFT_IMAGE=swift:6.4 bun test tests/swift-client.test.ts
```

## `implement`

`implement(contract, handlers)` type-checks each handler against its endpoint's
schemas and returns a `ServiceDef` to mount.

```ts
import { implement } from 'stitchkit/server'
import { users } from '../shared/contracts'

const usersService = implement(users, {
  list:   ()    => db.users.findMany(),
  create: (ctx) => db.users.create(ctx.input),       // ctx.input: typed
  get:    (ctx) => db.users.findById(ctx.params.id), // ctx.params: typed
  delete: (ctx) => db.users.delete(ctx.params.id),
})
```

A handler may be sync or async. Its return value is checked against the
endpoint's `output` schema; an endpoint without `output` returns nothing.

### The handler context

Every handler receives one `ctx` argument:

| `ctx` field | Type | Source |
|-------------|------|--------|
| `params` | inferred from `params` schema | parsed path params |
| `input` | inferred from `input` schema | parsed body / query |
| `files` | inferred `File` map or receiver values | the endpoint's typed multipart fields |
| `source` | `'http' \| 'mcp' \| 'agent'` | the transport that invoked the handler |
| `traceId` | `string` | per-request trace id |
| `ipAddress` | `string` | caller IP |
| `userAgent` | `string` | caller user-agent |
| `remainingTimeoutMs?` | `(reserveMs?: number) => number \| undefined` | live remaining ms until the active request deadline (or `undefined` when unbounded; present on HTTP calls) |

The same handler runs for HTTP, MCP and agent calls — `ctx.source` tells you
which. Anything an auth hook attaches (e.g. the resolved user) is also on `ctx`.

### Inbound deadline budgets

When an HTTP caller explicitly opts into sending its relative remaining budget in
`x-stitchkit-timeout-ms` (via `createHttpClient({ propagateDeadline: true })`,
`createClient(contract, { baseUrl, propagateDeadline: true })`, or per-call
`withOptions(..., { propagateDeadline: true })` — propagation defaults to `false` and is never
auto-enabled by `timeout` or a contract endpoint's `timeout`, → ADR 0337):

- `createHandler` / `createServer` clamps the inbound budget to the endpoint's declared `timeout`
  (a caller can narrow its budget, never extend it past the server's own ceiling).
- `hooks.authorize` (and route-group `authorize`) runs first so unauthorized callers still receive
  `401`/`403`; an inbound value of `0` then fails immediately with `REQUEST_TIMEOUT` (`408`) before
  payload parsing, `beforeHandle`, or the handler runs. Malformed non-integer values are ignored so
  the endpoint's declared timeout remains authoritative.
- `ctx.signal` aborts when the time is up. A handler that stops then throws the reason of the signal,
  as `signal.throwIfAborted()` and `fetch` do, and the caller gets `408 REQUEST_TIMEOUT`. An answer
  that is returned late is still sent.
- For a streaming endpoint (`stream: { ... }`), `timeout` and `x-stitchkit-timeout-ms` bound only
  the response-open phase until the handler returns its `AsyncIterable` (matching the client's open
  timeout). Once the stream opens, the open deadline timer is disarmed, `ctx.signal` stays bound to
  client disconnect (`req.signal`), managed shutdown, and `stream.lifetimeMs`, and
  `ctx.remainingTimeoutMs` switches to `stream.lifetimeMs` (or `undefined` when unbounded). The same
  open-phase boundary applies to a `rawResponse: true` endpoint returning a `Response` with a body:
  the open timer is disarmed once the `Response` is returned while `ctx.signal` stays subscribed to
  client disconnect (`req.signal`).
- Inside the handler, `ctx.remainingTimeoutMs?.(reserveMs?)` returns the live remaining integer
  milliseconds (clamped to `>= 0`, subtracting optional `reserveMs` for response serialization), or
  `undefined` when neither an inbound header nor an endpoint `timeout` bounds the request. Always
  check `remaining <= 0` before forwarding `{ timeout: remaining, propagateDeadline: true }` so an
  exhausted budget fails with `408` instead of throwing a `RangeError` from timer validation:

```ts
const remaining = ctx.remainingTimeoutMs?.(200)
if (remaining !== undefined && remaining <= 0) {
  throw new AppError('REQUEST_TIMEOUT', {
    status: 408,
    message: 'Request deadline budget exhausted',
  })
}
await downstream.list.withOptions(
  remaining !== undefined ? { timeout: remaining, propagateDeadline: true } : {},
)
```

### Request attributes from the ingress

When your own code builds the `Request` — a local socket ingress, a relay, a test harness —
and calls the fetch handler of the core, it often knows something an endpoint needs and the
request cannot be allowed to say for itself: which authenticated peer sent it. A header can be
forged by any client. `defineRequestIngress` is the channel the request cannot carry:

```ts
import { createHandler, defineRequestIngress, implement } from 'stitchkit/server'

interface Peer {
  node: string
}
export const peer = defineRequestIngress<Peer>('peer')

// The ingress, after it has authenticated the peer and built the request:
peer.attach(request, { node: 'node-7' })
const response = await handler(request)

// An endpoint, `authorize`, `beforeHandle` or `onError` — `ctx` is the source:
implement(contract, {
  place: (ctx) => ({ node: peer.from(ctx)?.node ?? null }),
})
```

- The value belongs to the key. A header, a body, `request.clone()` and `new Request(request)`
  carry nothing; a request from another ingress has no value, and `from` answers `undefined`.
  Two keys never meet, even under one name, and a second `attach` of the same key to the same
  request is an error.
- `ctx.req` is the `Request` the fetch handler of the core received, on every HTTP context: an
  endpoint, `authorize`, `beforeHandle`, and the `onError` context of a validation failure, an
  unknown path, a refused method or an `onRequest` that threw. That is the guarantee the lookup
  stands on, and the ingress tests hold it.
- A raw route, `streamingRoute` and `onRequest` receive the request without a context: read with
  `peer.from({ req })`. The MCP, agent and CLI lanes carry no `Request`, so there is nothing to
  read.
- With `proxyOrigin` configured, the request is replaced before `wrapFetch`: attach in
  `wrapFetch` or later, to the request you are handed.
- A Socket.IO handshake is routed before `wrapFetch` on Bun and rebuilt as a new `Request` on
  Node: it never carries an attached value.
- `stitchkit/node` exports the same names.

### `createImplement` — a fixed context type

To type `ctx` with your app's extras (the user an auth hook injects), fix the
context type once:

```ts
import type { RuntimeContext } from 'stitchkit'
import { createImplement } from 'stitchkit/server'

interface User { id: string; name: string }
interface AppContext extends RuntimeContext { user: User | null }

export const implement = createImplement<AppContext>()
// every implement() call now has ctx.user typed
```

### Per-scope handler context — `createScopedImplement`

`createImplement<Ctx>()` gives every handler the **same** context type. In an app
where each scope guarantees different injected fields, that single type is a
superset: a `public` handler is told it has a `userId` the runtime never injects
there. `createScopedImplement` types each handler by its endpoint's **effective**
scope instead — the endpoint's own `scope`, else the contract's:

```ts
import { defineContract } from 'stitchkit'
import { createScopedImplement } from 'stitchkit/server'
import { z } from 'zod'

const Post = z.object({ id: z.string(), title: z.string() })

const postsContract = defineContract({ prefix: 'posts', scope: 'user' }, {
  list:  { method: 'GET',    path: '/',      desc: 'List my posts',  output: z.array(Post) },
  purge: { method: 'DELETE', path: '/',      desc: 'Purge all posts', scope: 'admin', output: z.array(Post) },
  ping:  { method: 'GET',    path: '/ping',  desc: 'Health check',   scope: 'public', output: z.object({ ok: z.boolean() }) },
})

declare function listPosts(userId: string): Array<z.infer<typeof Post>>
declare function purge(): Array<z.infer<typeof Post>>

export const implementFor = createScopedImplement<{
  public: object                                 // no extra fields
  user: { userId: string }
  admin: { userId: string; isAdmin: boolean }
}>()

implementFor(postsContract, {
  list: (ctx) => listPosts(ctx.userId),          // contract scope 'user'
  purge: (ctx) => (ctx.isAdmin ? purge() : []),  // endpoint scope 'admin'
  ping: () => ({ ok: true }),                    // endpoint scope 'public'
})
```

The map is **type-only** — scope fields are types, so there is no runtime
argument and no `{} as UserFields` at the call site. `'public'` must be a key:
a contract without a `scope` is `'public'`. A scope outside the map is a compile
error on that endpoint, naming the scope.

Three boundaries worth knowing:

- A field of another scope is not a compile error on access — `RuntimeContext`
  keeps its `[key: string]: unknown` index signature (transports write through
  it). It degrades to `unknown`, so it cannot pose as a `string`; using it
  in a typed position fails.
- The map states what **your** `beforeHandle` / `createAuthHook.inject` puts on
  the context. The framework does not verify a hand-written claim (→ ADR 0075) —
  so prefer not to write one: scoped auth rules declare their contribution by
  performing it, and `createScopedImplement<AuthScopes<typeof hook>>()` derives
  the map from the hook
  ([details](./auth-and-errors.md#scoped-rules--the-map-createscopedimplement-consumes),
  → ADR 0078).
- An endpoint hoisted out of the contract literal widens its `scope` to `string`,
  which is no key of any map, and lands in the error branch. An endpoint whose
  `scope` is added by a conditional spread is optional, so it resolves to **both**
  scopes and is typed against what they guarantee in common. Write endpoints
  inline for the precise type.
- Scope keys are string literals. A map declared as an index signature
  (`Record<string, …>`) makes every scope valid and disables the check.

The same map has a registry form and a streaming form:

```ts
// one contract registry, handlers still typed per endpoint scope
const implementAll = createScopedImplementRegistry<Scopes>()
export const services = implementAll(apiContractRegistry, { posts, users })

// a service FILE declares its handlers typed but unbound — binding happens
// once, in the registry. Curried out of necessity: one call cannot both take
// the contract and contextually infer the handlers from it.
export const posts = implementFor.declare(postsContract)({
  list: (ctx) => listPosts(ctx.userId),          // ctx typed per endpoint scope
  purge: (ctx) => (ctx.isAdmin ? purge() : []),
})

// a streaming multipart handler that reads its scope's fields. The endpoint
// must declare its own `scope`, and only that literal is accepted: an endpoint
// inheriting the contract's scope cannot be verified from here, and guessing it
// would rebuild the superset this factory removes.
implementFor(mediaContract, {
  upload: implementFor.stream('admin', mediaContract.endpoints.upload, {
    files: { file: receiveFile },
    handler: ({ files, userId }) => store(files.file, userId),
  }),
})
```

Outside a scoped app, `createMultipartStream<Ctx>()` does for streaming handlers
what `createImplement<Ctx>()` does for ordinary ones. Plain
`defineMultipartStream` still gives the loose `RuntimeContext`.

### `implementRegistry` — one backend registry

When contracts already live in one literal registry, bind the backend from that
same source instead of maintaining a parallel `services` list:

```ts
import { implementRegistry } from 'stitchkit/server'

export const apiServices = implementRegistry(apiContractRegistry, {
  users: usersHandlers,
  posts: postsHandlers,
})
```

Every registry key is required, extra keys fail, and each handler map is checked
against its own contract. The returned service order follows the contract
registry order — and the same services ride along under `.byKey`, so a consumer
whose registry keys are load-bearing (filtering a tool surface per caller) never
rebuilds a prefix lookup by hand:

```ts
const services = implementRegistry(apiContractRegistry, handlers)
createServer({ services })                       // the array, as before
const visible = [services.byKey.users]           // the same objects, by key
```

`createImplementRegistry<AppContext>()` fixes the application
context once, like `createImplement` does for a single contract. Runtime callers
also fail first on missing/extra keys and on a duplicate prefix **within one
scope** — the same prefix under two different group scopes is legal (their URLs
are separated by `scopePrefixes`, and a genuine path clash is the router's own
construction error).

#### A dev stand that survives half a feature — `onMissingHandler`

Adding an endpoint is two edits by construction: the contract, then the handler.
An editor saves one file at a time and a watcher restarts on the first save, so
between the two the application refuses to start — and on a shared dev stand that
is everyone's stand, not just yours. A project rule ("make both edits at once")
cannot outrun the filesystem.

```ts
implementRegistry(apiContractRegistry, handlers, {
  onMissingHandler: process.env.NODE_ENV === 'production' ? 'throw' : 'stub',
})
```

With `'stub'` the application starts, the unimplemented endpoint answers `501` and
names itself in the log at every mount, so it cannot be forgotten. Both save
orders are covered: a contract ahead of its handler, and a handler ahead of its
contract. The option is accepted by `implement`, `implementRegistry`,
`createImplement`, `createScopedImplement`, `createImplementRegistry` and
`createScopedImplementRegistry`.

Three things it deliberately does not do. It stays `'throw'` by default, and
`'throw'` is the only right answer in production: a release is atomic, so there is
no window to protect, and a surface with a hole must not ship. It does not relax
the **compile-time** exactness check — that lives in the generic constraint, your
editor still shows the missing handler, and a watcher that only transpiles is
precisely why the runtime refusal was the one that bit. And it does not stub a
streaming multipart endpoint, which needs `defineMultipartStream()` receivers; the
stand still stops on one of those.

The stub answers `NOT_IMPLEMENTED` with status `501` everywhere — over HTTP and on
a tool call that crosses a process boundary alike, because the code is registered
in `STITCH_ERROR_STATUS`. One consequence follows from that and is worth knowing:
a stubbed endpoint keeps its `expose`, so on a dev stand it is advertised to a
model as a real tool that always refuses. The refusal is not retryable, so a model
stops rather than loops; it still costs one turn to find out.

The registry is intentionally flat: every key must point to one concrete
`defineContract()` result. Composed namespace arrays are mounted explicitly with
`implement()` because they do not have a one-key-to-one-handler-map boundary.

### Splitting a large service surface by domain family

When an application grows past a handful of services, keep `surface.ts` thin by
assembling each domain family in its own module as a plain function returning
`readonly ServiceDef[]`:

```ts
// surface-documents.ts
export function documentServices(deps: AppDeps): readonly ServiceDef[] {
  return [implement(documentsContract, documentHandlers(deps)), implement(templatesContract, templateHandlers(deps))]
}

// surface.ts
export function appServices(deps: AppDeps): ServiceDef[] {
  return [
    ...documentServices(deps),
    ...workspaceServices(deps),
    ...mediaServices(deps),
  ]
}
```

Pair this with `defineEndpoints` and `composeEndpoints` from `stitchkit/contract` when a
single contract spans multiple files, so parallel changes stay isolated per domain module
without a single monolithic surface file.

## `createServer`

`createServer(config)` builds the router and starts `Bun.serve()`. It returns a
managed handle with `url`, `port`, the concrete server under `runtime`, live
`status`, and one idempotent `shutdown()` lifecycle.

```ts
import { createServer } from 'stitchkit/server'

createServer({
  services: [usersService, postsService],
  port: 3000,
  cors: { origin: 'https://app.example.com' },
  hooks: { /* … */ },
  logging: true,
})
```

`createHandler(config)` is the same router as a bare `(req) => Promise<Response>`
function — no `Bun.serve`. Use it in tests, or to embed stitchkit in another
server. See [Testing & deployment](./testing-and-deployment.md).

### `ServerConfig`

| Field | Purpose |
|-------|---------|
| `services` | `ServiceDef[]` mounted at the root |
| `groups` | route groups — a shared path prefix and hooks (see below) |
| `scopePrefixes` | `scope → path prefix` map — mount `services` by `service.scope` (see below) |
| `rawRoutes` | non-contract routes (see below) |
| `maxJsonBodyBytes` | JSON body cap in bytes, **1 MiB by default**; a per-route value overrides it; a larger body is refused with `400 BAD_REQUEST` before it is buffered or parsed |
| `port` / `hostname` | listen address — port defaults to `3000` |
| `unix` | listen on a unix domain socket instead of TCP — `'/run/app.sock'` or `{ path, mode }` (see below) |
| `cors` | CORS policy — `{ origin, credentials, methods, headers, exposeHeaders }`. `origin` is **required** when `cors` is present: pass an explicit origin (or list), or `'*'` to deliberately allow every origin — an origin-less config is a construction error, never a silent wildcard. `origin` may also be a function that answers each request origin with or without credentials ([below](#cors-decided-per-request)). Omit `cors` entirely to emit no CORS headers. |
| `hooks` | lifecycle hooks (see below) |
| `logging` | `true` for built-in request logs, or a `LoggingConfig` (see below) |
| `traceId` | override per-request trace-id resolution — may return `undefined` to fall back |
| `wrapFetch` | compose wrappers around the finished handler (request context, audit) |
| `trustProxy` | client IP behind proxies you run: `{ trustedPeer(address) }`; `x-forwarded-for` is read right to left from a trusted socket peer ([below](#client-ip-behind-a-proxy)); unset, `ctx.ipAddress` is the socket peer |
| `proxyOrigin` | Bun TCP ingress policy: `{ trustedPeer(socketIp) }` restores the external scheme before all composition; independent of client-IP `trustProxy` |
| `socket` | full StitchKit Socket.IO handle; route, default WebSocket handler and shutdown are mounted once |
| `websocket` | custom Bun WebSocket handler; with `socket`, this is the explicit composed handler |
| `development` / `bun` | passthrough to `Bun.serve`. Its `idleTimeout`, ten seconds by default, also ends a slow answer: declare the `timeout` of a slow operation in the contract, and it does not. On a Unix socket there is no such limit unless you set one |

Native Bun `routes` are intentionally not accepted: Bun matches them before
`fetch`, so they could bypass shutdown admission. Use `rawRoutes`; they retain
the Fetch `Request → Response` model and participate in lifecycle tracking.

### CORS decided per request

When the allowed origins live in your data — a key that lists the sites its
browser tokens may be used from — pass a function as `cors.origin`. It gets the
exact request origin and answers `{ credentials: true }`, `{ credentials: false }`
or `false`, synchronously or as a promise:

```ts
createServer({
  cors: {
    origin: async (origin) => {
      if (origin === 'https://app.example.com') return { credentials: true } // our pages, cookies
      if (await keys.allowsOrigin(origin)) return { credentials: false } // a partner page, bearer only
      return false
    },
  },
  // …
})
```

- The answer is reached **once per request** and used by every response it
  produces: the preflight, an `onRequest` short-circuit, raw routes, every kind
  of endpoint response and every error.
- A grant names the requesting origin exactly; the function cannot answer with
  another origin or `*`. It is never asked about a missing `Origin`, `null` or a
  string that is not a scheme and authority.
- Every response carries `Vary: Origin`, a refusal included, so a shared cache
  never hands one origin's answer to another.
- A throw, a rejection or an answer of another shape grants nothing: the request
  is refused through `onError` with the cause, nothing runs and the response
  carries no allowance.
- `credentials` beside the function is a construction error: the function
  decides it per origin.
- It runs before `onRequest`, so before any rate limit there, on every request
  that carries an origin a browser could send. Answer from memory or a cache
  rather than a slow lookup per request.
- Like a static list, a refusal only stops the page from reading the answer; it
  does not stop the endpoint. Authorization still decides whether work runs.
- A `safelistedBody` endpoint reads a `text/plain` body only from an origin
  granted with credentials ([below](#safelisted-request-bodies-beacons)).

### Client IP behind a proxy

Without `trustProxy`, `ctx.ipAddress` is the real socket peer and no header can
change it. Behind a reverse proxy that peer is the proxy, so name the proxies you
run:

```ts
import { createServer, isLoopbackAddress } from 'stitchkit/server'

const server = createServer({
  hostname: '127.0.0.1',
  trustProxy: { trustedPeer: isLoopbackAddress }, // nginx on this host
  services,
})
```

`x-forwarded-for` is read only when the socket peer is a trusted proxy, and then
from the **right**: each proxy appends the address it received the request from,
so the rightmost entries are written by your proxies and the leftmost by the
client. The first address `trustedPeer` does not accept is the client; when every
hop is trusted, the leftmost one is. A hop that is not an IP address makes the
client unknown (`ctx.ipAddress` is `undefined`), never a guess. `x-real-ip` is
not read — it carries no chain to check.

The proxy must **append** (nginx: `proxy_set_header X-Forwarded-For
$proxy_add_x_forwarded_for;`). For a chain of proxies, `trustedPeer` accepts each
of them — a CIDR check for an internal network, for example. The same option
exists on `wrapInRequestContext` and on `extractIp` / `getClientInfo`, which also
need the real peer: pass `socketIp: resolveSocketIp(req, server)`; without it the
header is ignored and the answer is `''`.

⚠️ **A proxy on the same host makes every request loopback.** Without
`trustProxy`, a server behind nginx on `127.0.0.1` sees `127.0.0.1` as the peer of
every visitor, so a rule like `isLoopbackAddress(ctx.ipAddress)` admits the whole
internet. Either configure `trustProxy` so the visitor's address is resolved, or
listen where the proxy cannot forward the privileged operation.

### The visitor behind a web role

When a web role passes `/api` on with `forwardToApi`, the API sees the web role as the
peer of every request. Say how many proxies you run in front of the web role, and the
address of the visitor arrives with the request:

```ts
import { forwardToApi } from 'stitchkit/http'

// nginx in front of the web role, nothing else
await forwardToApi(request, apiUrl, { trustedProxies: 1 })
```

The API reads it with `trustProxy`, where `trustedPeer` accepts the web role. What a
visitor writes into `x-forwarded-for` is never passed on, and without `trustedProxies` no
address is sent at all: Next.js gives a route handler the header as the visitor wrote it.
The web role must not be reachable around those proxies.

### External origin behind a trusted proxy

An HTTPS ingress often forwards plain HTTP to Bun. `trustProxy` trusts client-IP
headers only; it does not change `Request.url`. Opt into the separate URL policy:

```ts
import { createServer, isLoopbackAddress } from 'stitchkit/server'

const server = createServer({
  hostname: '127.0.0.1',
  port: 3000,
  proxyOrigin: { trustedPeer: isLoopbackAddress },
  services,
})
```

The predicate receives the **real TCP peer**, never `X-Forwarded-For` or
`X-Real-IP`. Match only the ingress you control. Loopback is appropriate only
when other local processes are trusted. Unmatched peers, missing peer metadata
and the default configuration ignore URL forwarding headers. Unix listeners have
no TCP peer and do not use this policy. This option belongs to Bun `createServer`,
not the Fetch-clean `createHandler` or Node `serveNode`.

The trusted ingress must overwrite `Host` with the external authority and
`X-Forwarded-Proto` with exactly `http` or `https`. It must remove `Forwarded`,
`X-Forwarded-Host` and `X-Forwarded-Port`; their presence, a missing/invalid
proto, a list of values or a malformed Host returns HTTP 400 before application
code. Header names are case-insensitive; proto values are lowercase. Multiple
ingress chains require a single sanitizing ingress at this boundary.

For an nginx HTTPS terminator, the relevant forwarding settings are:

```nginx
proxy_set_header Host $http_host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header Forwarded "";
proxy_set_header X-Forwarded-Host "";
proxy_set_header X-Forwarded-Port "";
```

The normalized `Request.url` reaches `wrapFetch`, hooks, contracts, raw routes,
and the managed Socket.IO route. It preserves the path/query, wire authority
(including explicit ports), method, body, headers and linked cancellation signal.
Request cloning uses the normalized URL. The same runtime handle resolves
`requestIP`, `timeout` and `upgrade` against the original native request, retaining
WebSocket and shutdown behavior.

This is a scheme normalization policy, **not host authorization**. Applications
must retain their hostname/tenant allowlist and exact same-origin checks for
Origin and Referer. The TLS terminator must reject SNI/Host mismatches before
forwarding; a plain-HTTP Bun listener cannot observe the TLS SNI. The normalizer
does not accept `X-Forwarded-Host`, authorize a foreign Host, or treat HTTP and
HTTPS as aliases.

### Local daemon over a unix socket

A local daemon whose door is a socket file needs no TCP port at all:

```ts
const server = createServer({
  services,
  unix: { path: '/run/my-daemon.sock', mode: 0o600 },
})
```

`unix` is mutually exclusive with `port`/`hostname` (construction error). The
handle stays honest: `server.url` is `unix:///run/my-daemon.sock` — an
identifier, **not** a fetchable address (dial the path with
`createUnixClientTransport`, [client guide](client.md#unix-domain-sockets)) —
and `server.port` is `0`.

Socket-file hygiene is built in. Before binding, `createServer({ unix })`
checks that:

- the UTF-8 byte length of `path` is at most **103 bytes** (the conservative
  POSIX `sun_path` limit across macOS and Linux, so `curl`, Python and every
  peer can dial the same path — choose a shorter path if refused);
- the parent directory exists, is a real directory (not a symlink), is owned by
  the current OS user (`uid === process.getuid()`), and is not group- or
  world-writable (`(mode & 0o022) === 0`).

A stale file left by a killed process is reclaimed under a per-socket startup
lock: the path is probed, and only a socket that is owned by the current user
**and** answers no live listener (`ECONNREFUSED`/`ENOENT`) is unlinked by its
observed `(dev, ino)` before binding. The new socket is bound on a hidden
staging name and published atomically to `path` via hard link (failing loudly
if anything already exists at `path`), and a clean `server.shutdown()` removes
`path` only when its `(dev, ino)` still matches the bound socket. A regular file
at the path, another user's socket, a timed-out probe, or a live listener each
fail with a specific error instead of being unlinked.

The startup lock is a file beside the socket (`.<name>.lock`) that records its
holder the way `withExclusiveLock` (`stitchkit/files`) does — this machine and one
process lifetime, not a bare PID. A lock whose holder has exited, whose PID now
names a different process, or whose boot is over is taken; a holder that is
still running is waited for up to 5 s. A bare-PID lock an older version left is
taken once it is 30 s old. A lock that cannot be removed after startup is
logged with its cause and does not fail `createServer`: its holder is this
process with no descriptor left open on it, so the next start takes it.

`mode` is the socket's permission from birth: the socket is bound under a
process-wide umask narrowed to exactly that mode, so no other process ever sees
it wider — a `chmod` after listen leaves the umask rights on disk until it runs
([`bindUnixSocket`](native-io.md#a-unix-socket-private-from-birth)). Because
`process.umask` is process-wide, bind unix listeners **before** spawning
`Worker` threads that create files. Without `mode` Bun creates the file `0755`
under a normal umask — since `connect(2)` requires *write* permission that is
already owner-only in practice — but when access to the socket **is** the
credential, set `mode: 0o600` explicitly and let the filesystem be the policy.
The Socket.IO lifecycle (`socket`) cannot mount on a unix listener (socket.io
clients dial TCP only — construction error); Bun's own WebSocket client cannot
dial a unix path either.

`serveNode({ unix })` from `stitchkit/node` binds the same way, on Node and on Bun. On Bun it
also knows which process sent a request: see
[know the program that calls](local-service.md#know-the-program-that-calls).

### Managed shutdown

```ts
const server = createServer({ services, socket })

const result = await server.shutdown({
  gracePeriodMs: 30_000,
  realtimeCloseTimeoutMs: 1_000,
  forceTimeoutMs: 5_000,
  retryAfterSeconds: 5,
  signal: shutdownController.signal,
})
```

The first call closes HTTP and Socket.IO admission and cancels owned contract streams and
`streamingRoute` / `ndjsonRoute` / `sseRoute` sources. Their supplied `signal` is the lifetime:
waiting producers must honour it, and their iterator cleanup must finish. No separate application
abort controller or copied shutdown loop is required. Admitted finite HTTP/application work and
stream cleanup share the full `gracePeriodMs` budget. Once that work drains, `realtimeCloseTimeoutMs` (default `1_000`)
bounds WebSocket close handshakes inside the same outer deadline. Any upgraded sockets still open
at that boundary are terminated without shortening HTTP grace, and graceful runtime shutdown
continues. If the outer grace budget or external signal forces destructive teardown,
`forceTimeoutMs` bounds physical completion separately. Repeated calls return the same Promise;
the first options win. New
ordinary HTTP work receives `503`, `Retry-After` and `Connection: close` outside
`wrapFetch`. `result.outcome` is `clean` or `forced`; a forced result preserves
the pending snapshot and reason while final pending counters describe the
post-close transport state and any still-owned stream cleanup. A streaming request increments
`completedRequests` only after its source cleanup settles, not when its `Response` is returned.
`abortedRequests` counts requests pending at outer force, not subscriptions closed cooperatively
during grace. `forcedWebSockets` counts both sockets terminated at the dedicated
realtime bound and sockets terminated by outer force; `pendingWebSocketsAtForce` is only the latter
snapshot, so a clean result can truthfully report a bounded realtime termination. A graceful phase error still runs forced cleanup and
then rejects with the original error; a forced transport that cannot confirm
completion before `forceTimeoutMs` rejects instead of reporting a false zero. An uncooperative
stream stays pending even if its connection is gone; a cleanup error rejects shutdown.
Standalone `createHandler` and arbitrary raw `Response` bodies have no managed source ownership:
their embedding host/producer owns cancellation. Request identity must be retained by `wrapFetch`
when forwarding to owned streaming routes; it is also required by native timeout/upgrade APIs.
`runtime` is a diagnostics escape hatch, not a second canonical stop path.

### Trusted HTTPS in development

StitchKit does not own local certificate generation or a frontend development
server. When a device or browser feature requires a secure context, generate a
trusted certificate outside the application (for example with `mkcert`) and pass
its files through the Bun server boundary:

```ts
import { readFileSync } from 'node:fs'
import { createServer } from 'stitchkit/server'

createServer({
  services,
  hostname: '0.0.0.0',
  bun: {
    tls: {
      cert: readFileSync('./certs/dev.pem'),
      key: readFileSync('./certs/dev-key.pem'),
    },
  },
})
```

Trust the certificate authority on each test device and configure the frontend's
HTTPS mode in that frontend project. Certificate renewal, interface discovery
and device onboarding remain application infrastructure rather than framework
or starter behavior.

### Request logging

When migrating from `logging: true`, choose which identifiers the request
logger may write.

```ts
createHandler({ services, logging: { path: 'template', includeIp: false } })
```

By default both messages and fields use the pathname without the query, and
include the resolved IP when available. With this policy the incoming path is
`unmatched`. A matched contract completion uses the declared pattern including
any group prefix, such as `/api/items/:id`; a raw route its declared `path`, such
as `/api/health` or `/public/*filePath` for a `staticRoute`, whether its handler
answers or throws. Early replies and unknown operations keep `unmatched`. The independent IP switch omits the
address. The same choices apply to pretty, JSON and custom request logs.

The router, `skip`, and `enrich` still receive the original request.
Enrichment cannot reclaim `path` or `ip`. Review your own fields, custom
trace identifiers, context dimensions, exception diagnostics, payload
capture and audit sinks separately. This policy covers framework request
lines only.

For `OPTIONS`, the logger waits for the response. A 4xx or 5xx produces a
single completion line, subject to the same path, IP, `skip` and `enrich`
settings. Successful preflights stay quiet. Request auditing is independent.

`logging: true` is shorthand for `logging: {}` — **any object turns logging
on**, and the fields tune it:

```ts
createServer({
  services,
  logging: {
    // What the built-in formatter writes. Omit it and it follows NODE_ENV.
    format: 'json',
    // Route lines into your stack instead of the built-in formatter.
    logger: myLogger,
    // Silence noise. Runs after the built-in filter (framework assets,
    // favicon, successful preflights), so it can only quieten more.
    skip: (_req, url) => url.pathname === '/health' || url.pathname.startsWith('/socket.io/'),
    // Extra fields on the completion line.
    enrich: (req, _url, { status }) => ({
      userAgent: req.headers.get('user-agent') ?? undefined,
      cacheable: status === 200,
    }),
  },
})
```

### Two formats, and who chooses

| `format` | What it writes | Carries `enrich` / context identity |
|---|---|---|
| `'pretty'` | two coloured lines per request — `→` on arrival, `←` on completion | no — a line sized for a terminal is not a record |
| `'json'` | one structured line per completed request | yes |

Status `499` has one framework-wide meaning: the client closed the request. It
is logged at `info`, not under the ordinary `4xx → warn` rule. A confirmed
disconnect is not sent through project `onError`, `normalizeError` or the
request-error recorder; an `AbortError` while the request signal is still active
remains an internal failure. A runtime abort reason may be preserved by identity
through at most eight cycle-safe standard `cause` links; error messages and codes
are never classifiers. The same rule applies when the disconnect happens while
StitchKit is reading a JSON upload body: bounded reads race every pending stream
read against the request signal and never parse a cancelled partial body. `499`
is transport telemetry, not a response declared in the contract or generated
OpenAPI document.

A `4xx` that a protocol prescribes as an ordinary answer is logged at `info` as
well. The MCP endpoint (`createMcpHandler` mounted by `createMcpHttpRoute`) offers
no event stream and no session, and Streamable HTTP names `405` as the answer to
the `GET` that opens a stream and the `DELETE` that ends a session; the official
client reads it as "not offered here" and carries on. The handler that builds
such an answer marks the response, and the request line reads that mark — never
a path or a method. A `405` to any other method, the `401` of a missing token on
the same path and every other `4xx` stay `warn`; the line's format and fields,
`status` included, do not change.

Unset, `format` follows `NODE_ENV`: `json` under `production`, `pretty`
otherwise. That default is read **per request** — not at import, not when this
package was built — so it reflects the environment your app actually runs in.
Set `format` and the environment stops being consulted at all.

**If your project validates its environment through a single door** — a Zod
schema, [`stitchkit/env`](./env.md), anything of that shape — set `format` explicitly
from *your* value rather than leaning on the default. The library reads raw
`process.env`, which is a second source of truth: let the two disagree on one
deployment and production writes `pretty` without a word.

```ts
import { env } from '@/config'
createServer({ services, logging: { format: env.NODE_ENV === 'production' ? 'json' : 'pretty' } })
```

`format` applies to the **built-in** formatter only. With `logger` set, your
sink always receives the structured object, in every environment — the format
is not involved.

**Want the structured line in development?** Set `format: 'json'`. That is the
way to see what `enrich` and the request context actually put on the record;
changing `NODE_ENV` is not needed, and neither is deploying.

Three more things about `enrich`:

- It runs at close, when the request body is already consumed.
- The framework owns `traceId`, `method`, `path`, `status`, `durationMs`,
  `errorCode` and `ip` in both structured sinks; the built-in JSON line also
  owns `ts`, `level` and `msg`. Its value wins a collision, and a discarded key
  warns once per handler rather than disappearing silently.
- `errorCode` has one outcome-aware exception: enrichment may supply it for a
  `4xx`/`5xx` response when the framework derived no code, such as an error
  `Response` returned by a raw route. It cannot add one to a `2xx`/`3xx` or
  replace a framework-derived code.
- A throw in `skip` or `enrich` is swallowed; neither can fail a request.

With an observability context active, the structured line also carries `userId`,
`serviceName`, `action` and `dimensions` for free. See
[Observability](./observability.md).

## Route groups

A group gives a set of services a shared path prefix and its own hooks:

```ts
createServer({
  groups: [
    { pathPrefix: '/api',       services: [usersService, postsService] },
    { pathPrefix: '/api/admin', services: [adminService], hooks: { authorize: adminAuth } },
  ],
})
```

Each service's own `prefix` is appended to the group prefix — `usersService`
above is served at `/api/users`.

### Param prefixes (resource-scoped paths)

A group `pathPrefix` may contain `:param` segments — the spine of a multi-tenant
or resource-scoped API:

```ts
createServer({
  groups: [
    { pathPrefix: '/tenants/:tenantId', services: [widgetsService], hooks: { authorize: auth } },
  ],
})
// widgetsService (prefix 'widgets') → /tenants/:tenantId/widgets/...
```

**Where the prefix param lands.** The router matches the *full* path (group
prefix + service prefix + endpoint path) and collects every `:param` — from the
prefix and from the endpoint alike — into one set. Each is spread onto the
context root, so it is available as **`ctx.tenantId`** (a raw `string`) in the
`authorize` hook, handler and later lifecycle hooks:

```ts
beforeHandle: (ctx) => {
  const tenantId = ctx.tenantId   // string — from the group prefix
}
```

`ctx.tenantId` is typed `unknown` (it rides the context index signature) — narrow
it (`String(ctx.tenantId)` / a guard) at the read site.

**Relation to the endpoint `params` schema.** `ctx.params` is the endpoint's
`params` schema **parsed against all collected path params** (prefix + endpoint).
So to get the prefix param *inside* typed `ctx.params`, add it to that schema:

```ts
// endpoint under /tenants/:tenantId
{ method: 'GET', path: '/:widgetId', desc: 'Get a widget',
  params: z.object({ tenantId: z.string(), widgetId: z.string() }) }
// → ctx.params.tenantId and ctx.params.widgetId both typed
```

⚠️ A **`z.strictObject`** params schema that omits the prefix param **rejects the
request** (the extra `tenantId` key fails the strict parse). Either include every
prefix param in the schema, use a non-strict `z.object` (extra keys are dropped
from `ctx.params`, but `ctx.tenantId` still works), or read the param off the
context root.

**Trailing wildcard.** A contract path may end in a named wildcard.
`/app/:slug/*filePath` matches
both `/app/foo` and nested paths such as `/app/foo/a/b`; the collected params are
`{ slug: 'foo', filePath: '' }` and `{ slug: 'foo', filePath: 'a/b' }`
respectively. Put `filePath` in the endpoint's `params` schema to keep it in
typed `ctx.params`. Each captured segment is URL-decoded before the remainder is
joined, so encoded spaces and reserved characters reach the handler as their
semantic values while `/` remains the segment boundary. Static and named-param
routes are matched before a catch-all, so a
more specific endpoint wins regardless of declaration order. The same matcher
drives `405 Allow` resolution.

### Scope-driven mounting (`scopePrefixes`)

With several scopes, hand-partitioning services into `groups` duplicates the
scope↔prefix mapping. Instead, map `scope → prefix` once and pass the flat
`services` list — each entry mounts under `scopePrefixes[service.scope]`:

```ts
createServer({
  services,   // mixed scopes, listed once
  scopePrefixes: { tenant: 'tenants/:tenantId', project: 'projects/:projectId' },
})
// scope 'tenant'  → /tenants/:tenantId/<prefix>/...
// scope 'project' → /projects/:projectId/<prefix>/...
// unmapped scope  → mounted flat
```

A prefix may carry `:param` segments (they land on the context exactly as above).
Services listed under explicit `groups` are unaffected — the group prefix wins.
Scope stays a free string (unless the contract is authored through
`createContractFactory<Scope>()`); the core attaches no meaning beyond this lookup
(→ ADR 0024). When each scope needs a different handler-context shape, use
[`createScopedImplement`](#per-scope-handler-context--createscopedimplement)
rather than a single superset context.

## Lifecycle hooks

Five hooks wrap every contract request. Route matching and path-param
validation happen before authorization; body/query parsing happens only after
authorization succeeds:

```ts
createServer({
  services,
  hooks: {
    onRequest(req)               { /* logging, global rate limit — may return a Response to short-circuit */ },
    authorize(ctx, endpoint)     { /* identity + scope, before body reads — throw to reject */ },
    beforeHandle(ctx, endpoint)  { /* validated-input preconditions */ },
    afterHandle(ctx, result, ep) { /* transform the result data */ },
    onError(ctx, error, ep)      { /* custom error response — return a Response */ },
  },
})
```

- **`onRequest`** — runs first, with the raw `Request`. Return a `Response` to
  short-circuit (a rate-limit 429, a redirect); return nothing to continue.
- **`authorize`** — runs after route matching and validated path params, but
  before query, JSON or multipart parsing. It receives request metadata and
  params, with `input: undefined` and no files. This is the HTTP home of
  [`createAuthHook`](./auth-and-errors.md#createauthhook).
- **`beforeHandle`** — runs after the complete context has been parsed and
  validated, immediately before the handler. Put input-dependent application
  preconditions here, not authentication.
- **`afterHandle`** — receives the handler result; return a replacement to
  transform it.
- **`onError`** — for a matched contract route, the group's hook runs first,
  then the global hook, then the standard error envelope. The first returned
  `Response` wins (including its status and headers); an absent hook, `undefined`
  return or thrown/rejected hook continues to the next level with the **original
  error** and the same context and endpoint. A failing hook is diagnosed through
  `logging.logger.error` (or the internal console fallback), never substituted
  into the client response. This covers path/body validation, authorization,
  before/after hooks and handler errors, including raw-response contract handlers.
  Global `onRequest` failures, `rawRoutes` and unmatched 404/405 have no matched
  contract group and use only the global hook. A confirmed client disconnect
  deliberately bypasses both hooks; errors after streaming headers have been
  sent keep their existing stream-error path.

Hooks see `RuntimeContext` (loose types); handlers see `HandlerContext` (typed).
That split is deliberate — see [ADR 0003](../decisions/0003-two-context-types.md).

## A host beside its own window

A desktop app's host — the process beside its window — is an ordinary StitchKit server, bound to
loopback. Calls are plain HTTP through the typed client; events travel the realtime socket with
`retain` per topic ([realtime](./realtime.md)). There is no second transport to learn.

Binding to `127.0.0.1` keeps other machines out, and nothing more. A web page open in a browser on
the same machine can still call `http://127.0.0.1:<port>` and open a WebSocket there (a WebSocket
obeys no CORS), and a DNS-rebinding page reaches it under an attacker's host name.
`createLocalHostGuard` closes both: a request must name a loopback `Host`, carry an allowed `Origin`
when it carries one, and present the host's secret. The same rules gate the Socket.IO handshake.

```ts
import { createLocalHostGuard, createServer, createSocketIOServer } from 'stitchkit/server'

const secret = crypto.randomUUID() + crypto.randomUUID() // per start; hand it to the window, never in a URL
const guard = createLocalHostGuard({ secret, origins: ['tauri://localhost'] })
const socket = await createSocketIOServer({
  allowRequest: guard.allowRequest,
  handshake: guard.handshake,
  cors: guard.cors,
})

createServer({
  hostname: '127.0.0.1',
  port: 0,
  services,
  socket,
  cors: guard.cors,
  hooks: { onRequest: (request) => guard.onRequest(request) },
})
```

A window in a webview is a cross-origin page: `guard.cors` allows its origins, so the browser's
preflight — answered before `onRequest` — passes and the window can read every answer. The window
sends `Authorization: Bearer <secret>` on every call (`headers` on `createClient`) and
`auth: { secret }` on the socket. A refusal is the framework error envelope: `401` for the secret,
`403` for a foreign `Host` or `Origin`, before routing, raw routes included. Secrets compare in
constant time and a shorter or longer guess tells nothing about the real one. `stitchkit/node` exports
the same guard for `serveNode`.

For a native-only desktop menu bar or CLI control endpoint that accepts no browser origins at all,
pass `origins: []` (`guard.cors` becomes `undefined`, and every request carrying an `Origin` header
is refused with `origin-not-allowed`). Call `guard.check(request)` directly when layering custom
loopback checks (such as rejecting proxy headers on a shared server), or import `secretsEqual`
directly from `stitchkit/server` (or `stitchkit/node`) when comparing rotating file-backed tokens or
custom secret headers in constant time.

A call in flight when the host restarts never gets an answer. The typed client sends it again only
when that is safe — see [calls that never got an answer](./client.md#calls-that-never-got-an-answer).

### Tracking multiple windows (`createLocalHostClients`)

When a desktop app opens several windows against one local host, each window owns its own
subscriptions, audio/screen sessions, and targeted notifications. Pair `createLocalHostGuard`
with `createLocalHostClients` (`stitchkit/server` and `stitchkit/node`):

```ts
import {
  bindRealtimeServer,
  createLocalHostClients,
  createLocalHostGuard,
  createServer,
  createSocketIOServer,
} from 'stitchkit/server'
import { z } from 'zod'

const guard = createLocalHostGuard({ secret, origins: ['tauri://localhost'] })
const clientSetup = createLocalHostClients({
  guard,
  labelSchema: z.object({ windowId: z.string().min(1) }),
  onClientGone: (caller) => fanout.release(caller.client),
  onLastClientGone: () => pauseBackgroundWork(),
})

const socket = await createSocketIOServer({
  allowRequest: guard.allowRequest,
  handshake: clientSetup.handshake, // validates secret + labelSchema together
  cors: clientSetup.cors,           // allows x-stitchkit-client alongside default headers
})
const realtime = bindRealtimeServer(contract, socket)
const hostClients = clientSetup.attach(realtime)

hostClients.on('claimCall', (caller, input, ack) => {
  ack({ owner: caller.label.windowId })
})
hostClients.sendTo(targetClientId, 'incomingCall', { id })
```

Each window reads its connection id from `realtimeClient.id` (`stitchkit` / `stitchkit/realtime`)
and passes it in the `x-stitchkit-client` header on HTTP requests so HTTP handlers can resolve
`hostClients.callerFromRequest(request)` against the live socket registry. `onClientGone` runs on
every individual window disconnect; `onLastClientGone` runs only when the final window disconnects.

### Adding a unix-socket control channel for local CLI and agents

Expose local state inspection and consent-gated key issuance to a local CLI or agent over a
dedicated `0600` Unix domain socket alongside the guarded loopback TCP server, wrapped with
`createLocalControlGuard`, `createLocalControlJournal`, and `createLocalConsentKeyIssuance`
(→ ADR 0346):

```ts
import {
  bindProcessSignals,
  createLocalConsentKeyIssuance,
  createLocalControlGuard,
  createLocalControlJournal,
  createServer,
  extractReportedClient,
  respondJson,
} from 'stitchkit/server'

const journal = createLocalControlJournal({
  path: journalPath, // created 0600, rotates to <path>.1 after 1 MiB
})

const controlGuard = createLocalControlGuard({
  maxHeaderBytes: 8 * 1024, // 431 HEADERS_TOO_LARGE (Bun parser native cap is ~16 KiB)
  maxBodyBytes: 2 * 1024 * 1024, // 413 REQUEST_TOO_LARGE; Transfer-Encoding or unsized body -> 400
  maxConcurrentRequests: 16, // 503 CONTROL_API_BUSY (open SSE/NDJSON streams count)
  reporter: { headerPrefix: 'x-app-' }, // always tagged verified: false
  journal,
})

const keyIssuance = createLocalConsentKeyIssuance({
  path: '/v1/init-key',
  reporter: { headerPrefix: 'x-app-' },
  authorizeRequest: async ({ request }) => {
    const role = lookupRole(request.role)
    return {
      callerCanManageKeys: currentDesktopSession.canManageKeys,
      allowsKeyManagement: role.allowsKeyManagement, // true -> 403 ROLE_NOT_ALLOWED before consent
      summary: `Issue "${request.role}" key`,
    }
  },
  consent: (question, { signal }) => showNativeConsentDialog(question, signal),
  issueKey: ({ request }) => createScopedProgramKey(currentDesktopSession, request),
})

// Opt-in: omit this server when the user disables local control.
const unix = createServer({
  services: [],
  unix: { path: socketPath, mode: 0o600 },
  wrapFetch: (next) => controlGuard.wrapFetch(keyIssuance.guardWhileConsentPending(next)),
  rawRoutes: [
    keyIssuance.route,
    {
      method: 'GET',
      path: '/v1/status',
      handler: (req) =>
        respondJson({
          ok: true,
          client: extractReportedClient(req, { headerPrefix: 'x-app-' }),
        }),
    },
  ],
})

bindProcessSignals({
  shutdown: (options) => Promise.all([tcp.shutdown(options), unix.shutdown(options)]),
})
```

Trust boundary and operational rules for the unix channel:

- **Do not silently delegate the signed-in human's session to the Unix socket.** The socket proves
  only that the peer runs as the same OS user. Use the Unix channel to read local state and to issue
  a scoped program key with explicit human approval via `createLocalConsentKeyIssuance` (with the
  CLI counterpart `defineLocalKeyInitCommand` in `stitchkit/cli`), then send mutations over HTTPS
  under that scoped key. If an application intentionally chooses to delegate a human session over a
  Unix socket anyway, every edit made by a local agent or script is indistinguishable from the human
  owner's own edits (same permissions, same author attribution).
- **`Bun.serve({ unix })` does not say who calls.** `server.requestIP(request)` is `null` on a Unix
  socket, so every identity parsed by `extractReportedClient` carries `verified: false`: show it as
  what the caller says about itself. When you need the process behind a request, serve the socket
  with `serveNode({ unix })`, which reads it from the kernel
  ([ADR 0376](../decisions/0376-the-runtime-parses-http-and-stitchkit-accepts-the-unix-connection.md)).
- **Request limits and call journal.** `createLocalControlGuard` enforces `maxHeaderBytes` (default
  8 KiB; Bun's native parser caps raw headers at ~16 KiB so larger values cannot raise Bun's native
  ceiling), explicit `Content-Length` up to `maxBodyBytes` (default 2 MiB; refuses
  `Transfer-Encoding` and unsized bodies while accepting body-less requests such as body-less `POST`
  from `createUnixClientTransport`), and `maxConcurrentRequests` (default 16, holding slots while
  `text/event-stream` / `application/x-ndjson` responses stay open without cloning `Request` or
  breaking `server.shutdown()`). `createLocalControlJournal` writes metadata-only `0600` JSONL
  (`url.pathname` only — never query strings, request bodies, `Authorization`, or `2xx` responses)
  with serialized rotation to `<path>.1`.
- **Opt-in by configuration.** No socket file is created unless the application explicitly configures
  `createServer({ unix })`.
- **Streaming events over the socket.** Socket.IO does not mount on a unix listener; expose live
  events to local CLI/agent consumers through `sseRoute` / `ndjsonRoute` or contract `stream`
  endpoints.
- **Bind order.** Because `bindUnixSocket` adjusts `process.umask` during bind, create the unix
  server before spawning `Worker` threads.
- **macOS boundaries.** Under macOS App Sandbox, place the socket inside the app's App Group
  container and keep the full UTF-8 path within 103 bytes; TCC permissions remain bound to the host
  process's responsible bundle.
- **Embedded agents and shell tools.** An unsandboxed agent shell running as the same OS user has full
  access to the socket. Inside StitchKit's Linux Bubblewrap sandbox (`stitchkit/agent-runtime/sandbox`),
  the host's `$HOME`, `/tmp`, `/run` and `XDG_RUNTIME_DIR` are not mounted (`--unshare-all --clearenv`),
  so keep the socket outside the agent's mounted `workspace` directory (note that macOS has no
  Bubblewrap isolation).

## A host inside React Native

When an app runs its contract host directly inside the React Native JavaScript runtime (Hermes) and
talks to an embedded WebView or Expo DOM window, import the portable entrypoint `stitchkit/handler`
instead of `stitchkit/server`. `stitchkit/handler` pulls no Node built-ins (`node:async_hooks`,
`node:fs`, `process.hrtime`) and can be bundled by Metro without tree-shaking tricks.

```ts
// Host side (React Native / Hermes)
import 'react-native-get-random-values'
import { createHandler, implement, serveBridge } from 'stitchkit/handler'

const handler = createHandler({ services: [implement(hostContract, handlers)] })
const bridge = serveBridge(webViewHostPort, handler, {
  origins: ['https://app.local'],
  secret: launchSecret, // optional, at least 16 chars
  maxFrameBytes: 1024 * 1024,
  maxInFlight: 64,
})
```

```ts
// Window side (WebView or Expo DOM)
import { BRIDGE_ORIGIN, createBridgeFetch, createClient } from 'stitchkit/http'

const bridgeFetch = createBridgeFetch(windowPort, { secret: launchSecret })
const client = createClient(hostContract, {
  baseUrl: BRIDGE_ORIGIN,
  fetch: bridgeFetch,
})
```

For Expo DOM (`'use dom'`) components where the seam is a single async function instead of a
persistent message port, pass `invoke: (frame: string) => Promise<string>` directly to
`createBridgeFetch(invoke)`.

Runtime requirements and boundaries:

- **`crypto.getRandomValues` is required.** Install a Web Crypto `getRandomValues` polyfill (such as
  `react-native-get-random-values`) before calling `createHandler()`. Missing it fails loudly at
  construction rather than mid-request. `crypto.randomUUID` is not required.
- **No streams or multipart without `ReadableStream`.** On a runtime that does not provide
  `ReadableStream`, `createHandler()` refuses construction if any mounted endpoint declares
  `stream` or `multipart`, naming each offending `serviceName.action`. Raw routes returning
  streaming bodies are also unsupported under `whatwg-fetch` (its `Response` stringifies unknown
  body types inside the constructor); keep raw responses on React Native textual.
- **Textual bridge frames (v1).** The `postMessage` bridge carries UTF-8 string payloads only.
  Binary request bodies (explicit `Uint8Array`/`ArrayBuffer`/`Blob`/`FormData`, or a `Request` or
  a string `init.body` with a non-textual `Content-Type`), responses with a non-textual
  `Content-Type`, and bytes that are not UTF-8 — under a text type such as
  `text/plain; charset=windows-1251`, or without a type — fail explicitly with
  `BridgeFailureError` (`code: 'unsupported'`) rather than arriving as U+FFFD. UTF-8 bytes keep
  their `Content-Type`, a byte order mark included, so the window reads back the bytes the handler
  wrote. Where the host's Fetch exposes no body stream (`whatwg-fetch` in React Native), a typed
  body is read with its own `text()`; answer text there from strings, not bytes.
- **No streaming endpoints over the bridge (v1).** One response travels in one frame, so a contract
  `stream` (SSE or NDJSON) and a raw route answering `text/event-stream` or `application/x-ndjson`
  are refused with `unsupported` as soon as the host sees the type; the stream it was handed is
  cancelled. A request body of those types is refused in the window. Serve streams over HTTP or a
  socket.
- **A reply the window cannot read is refused.** A response header or status text the window's
  `Headers` or `Response` refuses (a non-ByteString value, such as a `Content-Disposition` with a
  non-ASCII file name) ends the call: the bridge fetch rejects with a `TypeError`, and the client
  does not replay it. Encode such a value (`filename*=UTF-8''…`) on the host.
- **Cancellation reaches the host over a port, not over `invoke`.** With a message port an aborted
  call sends an `abort` frame and the host aborts the handler's `ctx.signal`. An `invoke` adapter is
  one function call with nothing to send after it: the caller stops waiting, and the host finishes
  the request it was given. Keep handlers reached through `invoke` short, or bounded by their own
  timeout.
- **Requests and responses are read no further than one frame.** Where the runtime has streams, a
  request or response body that cannot fit `maxFrameBytes` is refused with `frame-too-large` as soon
  as that much has been read, and the rest is cancelled. A reply over the window's own
  `maxFrameBytes`, or one the window cannot validate (a failure code from a newer host), ends its
  call: `frame-too-large`, or a `TypeError`, never a wait for the caller's timeout.
- **Startup order.** Mount `serveBridge` on the host before the window starts issuing requests so
  the host's initial `hello` frame is not mistaken for a mid-flight restart (in-process tests that
  create both ends synchronously over an async `MessageChannel` should let the initial `hello`
  deliver before firing non-idempotent requests).
- **`maxJsonBodyBytes` without request body streams.** React Native's `whatwg-fetch` exposes
  `req.body === undefined`. `createHandler()` detects this, reads `req.text()`, and enforces the
  same UTF-8 byte ceiling (and `400 BAD_REQUEST` refusal) as streaming runtimes; the same check
  applies to audit payload capture.
- **Origin trust and navigation lock-down.** A `postMessage` bridge has no loopback `Host` header,
  so `createLocalHostGuard` does not apply. `serveBridge` validates the native container-reported
  `origin` against the exact `origins` allow-list, strips `host`, `origin`, `x-forwarded-for`,
  `x-real-ip` and `forwarded` from every frame, refuses a handler configured with `trustProxy`, and
  optionally verifies a per-start `secret` in constant time. Refusal reasons are logged on the host
  and never disclosed to the window. Because any page a WebView navigates to receives
  `window.ReactNativeWebView`, always lock navigation down in the WebView itself
  (`originWhitelist` + `onShouldStartLoadWithRequest`).
- **Android origin boundary.** On Android without `WebMessageListener`, `onMessage` reports the
  top-level frame URL rather than an embedded iframe's origin. Do not embed untrusted iframes
  inside a bridged WebView unless `WebMessageListener` enforces per-frame origins.
- **`ctx.source` and `ctx.ipAddress`.** Calls arriving over the bridge run through the same HTTP
  pipeline with `ctx.source === 'http'` and `expose: ['HTTP']`. Because there is no TCP peer and
  proxy headers are stripped, `ctx.ipAddress` is `undefined` — IP-based rate limiting is not
  meaningful on an in-process React Native host.

## Signed JSON webhooks

A provider signs the original JSON text, not `JSON.stringify(ctx.input)`.
Declare `rawBody: true` to retain the same decoded text the router reads while
keeping normal Zod validation:

```ts
const webhooks = defineContract(
  { prefix: 'webhooks' },
  {
    receive: {
      method: 'POST', path: '/provider', desc: 'Receive a signed event',
      rawBody: true,
      maxJsonBodyBytes: 256 * 1024,
      input: ProviderEventSchema,
      output: z.object({ accepted: z.boolean() }),
    },
  },
)

receive: async (ctx) => {
  const signature = ctx.req.headers.get('x-signature')
  await verifyWebhookHmac(ctx.rawBody, signature) // guaranteed string
  return { accepted: true }
}
```

This endpoint is HTTP-only and cannot be multipart or exposed as a tool. The
router sets `ctx.rawBody` before JSON/Zod validation, so `onError` can inspect it
after malformed JSON or a schema failure. Endpoints without `rawBody: true` do
not retain the text. `maxJsonBodyBytes` may also be set once on `createServer` /
`createHandler`; a route value wins. Without either the ceiling is 1 MiB; every
limit aborts an oversized stream before it is fully buffered. → ADR 0051, ADR 0340

## Safelisted request bodies (beacons)

A body the router reads is `application/json`, and a non-empty body with any
other `Content-Type` is a `400`. That is deliberate: a `text/plain` body is a
CORS *simple* request, sent with cookies from any site before the browser asks
whether the page may read the reply — so requiring JSON forces a preflight, and
the preflight is where a foreign form is stopped.

A page that is being unloaded does not get a preflight. `navigator.sendBeacon`
with an `application/json` blob and `fetch({ keepalive: true })` with a JSON
`Content-Type` both report success and both die before the server sees them
when the API is on another origin. A beacon with a **string** body is
`text/plain` and arrives. Declare the endpoint that receives it:

```ts
const tracking = defineContract(
  { prefix: 'tracking', scope: 'public' },
  {
    track: {
      method: 'POST', path: '/events', desc: 'Batch track browser events',
      safelistedBody: true,
      maxJsonBodyBytes: 256 * 1024,
      input: TrackEventsRequestSchema,
      output: TrackEventsResponseSchema,
    },
  },
)

// browser, on `pagehide`
navigator.sendBeacon(urls.tracking.track(), JSON.stringify(batch)) // text/plain;charset=UTF-8
```

The body is parsed by the same JSON parser, validated against the same `input`
and bounded by the same `maxJsonBodyBytes`; `application/json` keeps working.
What changes is one rule, and it is the rule that keeps the door from being a
hole: a `text/plain` body is accepted **only from an `Origin` on the server's
explicit `cors.origin` allow-list**. Everything else is a `403` before the text
is read:

| Request | Outcome |
|---------|---------|
| `Origin` on the allow-list (string or list, case-insensitive) | parsed |
| `Content-Type: text/plain; charset=application/json` from a foreign origin | `403` — the media type is compared whole, never as a substring |
| `Origin` of a site the server never named | `403` |
| `Origin: null` — sandboxed iframe, cross-origin redirect, `file://` | `403` |
| no `Origin` header | `403` |
| server `cors.origin: '*'` | `403` — a wildcard is not an allow-list |
| origin policy granted the origin `{ credentials: true }` | parsed |
| origin policy granted `{ credentials: false }` or `false` | `403` — only an origin trusted with credentials may post text |
| server without `cors` | `403` — there is no allow-list |
| `application/json` from any origin | unchanged — never subject to the check |

The check is a browser invariant, not authentication: a `curl` with a stolen
cookie and a forged `Origin` passes, and that is an authenticated call, not a
cross-site one. Two things follow for the application:

- **`sendBeacon` sends no headers.** A bearer-authenticated client has to put
  its token in the body — and the body is read *after* `authorize`, so that
  token is available in `beforeHandle` or the handler, never in an auth hook.
  Cookie-authenticated apps are unaffected.
- **`POST` only.** `defineContract` refuses the flag on `GET`, `HEAD`, `PUT`,
  `PATCH`, `DELETE`, multipart, streaming and input-less endpoints: none of them
  is a simple request with a JSON body, so the flag would only widen the surface.

Unlike `rawBody`, the flag does not force `expose: ['HTTP']` — a beacon endpoint
may still be a tool; only HTTP body parsing changes. OpenAPI lists both media
types with one schema. → ADR 0165

A [raw route](#raw-routes) has none of this: `parseBody` reads any
`Content-Type`, so a raw beacon route is reachable from any site with the
user's cookies unless the route checks `Origin` itself. Prefer the flag.

### Choosing an HTTP boundary

| Need | Contract declaration | What remains framework-owned |
|------|----------------------|------------------------------|
| Typed JSON request/response | ordinary `input` / `output` | routing, auth, schemas, hooks, client, OpenAPI |
| HMAC-signed JSON | `rawBody: true` + `input` / `output` | the same pipeline plus the exact decoded request text |
| Page-unload beacon from another origin | `safelistedBody: true` + `input` / `output` | the same pipeline; a `text/plain` body is admitted only from an allow-listed `Origin` |
| File upload | typed `multipart` descriptor | file cardinality/limits, text input validation and client form encoding |
| File, stream or redirect response behind contract auth | `rawResponse: true` | request parsing, route identity, auth and typed URL/client surface |
| Transport that cannot be expressed as the contract pipeline | `RawRoute` | only raw routing, CORS, request hook and error normalisation |

`rawBody` is for JSON signatures: verify `ctx.rawBody` against the signature
header, then use the already validated `ctx.input`. A provider-specific binary
signature protocol, OAuth callback or WebSocket upgrade can be a real raw route,
but it must own its validation and authorization explicitly.

## Typed JSON response metadata

A JSON endpoint that must attach dynamic HTTP headers while preserving typed
output declares `responseMeta`. The handler still returns ordinary data:

```ts
const auth = defineContract({ prefix: 'auth' }, {
  complete: {
    method: 'POST', path: '/complete', desc: 'Complete authentication',
    input: CompleteAuthSchema,
    output: AuthUserSchema,
    responseMeta: { status: 200 },
  },
})

complete: async ({ input, response }) => {
  const result = await authenticate(input.token)
  response.headers.append('Set-Cookie', session.set(result.sessionId))
  response.headers.append('Set-Cookie', preferences.set(result.preferencesId))
  return result.user
}
```

`ctx.response.headers` is a fresh Web Fetch `Headers` bag per request. `append`
preserves repeated `Set-Cookie` values on Bun and Node. The endpoint is
HTTP-only, but its typed client method still resolves to `AuthUser` — not
`Response` — and the final data still passes group/global `afterHandle` and the
declared `output` schema exactly once.

`responseMeta.status` is static contract metadata and OpenAPI publishes the same
2xx code. Without it, an endpoint with `output` uses `200`; an endpoint without
`output` uses `204`. A nullable output returns JSON `null` with status `200` —
the runtime value never turns a declared response body into no content.
`undefined` violates a declared output, while returning non-null data without an
output schema is also a server fault. Bodyless `204`/`205` cannot be combined
with `output`. Redirects, streams, files and handler-owned status/body logic
remain [`rawResponse: true`](#raw-response-endpoints).

Collected headers are merged only after the complete success pipeline. A
handler, hook or output-validation failure discards them. `Content-Type`,
`Content-Length`, `x-request-id` and every `Access-Control-*` header remain
framework-owned; trying to set one fails loudly with the endpoint identity.
→ [ADR 0052](../decisions/0052-typed-json-response-metadata.md)

## Raw-response endpoints

An endpoint that answers with **bytes rather than data** — a PDF download, a
file, an SSE stream — declares `rawResponse: true` and returns the `Response` itself:

```ts
// contract
export const documents = defineContract(
  { prefix: 'documents', scope: 'admin' },
  {
    download: {
      method: 'GET', path: '/:id/pdf', desc: 'Download a document as a PDF',
      params: z.object({ id: z.uuid() }),
      rawResponse: true, contentType: 'application/pdf',
    },
  },
)

// handler — no guard on the first line; `beforeHandle` already ran
download: (ctx) => serveFile(ctx.req, { path: pathFor(ctx.params.id),
                                        filename: 'offer.pdf' }),
```

The request half is untouched: `params`, `input` and `multipart` parse and
validate exactly as elsewhere, and the endpoint goes through `beforeHandle` — so
the **auth gate applies without a guard in the handler**. Only the response is
handed over, so there is no `output` schema, `afterHandle` is skipped (it
transforms data; there is none) and the endpoint is HTTP-only: never an MCP
tool, an agent tool or a CLI command. Declaring `output`, `tool` or a non-HTTP
`expose` alongside `rawResponse` is a type error, and throws
at definition time for a contract assembled at runtime.

On the typed client the method resolves to the untouched `Response` — the
filename lives in `Content-Disposition`, so a `Blob` alone would lose it:

```ts
const client = createClient(documents, http)
const res = await client.download({ id })          // Response
const name = res.headers.get('Content-Disposition')
const blob = await res.blob()
```

When the browser should navigate or assign the endpoint directly to `src`, use
[`createUrlBuilder`](./client.md#contract-url-builders). Raw-response GET methods
are included, while mutation and multipart methods are intentionally absent.

Cross-origin, remember that those headers are readable only because CORS exposes
them — see [`cors.exposeHeaders`](#serving-files--range-requests).

**Raw response or [raw route](#raw-routes)?** Both hand the `Response` to your
code. A raw-response *endpoint* stays in the contract: only its response is
raw — it is still routed, gated, typed and documented like every other endpoint.
A raw *route* is outside the contract entirely — no schemas, no auth gate, no
client — which is what you want for an OAuth redirect or a non-JSON webhook. A
signed JSON webhook can stay validated through
[`rawBody: true`](#signed-json-webhooks).

If an endpoint returns typed JSON and only needs an additional status/header,
use [`responseMeta`](#typed-json-response-metadata), not `rawResponse`: the raw
variant deliberately transfers response ownership and changes the client result
to `Response`.

⚠️ **Delete the old raw route when you move an endpoint into the contract.** Raw
routes are matched **first**, so a leftover one keeps serving the bytes and the
contract endpoint — with its auth gate — never runs. stitchkit warns at startup
when a raw route shadows a contract route, naming both and the scope being
bypassed; treat that warning as a bug.

⚠️ **A path built from user input needs a containment check.** `staticRoute`
enforces it; `serveFile` deliberately leaves it to the caller, so an endpoint
serving `/:filename` must not pass it through:

```ts
import { isWithinDir, serveFile } from 'stitchkit/server'
import { resolve } from 'node:path'

const ROOT = resolve('./uploads')

file: (ctx) => {
  const target = resolve(ROOT, ctx.params.filename)
  // `../../etc/passwd` resolves outside ROOT — reject before touching disk.
  if (!isWithinDir(ROOT, target)) throw notFound('File not found')
  return serveFile(ctx.req, { path: target })
},
```

`implementRemote` proxies a raw-response endpoint like any other — the remote
`Response` is forwarded verbatim. Request headers are not relayed, so a `Range`
sent to the proxy does not reach the origin and the full body comes back.
→ ADR 0038.

## Raw routes

Some routes cannot be a clean JSON contract — an OAuth redirect, a webhook with
signature verification, static files, the Socket.IO endpoint. `rawRoutes` are
plain `Request → Response` handlers, matched by the same router (shared CORS and
`onRequest`) but with no schema parsing and no `beforeHandle` gate — a raw route
authorises itself.

```ts
createServer({
  services,
  rawRoutes: [
    {
      method: 'GET',
      path: '/health',
      handler: () => Response.json({ status: 'ok' }),
    },
    {
      method: 'POST',
      path: '/webhooks/:provider',
      serviceName: 'webhooks',
      action: 'receive',
      handler: (req, ctx) => handleWebhook(ctx.params.provider, req),
    },
  ],
})
```

An `OPTIONS` raw route can handle a preflight when global `cors` is disabled.
With global CORS enabled the server handles it before hooks and routing.

`serviceName` and `action` are optional observability identity. Declare
`serviceName` when audit, logging, sampling or another cross-cutting policy
groups this raw route with a service; add `action` when the policy needs an
operation within that service. StitchKit never derives either from `path`.
`action` without `serviceName`, and empty identity strings, fail at startup.

A path may be exact, carry `:param` segments, or end in `/*filePath` for a prefix
wildcard — and the two combine: `/app/:slug/*filePath` matches `/app/x/a/b` with
`ctx.params.slug === 'x'` and the remainder in `ctx.params.filePath` (a SPA
deep-link fallback). List more specific routes before the wildcard — the first
match wins. `staticRoute()` builds a raw route that serves a directory.

At startup StitchKit rejects exact duplicates, equivalent parameter shapes
(`/users/:id` vs `/users/:userId`) and any later raw route completely hidden by
an earlier raw route. Partial overlap stays legal, including the recommended
specific-before-wildcard order. `GET` and `HEAD` remain independent because that
is how the actual raw matcher dispatches them. Raw-vs-contract overlap remains a
startup diagnostic naming the bypassed contract identity and scope.

### Raw-route helpers

A raw route gives up the contract pipeline, so three things get re-implemented in
every one. `stitchkit/server` ships them — conveniences, not a second pipeline
(no auth, no schema gate beyond `parseBody`):

```ts
import { respondJson, errorResponse, parseBody, badRequest } from 'stitchkit/server'

handler: async (req) => {
  try {
    const body = await parseBody(req, MySchema)      // typed value, or null (no throw)
    if (!body) throw badRequest('invalid body')      // helpers THROW an AppError
    return respondJson(await myService(body))         // JSON; 204 when null/undefined
  } catch (err) {
    return errorResponse(err)                         // same envelope as a contract route
  }
}
```

`parseBody` reads the body up to `{ maxBytes }` — 1 MiB when you pass none, as the third
argument — and returns `null` for a larger one without reading further, so a raw route
never holds an unbounded body in memory.

The error helpers (`badRequest`, `notFound`, …) **throw** an `AppError`, so raise
them inside the `try` and let `errorResponse(err)` render it — that runs any
thrown value through the framework's `normalizeError`, so a raw route returns the
**identical** `{ error: { code, message, … } }` shape (and `x-request-id`) a
contract route does.

### Serving files & Range requests

`staticRoute(prefix, dir, { cacheControl, allowedDotNames })` serves a directory:
it checks containment, then answers the file through `serveFile`, so a static
image or video carries `ETag`, `Last-Modified` and `Accept-Ranges`, revalidates
to `304` and seeks with `206`. `cacheControl` sets `Cache-Control` on every
answer; by default none is sent.

A path with a segment that starts with a dot — `/.env`, `/.git/config`,
`/assets/.npmrc` — answers `404`, so a hidden file that ends up in the served
directory never leaves it. Name the ones you mean to publish:
`allowedDotNames: ['.well-known']`.

```ts
import { createServer, staticRoute } from 'stitchkit/server'

createServer({
  rawRoutes: [staticRoute('/static', './public', { cacheControl: 'public, max-age=3600' })],
})
```

The route answers `GET`. To serve a file chosen by your own logic — through a
contract, with `HEAD`, a download name or a custom type — call **`serveFile`**
directly. It runs on Bun and Node, streams the requested byte range and speaks
the conditional-request half of RFC 7233 / 9110:

```ts
import { defineContract } from 'stitchkit/contract'
import { implement, serveFile } from 'stitchkit/server'
import { z } from 'zod'

const MediaParams = z.object({ id: z.string() })
const media = defineContract({ prefix: 'media' }, {
  download: {
    method: 'GET', path: '/:id', desc: 'Download media',
    params: MediaParams, rawResponse: true, contentType: 'video/mp4',
  },
  inspect: {
    method: 'HEAD', path: '/:id', desc: 'Inspect media',
    params: MediaParams, rawResponse: true, contentType: 'video/mp4',
  },
})

const mediaService = implement(media, {
  download: ({ req, params }) =>
    serveFile(req, { path: pathForId(params.id), filename: 'clip.mp4' }),
  inspect: ({ req, params }) =>
    serveFile(req, { path: pathForId(params.id), filename: 'clip.mp4' }),
})
```

GET and HEAD are separate operations deliberately: declaring GET never creates
a hidden HEAD alias. Both travel through the normal contract router, params,
lifecycle/RBAC and request logging. A HEAD handler may inspect the raw query via
`ctx.req.url`, but cannot declare a request input schema or body.

`serveFile` returns `206` (range, with `Content-Range` + `Content-Length`), `200`
(full), `416` (unsatisfiable, `Content-Range: bytes */size`), `304`
(`If-None-Match` / `If-Modified-Since`), `404` (missing) or `405` (non GET/HEAD).
It always sets `Accept-Ranges: bytes`, a weak `ETag` and `Last-Modified` (so
`If-Range` keeps a changing file from being stitched from stale + fresh bytes),
and `nosniff`. `Content-Type` is auto-detected from the path — override it, or
pass `disposition` / `cacheControl` / `etag: false`, via the options.

Cross-origin, the browser lets JavaScript read only the CORS-safelisted response
headers. stitchkit therefore exposes the download-relevant ones by default
(`Content-Disposition`, `Content-Range`, `ETag`, …) — without that a `fetch`-based
download cannot recover the file's name. Override with `cors.exposeHeaders`
(extend `DEFAULT_CORS_EXPOSE_HEADERS` rather than replacing it), or pass `[]` to
emit none.

`serveFile` takes an explicit `path` and trusts it — **the caller owns
containment**. For a URL-derived path use `staticRoute` (which enforces it) or
`isWithinDir` first. The byte-range parser is exported on its own as
`parseByteRange(header, size)` for direct use and testing. → ADR 0023, ADR 0281.

## Server primitives

`stitchkit/server` also exports the primitives most APIs need. Each is a small,
focused helper — not a sub-framework.

| Helper | Does |
|--------|------|
| `serveFile()` | serve a file with `Range` / `304` / `HEAD` (media seeking) |
| `streamSSE()` | turn an `AsyncGenerator` into a Server-Sent-Events `Response` |
| `ndjsonRoute()` / `sseRoute()` | a **long-lived** subscription route, with the whole checklist |
| `parseMultipart()` | parse a typed buffered/streaming multipart descriptor |
| `createRateLimiter()` | per-key token-bucket rate limiting |
| `createCache()` + `cacheHeaders()` | in-memory TTL cache; `Cache-Control` builder |
| `createEventBus<EventMap>()` | typed in-process pub/sub |

### Contract-first streams

Use an endpoint `stream` descriptor when the item schema and completion belong
to the contract, rather than handing an application-owned `Response` to
`rawResponse`:

```ts
const Item = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('line'), text: z.string() }),
  z.object({ kind: z.literal('complete'), count: z.number().int() }),
])

const reports = defineContract({ prefix: 'reports' }, {
  watch: {
    method: 'GET', path: '/:id/watch', desc: 'Watch one report',
    params: z.object({ id: z.string() }),
    stream: {
      item: Item,
      format: 'ndjson',
      maxFrameBytes: 64 * 1024,
      terminal: z.object({ kind: z.literal('complete') }).loose(),
    },
  },
})

const service = implement(reports, {
  watch: async function* ({ params, signal }) {
    yield { kind: 'line', text: `starting ${params.id}` }
    if (signal.aborted) return
    yield { kind: 'complete', count: 1 }
  },
})
```

The handler return is inferred as `AsyncIterable<z.output<typeof Item>>`; an
invalid JavaScript producer is rejected before its value reaches the wire. Data,
safe errors and normal end use a framework envelope. The default encoded frame
limit is 256 KiB. `format` defaults to `ndjson`; `heartbeatMs` defaults to five
seconds; `idleTimeoutSeconds` defaults to disabled; `lifetimeMs` is optional.

After headers, HTTP status can no longer report failure, so the stream sends a
normalized code and never the raw internal exception. Normal producer completion
sends an explicit `end`; when `terminal` is declared, at least one item must
match it. Request abort and client iterator return abort `signal`, including a
source waiting in `next()` or suspended at a yielded item.

Contract streams are HTTP-only and cannot declare `output`, `rawResponse`,
multipart or tool exposure. They do not provide replay, cursors or durable
subscriptions. Keep using `streamingRoute` for an application-owned protocol and
`rawResponse` for arbitrary response bodies. → ADR 0117.

For an existing schema-owned NDJSON protocol, opt into direct item frames and
terminal-owned completion:

```ts
stream: {
  item: Item,
  framing: 'item',
  completion: 'terminal',
  terminal: z.object({ kind: z.literal('complete') }).loose(),
  finalLine: 'require-newline',
}
```

`item` framing is NDJSON-only and requires terminal completion. The server
writes each validated item directly, stops the source after the terminal and
never reads trailing producer values. Because this wire has no framework error
envelope, any producer/lifetime failure before terminal closes the response;
the typed client reports `STREAM_TERMINAL_MISSING`. The terminal item therefore
proves success without weakening safe post-header failure semantics. Existing
streams retain the envelope and explicit end frame by default. → ADR 0126.

### SSE streaming

`streamSSE` returns a `Response`, so its endpoint declares
[`rawResponse: true`](#raw-response-endpoints) — in a plain contract handler the response
would be serialized into `{}` (that now fails loudly instead of shipping silently).

```ts
import { streamSSE } from 'stitchkit/server'

// contract
stream: { method: 'GET', path: '/stream', desc: 'Stream tokens',
          rawResponse: true, contentType: 'text/event-stream' },

// handler
async function* tokens() { yield 'a'; yield 'b' }
stream: () => streamSSE(tokens()),    // → a text/event-stream Response
```

The client side is [`parseSSE`](./client.md#sse).

`streamSSE` is for a stream that **finishes** — a completion, a job's output.
For one that stays open, see below.

### Long-lived subscriptions

`streamSSE` assumes the generator keeps producing. A **subscription** is the
opposite: silence is its normal state, and three unrelated things have to be
right or it breaks without saying anything. (Measured: with a heartbeat under
the threshold, either of the first two alone keeps an in-process connection
alive — the first earns its place against what a heartbeat cannot reach, an
intermediary applying its own idle rule.)

1. **The generic idle timeout has to go.** Without `server.timeout(req, 0)` Bun
   resets the connection after ten seconds — a healthy connection severed on a
   schedule, precisely because the subscriber had nothing to be told.
2. **Something has to be on the wire.** Even with the timeout gone,
   intermediate proxies are under no obligation to hold a connection carrying no
   bytes.
3. **The headers have to leave at open.** A runtime sends nothing until the body
   produces a byte, so the consumer's `fetch` does not return. "Subscribed and
   silent" then looks exactly like "not answering", and there is nothing to
   inspect because there is no response yet.

`ndjsonRoute` / `sseRoute` do all three, and close the source when the consumer
goes away:

```ts
import { ndjsonRoute } from 'stitchkit/server'

const events = ndjsonRoute({
  path: '/events/subscribe',
  heartbeatMs: 5_000,                       // default; keep it well under 10s
  source: async function* (request, { signal }) {
    for await (const event of subscribe({ signal })) yield event
  },
})

createServer({ port: 3000, rawRoutes: [events] })
```

The client half is [`parseNDJSON`](./client.md#ndjson) — and the keep-alive
frame is an **empty line**, so "blank lines are skipped" is part of the
documented contract rather than an agreement between two halves of one project.
`sseRoute` frames the same source as SSE and is read by `parseSSE` unchanged.

**Honour `context.signal`.** It is the one part the route cannot do for you, and
the reason is worth knowing: an async generator serialises its requests, so
`iterator.return()` issued while a `next()` is in flight is *queued behind it*.
A subscription is in `next()` almost always, so the close would wait for an
event that may never come. The signal is aborted the moment the consumer
disconnects — through either route, a request abort or a stream cancel — and a
source that waits on it stops at once. (`iterator.return()` is still called; it
closes a source suspended at a `yield`.)

A failure part-way through arrives as a final frame carrying the framework
error envelope, normalised — once the headers are gone there is no status left
to send, and an internal message must not reach the wire raw.

### Multipart

The contract owns one descriptor for buffered and streaming delivery:

```ts
const uploads = defineContract({ prefix: 'uploads' }, {
  create: {
    method: 'POST', path: '/', desc: 'Upload media',
    input: UploadMetadataSchema,
    output: UploadedMediaSchema,
    multipart: {
      maxRequestBytes: 220 * 1024 * 1024,
      maxFieldBytes: 64 * 1024,
      files: {
        cover: { required: false, maxBytes: 10 * 1024 * 1024, contentTypes: ['image/*'] },
        media: { multiple: true, maxFiles: 4, maxBytes: 50 * 1024 * 1024 },
      },
    },
  },
})
```

Buffered delivery is the default. Each file becomes a Web `File`; single,
optional and multiple cardinality is inferred on `ctx.files`. The request cap
defaults to **25 MB** when omitted. The parser measures actual bytes including
boundaries and headers instead of trusting `Content-Length`; per-file bytes,
file count, text-field bytes and declared MIME policy are enforced while
reading. Text fields remain strings until the endpoint's Zod `input` parses
them.

For large files, set `delivery: 'stream'` and define receivers. A receiver gets
a Web `ReadableStream<Uint8Array>` and writes directly to consumer-owned
storage; StitchKit holds only bounded parser state:

```ts
const streamingUploads = defineContract({ prefix: 'uploads' }, {
  create: {
    method: 'POST', path: '/', desc: 'Upload media',
    input: UploadMetadataSchema,
    output: UploadedMediaSchema,
    multipart: {
      delivery: 'stream',
      maxRequestBytes: 260 * 1024 * 1024,
      files: { media: { maxBytes: 250 * 1024 * 1024, contentTypes: ['video/*'] } },
    },
  },
})

const service = implement(streamingUploads, {
  create: defineMultipartStream(streamingUploads.endpoints.create, {
    files: {
      media: async ({ metadata, stream, signal }) => {
        const stored = await storage.write({ metadata, stream, signal })
        return {
          value: stored,
          cleanup: () => storage.remove(stored.key),
        }
      },
    },
    handler: ({ input, files }) => mediaService.attach(input, files.media),
  }),
})
```

Receivers run sequentially in multipart order. A multiple receiver runs once
per part and the handler gets an ordered value array. `cleanup` is registered
as soon as a receiver materialises external state. Disconnect, size/policy
failure, a later receiver/text validation failure or handler failure rolls
accepted handles back exactly once in reverse order. After handler success,
ownership transfers to the application.

Authorization always completes before the multipart parser or any receiver is
started. The receiver signal is tied to the request abort. The core does not
provide filesystem/S3 adapters, retries, antivirus or a distributed
storage/database transaction; those policies belong to the application.

`parseMultipart(req, descriptor, fieldsSchema?, receivers?)` is also exported
for a custom raw transport. It uses the same descriptor and returns
`{ files, fields, rollback }`; contract endpoints should prefer the automatic
dispatcher path.

Both delivery modes preserve UTF-8 `filename` metadata, including browser `FormData` names. For
interoperability, a UTF-8 percent-encoded `filename*` parameter takes precedence over `filename`;
unsupported charsets or malformed encoding are rejected rather than falling back silently. Literal
percent sequences in ordinary `filename` are not decoded. Filenames remain untrusted metadata,
not safe filesystem paths. Part headers have a 64 KiB byte limit, are case-insensitive and reject
duplicates, folding, invalid header names and control characters. Disposition parameters reject
duplicates and unsafe field names; declared part sizes must be nonnegative safe decimal integers.

### Rate limiting

```ts
import { createRateLimiter } from 'stitchkit/server'

const limiter = createRateLimiter()
// in onRequest (`window` is in seconds):
if (!limiter.check(ip, { window: 60, max: 60 })) {
  return new Response('Too many', { status: 429 })
}
```

`createRateLimiter()` is an in-memory **token bucket** with burst capacity `max`
and continuous refill of `max / window` tokens per second (`window` is in
seconds, finite `> 0`; `max` is finite `>= 0`). Because tokens refill while
requests arrive, more than `max` requests can pass across a `window`-second span
(up to `max` immediate burst plus refilled tokens), while long-run sustained
throughput stays bounded by `max / window` requests per second. Deterministic
burst tests should either execute within one refill interval (`window / max` s)
or freeze `Date.now()`.

Use a distinct key per policy. The minute sweep drops only fully replenished
buckets. At 100,000 keys a new key displaces the least recently checked bucket
even when partially full. A displaced key returns with its full burst. Keep
strict quotas in application storage and call `limiter.destroy()` at shutdown.

### Dynamic HTTP responses

Read the original Cookie header before a framework collapses duplicate
names. `readCookie` decodes once by default and rejects conflicting values.
For opaque forwarding compare the raw values. An empty value is distinct
from an absent or conflicting cookie (`undefined`). Check both before fetching.

```ts
import { cacheHeaders, conditionalResponse, readCookie, weakETag } from 'stitchkit/http'

const session = readCookie(request.headers.get('cookie'), 'sid', { raw: true })
if (!session) return new Response(null, { status: 401 })
return fetch(previewURL, { headers: { Cookie: `sid=${session}` }, signal: request.signal })
```

For a public XML route, authorize first. Choose the language and a quoted
ETag identifying that exact version and variant. Never share a personalized
representation under a public key. Send a generation failure separately
with status 503, `Retry-After` and `cacheHeaders({ scope: 'no-store' })`.

```ts
const headers = {
  ...cacheHeaders({ scope: 'public', maxAge: 0, sMaxAge: 300, mustRevalidate: true }),
  'Content-Type': 'application/xml', Vary: 'Accept-Language', ETag: weakETag(xml),
}
return conditionalResponse(request, new Response(xml, { headers }))
```

Durations use whole seconds. A shared `sMaxAge` requires public scope.
For an explicitly private response use `{ scope: 'private', maxAge: 30 }`.
Use `staleWhileRevalidate` and `staleIfError` only when stale reuse is allowed.
The numeric form keeps its public default. `conditionalResponse` compares
`If-None-Match` on tagged 200 responses to GET and HEAD by
[weak comparison](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.2).
It skips no-store, keeps cache metadata on 304 and discards HEAD bodies
without buffering streams.

### Shared snapshots

```ts
import { createCache } from 'stitchkit/server'

const snapshots = createCache<Catalog>({ maxEntries: 100, maxLoads: 4, maxWaiters: 500 })
const catalog = (locale: string, signal: AbortSignal) =>
  snapshots.getOrLoad(`public:${locale}`, shared => readCatalog(locale, shared), {
    maxAgeSeconds: 60, signal,
  })
// On publication
snapshots.invalidate('public:')
```

Give each key a single loader policy and include every access scope and variant.
Use a separate authoritative read for a purchase. The first caller starts a load.
All readers share the value, including `null`. Use `lookup(key)` to distinguish
`{ hit: false }` from a stored null. `get` returns null on misses.

Freshness starts at successful completion. At expiry, readers wait for one new
load. Set `staleWhileRevalidateSeconds` on both the original load and a later
read to allow an immediate stale result and one background refresh. A failed
refresh leaves the original deadline intact. Ordinary loads can be retried
immediately after failure.

By default the oldest key is displaced at 1,000 entries, including loading
keys. Prefix invalidation, `clear()` and same-key `set()` cancel the old load,
fence its late writes and transparently rejoin waiting readers on the fresh
load or value (bounded at three reloads per read). Capacity displacement and
`destroy()` cancel affected loads and reject pending reads. Destroy also stops
the sweep and closes the cache. A caller abort detaches that reader. Losing
the last reader aborts a foreground load. Background refreshes run independently.

Up to 32 loaders and 1,000 waiting readers share one cache. Excess work rejects
with a RangeError unless an allowed stale value can be served immediately.
`loadTimeoutMs` defaults to 30,000. Timed-out work loses write access and
receives an abort signal. Even cancelled loaders occupy capacity until they settle.

### Event bus

```ts
import { createEventBus } from 'stitchkit/server'

const bus = createEventBus<{ 'user.created': { id: string } }>()
bus.on('user.created', ({ id }) => sendWelcome(id))
bus.emit('user.created', { id: '1' })
```

A typed in-process pub/sub — decouple a handler from the side effects of its
write without reaching for an external queue.

## OpenAPI

`generateOpenApiDocument` builds an OpenAPI 3.1 document straight from the
contracts — the contract *is* the spec, no decorators or hand-maintained
annotations (→ ADR 0018). `openApiRoute` serves it as a raw route:

```ts
import { generateOpenApiDocument, openApiRoute } from 'stitchkit/server'

const doc = generateOpenApiDocument({
  info: { title: 'My API', version: '1.0.0' },
  services: [users, orders],
})
createServer({ services: [users, orders], rawRoutes: [openApiRoute('/openapi.json', doc)] })
```

Only HTTP-exposed methods appear (an MCP/agent-only tool is skipped).

A schema with `.meta({ id: 'User' })` stands once in `components.schemas`, and
operations refer to it. So does a recursive schema. When the request side
differs, because of a default for example, it is `UserInput`. Other schemas are
inlined.

OpenAPI 3.1 has no standard multi-segment path parameter. For a contract path
ending in a named wildcard such as `/*filePath`, StitchKit keeps the literal
runtime path, omits `filePath` from the
standard `in: path` parameter list, and emits
`x-stitchkit-trailing-wildcard` on the operation with its parameter name,
schema and semantics. A generic OpenAPI client therefore cannot invent
catch-all expansion; use StitchKit's typed client or teach the generator that
extension.

### Curating the spec — `includeMethod`

To publish a **subset** — a public spec that advertises only some methods
without revealing the rest — pass `includeMethod`. It keeps the core generic:
*you* decide the policy, filtering on anything the method carries. The
recommended declarative allowlist marks endpoints with the existing `meta`
passthrough and keeps those:

```ts
// contract — declarative, one source of truth
getBalance: { method: 'GET', path: '/balance', desc: '…', scope: 'account',
              meta: { public: true }, output: BalanceSchema }

// generation — the app's policy
const publicDoc = generateOpenApiDocument({
  info: { title: 'Public API', version: '1.0.0' },
  services: [account],
  includeMethod: (m) => m.meta?.public === true,
})
```

An excluded method's whole entry — path *and* every schema inlined within it —
is simply never emitted, so nothing about a hidden endpoint leaks.

> **The filter advertises; it does not authorize.** Hiding a method from the
> spec does **not** protect it — it is still callable, and the auth `scope` gate
> is the only thing guarding it. And because `openApiRoute` closes over the
> document you hand it, the filter only matters if you feed it a filtered one:
> serve **two** documents — a full internal spec and a filtered public spec on
> separate routes — never one unfiltered `openApiRoute` on a public path.

```ts
const internal = openApiRoute('/internal/openapi.json', fullDoc)   // behind auth
const publicSpec = openApiRoute('/openapi.json', publicDoc)         // curated
```

### Security schemes — `security`

A generic client reads the spec to learn how to authenticate, and a scope name
alone does not tell it which header to send. Pass `security` to describe that in
standard OpenAPI terms: named schemes become `components.securitySchemes`, and
every protected operation gets a `security` requirement. It is keyed by the
scopes your contracts already declare, so there is no second list of which
endpoint is protected:

```ts
const publicDoc = generateOpenApiDocument({
  info: { title: 'Public API', version: '1.0.0' },
  services: [account],
  includeMethod: (m) => m.meta?.public === true,
  security: {
    schemes: {
      apiKey: { type: 'http', scheme: 'bearer', description: 'An account API key' },
    },
    // Each protected scope → the schemes that satisfy it, any one of them.
    scopes: { account: ['apiKey'] },
  },
})
```

A scheme is `{ type: 'http', scheme: 'bearer' | 'basic' }` or
`{ type: 'apiKey', in: 'header' | 'query' | 'cookie', name }` (a session cookie
is the `cookie` form). An operation is described by the scope the auth hook
checks it under:

| The operation's scope | In the document |
|---|---|
| `'public'` | no `security`, no 401/403 |
| listed in `scopes` with schemes | `security: [{ apiKey: [] }, …]` and 401/403 |
| listed with an empty list — a custom scope whose rule is `'public'` | no `security`, no 401/403 |
| not listed | generation throws, naming the operation |
| none of its own | read as `defaultScope` — pass the same value as `createAuthHook({ defaultScope })` |

Generation refuses a protected scope it cannot describe instead of emitting the
operation as open — a client would otherwise call it without a credential. Only
the operations the document advertises need a mapping: a method `includeMethod`
filters out is never checked. A scheme `scopes` names but `schemes` does not
declare, and an entry for `'public'`, are refused the same way.

The metadata describes your policy; it does not enforce it. The auth hook is
still the only gate, and removing `security` changes the document, never a
401 or 403. Credential values never belong here: describe where the key goes,
not what it is.
