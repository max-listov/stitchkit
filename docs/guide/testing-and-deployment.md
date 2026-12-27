# Testing & deployment

## Testing

stitchkit's own test suite runs on `bun:test`. The contract makes most of an
API testable without a live socket.

### Agent runtime faults and replay

`stitchkit/agent-runtime/testing` is a credential-free test entrypoint for Bun
and Node. It provides a local OpenAI-compatible SSE server with a deterministic
fault plan, a replay provider for model fixtures, and named race barriers for
event-order assertions:

```ts
import {
  createFaultProviderServer,
  createReplayAgentProvider,
} from 'stitchkit/agent-runtime/testing'

const server = await createFaultProviderServer({
  scenario: [
    { kind: 'stream-cut', afterBytes: 50 },
    { kind: 'pass', text: 'recovered' },
  ],
})

const provider = createReplayAgentProvider({
  attempts: { primary: [firstModel, recoveredModel] },
})
```

The fault vocabulary also covers connection refusal, timeout before the first
byte, HTTP errors, malformed JSON, slow streams and missing usage. Configure
runtime retry explicitly through `loop.retry`. A retry is recorded at the
durable provider-step boundary; once a tool has executed, the runtime will not
replay that attempt automatically. Always close the local server in test
teardown with `await server.close()`.

### Test generated clients in process

`createHandlerTestClient` runs the real generated client against the real Fetch
handler without opening a TCP port. It keeps URL construction, headers/cookies,
multipart encoding, cancellation, output validation, `ApiError` and
`x-request-id` correlation in the test path:

```ts
import { createHandlerTestClient } from 'stitchkit/testing'

const api = createHandlerTestClient({
  contract: notes,
  handler,
  pathPrefix: 'api',
  client: { headers: { cookie: 'session=test' } },
})

expect(await api.create({ text: 'hi' })).toEqual({ id: '1', text: 'hi' })
```

`contractConfig` accepts the same scoped `pathPrefix` / `stripPrefixKeys` as
`createClient`. `createHandlerTestClients` is the batch form for a literal
contract registry. Both helpers are Fetch-only: they construct ordinary
absolute `Request` objects and call `createHandler` directly, so Bun and Node
exercise the same framework pipeline.

### Transport conformance

`buildSurfaceManifest` v2 snapshots canonical operations separately from actual
HTTP topology and mounted MCP/Agent/CLI projections. Named MCP surfaces keep
their own advertised input digests (including `extend`, flattening and schema
policy), and named realtime contracts keep directional argument/ack input and
output digests. Compare only discovery you actually observed, then run explicit
drivers for the transports you provide:

```ts
import { bindRealtimeClient } from 'stitchkit'
import {
  assertSurfaceDiscovery,
  buildSurfaceManifest,
  createRealtimeProbeDriver,
  defineRealtimeProbe,
  runSurfaceProbes,
} from 'stitchkit/testing'

const manifest = buildSurfaceManifest({
  groups: [{ pathPrefix: '/api', services: httpServices }],
  mcpPreparation: { extend, schemaValidation, multiRound },
  mcpSurfaces: {
    member: { services: memberServices, runtimeTools },
    admin: { services: adminServices, runtimeTools },
  },
  toolSurfaces: {
    AGENT: { services: agentServices, runtimeTools },
    CLI: { services: cliServices, runtimeTools: cliRuntimeTools },
  },
  realtime: { primary: realtimeContract },
  cliCommands,
})
assertSurfaceDiscovery(manifest, {
  openApi,
  toolSurfaces: [{
    transport: 'MCP',
    surface: 'member',
    names: (await mcpClient.listTools()).tools.map((tool) => tool.name),
  }],
  AGENT: Object.keys(agentTools),
  CLI: cliHelpNames,
  realtime: {
    primary: { serverToClient: observedServerEvents, clientToServer: observedClientEvents },
  },
})

const invalidInbound = defineRealtimeProbe({
  name: 'invalid inbound payload',
  scenario: 'invalid_arguments',
  fixture: invalidPayloadFixture,
  expected: {
    outcome: 'realtime_rejected',
    code: 'REALTIME_CONTRACT_VIOLATION',
    rejection: {
      direction: 'server-inbound', phase: 'arguments',
      reason: 'invalid-arguments', fault: 'peer',
    },
    handlerCalls: 0,
  },
})

const realtimeDriver = createRealtimeProbeDriver({
  bind: (onRejected, fixture) => {
    const client = bindRealtimeClient(realtimeContract, existingTransport, { onRejected })
    const scenario = bindApplicationRealtimeScenario(client, fixture)
    return {
      connected: () => client.connected,
      invoke: scenario.invoke,
      dispose: scenario.dispose, // subscriptions only; never disconnect the transport
    }
  },
  handlerCalls: () => applicationRealtimeHandlerCalls,
})

await runSurfaceProbes({
  probes: [invalidInbound],
  drivers: { REALTIME: realtimeDriver },
})
```

