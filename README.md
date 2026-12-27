<p align="center">
  <img src="https://raw.githubusercontent.com/max-listov/stitchkit/main/assets/avatar.png" alt="StitchKit — a blue ball of yarn with a golden needle" width="160" />
</p>

<p align="center">
  <strong>Contract-first backend framework for Bun and Node.</strong><br/>
  Define your API once — get an HTTP API, MCP tools, AI-agent tools, a CLI and a typed client.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/stitchkit"><img src="https://img.shields.io/npm/v/stitchkit?color=2563eb" alt="npm version" /></a>
  <a href="https://github.com/max-listov/stitchkit/actions/workflows/ci.yml"><img src="https://github.com/max-listov/stitchkit/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/stitchkit?color=2563eb" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/runtime-Bun-fbf0df?logo=bun&logoColor=000" alt="Bun" />
  <img src="https://img.shields.io/badge/runtime-Node%20%E2%89%A522.3-339933?logo=nodedotjs&logoColor=fff" alt="Node >= 22.3" />
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/max-listov/stitchkit/main/assets/infographic-hero.jpg" alt="One contract becomes an HTTP API, MCP tools, AI-agent tools and a typed client" width="100%" />
</p>

<p align="center">
  <em>One <code>defineContract()</code> → an HTTP API, MCP tools, AI-agent tools and a CLI on the server — plus a fully-typed client to call them.</em>
</p>

---

## Why

- **One contract, five surfaces.** Define your API once — get HTTP routes, MCP tools (for Claude/Cursor), AI SDK tools (for agents), a [CLI](./docs/guide/cli.md) (for scripts & Skills), and a typed client.
- **Zero HTTP framework deps.** Built on `Bun.serve()` (Bun) or `srvx` (Node). No Hono, no Elysia, no Express.
- **Fullstack type safety.** Server handlers, client calls, MCP tools — all typed from the same contract.
- **Inspectable.** A focused core with explicit adapters. No generated
  application code or framework build step in your app.
- **Thin over what you already use.** WebSocket = Socket.IO (`createSocketIOClient` / `createSocketIOServer`). React data layer = `react-query-kit` (`createCursorQuery`). stitchkit owns the contract and the transport — not its own competing WebSocket or hook engine.

### The problem it solves

A modern backend exposes the *same* operations several ways — an HTTP API for the
app, MCP tools for assistants like Claude and Cursor, tool definitions for AI
agents, and a CLI for scripts and Skills. Written by hand, that is one surface
described many times: many places to drift, many places to keep in sync.
stitchkit collapses them into a single contract — change it once, every surface
and the typed client move together.

<p align="center">
  <img src="https://raw.githubusercontent.com/max-listov/stitchkit/main/assets/infographic-compare.jpg" alt="Without stitchkit: the same API hand-written three times. With stitchkit: one contract drives them all." width="100%" />
</p>

## Status

Pre-1.0. The core is stable and covered by tests, but the public API may still
change between minor versions until 1.0. Bun is first-class; Node ≥ 22.3 is
supported via `stitchkit/node`.

## Install

Start a production-shaped Next.js and StitchKit application:

```bash
bun create stitchkit my-app
cd my-app
bun run dev          # prints the address to open
```

It asks where the application keeps its data: nowhere, in SQLite (the default,
nothing to install) or in PostgreSQL. `--database none|sqlite|postgres` answers in
advance.

For a few public pages, run `bun create stitchkit my-site --template site`: a plain
React project built into ready files that any web server gives out, with a contact form
when you ask for it.

Three smaller templates start from the same command:
`bun create stitchkit my-agent --template agent` (a terminal coding agent over
OpenRouter), `bun create stitchkit my-bot --template telegram-bot` (a
long-polling Telegram bot) and `bun create stitchkit my-service --template
local-service` (a service on the owner's machine that other programs call over a
private socket). Each says what to put in `.env`; see
[`create-stitchkit`](./packages/create-stitchkit/README.md).

To add StitchKit to an existing project instead:

```bash
bun add stitchkit        # Bun
npm install stitchkit    # Node
pnpm add stitchkit       # pnpm
```

## Import policy

Browser code imports browser-safe entrypoints:

