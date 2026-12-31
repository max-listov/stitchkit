# Getting started

stitchkit turns one contract into an HTTP API, MCP tools, AI-agent tools and a
typed client. This page gets a working app running; the rest of the guide goes
deep on each piece.

## Requirements

- [Bun](https://bun.sh) `>= 1.4` (recommended) or [Node.js](https://nodejs.org)
  `>= 22.3`. Bun is first-class; Node is supported via `stitchkit/node`.

## Install

```bash
bun add stitchkit zod
```

`zod` is a required peer — schemas are the source of truth everywhere. Other
peers are optional and pulled in only when you use the matching feature
(`@modelcontextprotocol/server` for MCP servers, `ai` for AI SDK adapters,
`socket.io*` for realtime, `@tanstack/react-query` + `react-query-kit` for
React). See [deps](#dependencies) below.

## Entrypoints

Every entrypoint is import-safe for one environment — keeping server-only code
(`Bun.serve`, the MCP SDK) out of browser bundles.

Each also declares how settled it is. **Stable** means the shape changes rarely
and only with a reason worth a migration. **Evolving** means the shape is still
being found and may be redefined in any minor — always with a
`### ⚠️ Breaking changes` entry and a migration section, never silently. Both
are legitimate choices; the difference is how often you should expect to read
the changelog. Moving an entrypoint from evolving to stable is a decision on its
own, recorded as an ADR.

| Import | Use in | Maturity | Holds |
|--------|--------|----------|-------|
| `stitchkit` | browser **and** server | stable<br>_redefined in 9 of the 62 minors since 0.94.0, most recently 0.150.0_ | `defineContract`, `createClient`, `createHttpClient`, `createSocketIOClient`, `parseSSE`, the error model |
| `stitchkit/http` | browser, React Native/Hermes **and** server | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.142.0_ | typed HTTP client factories, `ApiError`, `readContractIdentity` and the stream line errors, without optional realtime peers |
| `stitchkit/streams` | browser, React Native/Hermes **and** server | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | bytes read up to a limit, as one body, as NDJSON or as server-sent events, for a program that needs no client |
| `stitchkit/unix-client` | server (Bun or Node) | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | calls to a service over a Unix socket for a program that has no server of its own — `createUnixClientTransport` and its error, without the server, `srvx` or, on Bun, `node:http` |
| `stitchkit/realtime` | browser, React Native/Hermes **and** server | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.127.0_ | typed realtime clients, binding to an existing socket and retained topics with a required explicit Socket.IO peer loader |
| `stitchkit/device-relay` | browser, React Native/Hermes **and** server | evolving<br>_redefined in 1 of the 22 minors since 0.134.0, most recently 0.154.0_ | peer-free User Device Relay over realtime — `createDeviceRelayHub`, `createDeviceRelayAgent`, `createMemoryRelayBroker`, `deviceRelayRealtimeContract`, Fetch-compatible unary RPC and credit-paced cursor streams |
| `stitchkit/contract` | browser **and** server | stable<br>_redefined in 9 of the 62 minors since 0.94.0, most recently 0.150.0_ | the contract layer alone — `defineContract`, errors, pagination |
| `stitchkit/live` | browser **and** server | evolving<br>_redefined in 2 of the 62 minors since 0.94.0, most recently 0.127.0_ | `defineEvents` — topic declarations beside the operation contract — and watched reads: `createWatchClient`, the value/difference frame and its reassembly; live feeds over a contract stream: `liveFeedStream`, `createLiveFeed`, `followLiveFeed` |
| `stitchkit/primitives` | browser **and** server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | generic values and declarations for lifecycle, access, audit, delivery and exports, exact money and rounding tables, record ids, work with at most N calls at once |
| `stitchkit/primitives/errors` | browser **and** server | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | the chain of causes and the system code of a thrown value, for a program that needs nothing else of `stitchkit/primitives` |
| `stitchkit/handler` | browser, React Native/Hermes **and** server | evolving<br>_redefined in 4 of the 29 minors since 0.127.0, most recently 0.150.0_ | portable `createHandler`, `implement`, errors and `serveBridge` over a string `postMessage` port, with no Node built-ins |
| `stitchkit/server` | server (Bun) | stable<br>_redefined in 13 of the 62 minors since 0.94.0, most recently 0.155.0_ | `createServer`, `implement`, hooks, auth, Socket.IO server, server primitives |
| `stitchkit/node` | server (Node ≥ 22.3) | stable<br>_redefined in 5 of the 62 minors since 0.94.0, most recently 0.155.0_ | `serveNode` + the runtime-agnostic core — the Node mirror of `/server` |
| `stitchkit/tools` | server | stable<br>_redefined in 15 of the 62 minors since 0.94.0, most recently 0.152.0_ | the transport-neutral tool layer — `mountAgentTools`, `defineAgentTool`, registry, tool names and manifest, runtime tools, native tools, the OAuth provider, the durability engine; loads no optional peer at runtime |
| `stitchkit/tools/mcp` | server (Bun or Node) | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.152.0_ | the canonical MCP HTTP/stdio server, schemas and typed MCP presenters; only Zod and the MCP server SDK peers |
| `stitchkit/tools/agent` | server (Bun or Node) | evolving<br>_redefined in 2 of the 62 minors since 0.94.0, most recently 0.134.0_ | `mountAgent` — thin AI SDK `ToolSet` adapter over `mountAgentTools` for apps driving their own SDK loop; only Zod and the `ai` peer |
| `stitchkit/tools/toolkit` | server (Bun or Node) | evolving<br>_redefined in 2 of the 62 minors since 0.94.0, most recently 0.135.0_ | `createToolkit` — context-pinned MCP, peer-free agent (`mountAgentTools`), and CLI mounts; only the MCP server SDK peer (no `ai` peer) |
| `stitchkit/tools/contract` | browser + server | evolving<br>_redefined in 2 of the 62 minors since 0.94.0, most recently 0.124.0_ | the shapes a tool surface speaks — async-operation contract, snapshot and cancel schemas, view-file input/output — without the runtime that serves them |
| `stitchkit/tools/invoker` | server | stable<br>_redefined in 3 of the 62 minors since 0.94.0, most recently 0.127.0_ | peer-free `createToolInvoker` over the canonical contract tool runner |
| `stitchkit/tools/connections` | server (Bun or Node) | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.152.0_ | consume external MCP servers and a bounded OpenAPI subset — typed reauthorization, a per-request host fence and per-call credentials |
| `stitchkit/cli` | server | stable<br>_redefined in 14 of the 62 minors since 0.94.0, most recently 0.154.0_ | `createCli` / `createCliInvoker` — runtime and strict NodeNext declarations without MCP SDK / `ai` |
| `stitchkit/cli/publish` | artifact publication and HTTP serving tooling (Bun or Node, POSIX) | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | `publishCli`, shipping-input versioning (`deriveCliVersionFromShippingInputs`, `cliShippingInputsChanged`, `assertCleanCliSource`), `createCliDistributionRoutes`, and the unpublished-channel response contract (`CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE`, `isCliDistributionUnpublishedResponse`); see [CLI guide](cli.md#publishing-a-complete-version) |
| `stitchkit/remote` | browser **and** server | stable<br>_redefined in 2 of the 62 minors since 0.94.0, most recently 0.142.0_ | peer-free `implementRemote` for thin HTTP proxy processes |
| `stitchkit/process` | server (Bun or Node, POSIX) | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.133.0_ | finite native commands, byte sinks, bounded capture, process-group cancellation, opt-in Linux/Darwin owner-loss cleanup, in-process `managedSubprocessResource` sidecar supervision for `createApplication`, and contract operations executed in one-call child processes |
| `stitchkit/process/bootstrap` | bundled server entry (Bun, POSIX) | evolving<br>_redefined in 0 of the 23 minors since 0.133.0_ | narrow bootstrap that keeps the process runner lazy while carrying the package's own invocations — the owner-loss guard and the process root of launched work — in a single-file bundle or compiled standalone executable (`bun build --compile`) |
| `stitchkit/files/packaging` | build time (Bun or Node) | evolving<br>_redefined in 5 of the 62 minors since 0.94.0, most recently 0.143.0_ | installed native asset graph, integrity, Bun packaging plugin and the artifact loader check; a client bundled into one self-contained, hashed file; a typed client built into a proven npm package with several entries, declarations and external peers; no runtime install policy |
| `stitchkit/files/atomic` | server (Bun or Node) | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | a file replaced in one step, and the sweep of what an interrupted write left, for a program that needs nothing else of `stitchkit/files` |
| `stitchkit/files` | server (Bun or Node) | stable<br>_redefined in 6 of the 62 minors since 0.94.0, most recently 0.143.0_ | peer-free managed local-file boundary |
| `stitchkit/spend` | server (Bun or Node) | evolving<br>_redefined in 0 of the 29 minors since 0.127.0_ | peer-free spend gateway for paid model APIs: the attempt recorded before the call and closed on every outcome, credentials only for the provider's origin, a spooled ledger, rank-merged receipts and a reconciler |
| `stitchkit/spend/testing` | tests on Bun or Node | evolving<br>_redefined in 0 of the 29 minors since 0.127.0_ | the coverage guard: red on a model SDK import, a provider key or a provider host outside the gateway files |
| `stitchkit/service-host` | server (Bun or Node) | evolving<br>_redefined in 6 of the 29 minors since 0.127.0, most recently 0.155.0_ | peer-free host service supervision — verified versioned artifact activation, Ed25519 canonical-JSON release manifest signing by `keyId`, Linux `systemd` and macOS `launchd` units (`plutil`, `bootout`/`bootstrap`, rollback), live process/Unix-socket identity verification, and an in-process config-watched reloader |
| `stitchkit/service-host/macos` | server (Bun or Node, macOS) | evolving<br>_redefined in 4 of the 29 minors since 0.127.0, most recently 0.152.0_ | peer-free macOS bundle & packaging toolkit — fail-closed Developer ID `codesign`, inside-out multi-component `.app` signing with entitlements isolation audits and post-sign smoke, atomic signed `.dmg` packaging (`buildSignedDmg`), strict C11 launcher `.app` bundles, composable off-Applications `replaceAppBundle` / `resolveMacosBundleStagingRoot` with atomic `RENAME_SWAP` rollback and APFS case normalization, Apple 824×824 squircle `AppIcon.icns`, streaming `lsregister` maintenance with test isolation, and TCC responsibility inspection |
| `stitchkit/service-host/macos/contract` | browser + server | evolving<br>_redefined in 0 of the 4 minors since 0.152.0_ | what a service and its Mac app say to each other, without the macOS toolkit behind it — `defineMacosWindow` turns the screens of a product into a command that shows [a place in the window](local-service.md#show-a-place-in-the-window), and `macosOwnerEndpoints` carry [a question to the owner](local-service.md#ask-the-owner-through-the-app) |
| `stitchkit/service-host/work` | server (Bun or Node; Linux with systemd ≥ 236, or a process root on Linux and macOS) | evolving<br>_redefined in 0 of the 23 minors since 0.133.0_ | peer-free launch of work in its own boundary with a declared owner — a transient systemd scope or a recorded process root, the typed owner record, the one inherited variable that names the boundary, and the membership check that asks the boundary; see [native I/O](native-io.md#work-in-its-own-boundary) |
| `stitchkit/products` | browser **and** server | evolving<br>_redefined in 0 of the 7 minors since 0.149.0_ | the release contract of an installable product — the signed manifest, the installer's answer, the brief status, the product's description — and the shapes the installer answers with; see [installing products](products.md) |
| `stitchkit/products/install` | server (Bun or Node; macOS or Linux) | evolving<br>_redefined in 0 of the 7 minors since 0.149.0_ | peer-free install, update and status of products that release by that contract, on this machine or on one the application reaches — `createProductInstaller`, a plan with a digest, an outcome read back from the machine |
| `stitchkit/local-service` | server (Bun or Node) | evolving<br>_redefined in 1 of the 6 minors since 0.150.0, most recently 0.154.0_ | what a service on this machine keeps in its own SQLite database about the programs that call it — clients with keys, the rights of each and the requests that wait for the owner, one execution for one command with an outcome that survives a crash, and a journal of calls — and `connectLocalService`, with which a program connects to it; see [local services](local-service.md) |
| `stitchkit/local-service/contract` | browser + server | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | what a local service and its programs say about access, without the database behind it — `defineAccess` declares the places, the abilities and their actions, and gives the schemas of [rights and requests](local-service.md#rights) |
| `stitchkit/program` | server (Bun or Node; Linux or macOS) | evolving<br>_redefined in 0 of the 4 minors since 0.152.0_ | the folders of an installed program and its settings — described once, changed by a command or a window, read back after the write; see [folders and settings](program.md) |
| `stitchkit/program/folders` | server (Bun or Node; Linux or macOS) | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | `programFolders` alone, for a program that needs nothing else of `stitchkit/program` |
| `stitchkit/telegram` | server (Bun or Node) | evolving<br>_redefined in 10 of the 62 minors since 0.94.0, most recently 0.153.0_ | peer-free Telegram platform primitives — Mini App `initData` verification, widget limits and the `widget_query`, `shared_widget_query` and widget message schemas, send-failure classification, one outbound budget per bot token with weighted albums and per-chat 429 pauses, resumable broadcasts, the operator channel with dedupe, a Bot API transport that separates a request that never left from an unknown outcome, local Bot API files, the waveform of a voice message read from its PCM, webhook ownership and durable webhook update intake |
| `stitchkit/telegram/grammy` | server (Bun or Node) | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | the token's outbound budget as one grammY client transformer — a 429 that comes back as a response pauses its chat, and a cancelled wait is a request that never left. Includes widget methods over the same client and a two-way bridge between grammY and platform abort signals. |
| `stitchkit/telegram/html` | browser and server | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.127.0_ | Telegram's HTML as a tree — compile GFM Markdown to Telegram HTML with fence-aware splitting, clean any markup to what Telegram accepts, cut long text into valid parts by what the reader sees, check markup before it is sent |
| `stitchkit/telegram/voice` | browser and server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | the waveform of a voice message as one format — packed for `sendVoice` the way Telegram Desktop scales it, unpacked to draw it, a `getMe` read of whether the server takes it |
| `stitchkit/telegram/screens` | server (Bun or Node) | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.127.0_ | a bot's menus as declared screens over grammY — typed paths, actions and input, message reconciliation, state in any `StorageAdapter`, a test chat |
| `stitchkit/tracking` | browser **and** server | evolving<br>_redefined in 3 of the 62 minors since 0.94.0, most recently 0.127.0_ | visitor-tracking mechanics — `createTrackingClient`, the tab-shared outbox, the page-leave beacon, attribution, the contract factory; no event vocabulary, no React |
| `stitchkit/tracking/contract` | browser **and** server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | the wire shapes — the contract factory, event and visit schemas, the performance sample and its trust threshold; brings `zod` |
| `stitchkit/tracking/performance` | browser **and** server | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.127.0_ | Web Vitals from real visitors, collected after load through the optional peer `web-vitals`; no `zod` |
| `stitchkit/tracking/user-agent` | browser **and** server | evolving<br>_redefined in 0 of the 10 minors since 0.146.0_ | the browser, OS and device a User-Agent string names, in the spellings applications store; `bot` is what `isBotUserAgent` refuses; `describeUserAgent` loads no `zod`, the schemas bring it |
| `stitchkit/tracking/server` | server (Bun or Node) | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | the decisions a tracking backend makes — dispositions, visit lease over an application-owned store, active intervals, presence; no database |
| `stitchkit/release` | browser **and** server | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.127.0_ | a page follows the release it was built for — `createReleaseMarker` on the server, `createReleaseWatcher` in the browser, the `X-Build-Id` header and a socket event between them |
| `stitchkit/voice` | browser **and** server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | the mechanics of a live voice reply — `SentenceCutter`, `speakableText`, a `SpeechQueue` that synthesises ahead and stops on interruption, the conversation phases, live conversation barge-in/floor/silence/playout/double-talk/failover rules, and unified live STT/TTS stream event contracts |
| `stitchkit/voice/deepgram` | server (Bun or Node) | evolving<br>_redefined in 0 of the 4 minors since 0.152.0_ | accounted Deepgram live streaming STT WebSocket over `SpendGateway.beginStream` with disconnect transcript preservation and unified `LiveSpeechSttEvent` delivery |
| `stitchkit/voice/elevenlabs` | server (Bun or Node) | evolving<br>_redefined in 0 of the 4 minors since 0.152.0_ | accounted ElevenLabs Scribe realtime/HTTP STT and Text-to-Dialogue live streaming TTS over `SpendGateway` with disconnect preservation and `VoiceDialogVoice` adapter |
| `stitchkit/sync` | browser **and** server | evolving<br>_redefined in 1 of the 29 minors since 0.127.0, most recently 0.132.0_ | the client half of an offline-first sync — which outbox rows leave next, pending edits on top of remote rows, deletes that win until acknowledged, the cursor session, the push and page wire with an open outcome vocabulary; no driver, runs in Hermes |
| `stitchkit/sync/postgres` | server (Bun or Node) | evolving<br>_redefined in 0 of the 29 minors since 0.127.0_ | the server half — versions that commit in order, a ledger that runs each change once, a feed of what changed, inside the app's own transaction; a memory store and `checkSyncStore` |
| `stitchkit/env` | browser **and** server | evolving<br>_redefined in 1 of the 11 minors since 0.145.2, most recently 0.146.0_ | an application's environment declared once as Zod schemas — one module for the server and the browser bundle: `defineEnv` splits browser variables by `clientPrefix` and `shared` and names the ones the page brings (`fromPage`, written by `pageScript()`), `load` checks the side it runs on without writing `process.env` and refuses a server variable read in the browser, with rules between variables, one report of every problem and hidden secrets; `handle` lets a test override the values |
| `stitchkit/env/file` | server (Bun or Node) | evolving<br>_redefined in 1 of the 11 minors since 0.145.2, most recently 0.146.0_ | an environment file read by one strict grammar, the same in Bun and Node, for `load({ file })`; the checked environment, its process values and its browser `define` for a bundler's config |
| `stitchkit/postgres` | server (Bun or Node) | evolving<br>_redefined in 0 of the 20 minors since 0.136.7_ | peer-free PostgreSQL helpers — `postgresConnectionConfig` safely merges URL `?options=` with enforced `TimeZone=UTC`, `search_path` and custom parameters for `PrismaPg`/`pg.Pool`, `withSerializedPrismaTransactions` queues interactive transaction statements one at a time on a Prisma SQL driver adapter while keeping pool queries parallel, and `runRollbackTransaction` runs an interactive transaction that can intentionally roll back while returning a typed payload |
| `stitchkit/geo` | server (Bun or Node) | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.148.0_ | managed GeoIP reader generations, last-known-good reload and the optional MaxMind adapter |
| `stitchkit/geo/contract` | browser **and** server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | the place snapshot schema, for a shared contract that stores or sends `GeoAttribution`; brings `zod` |
| `stitchkit/spoken-commands` | browser **and** server | evolving<br>_redefined in 0 of the 2 minors since 0.154.0_ | what a product can be asked for by voice — `spokenCommand` beside the function that runs it, `createSpokenCommands` with live names and a revision, and one contract an assistant reads; brings `zod` |
| `stitchkit/fields` | browser **and** server | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | values with a type and the fields a person describes for them — `readValue`, `readFields` with every mistake by its place, `readAs` without a loss, exact sums; brings `zod` |
| `stitchkit/program-host` | browser + server | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | what a program in which agents work and its host say to each other — what an agent does there, what it asks its person for, what the program brings into a conversation; the schemas for both sides, the operations, and `createProgramHost` with the feeds, the check of the caller and the word of the owner before a yes counts |
| `stitchkit/xlsx` | browser **and** server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | a workbook from rows and typed columns, with no dependency; text never runs as a formula |
| `stitchkit/oauth` | browser **and** server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | provider-neutral Authorization Code + PKCE request and one-shot callback transaction mechanics |
| `stitchkit/google` | server (Bun or Node) | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.127.0_ | optional Google code exchange and verified OIDC identity adapter |
| `stitchkit/apple` | server (Bun or Node) | evolving<br>_redefined in 0 of the 12 minors since 0.144.0_ | optional Apple Sign-In OIDC ID-token verification, ES256 client-secret JWT signing, code exchange and revocation (`jose >= 6.1.0`) |
| `stitchkit/observability` | server | stable<br>_redefined in 2 of the 62 minors since 0.94.0, most recently 0.136.0_ | request/tool event projections — `createObservability`, trace context, sanitisation |
| `stitchkit/testing` | tests on Bun or Node | stable<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.138.0_ | in-process generated clients over a real Fetch handler, tool-surface audit gates (`checkToolSurface` / `assertToolSurface`), the managed-resource conformance kit and manual time for schedules and retries |
| `stitchkit/testing/macos` | tests on Bun or Node, on any system | evolving<br>_redefined in 0 of the 4 minors since 0.152.0_ | a Mac for the tests of a program that installs its own service — launchd, signatures and Apple's tools over real files; see [testing the service](local-service.md#test-the-service) |
| `stitchkit/testing/systemd` | tests on Bun or Node, on any system | evolving<br>_redefined in 0 of the 4 minors since 0.152.0_ | a systemd for the same tests — unit files, their links and the program are real files, and nothing starts; see [testing the service](local-service.md#test-the-service) |
| `stitchkit/declaration` | browser + build and deployment tooling (Bun or Node) | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.148.0_ | `ProjectDeclarationSchema` — the one machine-readable statement a repository makes about itself |
| `stitchkit/ai` | browser **and** server | evolving<br>_redefined in 0 of the 3 minors since 0.153.0_ | peer-free three-layer AI Gateway (`Provider -> Capability -> Task Route`): Zod routing/cost/catalog schemas, `ProviderRegistry`, `AiTaskRouter`, `createAiGateway`, narrow task-bound `tts`/`stt`/`text` ports, metadata-driven parameter validation and unified `onCall` spend/audit telemetry; see [AI Gateway guide](ai-gateway.md) |
| `stitchkit/ai/openrouter` | server (Bun or Node) | evolving<br>_redefined in 0 of the 3 minors since 0.153.0_ | built-in peer-free OpenRouter `AiProvider` adapter (`createOpenRouterAiProvider`) exposing `tts`, `stt`, `text` and live speech/general model catalogs over `stitchkit/agent-runtime/openrouter` |
| `stitchkit/react` | browser + server rendering | stable<br>_redefined in 3 of the 62 minors since 0.94.0, most recently 0.136.0_ | `createCursorQuery`, `createCacheBridge`, QueryClient and `ApiError` retry policy |
| `stitchkit/react/keyboard` | browser | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.115.0_ | which part of a screen gets a key — ordered layers, one Escape per level, list zones with real focus; see [keyboard guide](keyboard.md) |
| `stitchkit/react/keyboard/testing` | server (Bun or Node) | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | the keyboard layers and zones without a DOM — fakes for the window, elements and key events beside the two engines, to test the order of layers, `scope`/`inert` and the edges of a zone in milliseconds |
| `stitchkit/agent-runtime` | server | evolving<br>_redefined in 18 of the 62 minors since 0.94.0, most recently 0.152.0_ | peer-free durable conversation/run loop over `AgentModelDriver`, stateless `completeText`/`completeObject`, driver composition, history, models, prompts, fencing and events |
| `stitchkit/agent-runtime/sandbox` | server | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.136.0_ | optional Linux Bubblewrap sessions, long-lived OS process sandboxes (`createProcessSandbox`, `probeProcessSandbox`, `buildSeatbeltProfile`), durable workspaces and a host HTTP credential gateway; see [sandbox guide](sandbox.md) |
| `stitchkit/agent-runtime/testing` | tests on Bun or Node | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.136.0_ | peer-free `createScriptedModelDriver`, credential-free replay, scripted provider faults, deterministic race controls and the agent-store conformance kit |
| `stitchkit/agent-runtime/harness` | server | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.152.0_ | peer-free resource-aware process-local facade over the canonical Agent runtime; supervision stays outside |
| `stitchkit/agent-runtime/coding-tools` | server (Bun or Node) | evolving<br>_redefined in 3 of the 62 minors since 0.94.0, most recently 0.127.0_ | bounded host-authorized direct file and shell tools; a root boundary, not an OS sandbox |
| `stitchkit/agent-runtime/openrouter` | server | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.136.0_ | peer-free native OpenRouter Chat Completions SSE driver, catalog, admission, route pinning and spend reconciliation, plus typed non-chat clients (speech-to-text, text-to-speech, images, video, embeddings, rerank, System One, any endpoint through `openRouterRequestJson`) bound once by `createOpenRouterClient`; see [agent runtime guide](agent-runtime.md#openrouter-non-chat-endpoints-and-shared-transport) |
| `stitchkit/agent-runtime/openai` | server | evolving<br>_redefined in 0 of the 22 minors since 0.134.0_ | peer-free native OpenAI Responses API (`POST /v1/responses`) driver, policy schemas and provenance-aware usage normalization |
| `stitchkit/agent-runtime/anthropic` | server | evolving<br>_redefined in 1 of the 22 minors since 0.134.0, most recently 0.145.0_ | peer-free native Anthropic Messages API (`POST /v1/messages`) driver, thinking/cache policy schemas and provenance-aware usage normalization |
| `stitchkit/agent-runtime/ai-sdk` | server | evolving<br>_redefined in 0 of the 22 minors since 0.134.0_ | thin optional-peer adapter (`fromAiSdkModel`, `fromAiSdkTools`) bridging AI SDK (`LanguageModelV4` from `ai@7`) models and `ToolSet`s onto `AgentModelDriver` and `AgentToolSet`; requires `ai` |
| `stitchkit/agent-runtime/browser` | browser + server | evolving<br>_redefined in 5 of the 62 minors since 0.94.0, most recently 0.143.0_ | canonical agent records, events, reconnect cursor, interactive approval/input/permission-mode/host-status state (`deriveAgentConversationActivity`, `deriveAgentConversationState`, `delivery: 'unknown'` reconciliation) and optional conversation controller |
| `stitchkit/agent-runtime/react` | browser + server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | React subscription to an application-owned agent controller |
| `stitchkit/agent-runtime/realtime` | server (Bun or Node) | evolving<br>_redefined in 4 of the 62 minors since 0.94.0, most recently 0.143.0_ | authorized agent control over the existing Socket.IO server |
| `stitchkit/agent-executor` | server (Bun or Node) | evolving<br>_redefined in 4 of the 29 minors since 0.127.0, most recently 0.133.0_ | the executor ↔ server contract for external coding agents (Claude Code, Codex, ACP): delta vocabulary (including `ExecutorPlanDelta`) over the shared message parts, thread leases with a fence, turn phases and their reports |
| `stitchkit/agent-executor/claude` | server (Bun or Node) | evolving<br>_redefined in 0 of the 29 minors since 0.127.0_ | the Claude Code driver: the unmodified CLI over `stream-json`, permission requests answered by the host, reconcile by the input's id in the profile's transcript |
| `stitchkit/agent-executor/claude-sdk` | server (Bun or Node) | evolving<br>_redefined in 1 of the 29 minors since 0.127.0, most recently 0.131.0_ | Claude through the Agent SDK: the application's `query` (optional peer `@anthropic-ai/claude-agent-sdk`), the CLI's classifier, `canUseTool` asked of the host |
| `stitchkit/agent-executor/acp` | server (Bun or Node) | evolving<br>_redefined in 0 of the 29 minors since 0.127.0_ | an Agent Client Protocol v1 agent over stdio: settings by category, images, MCP servers, tool metadata (`title`/`kind`/`locations`), meaningful `tool_call_update` progress updates, typed `plan` deltas, `session/resume`/`load`/`list`, `session/cancel`; no reconcile |
| `stitchkit/agent-executor/codex` | server (Bun or Node) | evolving<br>_redefined in 3 of the 29 minors since 0.127.0, most recently 0.133.0_ | the Codex driver: `codex app-server` over stdio or Unix-socket WebSocket (`unix-listen` / `unix-connect`), thread policy and live controls, approval and input requests answered by the host, unknown server requests refused, reconcile by the client id in `thread/turns/list` |
| `stitchkit/agent-executor/testing` | server (Bun or Node) | evolving<br>_redefined in 1 of the 29 minors since 0.127.0, most recently 0.133.0_ | the engine conformance kit, deterministic replay driver, portable fake Codex app-server, fail-loud consumer stub factories, and schema-validated test fixtures; no optional peer |
| `stitchkit/agent-executor/testing/claude-sdk` | server (Bun or Node) | evolving<br>_redefined in 0 of the 23 minors since 0.133.0_ | the multi-turn fake Claude SDK query harness and the Claude SDK session stub, typed by the optional peer `@anthropic-ai/claude-agent-sdk` |
| `stitchkit/agent-runtime/postgres` | server (Bun or Node) | evolving<br>_redefined in 0 of the 29 minors since 0.127.0_ | the agent store, conversation reader and companion host on Postgres, over the application's own client (Bun SQL, Prisma, `pg`) |
| `stitchkit/agent-runtime/sqlite/bun` | server (Bun) | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.127.0_ | durable built-in SQLite store for the agent runtime |
| `stitchkit/agent-runtime/sqlite/node` | server (Node ≥ 22.5) | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.127.0_ | durable built-in SQLite store for the agent runtime |
| `stitchkit-tui` | terminal (Bun) | evolving | optional official OpenTUI host over a caller-composed headless runtime |
| `stitchkit-macos` | macOS 14 or later, Swift | evolving | optional Swift source for an app in the menu bar: the item with its panel and menu, the start and the two ways to quit; a part of the files also builds for iOS 17 or later |
| `stitchkit/application` | browser + server | evolving<br>_redefined in 12 of the 62 minors since 0.94.0, most recently 0.155.0_ | managed resource graph, readiness, admission, schedules, subtree restart and bounded shutdown |
| `stitchkit/application/admission` | browser + server | evolving<br>_redefined in 0 of the 1 minor since 0.155.0_ | `createBoundedAdmission` alone, for a program that needs nothing else of `stitchkit/application` |
| `stitchkit/application/grammy` | server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | a grammY bot as application resources — configuration, then polling with updates admitted by batch — and the webhook adapter |
| `stitchkit/application/opentelemetry` | server | evolving<br>_redefined in 0 of the 62 minors since 0.94.0_ | maps application snapshots onto an injected OpenTelemetry `Meter` |
| `stitchkit/application/diagnostic-journal` | server | evolving<br>_redefined in 3 of the 62 minors since 0.94.0, most recently 0.127.0_ | the local diagnostic journal — an exclusive bounded writer and snapshot reader with explicit anomalies |
| `stitchkit/application/directory-inbox` | server | evolving<br>_redefined in 1 of the 62 minors since 0.94.0, most recently 0.155.0_ | the directory inbox — entries another program drops into a directory, delivered to the application at least once |

Rule of thumb: browser code imports `stitchkit` and `stitchkit/react`; server
code adds `stitchkit/server` (or `stitchkit/node` on Node) and opts into
`stitchkit/tools`, `stitchkit/remote` or `stitchkit/files` by capability.
The full export list of each is in the [API reference](../api/reference.md).

## Project layout

A contract is shared by both sides, so it lives in its own folder:

```
src/
├── shared/contracts.ts   the contract — imported by server and client
├── server/index.ts       implement() + createServer()
└── client/api.ts         createClient()
```

## A first app

### 1. Define the contract

```ts
// src/shared/contracts.ts
import { defineContract } from 'stitchkit'
import { z } from 'zod'

const Note = z.object({ id: z.string(), text: z.string() })

export const notes = defineContract({ prefix: 'notes' }, {
  list:   { method: 'GET',  path: '/',    desc: 'List notes',  output: z.array(Note) },
  create: { method: 'POST', path: '/',    desc: 'Create note', input: z.object({ text: z.string() }), output: Note },
  get:    { method: 'GET',  path: '/:id', desc: 'Get a note',  params: z.object({ id: z.string() }), output: Note },
})
```

### 2. Implement and serve

```ts
// src/server/index.ts
import { createServer, implement, notFound } from 'stitchkit/server'
import { notes } from '../shared/contracts'

const db = new Map<string, { id: string; text: string }>()   // your database here

const service = implement(notes, {
  list:   ()    => [...db.values()],
  create: (ctx) => {                                          // ctx.input is typed
    const note = { id: String(db.size + 1), text: ctx.input.text }
    db.set(note.id, note)
    return note
  },
  get:    (ctx) => db.get(ctx.params.id) ?? notFound(),       // ctx.params is typed
})

const server = createServer({ services: [service], port: 3000 })
console.log(`Listening on ${server.url}`)
```

Each contract is served under its prefix: `notes` answers at `/notes` and
`/notes/:id`, with no other path in front.

### 3. Call it, typed

```ts
// src/client/api.ts
import { createClient, createHttpClient } from 'stitchkit'
import { notes } from '../shared/contracts'

export const api = createClient(notes, createHttpClient({ baseUrl: 'http://localhost:3000' }))

console.log(await api.create({ text: 'hi' }))   // POST http://localhost:3000/notes    → Note
console.log(await api.list())                   // GET  http://localhost:3000/notes    → Note[]
console.log(await api.get({ id: '1' }))         // GET  http://localhost:3000/notes/1  → Note
```

Start the server with `bun run src/server/index.ts`, then run the client in a
second terminal with `bun run src/client/api.ts`. `baseUrl` is where the server
listens; a browser app served from the same origin can pass its own origin, or
mount the services under a prefix (`groups: [{ pathPrefix: '/api', services: [service] }]`)
and call `baseUrl: '/api'`. The contract is the single source of truth — change it
and both the handler and the client are re-typed at once.

#### On Node

`createServer` is Bun's `Bun.serve`. On **Node ≥ 22.3**, swap it for `serveNode`
(from `stitchkit/node`, built on `srvx`) — the contract, `implement` and the
client are identical:

```ts
import { serveNode } from 'stitchkit/node'

serveNode({ services: [service], port: 3000 })
```

Add `@types/bun` as a dev dependency on Node (an optional peer — it types the
shared `stitchkit/server` surface). See [deployment](./testing-and-deployment.md#deploy-on-node).

## Dependencies

`ky` is the **only** bundled runtime dependency. Everything else is an *optional
peer* — your app installs only what the features it uses need, and owns the
version (one shared instance, no dual-version skew). This matrix is the install
map — feature → packages:

| Feature you use | Install |
|-----------------|---------|
| anything (validation) | `zod` |
| `createServer` (Bun) | — (uses `Bun.serve`) |
| `serveNode` (Node ≥ 22.3) | `srvx` (+ `@types/bun` dev) |
| In-process contract tools (`stitchkit/tools/invoker`) | — |
| Tool layer — registry, tool names, runtime tools (`stitchkit/tools`) | — |
| MCP server (`stitchkit/tools/mcp`) | `@modelcontextprotocol/server` |
| AI SDK agent tools (`stitchkit/tools/agent`) | `ai` |
| Context-pinned tool mounts (`stitchkit/tools/toolkit`) | `@modelcontextprotocol/server` |
| Agent application runtime (`stitchkit/agent-runtime`) | — (peer-free) |
| Headless Agent harness (`stitchkit/agent-runtime/harness`) | — (peer-free) |
| Agent coding tools (`stitchkit/agent-runtime/coding-tools`) | — (peer-free) |
| OpenRouter native provider (`stitchkit/agent-runtime/openrouter`) | — (peer-free) |
| OpenAI native provider (`stitchkit/agent-runtime/openai`) | — (peer-free) |
| Anthropic native provider (`stitchkit/agent-runtime/anthropic`) | — (peer-free) |
| AI SDK runtime adapter (`stitchkit/agent-runtime/ai-sdk`) | `ai` |
| Postgres agent store (`stitchkit/agent-runtime/postgres`) | — (the application's own Postgres client) |
| Typed environment (`stitchkit/env`) | — (`zod`) |
| Postgres connection options and Prisma transaction serializer (`stitchkit/postgres`) | — (peer-free; composes with `pg.Pool` and Prisma SQL driver adapters) |
| SQLite agent store (`stitchkit/agent-runtime/sqlite/bun` or `/node`) | — (runtime built-in) |
| Agent executor — Claude Agent SDK leaf (`stitchkit/agent-executor/claude-sdk`) | `@anthropic-ai/claude-agent-sdk` |
| Agent executor — consumer testing kit (`stitchkit/agent-executor/testing`) | — |
| Agent executor — Claude SDK testing kit (`stitchkit/agent-executor/testing/claude-sdk`) | `@anthropic-ai/claude-agent-sdk` (types only; runtime peer-free) |
| MCP host/client tests | `@modelcontextprotocol/client` |
| MCP Apps UI widgets | `@modelcontextprotocol/ext-apps` |
| React data layer (`stitchkit/react`) | `@tanstack/react-query` `react-query-kit` |
| Keyboard layers and list zones (`stitchkit/react/keyboard`) | `react` |
| Keyboard test bed (`stitchkit/react/keyboard/testing`) | — (peer-free) |
| MaxMind GeoIP (`stitchkit/geo`) | `maxmind` |
| Browser OAuth client (`stitchkit/oauth`) | — |
| Google OIDC verifier (`stitchkit/google`) | `google-auth-library` |
| Apple OIDC verifier (`stitchkit/apple`) | `jose` |
| **Socket.IO server on Bun** | `socket.io` `@socket.io/bun-engine` |
| **Socket.IO server on Node** | `socket.io` |
| Socket.IO client | `socket.io-client` (runtime peer; unrelated root declarations remain peer-free) |
| User Device Relay (`stitchkit/device-relay`) | — (peer-free; binds to any Socket.IO or compatible realtime transport) |
| grammY lifecycle adapters (`stitchkit/application/grammy`) | `grammy` |
| Telegram platform primitives (`stitchkit/telegram`) | — (peer-free) |
| Telegram message markup (`stitchkit/telegram/html`) | — (peer-free) |
| Telegram voice waveforms (`stitchkit/telegram/voice`) | — (peer-free) |
| Telegram grammY client transformer and signal bridge (`stitchkit/telegram/grammy`) | `grammy` (types only; the bot brings it) |
| Telegram screens (`stitchkit/telegram/screens`) | `grammy` (types only; the bot brings it) |
| OpenTelemetry gauges (`stitchkit/application/opentelemetry`) | `@opentelemetry/api` |

```bash
bun add socket.io @socket.io/bun-engine    # e.g. the Socket.IO server on Bun
```

Dynamic optional-peer adapters fail with an actionable error naming the package
and install command. Static entrypoints such as `stitchkit/tools/mcp` fail during
ESM resolution by naming the exact missing package; the feature-to-peer matrix
above is the canonical install command.

`stitchkit/tools` itself loads no optional peer, and `stitchkit/tools/toolkit`
stays free of `ai` (ADR 0338). Install only the peer of the adapter you import:

```bash
bun add @modelcontextprotocol/server@^2   # stitchkit/tools/mcp or stitchkit/tools/toolkit
bun add ai@^7                             # stitchkit/tools/agent or stitchkit/agent-runtime/ai-sdk
```

Browser, HTTP-client and React entrypoints remain usable without either MCP
package. MCP hosts and client E2E additionally install
`@modelcontextprotocol/client@^2`; Apps additionally install
`@modelcontextprotocol/ext-apps`.

## Next

- [Contracts](./contracts.md) — every endpoint field, in depth.
- [HTTP server](./server.md) — `createServer`, hooks, raw routes, primitives.
- [Typed client](./client.md) — the client, React data layer, SSE.
- [MCP & agents](./mcp-and-agents.md) — contracts as AI tools.
- [Realtime](./realtime.md) — Socket.IO and the cache bridge.
- [Auth & errors](./auth-and-errors.md) — scopes, auth hooks, the error model.
- [Browser OAuth and Google OIDC](./oauth.md) — PKCE transaction and verified provider identity.
- [Testing & deployment](./testing-and-deployment.md).
- [API reference](../api/reference.md) — every export, by entrypoint.

For a complete production-shaped app, run `bun create stitchkit my-app`. The
canonical generated topology is maintained in
[`packages/create-stitchkit/template`](../../packages/create-stitchkit/template).

For a terminal Agent host instead, run
`bun create stitchkit my-agent --template agent`, copy `.env.example` to `.env`,
set `OPENROUTER_API_KEY`, then run `bun run dev` and choose a live tool-capable
model with `/model`. The provider catalog owns the exact model id and context window and presents
weekly popularity separately from sourced benchmark observations; `OPENROUTER_MODEL` is only an
optional preferred row. That profile is a thin `stitchkit.agent.ts` composition over the official
`stitchkit-tui` package and canonical headless harness:
durable SQLite history, lazy skills, direct coding tools, approval continuations
and recovery stay framework-owned primitives, while model choice, permissions,
executables and OS isolation remain application policy.

For a long-polling Telegram bot, run
`bun create stitchkit my-bot --template telegram-bot`, copy `.env.example` to
`.env`, set `BOT_TOKEN`, then run `bun run dev`. The bot is a managed
application (`stitchkit/application` with `stitchkit/application/grammy`): its
handlers live in `src/handlers.ts`, and the entry point turns signals and a
poller that ended on its own into a bounded shutdown.

For a few public pages, run `bun create stitchkit my-site --template site`. It is a plain
React project built into ready files, without StitchKit. `bunx create-stitchkit add inquiries`
gives it a contact form, and then one Bun process answers `/api` and gives out the pages.

For a service on the owner's machine that other programs call, run
`bun create stitchkit my-service --template local-service`, copy `.env.example`
to `.env`, then run `bun run dev`. It opens no port: programs connect over a
private Unix socket, and on a Mac it runs under launchd as a signed app.
`bun run sdk:pack` packs its typed client for your other products. See
[local services](local-service.md#let-other-products-use-it).