MCP preparation is global because the real MCP mount has one preparation
policy; named surfaces select tools, while `extend.filter` decides which
selected operations receive extra fields. CLI selection is deliberately plain,
and Agent owns its own reachable presentation shaping.

### Tool surface gates (`checkToolSurface`)

Beyond snapshot parity, `stitchkit/testing` ships one peer-free primitive —
`checkToolSurface` / `assertToolSurface` — covering all eight recurring
surface-hygiene gates without duplicating scripts per app:

- `getReads` — every `GET` operation lives in exactly one bucket: audited `reads`,
  contract `effect: 'write'`, or a reasoned debt (`readOnlyHint: false` without `effect`).
- `cliCallable` — boots the CLI configuration and builds its managed surface,
  refusing startup faults or `[unavailable]` commands (such as fields shadowing framework or global flags).
- `noRefs` — checks advertised MCP (default or named `mcpSurfaces`) and AGENT input schemas for
  zero `$ref`, `$defs`, or `definitions` (unroll recursion with `tool.inputRecursionDepth`).
- `outputJsonSchema` — validates that every operation's `output` and `toolView.output`
  converts cleanly to JSON Schema (refusing unrepresentable schemas such as `z.date()`).
- `transportParity` — calls the same contract operation across configured HTTP, MCP, AGENT, and CLI
  targets and verifies identical wire JSON (projecting HTTP through `toolView`), identical mapped error
  codes (`ErrorCodeMapping`), and identical application error messages.
- `deadReferences` — scans portable file globs (`node:fs/promises`), in-memory sources, and endpoint
  descriptions for tool-name tokens, refusing 0 matched files and unused or tool-colliding `ignore` entries.
- `schemaRatchet` — enforces strict bidirectional equality against a baseline JSON (`writeToolSurfaceBaseline`,
  mode `0644`) for `agentSchemaBytes`, untyped input properties (excluding `inputNestingDepth`-opened paths),
  and output envelope rules (`envelopeViolations`), with an explicit `updateCommand` hint on drift. Envelope
  inspection reads every output and `toolView.output` (across plain objects, `anyOf`/`oneOf` unions, `allOf`
  intersections, and local `$ref` definitions) and flags: (1) bare array roots, (2) `list_*` / `isListOperation`
  outputs with no root object branch carrying an array `items` property (result-or-error unions pass when at
  least one branch carries array `items`), (3) any root object or union branch with an array `items` property
  that also exposes another root array (`a list carries one array, items, at its root; found: …`), and (4) any
  root object or union branch with an array `items` property that uses `cursor`, `hasMore`, or `result` instead
  of `nextCursor` (`the cursor of a list is nextCursor, not …`). Rules (3) and (4) apply to every operation
  whose output carries an array `items` property, regardless of `isListOperation`.
- `operationEffects` — requires every `POST`, `PUT`, `PATCH`, and `DELETE` operation across
  contract services, `mcpSurfaces`, and `runtimeTools` to declare an explicit `effect: 'read' | 'write'`
  (never satisfied by `tool.annotations.readOnlyHint` alone; `GET` and `HEAD` are excluded because
  `GET` is audited by `getReads`). Pass `operationEffects: true` for strict zero-debt enforcement, or
  `operationEffects: { debts: { 'service.action': 'reason' } }` as a ratchet that refuses empty reasons,
  stale or prototype-key entries, `GET`/`HEAD` entries, and operations that now declare `effect`.