```ts
import { defineContract, createClient, createHttpClient } from 'stitchkit'
import { createSocketIOClient } from 'stitchkit'
import { createCursorQuery, createCacheBridge } from 'stitchkit/react'
import { AgentRunSchema, AgentRuntimeEventSchema } from 'stitchkit/agent-runtime/browser'
import { parseSSE } from 'stitchkit'
import { createAuthorizationCodeClient } from 'stitchkit/oauth'
```

Server code imports server entrypoints:

```ts
import { createServer, createHandler, implement } from 'stitchkit/server'
import { createSocketIOServer, createAuthHook } from 'stitchkit/server'
import { createMcpHandler } from 'stitchkit/tools/mcp'
import { mountAgent } from 'stitchkit/tools/agent'
import { createAgentRuntime, defineAgentProtocol } from 'stitchkit/agent-runtime'
import { createBunSqliteAgentRuntimeStore } from 'stitchkit/agent-runtime/sqlite/bun'
import { createApplication, defineManagedResource } from 'stitchkit/application'
import { implementRemote } from 'stitchkit/remote'
import { createGoogleOidcClient } from 'stitchkit/google'
```

The root `stitchkit` entrypoint is browser-safe. Server, tool, optional managed
application, peer-free agent-runtime and peer-free remote-proxy code live
behind `stitchkit/server`, `stitchkit/tools`, `stitchkit/application`,
`stitchkit/agent-runtime` and `stitchkit/remote` respectively. Optional provider
adapters are isolated further; importing `stitchkit/application` never resolves
grammY or OpenTelemetry, and `stitchkit/agent-runtime` ships peer-free native
drivers behind `stitchkit/agent-runtime/openrouter`, `stitchkit/agent-runtime/openai`
and `stitchkit/agent-runtime/anthropic` while keeping the optional AI SDK adapter
isolated behind `stitchkit/agent-runtime/ai-sdk`. Browser code that shares agent records imports
`stitchkit/agent-runtime/browser`; it contains the canonical schemas and event
cursor but no execution, persistence or sink graph.
Durable embedded storage is isolated behind
`stitchkit/agent-runtime/sqlite/bun` and `stitchkit/agent-runtime/sqlite/node`;
neither runtime-specific built-in leaks into the neutral or browser entrypoint.
`stitchkit/agent-runtime/postgres` keeps the same store and its companions on
Postgres, over the application's own client.
Externally supervised sessions can compose the same runtime through
`stitchkit/agent-runtime/harness`; optional explicit-root lazy resources, signed approval
continuations and reconnectable control compose there. Bounded direct file, search, guarded patch,
shell and opaque-artifact tools live in the peer-free
`stitchkit/agent-runtime/coding-tools` leaf. Neither surface owns process placement,
restart, credentials, model catalogs or OS isolation.
Credential-free replay, scripted provider failures and deterministic race
controls live in `stitchkit/agent-runtime/testing` for Bun and Node tests.
The separately installed `stitchkit-tui` package adds a maintained Bun/OpenTUI host over those
headless contracts; its `stitchkit-tui/core` entrypoint exposes renderer-neutral terminal state
without React, OpenTUI or agent-runtime imports, and `stitchkit-tui/widgets` builds any terminal
application on it — tables, pickers, forms, charts, meters, dialogs — with no agent runtime
(`bunx stitchkit-tui-gallery` shows them all). Neither enters the core dependency graph.

## Managed application kernel

Use [`stitchkit/application`](./docs/guide/application-kernel.md) when several
process-local resources must start, become ready, drain and stop as one
application:

```ts
import {
  createApplication,
  createManagedSchedule,
  managedServerResource,
} from 'stitchkit/application'
import { bindProcessSignals } from 'stitchkit/server'

const app = createApplication({
  id: 'service',
  resources: [
    managedServerResource({ id: 'http', server }),
    createManagedSchedule({
      id: 'cleanup',
      everyMs: 60_000,
      run: ({ signal }) => removeExpiredRecords(signal),
    }),
  ],
})

bindProcessSignals(app)
await app.start()
```