```ts
import { assertToolSurface } from 'stitchkit/testing'

await assertToolSurface({
  services,
  runtimeTools,
  getReads: { registry: getReadsRegistry },
  operationEffects: true,
  cliCallable: { config: cliConfig },
  transportParity: { http: { handler }, mcp: { handler: mcpHandler }, agent: { invoker: agentInvoker }, cli: { invoker: cliInvoker }, cases },
  deadReferences: { cwd: process.cwd(), globs: ['src/prompts/**/*.md'], ignore: {} },
  schemaRatchet: { baseline: { path: 'tests/tool-surface-ratchet.json' }, updateCommand: 'bun scripts/update-ratchet.ts' },
})
```

The kit never starts a server, discovers Socket.IO topology remotely, invents
credentials or synthesises invalid Zod values. Fixtures and observations come
from the application. The realtime driver creates a rejection channel per
scenario, observes connection state before invocation, and disposes only
probe-owned subscriptions. Each scenario has one absolute deadline shared by
signalled setup, invocation and teardown. An outer timeout stops waiting; it
does not disconnect a foreign transport or retract an already emitted packet.
A missing driver is unsupported, not silently marked conformant.

### Test handlers with raw Requests

`createHandler` is the router as a plain `(req) => Promise<Response>` function —
no `Bun.serve`, no port. Drive it with a `Request`:

```ts
import { test, expect } from 'bun:test'
import { createHandler } from 'stitchkit/server'
import { implement } from 'stitchkit/server'
import { notes } from '../shared/contracts'

const handler = createHandler({
  services: [implement(notes, {
    list:   () => [],
    create: (ctx) => ({ id: '1', text: ctx.input.text }),
    get:    (ctx) => ({ id: ctx.params.id, text: 'x' }),
  })],
})

test('create returns the note', async () => {
  const res = await handler(new Request('http://test/notes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hi' }),
  }))
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ id: '1', text: 'hi' })
})
```

This lower-level form exercises the same pipeline while letting a test inspect
the raw `Response` itself.

### Test handlers directly

A handler is a plain function of `ctx`. For pure handler logic, call it with a
context object directly — no HTTP at all. The contract's types keep the test
`ctx` honest.

### Validation and errors

A bad request body comes back as `400 VALIDATION_ERROR`; a thrown `AppError`
comes back with its `code` and `status`. Assert on the envelope:

```ts
const res = await handler(new Request('http://test/notes/missing'))
expect(res.status).toBe(404)
expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Note not found' } })
```

The suite in `packages/core/tests` is the working reference for testing each
piece. Its size changes with the public surface, so the guide does not pin a
count that can drift independently from the test runner.

### Manual time for schedules and retries

`createManualClock()` from `stitchkit/testing` stands time still until the test moves it. It is
the `clock` of `createManagedSchedule`, a durable sleep, a revision signal or bounded admission,
and the `schedule` a retrier of your own takes:

```ts
import { createManagedSchedule } from 'stitchkit/application'
import { createManualClock } from 'stitchkit/testing'

const clock = createManualClock()
const schedule = createManagedSchedule({ id: 'sweep', everyMs: 1_000, clock, run })
// …start and activate it…
await clock.advance(3_500) // runs at 1 s, 2 s and 3 s of manual time; the test takes milliseconds
```

Only one `advance` (or `until`) runs at a time; a second one started before the first settled is
refused, because two interleaved moves would run time backwards.

Due timers fire in deadline order, ties in scheduling order. After each firing the clock yields
real event-loop turns, not just microtasks: a continuation that arms the next retry after an
already-readable socket or another macrotask has armed it before the clock moves on, so
`advance(10_000)` does not skip a retry armed at the fifth second. Real work of unknown length —
a request to a fake server, a hash in the thread pool — outruns any number of turns; the test
wraps the dependency it injects in a `hold`:

```ts
const request = async (body) => {
  const held = clock.hold('upload to the fake server')
  try {
    return await fakeServer.send(body)
  } finally {
    held.release()
  }
}
```

Time does not move while a hold is open; past `holdLimitMs` of real time (default 5 s)
`advance` fails with `ManualClockError` `MANUAL_CLOCK_HOLD_TIMEOUT`, naming every open hold. A
held operation that waits for the clock itself — a request timing out on a deadline — `park`s
its hold so the deadline can come. `until(done)` moves from deadline to deadline until `done()`
holds and fails with `MANUAL_CLOCK_LIMIT` past `limitMs` of manual time; `pending()` counts the
timers still waiting, so a timer leaked past `close()` shows as a number, not as a hang.

### Managed-resource conformance

Consumer-owned resource adapters can run the framework's deterministic
lifecycle matrix without importing `bun:test`:

```ts
import { defineManagedResource } from 'stitchkit/application'
import { runManagedResourceConformance } from 'stitchkit/testing'

await runManagedResourceConformance({
  createFixture: ({ controls }) => {
    const resource = defineManagedResource({
      id: 'provider-adapter',
      async start() {
        await controls.startup
        return {
          ready: controls.readiness,
          completion: controls.completion,
        }
      },
      activate: () => controls.activation,
      stopAdmission: () => provider.stopAdmission(),
      drain: () => provider.drain(),
      close: () => controls.close,
      force: () => controls.force,
    })
    return {
      resource,
      dispose: () => provider.releaseFixtureHandles(),
    }
  },
})
```

The runner creates a fresh fixture for every scenario and controls startup,
readiness, long-lived completion, activation, close and force settlement. The
adapter must wire those promises to the corresponding public resource phases;
`dispose` releases fixture-owned handles even after a failed scenario. Semantic
ordering uses controlled barriers and shutdown abort, while
`watchdogTimeoutMs` is only an emergency bound for a broken fixture. An
explicit `scenarios` subset must contain at least one stable scenario ID.

### Published-package optional-peer matrix

The repository's `consumer-lane` is a release invariant over the package users
actually install, not the source tree. One declarative matrix classifies every
public export and relevant mixed-barrel feature by browser/Bun/Node target,
installed optional peers, runtime bundle inputs, emitted-declaration inputs and
whether the built artifact can execute. Exact export-map coverage means a new
subpath fails the gate until its dependency boundary is explicit.

Peer-neutral cases run from a packed minimal install. Provider adapters run only
with their declared peer family and retain a negative missing-peer proof. A new
runtime or type-only package outside a case's budget fails with both the case id
and package name, so an accidental eager import cannot hide behind another
fixture's transitive dependency.

That includes `stitchkit/tools/invoker`: a minimal packed consumer imports it
without MCP/AI peers and executes validation, output projection and normalized
errors on Bun and Node, and so does `stitchkit/tools`, which loads no optional peer at
runtime. The adapters keep their peer budgets on their own subpaths:
`stitchkit/tools/mcp`, `stitchkit/tools/agent` and `stitchkit/tools/toolkit`.

Beside the matrix, one case is about the ARTIFACT rather than the inventory: a
program that injects the Socket.IO peer loaders is bundled and started in a
directory with no `node_modules`, under Node and under Bun with auto-install
off. It is checked as a pair — the same program without the loaders must fail
there — because a positive result alone would only show that the machine
running the check happens to have the package, which is precisely how this class
of defect stays invisible in development.

### Shipping one self-contained artifact

StitchKit resolves the optional Socket.IO peers through a variable, so a
consumer bundling an unrelated `stitchkit/server` export never has to resolve
them. A bundler cannot follow that, which matters if you ship **one file** to a
machine with no `node_modules`: the package never enters the artifact and the
failure arrives at start-up, not at build time.

Pass the loaders, and the literal lives in your source where your bundler sees
it:

```ts
const socket = await createSocketIOServer({
  cors: { origin: env.CORS_ORIGIN },
  peers: {
    server: () => import('socket.io'),
    // Bun only — on Node the engine is never asked for, and bundling a
    // Bun-only package for Node asks the bundler to carry `bun:` imports.
    bunEngine: () => import('@socket.io/bun-engine'),
  },
})
```

The packed Next/Webpack gate compiles the browser
`peers.client: () => import('socket.io-client')` loader and rejects Webpack's
"request is an expression" warning. StitchKit's runtime fallback remains lazy;
its emitted import carries a count-checked ignore directive.

Omit `peers` and nothing changes: the peers stay lazy and are resolved from the
machine. Both peers must be listed as dependencies of the package you bundle,
because they now genuinely are.