The kernel owns dependency ordering, attempted-start rollback, readiness,
process-local admission, ephemeral schedules and bounded shutdown. It does not
own durable jobs, provider policy, retries, process restart or deployment.
`createApplicationOperationalHandlers` projects conventional status/readiness/
liveness routes from the same snapshot. Applications that already own an
OpenTelemetry SDK may opt into `stitchkit/application/opentelemetry`; the
adapter registers pull-only observable gauges on an injected Meter and owns no
exporter or SDK lifecycle.

## Quick Start

### 1. Define a contract

```ts
// shared/contracts.ts
import { defineContract } from 'stitchkit'
import { z } from 'zod'

const UserSchema = z.object({ id: z.string(), name: z.string() })
const CreateUserSchema = z.object({ name: z.string() })
const IdSchema = z.object({ id: z.string() })

export const users = defineContract({ prefix: 'users' }, {
  list:   { method: 'GET',    path: '/',    desc: 'List all users',  output: z.array(UserSchema) },
  create: { method: 'POST',   path: '/',    desc: 'Create a user',   input: CreateUserSchema, output: UserSchema },
  get:    { method: 'GET',    path: '/:id', desc: 'Get user by ID',  params: IdSchema, output: UserSchema },
  delete: { method: 'DELETE', path: '/:id', desc: 'Delete a user',   params: IdSchema },
})
```

### 2. Implement handlers

```ts
// server/index.ts
import { createServer, implement, notFound } from 'stitchkit/server'
import { users } from '../shared/contracts'

const db = new Map<string, { id: string; name: string }>()  // your database here

const service = implement(users, {
  list:   ()    => [...db.values()],
  create: (ctx) => {
    const user = { id: crypto.randomUUID(), name: ctx.input.name }
    db.set(user.id, user)
    return user
  },
  get:    (ctx) => db.get(ctx.params.id) ?? notFound(),
  delete: (ctx) => { db.delete(ctx.params.id) },
})

const server = createServer({ services: [service], port: 3000 })
console.log(`Listening on ${server.url}`)  // serves /users and /users/:id
```

### 3. Use from the client

```ts
// client/api.ts
import { createClient, createHttpClient } from 'stitchkit'
import { users } from '../shared/contracts'

const http = createHttpClient({ baseUrl: 'http://localhost:3000' })
export const api = createClient(users, http)

const max = await api.create({ name: 'Max' }) // POST /users → User
console.log(await api.list())                 // GET /users → User[]
console.log(await api.get({ id: max.id }))    // GET /users/:id → User
```

For many contracts at once, use `createClients(contractRegistry, http)`.

### 4. React data layer (react-query-kit)