## Profiling a public SSR route

From a checkout with the workspace dependencies installed, run
`bun run smoke:next-ssr:full` on an isolated worker. The command uses the host
run queue when available, rebuilds and packs the framework, installs it in a
temporary Next application and starts a production server and a local API.
The [fixture](../../packages/core/tests/fixtures/next-ssr-retry/public-profile.mjs)
uses synthetic data. The ordinary `smoke:next-ssr` gate runs the same checks
over 64 addresses after the workspace build.

The full run visits 20,000 keys in each of two locales, 12 requests at a time.
Concurrent requests for one address also run before and after the crawl.
The page and metadata share one typed read per render through React `cache`.
Each response must match its key, locale, reader and trace. Only a declared
missing item leads to a 404. Busy and unavailable states render separately.
The API keeps a slot until slow work settles, even if the caller's deadline
expires earlier. Checking the signal before the next stage prevents more work
without assuming the dependency can cancel a running query.

The local budgets for time to the first body byte are 350, 800 and 1,500 ms
at p50, p95 and p99. After warm-up and repeated bursts the process may grow
by at most 512 MiB RSS and 128 MiB of retained heap. The report includes
coverage, statuses, peaks, and live timers after shutdown. The control cases
exercise a delayed read against an 80 ms limit, swapped pages, a missing
address, an unreleased slot and finite server query timers. These limits
describe the fixture only. Measure production with its own data and traffic.

## Deployment

### Build

A stitchkit app is a Bun program — there is no framework build step. Bundle it
however the project already does (`bun build`, or run the entry file directly).
The `stitchkit` package itself ships pre-built; you consume `dist/`, not `src/`.

### Runtime

The recommended target is **Bun ≥ 1.4** — `createServer` is `Bun.serve`. **Node
≥ 22.3** is also supported via `stitchkit/node` (see below).

```ts
createServer({
  services,
  port: Number(process.env.PORT ?? 3000),
  hostname: '0.0.0.0',
})
```

### Process signals — `bindProcessSignals`

Keep the managed handle and wire process policy explicitly. The framework
registers no signal listener on its own; `bindProcessSignals` is that explicit
step, and it owns the state machine:

```ts
import { bindProcessSignals } from 'stitchkit/server'

const server = createServer({ services, socket })

bindProcessSignals(server, {
  shutdown: { gracePeriodMs: 30_000, forceTimeoutMs: 5_000 },
  onShutdown: () => stopSchedulers(),        // before the drain starts
  onComplete: async (result) => {            // after it finishes
    await mcp.close()
    await prisma.$disconnect()
    process.exitCode = result.outcome === 'clean' ? 0 : 1
  },
  onError: (error) => {
    console.error(error)
    process.exitCode = 1
  },
})
```

- The first signal runs `onShutdown`, then one `shutdown()`.
- A later signal **forces that same chain** — never a second shutdown. Signals
  that come within 100 ms of the first are the same press and not counted:
  `bun run` passes on the Ctrl-C the terminal has sent already, and a supervisor
  may send `SIGINT` and `SIGTERM` together. The grace period is not collapsed to
  zero.
- The signal after the force — or one arriving while `onComplete` still runs —
  re-delivers the signal so its default disposition applies, letting an operator
  kill a process stuck on some other resource. This works only while nothing else
  in the process listens for that signal; if something does, the signal is
  swallowed and `onEscalationBlocked` fires instead. The framework will not call
  `process.exit` on your behalf.
- `shutdown` budgets are validated when you bind, not when the signal arrives.
  `signal` is not accepted there — the binding owns it, and that is what makes a
  later signal force the first chain.
- `onError(phase, error)` separates the phases. A failing `onShutdown`
  (`'prepare'`) is reported and the shutdown **still runs** — a failed
  preparation must not leave the server listening. A failing `onComplete`
  (`'complete'`) leaves `promise` resolved, because the transport did shut down.
  Only a failing `shutdown()` (`'shutdown'`) rejects it.

`close()` removes the listeners. Closing a binding that never received a signal
resolves `promise` with `undefined`, so an awaiting application does not hang;
closing one whose chain is already running leaves that chain to finish and keeps
the handle claimed, since a second binding could not force it. `promise` is
already observed internally, so ignoring it never raises an `unhandledRejection`.

Reading `promise` keeps the process running until it settles. An application
that only waits for its signal has no work of its own, and Node, like Bun since
1.5, ends such a process with code 13.

#### Composite shutdown target — parallel domain drains

`bindProcessSignals` takes `Pick<ManagedServerHandle, 'shutdown'>` — an
**interface**, not the server. An application whose shutdown spans several
domains (transport, bots, agent runs, broadcasts) composes them into one target;
the signal machine stays the framework's, the composition stays yours:

```ts
const composite: ShutdownTarget = {
  async shutdown(options?: ShutdownOptions): Promise<ShutdownResult> {
    const { signal } = ShutdownOptionsSchema.parse(options ?? {})
    // Domain drains run in parallel with the transport drain, all watching the
    // same force signal the second OS signal aborts.
    const [transport, bots, agents, broadcasts] = await Promise.all([
      server.shutdown(options),
      drainBots(signal),
      drainAgents(signal),
      drainBroadcasts(signal),
    ])
    return {
      ...transport,
      // Fold domain leftovers into the transport result so `onComplete` sees
      // one honest outcome.
      outcome: transport.outcome === 'clean' && bots + agents + broadcasts === 0
        ? 'clean'
        : 'forced',
    }
  },
}

bindProcessSignals(composite, { shutdown: { gracePeriodMs: 30_000 } })
```

The transport half inside stays the real managed handle — its admission gate and
HTTP drain are not reimplemented, only composed. Domain drains must watch the
`signal` themselves: it is the only channel a second OS signal has into a
running chain.

#### The last line of defence is yours

The framework never calls `process.exit`, and `process.exitCode` only takes
effect once the event loop empties — which is exactly what a stuck resource
prevents. If the deployment must exit before the supervisor's `SIGKILL`, arm an
application-side timer:

```ts
onShutdown: () => {
  setTimeout(() => process.exit(1), 60_000).unref()
},
```

`unref()` keeps the timer from holding a healthy process open; it only fires if
something else already is.

#### When NOT to use `bindProcessSignals`

- The application already runs a signal machine with states this one does not
  have (staged escalation policies, per-signal semantics beyond
  first/force/escalate). Two machines on the same signals is worse than either.
- Signal policy must differ per signal (e.g. `SIGHUP` = reload, not shutdown) —
  bind only the terminating signals here and keep the rest yours.
- Something else in the process must keep listening for the same signal: the
  escalation path restores the default disposition only when nothing else
  listens, and reports `onEscalationBlocked` otherwise.

The server owns HTTP/Socket.IO transport resources. MCP, databases, queues and
domain run-state remain application resources and close explicitly after server
drain. Do not call `runtime.stop()` or `socket.io.close()` in parallel with
`shutdown()`.

### Let the supervisor start the role, not a launcher

A shutdown chain treats a **second** signal as "stop waiting, force it now".
That is deliberate — it is how an operator escalates. It also means an extra
process between the supervisor and your role can escalate for you, by
accident.

Point the supervisor at the process that serves, not at a script runner that
starts it:

```js
// supervisor entry — the role's own process
script: 'bun', args: ['dist/index.js']

// NOT this: a launcher in between
script: 'bun', args: ['run', 'start']
```

Measured under PM2 with the launcher form: the stop signal reaches both
processes, the launcher forwards its copy, and the server sees two presses in
two turns. A declared 15 s grace period ended in 1.3 ms with
`outcome: "forced"`, `reason: "signal"` — no requests drained, and the only
visible trace was a non-zero exit code. With the direct form, the same stop is
`outcome: "clean"`.

A workspace-filtering launcher (`bun run --filter <pkg> start`) fails harder:
the signal never reaches the role at all, so no shutdown runs and the process
is torn down when the launcher dies.

Two habits make this visible instead of silent:

- log the outcome in `onComplete`, not just the exit code —
  `result.outcome`, `result.reason` and `result.durationMs` are the difference
  between "drained" and "was cut off";
- keep the supervisor's kill timeout **at or above** the grace period you
  declared, so a slow drain is not racing its own supervisor.