stitchkit does not ship its own hook engine — pair the typed client with
[`react-query-kit`](https://github.com/liaoliao666/react-query-kit), wrapping
the client methods directly:

```ts
import { createMutation, createQuery } from 'react-query-kit'
import { api } from './api'

export const useUsers = createQuery({ queryKey: ['users'], fetcher: () => api.list() })
export const useCreateUser = createMutation({ mutationFn: api.create })
```

The ordinary generated method contains only contract variables, so it remains
safe to pass directly as a query or mutation callback. Imperative calls that
need cancellation use the method's explicit transport-options surface:

```ts
await api.create.withOptions({ name: 'Max' }, { signal })
await api.health.withOptions({ signal }) // endpoint without contract arguments
```

For cursor-paginated lists, `createCursorQuery` is the canonical helper:

```ts
import { createCursorQuery } from 'stitchkit/react'
import { api } from './api'

export const useFeed = createCursorQuery({ queryKey: ['feed'], endpoint: api.feed.list })
```

It injects `cursor` from the page param and bakes in `getNextPageParam`. Page
size is the server's call — the contract's `limit` default — never the client's.

### 5. MCP tools (for Claude, Cursor, etc.)

```ts
import { createMcpHandler, createMcpHttpRoute } from 'stitchkit/tools/mcp'

const mcp = createMcpHandler({
  serverInfo: { name: 'my-app', version: '1.0.0' },
  auth: (req) => resolveApiKey(req),     // → identity, or null for 401
  services: [service],                   // contract endpoints with expose: ['MCP']
  access: { gate: { beforeHandle: authHook } },
})

createServer({
  services: [service],
  rawRoutes: [createMcpHttpRoute({ path: '/mcp', handler: mcp })],
})

// On shutdown: await mcp.close()
```

### 6. AI Agent tools

```ts
import { mountAgent } from 'stitchkit/tools/agent'
import { generateText } from 'ai'

const tools = mountAgent(service, {
  context: { userId: 'agent-1' },
  access: { gate: { beforeHandle: authHook } },
})
const result = await generateText({ model, tools, prompt: 'Create a user named Max' })
```

For applications that want StitchKit to own durable message/run transitions,
stream checkpoints, interruption and managed-tool fencing without external AI SDK
dependencies, use the peer-free [`stitchkit/agent-runtime`](docs/guide/agent-runtime.md)
with `mountAgentTools` from `stitchkit/tools`. `mountAgent` (`stitchkit/tools/agent`)
remains the optional AI SDK adapter for application-owned loops.

### 7. WebSocket (Socket.IO)

stitchkit's WebSocket layer is Socket.IO — `polling` fallback, heartbeat, acks,
a mature client. The wrappers cover the boilerplate.

```ts
// Server
import { createServer, createSocketIOServer } from 'stitchkit/server'

const socket = await createSocketIOServer<ServerToClientEvents, ClientToServerEvents>({
  cors: { origin: 'https://app.example.com' },
})

socket.io.on('connection', (s) => { /* rooms — your domain logic; typed handshake auth via `handshake` */ })

createServer({
  services: [service],
  socket,                         // route + websocket + managed shutdown
})
```

```ts
// Client
import { createSocketIOClient } from 'stitchkit'

const socket = createSocketIOClient<ServerToClientEvents, ClientToServerEvents>({
  url: 'https://api.example.com',
})
socket.connect()
socket.on('notification', (data) => console.log(data))  // typed
socket.emit('join', { room: 'r1' })                     // typed
```

### 8. Cache Bridge

Sync Socket.IO events into the TanStack Query cache. Transport-agnostic — it
takes any emitter with `on(event, handler) => unsubscribe` (the
`createSocketIOClient` result qualifies).

```ts
import { createCacheBridge } from 'stitchkit/react'

const bridge = createCacheBridge({
  socket,
  queryClient,
  handlers: {
    notification: (data, ctx) => {
      if (ctx.isFresh(['notes'])) return            // skip echo of own mutation
      ctx.queryClient.setQueryData(['notes'], data)
    },
  },
})
bridge.connect()
// in a mutation: onSuccess: () => bridge.markFresh(['notes'])
```

### 9. SSE Streaming

```ts
import { streamSSE } from 'stitchkit/server'   // server: AsyncGenerator → SSE Response
import { parseSSE } from 'stitchkit'           // client: Response → AsyncGenerator
```

## Features

| Feature | API |
|---------|-----|
| **Contract** | `defineContract()` — single source of truth for your API |
| **HTTP Server** | `createServer()` / `createHandler()` — Bun.serve, validation, hooks, raw routes |
| **MCP Tools** | `createMcpHandler()` / `mountMcp()` — MCP tools from contracts |
| **Agent Tools** | `mountAgentTools()` / `mountAgent()` — peer-free agent tools and optional AI SDK tools from contracts |
| **Agent Runtime** | `createAgentRuntime()` — peer-free durable history, stream loop, native providers, coordination and fencing |
| **Application Kernel** | `createApplication()` plus optional bounded local diagnostics — process-local resources, readiness, schedules and bounded shutdown |
| **Typed Client** | `createClient()` / `createClients()` — typed fetch from contracts |
| **Cursor Pagination** | `createCursorQuery()` — `react-query-kit` infinite query from a contract method |
| **WebSocket** | `createSocketIOClient()` / `createSocketIOServer()` — typed Socket.IO wrappers |
| **Cache Bridge** | `createCacheBridge()` — socket events → TanStack Query cache |
| **Auth** | `createAuthHook()` / `createBearerResolver()` — scope-aware auth from `contract.scope` |
| **SSE Streaming** | `streamSSE()` / `parseSSE()` — async generator ↔ SSE |
| **NDJSON** | `ndjsonRoute()` / `parseNDJSON()` / `createNDJSONDecoder()` — bounded lines from a response, a child's stdout or a socket |
| **Events** | `createEventBus<EventMap>()` — typed in-process pub/sub |
| **Multipart** | typed buffered or streaming single/multi-file uploads with limits and MIME policy |
| **Rate Limiting** | `createRateLimiter()` — token bucket, per-key |
| **Cache** | `createCache()` — in-memory with TTL + `cacheHeaders()` |
| **Errors** | `AppError`, `notFound()`, `badRequest()`, `unauthorized()` |
| **Manual time** | `createManualClock()` (`stitchkit/testing`) — schedules, retries and deadlines advanced by the test, in order |

## How it compares

A modern backend exposes the same operations as an HTTP API, as MCP tools and as
AI-agent tools. Most stacks make you describe each surface separately.

| | **Without stitchkit** | **With stitchkit** |
|--|----------------------|--------------------|
| Define an operation | once per surface — HTTP, MCP, agent (3×) | once — `defineContract()` |
| Keep the surfaces in sync | manual; they drift apart | cannot drift — one source |
| Typed client | hand-written, or a codegen step | inferred from the contract |
| Expose a new surface | re-describe every endpoint | flip `expose` — already typed |

Versus other typed-API tools:

| Capability | stitchkit | tRPC | ts-rest | Hono / Elysia |
|------------|:---:|:---:|:---:|:---:|
| Contract is plain data — no decorators, no codegen | ✅ | ⚠️ router type | ✅ | ❌ |
| Inferred typed client | ✅ | ✅ | ✅ | ⚠️ Eden / hc |
| Plain HTTP REST routes | ✅ | ⚠️ RPC-style | ✅ | ✅ |
| **MCP tools from the same contract** | ✅ | ❌ | ❌ | ❌ |
| **AI-agent tools from the same contract** | ✅ | ❌ | ❌ | ❌ |
| No HTTP-framework dependency | ✅ | ✅ | ✅ | — it is one |

The line no other tool draws: **the same contract becomes MCP tools and AI-agent
tools** — not just an HTTP API and a client. That is what stitchkit is for.

## Lifecycle Hooks

```ts
createServer({
  services: [service],
  hooks: {
    onRequest(req) { },              // logging, rate limiting
    authorize(ctx, endpoint) { },    // auth before request-body reads
    beforeHandle(ctx, endpoint) { }, // validated-input preconditions
    afterHandle(ctx, result) { },    // transform, cache headers
    onError(ctx, error) { },         // error formatting
  },
})
```

## Auth & Scopes

Contracts carry a `scope`; `createAuthHook` enforces it on every transport from
one declarative `rules` map:

```ts
import { createAuthHook, createBearerResolver } from 'stitchkit/server'

const authHook = createAuthHook<User>({
  resolve: (ctx) => resolveSession(ctx),
  rules: {
    public: 'public',
    user: 'authenticated',
    admin: (user) => user.isAdmin,
  },
})

createServer({ services, hooks: { authorize: authHook } })
```

## Dependencies

stitchkit ships with **one runtime dependency**. Everything else is an optional
peer — an install pulls in only what the project actually uses.

| Dependency | Kind | Why this one |
|------------|------|--------------|
| `ky` | bundled, runtime | The HTTP client behind the typed client — ~13 KB, `fetch`-based, with retry, hooks and timeouts built in. The only thing stitchkit installs for you. |
| `zod` | peer, **required** | Schemas are the single source of truth. A peer so your app and stitchkit share **one** `zod` instance — `z.infer` types and `instanceof` checks break across two copies. |
| `@modelcontextprotocol/server` | peer, optional | MCP server surfaces in `stitchkit/tools/mcp` and `stitchkit/tools/toolkit`; SDK v2, protocol `2026-07-28`. |
| `@modelcontextprotocol/client` | development dependency, optional | Only consumers that run MCP client integration tests or build an MCP host. |
| `@modelcontextprotocol/ext-apps` | peer, optional | Only MCP Apps (`ui://` resources and UI metadata). |
| `ai` | peer, optional | Only the AI SDK adapters in `stitchkit/tools/agent` and `stitchkit/agent-runtime/ai-sdk`. Neutral `stitchkit/tools`, `stitchkit/tools/toolkit` and `stitchkit/agent-runtime` never resolve it. |
| Agent runtime & native providers | optional peer-free surfaces | `stitchkit/agent-runtime`, `stitchkit/agent-runtime/harness`, `stitchkit/agent-runtime/openrouter`, `stitchkit/agent-runtime/openai` and `stitchkit/agent-runtime/anthropic`; native `fetch`/SSE drivers with zero optional peers. |
| Agent coding tools | optional surface | `stitchkit/agent-runtime/coding-tools`; peer-free, host-authorized direct file and shell tools. |
| Agent runtime testing | optional test surface | `stitchkit/agent-runtime/testing`; peer-free scripted model drivers, local fault server, replay and race fixtures. |
| `stitchkit-tui` | separate optional package | Renderer-neutral `./core` state, `./widgets` for terminal applications, plus a Bun/OpenTUI terminal controller, commands, model/session pickers and authenticated local attachment over a caller-composed harness. |
| `stitchkit-macos` | separate optional package | Swift source for a Mac app in the menu bar: a panel that opens and closes like the system's own, and a Quit that leaves the item in place. It has no look. |
| `@anthropic-ai/claude-agent-sdk` | peer, optional | Only `stitchkit/agent-executor/claude-sdk`; the application supplies `query` and its own SDK version. |
| SQLite | runtime built-in, optional | `bun:sqlite` through `stitchkit/agent-runtime/sqlite/bun`, or `node:sqlite` on Node ≥ 22.5 through the Node leaf. |
| Postgres | the application's own client | `stitchkit/agent-runtime/postgres` takes a `transaction` and a `query` function (Bun SQL, Prisma, `pg`); it imports no client. |
| `grammy` | peer, optional | Only `stitchkit/application/grammy` at run time, and the declarations of `stitchkit/telegram/screens` and `stitchkit/telegram/grammy`; the neutral application kernel does not resolve it. |
| `@opentelemetry/api` | peer, optional | Type-only boundary for `stitchkit/application/opentelemetry`; the adapter has no runtime import and owns no SDK/exporter. |
| `@tanstack/react-query` + `react-query-kit` | peer, optional | Only `stitchkit/react` — `createCursorQuery`, `createCacheBridge`. |
| `react` | peer, optional | Only the React subpaths: `stitchkit/react` with the two above, and `stitchkit/react/keyboard` — keyboard layers and list zones, hooks only. |
| `socket.io` / `@socket.io/bun-engine` / `socket.io-client` | peer, optional | Only the Socket.IO wrappers. `@socket.io/bun-engine` is Bun-only; shipping one self-contained artifact? Hand the loaders to `createSocketIOServer({ peers })`. |
| `@socket.io/component-emitter` | peer, optional, **types only** | Referenced by the browser Socket.IO declarations. Arrives with `socket.io-client`; nothing imports it at runtime. |
| `srvx` | peer, optional | Only `serveNode` — the Node ≥ 22.3 HTTP adapter. Bun uses `Bun.serve` and needs nothing. |

**Why peers, not bundled.** A peer is resolved once, by your app — framework and
app code share a single instance. Bundled copies would double `zod`, split the
`react` hook runtime and break `instanceof`. Optional peers mean an app that
never touches MCP never installs the MCP SDK. → [ADR 0011](./docs/decisions/0011-bun-only-one-package.md)

The framework stays focused and inspectable: explicit adapters, no generated
application code and no framework build step in your app.

## Official starter

`bun create stitchkit my-app` generates the canonical application: separate
Next.js and Bun API processes, SQLite, PostgreSQL through Prisma or no database at
all, shared Zod contracts, typed HTTP clients, pages kept current over Socket.IO,
OpenAPI, MCP, CLI and a full set of UI components. Its only source is
[`packages/create-stitchkit/template`](./packages/create-stitchkit/template).
The application owns its tables and migrations; a PostgreSQL server is yours, named in
`DATABASE_URL`.
The template owns a committed Bun lockfile and an explicit StitchKit catalog
range, so framework and scaffolder releases advance independently.

For a minimal terminal coding-agent host, choose the second explicit profile:

```bash
bun create stitchkit my-agent --template agent
cd my-agent
cp .env.example .env
# Fill OPENROUTER_API_KEY, then choose a live model in the terminal.
bun run dev
```

Its editable `stitchkit.agent.ts` composes `stitchkit-tui`, OpenRouter, durable SQLite history,
lazy skills and direct approval-gated coding tools over the same headless Agent harness. `/model`
searches the full tool-capable catalog and shows weekly popularity independently from sourced
benchmark observations. `/status` exposes the local session ID so another process can `send` or
`interrupt` through the terminal's existing controller. The renderer and provider dependencies do
not enter StitchKit core or the default application. → [ADR 0133](./docs/decisions/0133-agent-tui-is-an-optional-package-over-one-controller.md)

## Documentation — two roads

This README is the quick start. Where you go next depends on what you're doing:

### 📦 Building an app **with** stitchkit

The full guide and API reference, in [`docs/`](./docs/README.md):

- **Guide** — [getting started](./docs/guide/getting-started.md) ·
  [contracts](./docs/guide/contracts.md) ·
  [HTTP server](./docs/guide/server.md) ·
  [typed client](./docs/guide/client.md) ·
  [MCP & agents](./docs/guide/mcp-and-agents.md) ·
  [agent runtime](./docs/guide/agent-runtime.md) ·
  [application kernel](./docs/guide/application-kernel.md) ·
  [application migration recipes](./docs/guide/application-migration-recipes.md) ·
  [realtime](./docs/guide/realtime.md) ·
  [auth & errors](./docs/guide/auth-and-errors.md) ·
  [testing & deployment](./docs/guide/testing-and-deployment.md) ·
  [multi-tenant](./docs/guide/multi-tenant.md) ·
  [upgrading](./docs/guide/upgrading.md)
- **[API reference](./docs/api/reference.md)** — every export, by entrypoint.
- **Moving to a newer version?** Run `bunx stitchkit@latest upgrade` inside your
  project. It reads the version you have from `node_modules` and the changelog
  from inside the package, and prints every breaking change between the two —
  oldest first, each with who must act. Nothing to clone, nobody to ask.
- **Coding agent?** The package ships **`llms.txt`** (an index) and
  **`llms/`** — the guide and reference cut into slices of at most 50 KB, one per
  entrypoint, so your agent loads the one it imports from
  `node_modules/stitchkit/`. For Claude Code, the repo also provides a
  [stitchkit skill](./skills/stitchkit) you can drop into `.claude/skills/`.

### 🔧 Developing stitchkit itself

- **[AGENTS.md](./AGENTS.md)** — the development guide (setup, rules, hooks,
  local-dev, breaking changes, release flow). One place for human and agent
  contributors; [CONTRIBUTING.md](./CONTRIBUTING.md) points here.
- **[Principles](./docs/PRINCIPLES.md)** — what stitchkit is, the invariants every
  change answers to, and what it says no to — one page.
- **[Architecture decisions](./docs/decisions/)** — the *why* behind the design.
- **[Roadmap](./ROADMAP.md)** · **[Changelog](./CHANGELOG.md)** ·
  security via **[SECURITY.md](./SECURITY.md)**.

## The Stitch family

stitchkit is the building-block layer of a family of focused, independently usable open-source tools for
building software with coding agents. Each runs on its own, and stitchkit depends on none of them.

| Project | Role |
|---------|------|
| **stitchkit** (this repository) | **Building blocks.** One contract becomes an HTTP API, MCP tools, AI-agent tools, a CLI and a typed client. |
| **[StitchMux](https://github.com/max-listov/stitchmux)** | **Runs the agents.** A persistent, self-healing session supervisor and typed control plane. |
| **[StitchWire](https://github.com/max-listov/stitchwire)** | **Links machines into a fleet.** Broker-mediated typed RPC, bounded streams and volatile events between machines behind NAT — no inbound ports. |
| **[StitchDevKit](https://github.com/max-listov/stitchdevkit)** | **Keeps the work accurate.** Typed project gates, task discipline and exact-SHA releases (`stitchdevkit` on npm). When its `devkit` binary is on `PATH`, this repository's heavy scripts queue through `devkit run`. |

## License

[MIT](./LICENSE) © Max Listov