### Stdio process signals

An MCP stdio handle has `close()`, not managed HTTP `shutdown()` with a force
signal and deadline. Bind its process lifecycle with the truthful close-only
sibling from `stitchkit/tools`:

```ts
import { bindStdioProcessSignals, createStdioMcpServer } from 'stitchkit/tools/mcp'

const stdio = await createStdioMcpServer(config)
const binding = bindStdioProcessSignals(stdio, {
  onClose: () => stopWorkers(),
  onComplete: () => { process.exitCode = 0 },
  onError: (phase, error) => {
    console.error(phase, error) // stderr; stdout stays JSON-RPC-only
    process.exitCode = 1
  },
})

await binding.promise
```

`await binding.promise` also ends when the client goes. An MCP client stops a
stdio server by closing its input, and that runs the same chain with the reason
`closed`; do not watch `process.stdin` yourself. `onClose` gets the reason: the
signal or `closed`.

The first signal starts exactly one close chain. A same-turn duplicate is
ignored; a later signal restores the default OS disposition because the
official stdio close is not abortable and StitchKit will not pretend otherwise.
`binding.close()` removes idle listeners and resolves the promise with
`undefined`. No listener is installed until the binder is called, and the
framework never calls `process.exit()`.

### Deploy on Node

The contract, `implement`, hooks, auth and the client are runtime-agnostic. Only
the listener differs: replace `createServer` with **`serveNode`** (from
`stitchkit/node`, built on `srvx`) — same `HandlerConfig`:

```ts
import { serveNode } from 'stitchkit/node'

const server = await serveNode({
  services,
  socket,
  port: Number(process.env.PORT ?? 3000),
})

await server.shutdown({ gracePeriodMs: 30_000 })
```

Notes for a Node host:

- `stitchkit/node` declarations do not require `@types/bun`. Runtime-neutral
  raw routes use `RawRoute<TServer = unknown>`; supply a host server generic
  only when an embedding adapter passes one to `createHandler`.

- **Socket.IO** attaches to the Node HTTP server via `serveNode({ socket })`, and
  on Node the default transport is `['websocket']` — set the client to match
  (`transports: ['websocket']`). See [realtime](./realtime.md).
- **Bun-only helpers** do not run on Node: the raw WebSocket lane. `serveFile`
  and `staticRoute` work on both — on Node the body is a `node:fs` read stream —
  but in production prefer a CDN / the static front-end below.

### Production checklist

- **CORS** — set `cors.origin` to your real front-end origin(s). Do not ship
  `origin: '*'` with credentials.
- **Logging** — `logging: true` for built-in request logs, or
  `logging: { logger, skip, enrich }` to route them into your logging stack,
  drop probe noise and add your own fields.
- **Trace ids** — override `traceId` to reuse an id your platform already
  assigns, so request logs and application logs share one id. Every response
  carries it as `x-request-id`; log `$upstream_http_x_request_id` at the proxy
  to join the two logs.
- **Rate limiting** — `createRateLimiter` in `onRequest` for a global limit;
  per-route limits belong in `beforeHandle`.
- **Auth** — wire one `createAuthHook` as HTTP `hooks.authorize` and tool
  `access.gate.beforeHandle` (`access: { gate: { beforeHandle: authHook } }`);
  do not re-check auth per handler. HTTP authorization
  runs before JSON or multipart body reads.
- **Errors** — handlers throw `AppError`; let the standard envelope render them.
  Add an `onError` hook only to integrate an error tracker.
- **Secrets** — read them from the environment; never commit them.

### The static front-end

stitchkit serves the API. A SPA front-end is built and hosted separately — a
static host or CDN in production, its own dev server in development. The backend
does not serve static files (`staticRoute` exists for the occasional asset, not
a whole app). `bun create stitchkit my-app` demonstrates the supported split:
an independently built Next.js frontend and Bun/StitchKit API.

### MCP

If the app exposes MCP tools, mount `createMcpHandler` with
`createMcpHttpRoute({ path: '/mcp', handler })` and close the handler during
graceful shutdown. Production needs the `@modelcontextprotocol/server` v2 peer;
apps without MCP do not. Only an MCP host or integration-test package needs
`@modelcontextprotocol/client`.
