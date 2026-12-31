# Upgrading stitchkit

## Released migration: 0.155.0

### told-not-asked

**Who must act:** code that gives `reconcileIntervalMs` to `createWatchHub` or `changeSubscriptionResource`, code that
calls `startConfigReloader`, code with an exhaustive `switch` or `Record` over `ConfigReloaderPhase`, code that
gives `pollIntervalMs` or a store of its own to `createNotificationOutbox` or `createDirectoryInbox`, and a Socket.IO server that may have more than 16 MiB on the way to one client.

Nothing asks by a timer any more whether something is new. The source tells, and what could be missed is
read once when the source is back.

1. Rename the source of a JSON config and remove the interval:

   ```ts
   // Before
   startConfigReloader({ source: createPolledJsonConfigSource({ path, schema }), pollIntervalMs: 2_000, start, stop })
   // After
   startConfigReloader({ source: createJsonConfigSource({ path, schema }), start, stop })
   ```

   `PolledJsonConfigSourceOptions` is `JsonConfigSourceOptions`. `DEFAULT_CONFIG_POLL_INTERVAL_MS` is gone.
   A config on a network disk that another machine writes is not told of: call `triggerReload()` yourself.

2. A source of your own gets `watch`. It calls `changed` after every change, and once after a time in
   which it could miss some:

   ```ts
   const source: ConfigSource<Config> = {
     read: () => readFromDatabase(),
     watch(changed, failed) {
       const listener = database.listen('config', { onChange: changed, onReconnect: changed, onError: failed })
       return () => listener.close()
     },
   }
   ```

   A source that cannot tell has `watch: () => () => undefined`, and you call `triggerReload()`.

3. A config that did not start is tried again after one second, then after a pause that doubles up to 30 s.
   Give `backoff: { minDelayMs: 2_000, maxDelayMs: 2_000, jitter: 0 }` for the old rhythm.

4. Remove `reconcileIntervalMs` from `createWatchHub`. If the source of its topics can lose some, for example
   because it is a connection to another process, call `hub.reconcile()` when it is connected again:

   ```ts
   // Before
   const hub = createWatchHub({ ...config, reconcileIntervalMs: 60_000 })
   // After
   const hub = createWatchHub(config)
   changes.on('connected', () => hub.reconcile())
   ```

   When every topic is announced in the same process, there is nothing to add.

5. Remove `reconcileIntervalMs` from `changeSubscriptionResource`. Every key is still read after each connect.
   Look at the driver: it has to call `disconnected` whenever hints may have been lost, also when the library
   under it connects again by itself, and a connection that can die in silence needs a heartbeat.

6. Add `watch` to a `switch` over the phase of a `ConfigReloaderError`. It says that the source cannot tell of
   changes now; `watchFile` tries again by itself.

7. `createSocketIOServer` closes a client that has 16 MiB unsent. On Bun such a client lost messages before, on
   Node the queue grew. Does your server send large answers side by side, or many at once? Then set the limit
   to what one client may take of the memory:

   ```ts
   await createSocketIOServer({
     cors,
     unsent: { limitBytes: 64 * 1024 * 1024, onExceeded: ({ socketId, unsentBytes }) => report(socketId, unsentBytes) },
   })
   ```

   Remove a `backpressureLimit` you put on `socket.websocket` or into `composeWebSocketHandlers` for this. One
   that is smaller than `unsent.limitBytes` is now refused there.

8. Remove `pollIntervalMs` from `createNotificationOutbox` and `createDirectoryInbox`. They are told of a new
   entry, and have one timer to the moment at which something falls due. A store of `createFileStateStore`
   needs nothing. A store of your own is a `WatchedStateStore` now and needs `watch`:

   ```ts
   // Only this process writes it: `enqueue` and `accept` wake the delivery themselves.
   const store = { read, update, watch: () => () => undefined }

   // Another process writes it too: call `changed` after every change, and once after a time in which some
   // could be missed.
   const shared: WatchedStateStore<State> = {
     read,
     update,
     watch(changed, failed) {
       const listener = database.listen('outbox', { onChange: changed, onReconnect: changed, onError: failed })
       return () => listener.close()
     },
   }
   ```

   With an empty `watch` on a store that another process fills, its entries wait until this process has a
   reason of its own to look. If the database cannot tell, call `outbox.flush()` when you learn of an entry.

   Search pattern: `pollIntervalMs|reconcileIntervalMs|PolledJsonConfigSource|DEFAULT_CONFIG_POLL_INTERVAL_MS|ConfigSource<|createSocketIOServer|backpressureLimit`.

## Released migration: 0.154.0

### one-delivery-state

**Who must act:** code that reads `delivery` of a `DeviceRelayError`, and code that imports
`UnixClientDeliveryState`, `DeviceRelayDeliveryState` or `DeviceRelayDeliveryStateSchema`.
The values of `UnixClientTransportError.delivery` stay as they are.

1. Rename the values of `DeviceRelayError.delivery`:

   | Before | After |
   |---|---|
   | `not-sent` | `not-dispatched` |
   | `unknown` | `possibly-dispatched` |
   | `delivered` | `response-received` |

   ```ts
   // Before
   if (error.delivery === 'not-sent') await send()
   // After
   if (error.delivery === 'not-dispatched') await send()
   ```

2. Import the type and the schema from `stitchkit/primitives`:

   ```ts
   // Before
   import type { UnixClientDeliveryState } from 'stitchkit/server'
   import { DeviceRelayDeliveryStateSchema } from 'stitchkit/device-relay'
   // After
   import { type DeliveryState, DeliveryStateSchema } from 'stitchkit/primitives'
   ```

3. A state that was stored or sent under an old value needs the same mapping where it is read.

   Search pattern: `DeliveryState|not-sent`.

### swift-answers-keep-null

**Who must act:** an application with a Swift client from `generateSwiftSDK` that reads a
field the contract declares both optional and nullable (`.nullable().optional()`, `.nullish()`).

Such a field of an answer was `T?` and is `T??` now, as it already was in a call. `nil` means
that the field did not come, `.some(nil)` that it came as `null`.

1. Where the two are the same to you, join them:

   ```swift
   // Before
   if let owner = row.owner { show(owner) }
   // After
   if let owner = row.owner ?? nil { show(owner) }
   ```

2. Look at every comparison with `nil` by hand. `row.owner == nil` still compiles and no longer
   covers `null`; write `(row.owner ?? nil) == nil`.
3. In a change of a feed, tell them apart:

   ```swift
   switch change.owner {
   case nil: break                      // as before
   case .some(let owner): row.owner = owner // new, or no longer known
   }
   ```

   Search pattern: `\?\?$` in the generated files lists the fields.

### program-compiled-apart

**Who must act:** code with an exhaustive `switch` or `Record` over the `code` of
`BunProgramError`, and a program built with a plugin that uses `onBeforeParse`.
Every other call of `buildBunProgram` stays as it is.

1. Add both codes to every exhaustive mapping:

   ```ts
   // Before
   const texts: Record<BunProgramError['code'], string> = {
     INVALID_CONFIG: '…',
     COMPILE_FAILED: '…',
   }

   // After
   const texts: Record<BunProgramError['code'], string> = {
     INVALID_CONFIG: '…',
     COMPILE_FAILED: '…',
     CANCELLED: '…',
     TIMEOUT: '…',
   }
   ```

   Search pattern: `BunProgramError`.
2. Write a plugin that uses `onBeforeParse` with `onLoad`, or run its parser before
   the build. `buildBunProgram` refuses it by name.
3. A script that built several programs with `Promise.all` now builds them at the
   same time. Await each when the machine has little memory.

### connected-by-the-first-call

**Who must act:** code that catches a failure of `connectLocalService`, calls `.then` on it, or
expects the program to be known to the service right after it.

1. Drop the `await`, and catch the error at the first call:

   ```ts
   // Before
   const { clients, close } = await connectLocalService(config)

   // After
   const { clients, close } = connectLocalService(config)
   ```

   Search pattern: `connectLocalService`.
2. A test in which the owner allows a program that has not called yet makes one call first. The
   program is registered, and its wider policy asked for, by that call.
3. Delete an own wrapper that connects on the first call: this is what the function does now.
4. An own function that makes a file name of the name of a program can give way to
   `programKeyPath`. Compare the names first: a program whose file is not found asks for a new key,
   and the owner allows it again.

### step-says-why

**Who must act:** a program that calls `startCliStep` and gives `refuse` or `fail` an argument. A
program on `createCli` tells the reason by itself.

1. Name what was given by position, and add what the program prints as its error:

   ```ts
   // Before
   step.refuse('ORDER_IS_SENT', answer)
   step.fail('STORE_IS_AWAY')

   // After
   step.refuse({ code: 'ORDER_IS_SENT', reason: 'The order is already sent', output: answer })
   step.fail({ code: 'STORE_IS_AWAY', reason: 'The store does not answer' })
   ```

   Search pattern: `startCliStep`, then `.refuse(` and `.fail(` of what it returns. The compiler
   finds every one of them.
2. A `reason` that quotes a value of `input` is told only when `shown` shows that value. Look into the
   file of `STITCHKIT_STEPS` once.

## Released migration: 0.153.0

### telegram-forum-topic-send-failures

**Who must act:** code with an exhaustive `switch` or `Record` over
`TelegramSendFailureReason` or `TELEGRAM_SEND_FAILURE_REASONS`. Code that only
reads `retryable` and `recipientUnreachable` needs no change.

`classifyTelegramSendFailure` now returns `reason: 'thread-not-found'` for deleted
or invalid forum topics (`message thread not found`, `TOPIC_DELETED`,
`TOPIC_ID_INVALID`) and `reason: 'topic-closed'` for closed topics (`TOPIC_CLOSED`,
`forum topic is closed`). Both are permanent (`retryable: false`) and leave the
supergroup reachable (`recipientUnreachable: false`).

1. Add both reasons to every exhaustive mapping:

   ```ts
   // Before
   const code: Record<TelegramSendFailureReason, string> = {
     /* … */ unknown: 'E_UNKNOWN',
   }

   // After
   const code: Record<TelegramSendFailureReason, string> = {
     /* … */
     'thread-not-found': 'E_THREAD_NOT_FOUND',
     'topic-closed': 'E_TOPIC_CLOSED',
     unknown: 'E_UNKNOWN',
   }
   ```

   Search pattern: `TelegramSendFailureReason`, `TELEGRAM_SEND_FAILURE_REASONS`
   and every `switch` over a send-failure reason.
2. Type-check: any exhaustive table missing the two new members fails to compile.

## Released migration: 0.152.0

### launcher-commands

**Who must act:** projects that build the app of a service with `program: { kind: 'launcher' }`, or call `ensureSignedBundle`, `compileMacosLauncher` or `renderMacosLauncherSource`. Every such app has to be built and installed again.

A launcher took every command from launchd, and any program of the person can write a launchd job ([ADR 0386](../decisions/0386-a-launcher-does-not-believe-the-job-that-starts-it.md)).

1. Name what the service is started with, the same as `program.args` of `createMacosService`. `{ home: '…' }` is one file of the account, `{ any: 'word' }` one value and `{ any: 'path' }` any absolute path:

   ```ts
   // Before
   program: { kind: 'launcher' }

   // After
   program: {
     kind: 'launcher',
     commands: [['agent', '--config', { home: '.config/home/node.json' }]],
     programIdentifiers: ['com.example.home.service.program'],
   }
   ```

2. Name in `programIdentifiers` what the program is signed as: `signing.identifier` of `buildBunProgram`, the `Identifier` that `codesign -dvv` shows. It must not be the identifier of the app.
3. Name the variables of `environment` in `variables` of the launcher, or move them there into `environment`. `PATH`, `HOME`, `TMPDIR`, `USER` and `SHELL` never come from the definition of the service; write a `PATH` into the launcher.
4. A service that needs a directory gets it with `workingDirectory` of the launcher. Without one it starts in `/`.
5. In the configuration of `ensureSignedBundle`, `compileMacosLauncher` and `renderMacosLauncherSource`, replace `forwardArgv: true` with `commands`, and add `programIdentifiers` where there is no `targetExecutable`. Name the variables your program needs there too: it no longer gets the others.
6. An app that runs commands of others by its purpose says `commands: 'any'`. Allow it nothing in macOS.

### service-not-ready

**Who must act:** projects that catch `LaunchdJobError` around `install` or `restart` of `createMacosService`, those whose `ready` rejects to stop an installation at once, and those whose `ready` reads `pid`.

A program that ends as soon as it starts and one that never answers are the same failure to whoever installs it, so both are `MacosAppError` with the code `NOT_READY`.

1. Replace the check for `UNSTABLE_CANDIDATE` and `START_TIMEOUT` with one for `NOT_READY`. The message names the log, and `error.cause` is the error from before.
2. Read `error.earlierIsBack` instead of the words of the message, when you tell the person whether the earlier service runs again.
3. Let `ready` ask once. A rejection means that the service does not answer yet: it is asked again until `readyTimeoutMs`, and the last reason is in the error. Delete the loop around your question, also the one that waited for the port.
4. Replace `pid` in `ready` with `owns`: `answer.pid === pid` becomes `await owns(answer.pid)`. Delete the code that looked for the parent of the process that answers. A `ready` that only checked that there is a PID has to ask the service for something it can answer when it works.

`reloadLaunchdJob` throws `LaunchdJobError` as before.

### product-command

**Who must act:** projects that read `command` of a `ProductDescription` themselves. A description with one name stays as it is, and so does `createProductInstaller`.

`command` may be one name for every system or `{ darwin, linux }`. Replace `product.command` with `productCommand(product, 'darwin')` or `productCommand(product, 'linux')`, for the system the command runs on.

### stdio-close-reason

**Who must act:** projects that give `onClose` of `bindStdioProcessSignals` a function with a typed parameter, or that watch `process.stdin` beside the binding.

A stdio MCP server now ends when its client closes the input ([ADR 0387](../decisions/0387-a-stdio-mcp-server-ends-with-its-client.md)), and `onClose` hears of that too.

1. Type the parameter of `onClose` as `StdioCloseReason` instead of `ProcessSignalName`. It is the signal, or `'closed'`.
2. Delete your own wait for the end of the input:

   ```ts
   // Before
   const closed = Promise.withResolvers<void>()
   process.stdin.once('end', closed.resolve)
   process.stdin.once('close', closed.resolve)
   await Promise.race([binding.promise, closed.promise])
   binding.close()
   await server.close()

   // After
   await binding.promise
   ```

### harness-instructions

**Who must act:** projects that call `createHeadlessAgentHarness` or `createAgentHarnessFileResources` from `stitchkit/agent-runtime/harness`, or reference the `read_resource` tool in tool approvals or UI hints.

`createAgentHarnessFileResources`, `read_resource`, and the `resources` / `limits` / `estimateResourceTokens` options on `createHeadlessAgentHarness` are replaced by per-run `loadAgentInstructions` and `read_skill`. Rules and skill catalogs now reload fresh once per run, opened skill bodies are injected into the step system message after the cache breakpoint, and opened skills survive history compaction across runs.

1. Replace `createAgentHarnessFileResources` with `loadAgentInstructions` inside `instructions.load` (or omit `instructions` if the harness uses no rule files or skills):

   ```ts
   // Before
   const resources = createAgentHarnessFileResources({
     roots: [
       { id: 'instructions', path: path.join(workspace, 'instructions'), kind: 'instruction' },
       { id: 'skills', path: path.join(workspace, 'skills'), kind: 'skill' },
     ],
   });
   createHeadlessAgentHarness({
     resources: { load: () => resources.load() },
     estimateResourceTokens: estimate,
     tools: (ctx) =>
       mountAgentTools({
         runtimeTools: [...codingTools, ...resources.runtimeTools],
         access: { gate: ctx.toolFenceLifecycle },
       }),
     loop: { toolApproval: { read_resource: 'approved' } },
   });

   // After
   createHeadlessAgentHarness({
     instructions: {
       load: () =>
         loadAgentInstructions({
           rules: [{ path: path.join(workspace, 'AGENTS.md'), optional: true }],
           skills: [{ path: path.join(workspace, 'skills'), optional: true }],
         }),
       estimateTokens: estimate,
     },
     tools: (ctx) =>
       mountAgentTools({
         runtimeTools: [...codingTools, ...ctx.instructions.runtimeTools],
         access: { gate: ctx.toolFenceLifecycle },
       }),
     loop: { toolApproval: { read_skill: 'approved' } },
   });
   ```

2. Update `onProfile` consumers to read `event.instructions` (`revision`, `rules`, `catalog`, `skipped`, `opened`, `missing`) instead of `event.resources` and `event.diagnostics`.

### mount-connections-close

**Who must act:** projects that call `mountConnections` from `stitchkit/tools/connections`.

`mountConnections` now supports local stdio MCP servers whose child process stays alive across calls and needs an explicit shutdown handle. It returns `{ tools, close }` (`MountedConnections`) instead of a bare tool array.

```ts
// Before
const tools = await mountConnections(connections)

// After
const { tools, close } = await mountConnections(connections)
// Call `await close()` on shutdown (idempotent; safe for HTTP and OpenAPI too).
```

### refused-line-record

**Who must act:** scripts and agents that run a StitchKit CLI with `--json` and read the text of a refused line, such as `Unknown option "--topic"`.

With `--json` the refusal is one JSON record on stderr, like any other failure ([ADR 0391](../decisions/0391-a-refused-command-line-says-what-to-type.md)). The exit code stays `2`, and `4` for an unknown command. Read `details.message` where you read the line, and `details.didYouMean` or `details.required` for the names. Without `--json` it is still a sentence, with the hint after it.

## Released migration: 0.151.0

### macos-service-app-place

**Who must act:** projects that call `createMacosService` with `bundle`. A service that is a file of its own is not affected.

StitchKit now decides where the app of a service stands: `~/.local/libexec/<name> Service.app`, out of the person's list of apps ([ADR 0380](../decisions/0380-the-app-of-a-service-is-not-in-the-list-of-apps.md)).

1. Replace `bundle.path` with `name` and `teamIdentifier`, and install the app where `install` is told to:

   ```ts
   // Before
   bundle: {
     path: bundlePath,
     identifier,
     install: () => installMacosApp({ source, bundlePath, bundleIdentifier: identifier, teamIdentifier, running: 'leave' }),
   },

   // After
   bundle: {
     name: 'Home', // without "Service"
     identifier,
     teamIdentifier, // or a function that finds it
     install: (bundlePath) =>
       installMacosApp({ source, bundlePath, bundleIdentifier: identifier, teamIdentifier, running: 'leave' }),
   },
   ```

2. Keep the bundle identifier, the Team ID and the label. `install` then recognizes the old app, moves the service and removes that app.
3. If the service ran from the person's app or from a bare file, name that program in `movedFrom`; for Bun or another program that is not yours, as `{ path, teamIdentifier }`.
4. Take the path from `macosServiceAppPath({ name })` where you wrote it by hand.

## Released migration: 0.150.0

### local-service-error-codes

**Who must act:** applications with an exhaustive `Record<StitchErrorCode, …>` map (`satisfies Record<StitchErrorCode, …>` or `defineErrors(..., { exhaustive: true })`). Nobody else.

`stitchkit/local-service` refuses calls with ten codes of its own, and they are in `STITCH_ERROR_STATUS` like every other framework code ([ADR 0375](../decisions/0375-a-local-service-keeps-clients-receipts-and-journal-in-its-own-database.md)). Add them to the map, or use a partial `ErrorCodeMapping` with `unmappedCode`:

```ts
CLIENT_KEY_UNKNOWN: 'unauthorized',
CLIENT_KEY_REVOKED: 'unauthorized',
CLIENT_REVOKED: 'conflict',
CLIENT_NOT_FOUND: 'not_found',
CLIENTS_FULL: 'conflict',
CLIENT_REQUEST_NOT_FOUND: 'not_found',
CLIENT_REQUEST_CLOSED: 'conflict',
REQUEST_ID_REUSED: 'conflict',
COMMAND_RECEIPTS_FULL: 'rate_limited',
CONFIRMATION_REQUIRED: 'conflict',
```

The right-hand side is your own vocabulary.

### macos-icon-appkit

**Who must act:** projects that import `QLMANAGE_PATH`, or pass their own `rasterizeSvg` to `generateAppIconIcns`. Nobody else.

Icons are drawn by AppKit, which keeps what is transparent.

1. Write `/usr/bin/qlmanage` yourself if a program of yours still runs it.
2. Remove a `rasterizeSvg` that was there only to keep the corners transparent. One that fills them is now refused with `OPAQUE_CORNERS`. For framed SVG artwork it is called twice: at 824 pixels for the artwork, then at 1024 for the tile.

## Released migration: 0.149.0

### swift-client-services

**Who must act:** projects that generate a Swift client with `generateSwiftSDK`. Nobody else.

One client now covers several contracts and shares their types ([ADR 0371](../decisions/0371-one-schema-is-one-swift-type-across-a-client.md)).

1. Pass the contract as a service. Its key becomes a property of the Swift client:

   ```ts
   // Before
   generateSwiftSDK(catalog, { operations: ['read'], projections: { read: ['title'] }, events: { state } });

   // After
   generateSwiftSDK({
     services: {
       catalog: { contract: catalog, operations: ['read'], projections: { read: ['title'] } },
     },
     events: { state },
   });
   ```

   The result is source by file name, not one text. Write the files into a directory of their own and pass what is there as `check`; the [guide](server.md#swift-clients) has the script. The files need Swift 6.1. They are `internal`; pass `access: 'public'` for a library.

2. Regenerate the files, then build the client from a URL. `URLSession.shared` is the default session:

   ```swift
   // Before
   let client = StitchClient(baseURL: url, authorize: authorize) { try await URLSession.shared.data(for: $0) }
   let item = try await client.read(params: .init(id: id))

   // After
   let client = StitchClient(baseURL: url, authorize: authorize)
   let item = try await client.catalog.read(params: .init(id: id))
   ```

   A transport closure that did more than call `URLSession` becomes a type that conforms to `StitchTransport`.

3. Watch snapshots through their own client. The session moves to the transport:

   ```swift
   // Before
   try await client.watchState(session: session) { state in … }

   // After
   let http = StitchURLSessionTransport(baseURL: url, session: session, authorize: authorize)
   try await StitchSnapshotClient(transport: http).watchState { state in … }
   ```

4. Rename the types. They are nested in `API` and start with their service: `ReadOutput` is `API.CatalogReadOutput`, `StateSnapshot` is `API.StateSnapshot`. A nested type may have a shorter name now; give the ones you write down a name in `types`.

5. Replace enum cases. `.value0` is now named after its value, as in `.ready`, and every enum has `.unrecognized(String)`, so a `switch` needs that case or a `default`. A string with one accepted value is no enum any more: it is a `let` of type `String`, and the initializer writes it, so drop that argument.

6. Read a field that is both optional and nullable as one optional: in a type that only answers use, `T??` is `T?`, and `nil` means absent or `null`.

7. Rename properties and methods whose contract name is not camel case: `created_at` is `createdAt`, and the operation `read_item` is `readItem`. The JSON is the same.

8. Update `catch` clauses:

   | Before | After |
   |---|---|
   | `.http(status)` | `.server(error)` with `error.status` and `error.code`, a value such as `.notFound`; `.http(status:)` only without an error body |
   | `.invalidURL` | `.invalidRequest` |
   | `.invalidFrame`, `DecodingError` | `.undecodable(operation:path:reason:)` |
   | `.nonHTTPResponse`, `URLError` | `.unreachable`, `.interrupted`, `.timedOut` |
   | `.snapshotEnded(httpStatus:closeCode:)` | the error type `StitchSnapshotEnded` with the same two fields |

### journal-status-total-bytes

**Who must act:** projects that parse a diagnostic journal's status or anomalies in another process, and projects that build a `DiagnosticJournalStatus` by hand, as in a test. Projects that only call `getStatus()` need no change.

The status always has `totalBytes`, the bytes of the journal on the disk. With `compression` on it also has `compression`. An anomaly may have the reason `damaged-archive`, and a failure given to `onFailure` may have the phase `compression`, which does not end the journal ([ADR 0374](../decisions/0374-a-closed-journal-generation-is-one-file-in-either-form.md)).

1. Update the process that reads the status before, or together with, the one that writes it: the schemas are strict, and an older copy refuses the new field.

2. Add the field where you write a status down:

   ```ts
   // Before
   const status = { ...rest, currentFileBytes: 512, retainedFiles: 2 };

   // After
   const status = { ...rest, currentFileBytes: 512, retainedFiles: 2, totalBytes: 2560 };
   ```

3. Add a branch where a `switch` covers every anomaly reason or failure phase.

4. Before you turn on `compression`, replace a list of generation names you build yourself with `listDiagnosticJournalFiles(path)` from `stitchkit/application/diagnostic-journal`.

## Released migration: 0.148.0

### geoip-country-paths

**Who must act:** custom `GeoIpReaderLoader<MaxMindGeoIpPaths>` implementations (including test loaders) that read `paths.city` directly or extend `MaxMindGeoIpPaths` as an interface. Existing callers passing `{ city }` or `{ city, asn }` to `createGeoIpResolver` need no change.

`MaxMindGeoIpPaths` is now a mutually exclusive union of `{ city, asn? }` and `{ country, asn? }` so `stitchkit/geo` supports standalone `GeoLite2-Country` / `GeoIP2-Country` databases alongside City ([ADR 0370](../decisions/0370-geoip-supports-country-databases-as-an-exclusive-source.md)):

1. Narrow `paths.city` or handle both branches wherever a loader reads `MaxMindGeoIpPaths`:

   ```ts
   // Before
   const loader: GeoIpReaderLoader<MaxMindGeoIpPaths> = {
     revision: (paths) => paths.city,
     open: (paths) => openReader(paths.city),
   };

   // After
   const loader: GeoIpReaderLoader<MaxMindGeoIpPaths> = {
     revision: (paths) => paths.city ?? paths.country,
     open: (paths) => openReader(paths.city ?? paths.country),
   };
   ```

2. Replace `interface Custom extends MaxMindGeoIpPaths` with an intersection type (`type Custom = MaxMindGeoIpPaths & { ... }`).

### declaration-v1-window-closed

**Who must act:** programs importing `ProjectDeclarationVersion1` or branching on `schemaVersion === 1` after `parseProjectDeclaration`, and any repository still carrying a version 1 `project.json`. Projects already on declaration version 2 that do not reference `ProjectDeclarationVersion1` need no change.

The one-release version 1 compatibility window introduced in `0.146.0` is now closed ([ADR 0369](../decisions/0369-the-declaration-states-secrecy-and-any-number-in-version-2.md)): `ProjectDeclarationVersion1` is removed, `parseProjectDeclaration` and `findProjectRole` accept and return `ProjectDeclaration` (version 2) only, and a version 1 declaration is refused with `schema version 1 is not supported` before any field is read.

1. Remove `ProjectDeclarationVersion1` imports and any `inCurrentVersion` / `schemaVersion === 1` narrowing wrapper:

   ```ts
   // Before
   import {
     PROJECT_DECLARATION_SCHEMA_VERSION,
     type ProjectDeclaration,
     type ProjectDeclarationVersion1,
     parseProjectDeclaration,
   } from 'stitchkit/declaration';

   export const appDeclaration = inCurrentVersion(parseProjectDeclaration(source));

   function inCurrentVersion(
     declaration: ProjectDeclaration | ProjectDeclarationVersion1,
   ): ProjectDeclaration {
     if (declaration.schemaVersion === PROJECT_DECLARATION_SCHEMA_VERSION) return declaration;
     throw new Error(`project.json is declaration version ${declaration.schemaVersion}`);
   }

   // After
   import { parseProjectDeclaration } from 'stitchkit/declaration';

   export const appDeclaration = parseProjectDeclaration(source);
   ```

2. Ensure every `project.json` read by your application or tooling is at `"schemaVersion": 2` (run `bun run gen:declaration` in starter-based apps if any file is still on version 1).

## Released migration: 0.147.0

### role-runs-in-the-modes-it-names

**Who must act:** programs that read a mode's command from a parsed project declaration — `role.commands.development` or `role.commands.production` after `parseProjectDeclaration`.

A role's `commands` names only the modes it runs in, so a mode can be absent: a bundler's development server declares `development` alone. A declaration that parsed before still parses; `commands: {}` is refused.

1. Where a program starts the roles of one mode, skip a role that does not name it instead of treating the absence as an error:

   ```ts
   // Before
   for (const role of declaration.roles) {
     const command = role.commands.production;
     if (!command) throw new Error(`Role "${role.name}" declares no production command`);
     start(role, command);
   }

   // After
   for (const role of declaration.roles) {
     const command = role.commands.production;
     if (!command) continue;
     start(role, command);
   }
   ```

   A project from the starter does this in `scripts/acceptance-local.ts`, and waits in `scripts/readiness.ts` only for roles a production start runs.
2. A reader that dereferenced a mode directly (`role.commands.production.args`) no longer compiles; check the mode first, as above.

## Released migration: 0.146.0

### environment-bundled-by-the-bundler

**Who must act:** callers of `load` or `handle` on `stitchkit/env` that pass `client`, and callers of `readEnvFile` on `stitchkit/env/file`.

A bundler's config now writes the browser values in, so the application no longer spells them out ([ADR 0366](../decisions/0366-the-bundler-writes-the-browser-values-as-one-define.md)):

1. Keep the `defineEnv(...)` call in a module that does not load (`env-definition.ts`), and make the loading module `export const env = definition.load();` — drop `client`, and drop `isServer: typeof window === 'undefined'`, which is the default.
2. In `next.config.ts`, replace the `.env` reading, `Object.assign(process.env, …)` and any import of the environment module that only checked it with one call, and pass its `define` on:

   ```ts
   // Before
   Object.assign(process.env, readEnvFile({ path: rootFile, required: false }));
   jiti.import('./src/env');
   const nextConfig: NextConfig = { /* … */ };

   // After
   const { env, define } = loadEnvForBundler(siteEnv, { file: readEnvFile(rootFile) });
   const nextConfig: NextConfig = { compiler: { define }, /* … */ };
   ```

   Without a root file, `loadEnvForBundler(siteEnv)`. A Vite config passes `define` to `define`, and its `.env` as `file`. An `env:` block that only repeated `NEXT_PUBLIC_` values goes.
3. Replace `readEnvFile({ path, required: false })` with `readEnvFile(path)`, and `file: { values: readEnvFile(…), precedence }` with `file: readEnvFile(path, { precedence })`; a reader of the raw record takes `.values`.
4. A test setup that runs browser code with a document and filled `process.env` from a file calls `loadEnvForBundler(definition, { file: readEnvFile(path) })`.

### geoip-database-checks

**Who must act:** applications whose `createGeoIpResolver` on `stitchkit/geo` serves a database built more than 8 days ago, such as a fixed test file, or must not re-read its files.

The resolver now refuses a database built more than 8 days ago or in the future, re-reads changed files every 60 seconds, and `createMaxMindGeoIpLoader` refuses a file whose declared type is not its path's ([ADR 0367](../decisions/0367-a-geoip-database-is-checked-for-age-and-type-and-re-read-by-default.md)):

1. Where the resolver serves a fixed database, such as MaxMind's published test files, add `freshness: false`; where a longer limit is wanted, `freshness: { maxAgeMs }`.
2. Where the files must be read once, add `reload: false`. Remove an application timer that called `reload()` every minute: the resolver's own does it from `activate()`.
3. Check that the `city` path holds a City database and the `asn` path an ASN one; a refused file shows its declared type in `snapshot().reloadError`.
4. The resolver is now an optional resource unless `required: true`. A required resource that lists it in `dependsOn` is refused by `createApplication`: pass `required: true` where the application must not run without the databases, or drop the dependency.
5. Where one build serves both production and a check with fixed test databases, choose `freshness` from the application's environment for the check (`freshness: false`) rather than in code shared with production.

```ts
// Before
createGeoIpResolver({ paths, loader: createMaxMindGeoIpLoader() });

// After — a fixed test database, read once
createGeoIpResolver({ paths, loader: createMaxMindGeoIpLoader(), freshness: false, reload: false });
```

### declaration-version-2

**Who must act:** projects that write a project declaration (`project.json`) — by hand or with `declareEnvVariables` from `stitchkit/declaration` — and programs that read one with `parseProjectDeclaration`.

A declaration is version 2: every `env.variables` entry states whether its value is secret, and a number without `.int()` has the shape `number` ([ADR 0369](../decisions/0369-the-declaration-states-secrecy-and-any-number-in-version-2.md)):

1. Where `env.variables` is generated, pass the environment definition instead of its schemas, and write the version this build writes:

   ```ts
   // Before
   const declaration = { ...current, env: { variables: declareEnvVariables(applicationEnv.shape) } };

   // After
   const declaration = {
     ...current,
     schemaVersion: PROJECT_DECLARATION_SCHEMA_VERSION,
     env: { variables: declareEnvVariables(applicationEnv) },
   };
   ```

   A project from the starter does this in `scripts/declaration.ts` and runs it to rewrite `project.json`. A generator that merged extra schemas into the shape (`{ ...applicationEnv.shape, ...more }`) passes `applicationEnv.extend(more)`, so their secrecy is read too.
2. Where `project.json` is written by hand, set `"schemaVersion": 2` and add `"secret": true` or `"secret": false` to every variable — `true` for a value that must never be shown, such as a password, a token or a database address with credentials.
3. Mark a secret whose name does not read as one with `secret()` from `stitchkit/env` before step 1: `secret` is what `secretNames()` lists, and a variable the browser holds is never secret.
4. A program that reads declarations takes `ProjectDeclaration | ProjectDeclarationVersion1` from `parseProjectDeclaration` and checks `schemaVersion` before it reads `secret`; version 1 is read for this release only. Handle the `number` shape wherever it switches over `shape`.
   Code that passed the parsed declaration where a `ProjectDeclaration` is expected no longer compiles (`TS2345`). Narrow it once where it is read, and refuse an older file with the command that rewrites it:
   ```ts
   import { parseProjectDeclaration, PROJECT_DECLARATION_SCHEMA_VERSION, type ProjectDeclaration, type ProjectDeclarationVersion1 } from 'stitchkit/declaration';

   export const appDeclaration = inCurrentVersion(parseProjectDeclaration(source));

   function inCurrentVersion(declaration: ProjectDeclaration | ProjectDeclarationVersion1): ProjectDeclaration {
     if (declaration.schemaVersion === PROJECT_DECLARATION_SCHEMA_VERSION) return declaration;
     throw new Error(`project.json is declaration version ${declaration.schemaVersion}; regenerate it to version ${PROJECT_DECLARATION_SCHEMA_VERSION}.`);
   }
   ```

## Released migration: 0.145.0

### anthropic-system-messages-in-place

**Who must act:** callers of `anthropicProvider` who pass a `role: 'system'` message after the first user message to a model that accepts none mid-conversation, such as Claude Sonnet 5, Claude Opus 4.7 or Claude Haiku 4.5.

`anthropicProvider` now leaves such a message in `messages` instead of lifting it into the top-level `system`, which changed the prefix that earlier thinking blocks are signed over ([ADR 0361](../decisions/0361-agent-history-stays-append-only-for-preserved-thinking.md)). Models on [Anthropic's availability list](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages) need no change. For any other model, ask for the old placement:

```ts
// Before
const driver = anthropicProvider({ apiKey }, { defaultPolicy: { maxOutputTokens: 16_000 } }).create('claude-haiku-4-5');

// After
const driver = anthropicProvider(
  { apiKey },
  { defaultPolicy: { maxOutputTokens: 16_000, systemMessages: 'top-level' } },
).create('claude-haiku-4-5');
```

## Released migration: 0.144.0

### host-cookie-invariants-and-trust-refusal-reason

**Who must act:** callers of `defineCookie` on `stitchkit/server` using a `__Host-` cookie name without `secure: true` and `path: '/'` (or with `domain` set, e.g. in plain HTTP local development), and callers switching exhaustively over `TrustRefusalReason`.

`defineCookie` now validates RFC 6265bis `__Host-` invariants (`secure: true`, `path: '/'`, no `domain`), enforces RFC 6265 token characters in `name`, and rejects semicolons or control characters in `path`/`domain` at construction time ([ADR 0359](../decisions/0359-auth-crypto-primitives-apple-oidc-and-trust-fence-guards.md)). `TrustRefusalReason` adds `'missing-origin'` for opt-in `strictWriteOrigin` refusals.

```ts
// Before (fails in plain HTTP dev when secure is false)
const session = defineCookie({ name: '__Host-sid', secure: isProd, path: '/' });

// After (use a non-prefixed name in plain HTTP dev, or secure: true in HTTPS)
const session = defineCookie({
  name: isProd ? '__Host-sid' : 'sid',
  secure: isProd,
  path: '/',
  httpOnly: true,
});
```

### deferred-tool-cumulative-selection

**Who must act:** callers of `createDeferredAgentToolSurface` reading `DeferredAgentToolEvent.replacementTools`, or tests asserting that a second `tool_search` in the same run replaces earlier tools or that `request.tools` follows catalog declaration order instead of `prepareStep.activeTools` order.

`createDeferredAgentToolSurface` now accumulates valid same-run search receipts in append-only order with deterministic LRU eviction across `maxSelectedTools`, `maxActiveTools`, and `maxSchemaBytes`, preserves `prepareStep.activeTools` order on the provider wire for prompt-cache stability, and replaces `DeferredAgentToolEvent.replacementTools` with `evictedTools` ([ADR 0360](../decisions/0360-deferred-agent-tools-accumulate-per-run.md)).

```ts
// Before
const deferred = createDeferredAgentToolSurface({
  ...,
  observe: (event) => metrics.record({ replaced: event.replacementTools }),
});

// After
const deferred = createDeferredAgentToolSurface({
  ...,
  observe: (event) => metrics.record({ evicted: event.evictedTools }),
});
```

## Released migration: 0.143.0

### client-declaration-imports

**Who must act:** callers of `buildClientPackage` whose `forbiddenModules` rules name packages
or subpaths used only in declarations.

The same string rule now guards the installed type surface. A declared peer can still have
forbidden subpaths. Move the type to an allowed module or export it from the contract.

```ts
// Before, with forbiddenModules: ['example/server']
export type { Session } from 'example/server'
// After
export type { Session } from 'example/contract'
```

For `example/server/internal` imported in `dist/session.d.ts`, catch `ForbiddenModuleError`
and inspect `module`, `importedBy` and `rule` (`example/server`). See the
[package guide](./native-io.md#declarations-for-bundler-and-nodenext).

### agent-authorization

**Who must act:** apps using separate versions of the agent browser and realtime bindings, custom readers of `resync-required` or an `authorize` hook with side effects.

Update the browser reader before the server. An older strict reader rejects the new
`authorization-changed` reason. The built-in controller requests a fresh snapshot automatically.
In a custom reader, distinguish an authorization change from loss of the transport.

```ts
// Before
if (delivery.type === 'resync-required') reconnect()

// After
if (delivery.type === 'resync-required') {
  if (delivery.reason === 'overflow') reconnect()
  else await readSnapshot(delivery.conversationId)
}
```

When `revoke` overlaps a check, the binding discards the old decision and asks again.
Read current permissions on each call. Deduplicate side effects by principal, conversation
and request ID. All three attempts share one deadline. Repeated changes cancel a request
with `REQUEST_CANCELLED` and discard queued events pending a fresh snapshot.

## Released migration: 0.142.0

### response-contract-mismatch

**Who must act:** applications switching exhaustively over `StitchErrorCode` or keeping a `Record<StitchErrorCode, ...>` map (`stitchkit`, `stitchkit/contract`, `stitchkit/server`, `stitchkit/handler`), callers catching raw `ZodError` or `UNKNOWN_ERROR` from `createClient` / `implementRemote` / `createHttpClient` on response mismatches or void responses with body bytes, stream consumers asserting `STREAM_ITEM_INVALID` on client-side stream item decode mismatches, or tests expecting `createClient` to fail on unknown extra keys from a newer server.

`createClient`, `implementRemote`, and contract stream readers now act as tolerant readers on 2xx responses — stripping unknown object keys recursively even when contracts use `z.strictObject()` while preserving server-side strictness — and classify every remaining response or body-presence mismatch as `ApiError('RESPONSE_CONTRACT_MISMATCH', { status: 0, retryable: false, details: { operation, responseReceived: true, issues } })` instead of raw `ZodError`, `UNKNOWN_ERROR`, `STREAM_ITEM_INVALID`, or `500 INTERNAL_SERVER_ERROR` ([ADR 0356](../decisions/0356-tolerant-client-response-reading-and-contract-mismatch.md)). `RESPONSE_CONTRACT_MISMATCH: 502` is added to `STITCH_ERROR_STATUS`.

1. Add `RESPONSE_CONTRACT_MISMATCH` to exhaustive maps or switches over `StitchErrorCode`:

```ts
// Before — exhaustive map missing RESPONSE_CONTRACT_MISMATCH fails tsc
const codeMap: Record<StitchErrorCode, string> = {
  // ...
  HTTP_ERROR: 'upstream',
  UPSTREAM_TOOL_ERROR: 'upstream',
  // ...
};

// After — include RESPONSE_CONTRACT_MISMATCH
const codeMap: Record<StitchErrorCode, string> = {
  // ...
  HTTP_ERROR: 'upstream',
  RESPONSE_CONTRACT_MISMATCH: 'upstream',
  UPSTREAM_TOOL_ERROR: 'upstream',
  // ...
};
```

2. Update client and remote error handlers that previously caught raw `ZodError`, `UNKNOWN_ERROR`, or client-side `STREAM_ITEM_INVALID` to match `RESPONSE_CONTRACT_MISMATCH` (the underlying `ZodError`, when present, stays on `error.cause` in-process):

```ts
// Before — response validation threw raw ZodError on createClient
try {
  await api.read();
} catch (error) {
  if (error instanceof ZodError) {
    handleMismatch(error.issues);
  }
}

// After — check ApiError with code RESPONSE_CONTRACT_MISMATCH
try {
  await api.read();
} catch (error) {
  if (ApiError.is(error) && error.code === 'RESPONSE_CONTRACT_MISMATCH') {
    handleMismatch(error.details);
  }
}
```

3. Remove tests asserting that `createClient` rejects unknown extra object keys on a `z.strictObject()` output schema — servers remain strict producers and still reject extra keys returned by handlers, while clients strip unknown keys for forward compatibility across rolling deploys.

## Released migration: 0.141.0

### agent-control-concurrent-controllers

**Who must act:** applications switching exhaustively over `AgentControlErrorCode` (`stitchkit/agent-runtime/browser`), tests asserting `LEASE_CONFLICT` on a second `attach({ access: 'control' })`, or servers that relied on `createAgentHarnessControlServer` automatically enforcing a single exclusive controller per conversation.

`createAgentHarnessControlServer` (`stitchkit/agent-runtime/harness`) now allows multiple authorized connections to attach with `access: 'control'` to the same conversation simultaneously, and `'LEASE_CONFLICT'` is removed from `AgentControlErrorCodeSchema` ([ADR 0354](../decisions/0354-agent-control-concurrent-authorized-controllers.md)). `'observe'` attachments remain read-only (`LEASE_REQUIRED`), and `bindAgentHarnessRealtime` continues to authorize every request through `authorize`.

1. Deploy servers before removing `'LEASE_CONFLICT'` handling from long-lived browsers if you run rolling upgrades, then remove `'LEASE_CONFLICT'` from exhaustive switches/maps over `AgentControlErrorCode`:

```ts
// Before — exhaustive map includes 'LEASE_CONFLICT'
const messages: Record<AgentControlErrorCode, string> = {
  // ...
  LEASE_CONFLICT: 'Conversation already has a controller',
  LEASE_REQUIRED: 'Controller access is required',
  // ...
};

// After — remove 'LEASE_CONFLICT'
const messages: Record<AgentControlErrorCode, string> = {
  // ...
  LEASE_REQUIRED: 'Controller access is required',
  // ...
};
```

2. If your application still wants single-controller exclusivity (or owner-only `interrupt`), enforce that policy explicitly inside `bindAgentHarnessRealtime`'s `authorize` hook instead of relying on the control server rejecting a second `control` attachment.

## Released migration: 0.140.0

### headless-agent-harness-respond-input

**Who must act:** applications or tests implementing `HeadlessAgentHarness` directly as a custom stub/mock, switching exhaustively over `AgentMessagePart`, `AgentModelAssistantContentPart`, `AgentModelToolContentPart`, `AgentStepContentPart`, or `AgentStoreEventKind`, or asserting that cloud `createAgentHarnessControlServer` returns `UNSUPPORTED_OPERATION` for `respond-input`.

`createHeadlessAgentHarness` (`stitchkit/agent-runtime/harness`) and `createAgentHarnessControlServer` now support native structured user input (`waiting-input` / `respond-input`) via `pendingInputs`, `respondToInput`, `tool-input-request`, `tool-input-response`, and `'input/response-rejected'` (ADR 0351).

1. Custom `HeadlessAgentHarness` stubs or test doubles must implement `pendingInputs` and `respondToInput`:

```ts
// Before — missing pendingInputs and respondToInput fails tsc
const stubHarness: HeadlessAgentHarness<MyCtx> = {
  // ...existing methods...
  pendingApprovals: async () => [],
  respondToApproval: async () => { throw new Error('unused'); },
};

// After — add pendingInputs and respondToInput
const stubHarness: HeadlessAgentHarness<MyCtx> = {
  // ...existing methods...
  pendingApprovals: async () => [],
  respondToApproval: async () => { throw new Error('unused'); },
  pendingInputs: async () => [],
  respondToInput: async () => { throw new Error('unused'); },
};
```

2. Exhaustive switches over `AgentMessagePart`, `AgentModelAssistantContentPart`, `AgentModelToolContentPart`, `AgentStepContentPart`, or `AgentStoreEventKind` must handle `'tool-input-request'`, `'tool-input-response'`, and `'input/response-rejected'`.

3. Cloud `createAgentHarnessControlServer` now routes `operation: 'respond-input'` through `harness.respondToInput(...)` (returning `REQUEST_REJECTED` on an unknown/stale `inputId` instead of `UNSUPPORTED_OPERATION`). Only `set-permission-mode` remains `UNSUPPORTED_OPERATION` on cloud harnesses.

### macos-bundle-recovery-required-error-code

**Who must act:** applications or tests switching exhaustively over `MacosBundleInstallErrorCode` or keeping a `Record<MacosBundleInstallErrorCode, ...>` map (`stitchkit/service-host/macos`).

`replaceAppBundle` and `ensureSignedBundle` now fail closed with `MacosBundleInstallError('RECOVERY_REQUIRED')` when an unrecovered `RECOVERY` marker exists in the bundle's staging or legacy fallback root ([ADR 0352](../decisions/0352-macos-bundle-swap-launchservices-and-test-isolation.md)). Add `'RECOVERY_REQUIRED'` to exhaustive error-code switches and maps:

```ts
// Before — exhaustive map missing 'RECOVERY_REQUIRED' fails tsc
const labels: Record<MacosBundleInstallErrorCode, string> = {
  INVALID_PATH: 'Invalid path',
  STAGING_FAILED: 'Staging failed',
  VERIFICATION_FAILED: 'Verification failed',
  SWAP_FAILED: 'Swap failed',
  ROLLBACK_FAILED: 'Rollback failed',
};

// After — include 'RECOVERY_REQUIRED'
const labels: Record<MacosBundleInstallErrorCode, string> = {
  INVALID_PATH: 'Invalid path',
  RECOVERY_REQUIRED: 'Manual bundle recovery required',
  STAGING_FAILED: 'Staging failed',
  VERIFICATION_FAILED: 'Verification failed',
  SWAP_FAILED: 'Swap failed',
  ROLLBACK_FAILED: 'Rollback failed',
};
```

## Released migration: 0.139.0

### lifecycle-ledger-after-activate

**Who must act:** only code or unit tests that call `lifecycleLedgerResource().activate()` directly outside `createApplication`, or custom `ManagedResource` wrappers that forward a fixed phase list without spreading (`...resource`). Applications mounting `lifecycleLedgerResource` inside `createApplication` need no code changes and gain the fix automatically.

`lifecycleLedgerResource` (`stitchkit/application`) now records readiness (`recordReady()`) in the new `ManagedResource.afterActivate()` phase instead of `activate()`, so `readyAt` is written strictly after every resource finishes `activate()` and `application.admission` opens (`accepting === true`). Update direct manual lifecycle calls from `activate` to `afterActivate`:

```ts
// Before — manual unit test driving lifecycleLedgerResource directly
const resource = lifecycleLedgerResource(ledger, { version: '1' })
await resource.start()
await resource.activate?.(context)

// After — readiness is recorded in afterActivate (or drive the resource through createApplication)
const resource = lifecycleLedgerResource(ledger, { version: '1' })
await resource.start()
await resource.afterActivate?.(context)
```

## Released migration: 0.138.0

### tool-surface-operation-effects

**Who must act:** applications keeping an exhaustive `Record<ToolSurfaceCheckName, …>` map, switching exhaustively over `TOOL_SURFACE_CHECK_NAMES` / `ToolSurfaceCheckName`, or asserting an exact key list on `report.checks` returned by `checkToolSurface` / `assertToolSurface` (`stitchkit/testing`).

`checkToolSurface` now includes an eighth optional check, `'operationEffects'`, enforcing explicit `effect: 'read' | 'write'` declarations on every `POST`, `PUT`, `PATCH`, and `DELETE` operation (ADR 0348). Existing callers that omit `operationEffects` from `ToolSurfaceCheckConfig` continue to pass with `report.checks.operationEffects.status === 'skipped'`, while exhaustive maps over `ToolSurfaceCheckName` and exact snapshots of `report.checks` must add the `'operationEffects'` entry:

```ts
// Before — exhaustive map over the previous 7 check names fails tsc
const labels: Record<ToolSurfaceCheckName, string> = {
  getReads: 'GET reads',
  cliCallable: 'CLI callable',
  noRefs: 'No $ref',
  outputJsonSchema: 'Output JSON Schema',
  transportParity: 'Transport parity',
  deadReferences: 'Dead references',
  schemaRatchet: 'Schema ratchet',
}

// After — add the operationEffects entry
const labels: Record<ToolSurfaceCheckName, string> = {
  getReads: 'GET reads',
  cliCallable: 'CLI callable',
  noRefs: 'No $ref',
  outputJsonSchema: 'Output JSON Schema',
  transportParity: 'Transport parity',
  deadReferences: 'Dead references',
  schemaRatchet: 'Schema ratchet',
  operationEffects: 'Operation effects',
}
```

## Released migration: 0.137.0

### contradictory-read-annotations

**Who must act:** applications declaring contract endpoints (`defineContract`) or runtime tools (`defineRuntimeTool`) that combine `effect` with a contradicting `tool.annotations.readOnlyHint` or `tool.annotations.destructiveHint`.

One canonical `isReadOnlyOperation` rule now drives HTTP client network-failure replay, MCP `readOnlyHint` publication, CLI refused-view withholding, and tool surface gates (ADR 0345). Direct contradictions (`effect: 'read'` with `readOnlyHint: false` or `destructiveHint: true`, and `effect: 'write'` with `readOnlyHint: true`) are now refused at declaration time instead of disagreeing across transports:

```ts
// Before — diverged between HTTP client replay and MCP annotations
run: {
  method: 'GET', path: '/run', desc: 'Mutating operation',
  effect: 'write',
  tool: { annotations: { readOnlyHint: true } },
}

// After — declare the true effect without contradicting annotations
run: {
  method: 'GET', path: '/run', desc: 'Mutating operation',
  effect: 'write',
}
```

A `GET` endpoint declaring `tool: { annotations: { readOnlyHint: false } }` without `effect` stays valid and now disables HTTP client replay as well as MCP `readOnlyHint`. Conversely, a non-`GET`/`HEAD` endpoint (such as a `POST` search) declaring `effect: 'read'` or `tool: { annotations: { readOnlyHint: true } }` (without `destructiveHint: true`) now auto-replays on transport failure unless the endpoint sets `idempotent: false`.

### error-code-mapping-type

**Who must act:** applications importing the TypeScript type `ErrorHookMapping` directly from `stitchkit/server` or `stitchkit/handler`.

`ErrorHookMapping` is now the transport-neutral `ErrorCodeMapping` exported from `stitchkit/contract` (and re-exported from `stitchkit`, `stitchkit/server`, and `stitchkit/handler`) so the same mapping type can be passed to `createErrorHook`, MCP mounts, agent tool mounts, `createToolInvoker`, `createCli`, `createCliInvoker`, and `createToolkit`:

```ts
// Before
import type { ErrorHookMapping } from 'stitchkit/server'

// After
import type { ErrorCodeMapping } from 'stitchkit/contract'
```

Runtime calls to `createErrorHook({ vocabulary, render })` and `createErrorHook({ codeMap, unmappedCode, render })` keep their existing shape and also accept optional `redact` to mask internal wire messages and strip details/hints on HTTP and tool transports alike.

### local-control-error-codes

**Who must act:** applications maintaining an exhaustive `Record<StitchErrorCode, …>` map (`satisfies Record<StitchErrorCode, …>` or `defineErrors(..., { exhaustive: true })`).

Eight framework error codes were added to `STITCH_ERROR_STATUS` / `StitchErrorCode` for local control-socket limits and native-consent key issuance (ADR 0346): `HEADERS_TOO_LARGE` (431), `REQUEST_TOO_LARGE` (413), `CONTROL_API_BUSY` (503), `ROLE_NOT_ALLOWED` (403), `KEYS_MANAGE_REQUIRED` (403), `INIT_DENIED` (403), `INIT_TIMEOUT` (408), and `CONSENT_PENDING` (409). Add them to exhaustive maps, or use a partial `ErrorCodeMapping` with `unmappedCode`:

```ts
// Add the 8 new framework codes to exhaustive Record<StitchErrorCode, ...> maps:
HEADERS_TOO_LARGE: 'bad_request',
REQUEST_TOO_LARGE: 'bad_request',
CONTROL_API_BUSY: 'unavailable',
ROLE_NOT_ALLOWED: 'forbidden',
KEYS_MANAGE_REQUIRED: 'forbidden',
INIT_DENIED: 'forbidden',
INIT_TIMEOUT: 'timeout',
CONSENT_PENDING: 'conflict',
```

## Released migration: 0.136.0

### trusted-proxy-chain

**Who must act:** applications passing `trustProxy` to `createServer`, `createHandler`, `serveNode`, `wrapInRequestContext`, `extractIp` or `getClientInfo`.

`trustProxy: true` believed the leftmost `x-forwarded-for` entry, which the client writes, so any visitor could claim `127.0.0.1` and pass a loopback rule. `trustProxy` now names the proxies you run; the client IP is read from the right, past every trusted proxy, and only when the socket peer is one of them:

```ts
// Before
createServer({ trustProxy: true, services })

// After — nginx on this host appends with $proxy_add_x_forwarded_for
import { isLoopbackAddress } from 'stitchkit/server'
createServer({ trustProxy: { trustedPeer: isLoopbackAddress }, services })
```

For proxies on an internal network, pass a predicate over their addresses (`(address) => address.startsWith('10.0.')`, or a CIDR check). The proxy must append to `X-Forwarded-For`; `x-real-ip` is no longer read.

Inside a handler, read `ctx.ipAddress` — the framework already resolved it with the server's policy. Outside one, `extractIp` / `getClientInfo` need the real peer; without `socketIp` the header is ignored and the address is `''`:

```ts
// Before
getClientInfo(req, { trustProxy: true })

// After
getClientInfo(req, { trustProxy: { trustedPeer: isLoopbackAddress }, socketIp: resolveSocketIp(req, server) })
```

`wrapInRequestContext(fetch, { trustProxy: { trustedPeer } })` takes the same policy.

### json-body-default-limit

**Who must act:** applications whose endpoints accept JSON request bodies larger than 1 MiB without setting `maxJsonBodyBytes`.

An unset `maxJsonBodyBytes` used to mean "read the whole body", which let any client make the server buffer a body of its chosen size. It now means 1 MiB; a larger body is a `400 BAD_REQUEST` before the handler runs. Declare the size an endpoint really accepts:

```ts
// Before: no limit, any size accepted
importItems: { method: 'POST', path: '/import', desc: 'Import items', input: ImportSchema, output: ResultSchema }

// After: the endpoint names its ceiling (or set it once on createServer / createHandler)
importItems: { method: 'POST', path: '/import', desc: 'Import items', input: ImportSchema, output: ResultSchema, maxJsonBodyBytes: 8 * 1024 * 1024 }
```

A route value wins over the handler value. Uploads belong in `multipart`, which has its own per-file limits.

### validation-error-is-input-only

**Who must act:** applications whose handlers throw a `ZodError` to refuse the caller's input, and applications whose own `onError` checks `instanceof ZodError`.

`VALIDATION_ERROR` 400 now comes only from the contract boundary — the endpoint's `params`, `input` and multipart fields. A `ZodError` thrown by handler code is answered as `INTERNAL_SERVER_ERROR` 500, because it is usually the server's own schema failing on an upstream answer or a stored row, and its paths are internal. To refuse the caller from inside a handler, say so:

```ts
// Before: a ZodError thrown here became a 400
const extra = ExtraSchema.parse(input.extra)

// After
const parsed = ExtraSchema.safeParse(input.extra)
if (!parsed.success) badRequest('extra is invalid', { issues: zodIssues(parsed.error) })
```

A bespoke `onError` receives invalid input as an `AppError`, with the `ZodError` as `cause`:

```ts
// Before
if (error instanceof ZodError) return validationFailed(zodIssues(error))

// After
if (AppError.is(error) && error.code === 'VALIDATION_ERROR') return validationFailed(error.details?.issues)
```

### safe-auth-defaults

**Who must act:** applications serving files whose names start with a dot through `staticRoute`, verifying JWTs that carry no `exp` with `verifyJwt`, or calling `verifyTelegramInitData` without `maxAgeSeconds` and accepting strings older than a day.

Three defaults stopped trusting what nobody bounded:

```ts
// staticRoute: dot segments answer 404 — name the ones you publish
staticRoute('/', './public', { allowedDotNames: ['.well-known'] })

// verifyJwt: a token must carry exp — sign with a lifetime…
await signJwt(claims, secret, { expiresInSec: 3600 })
// …or accept a token whose lifetime you bound elsewhere
await verifyJwt(token, secret, { expiration: 'optional' })

// verifyTelegramInitData: one day unless you say otherwise
await verifyTelegramInitData({ initData, botToken, maxAgeSeconds: 7 * 86_400 })
```

There is no unbounded `maxAgeSeconds`: pass the longest lifetime your Mini App session needs.

### react-query-floor

**Who must act:** applications importing `stitchkit/react` with `@tanstack/react-query` older than 5.103.0.

`stitchkit/react` needs `environmentManager` (exported by `@tanstack/react-query` from 5.91.0) and `MutationCacheConfig` (from 5.103.0); the declared `>=5` admitted versions on which the entry did not load. Raise the dependency:

```sh
bun add @tanstack/react-query@^5.103.0
```

### openrouter-tts-formats

**Who must act:** applications passing `responseFormat: 'opus'`, `'aac'` or `'flac'` to `openRouterAudioSpeech` in `stitchkit/agent-runtime/openrouter`.

OpenRouter's `POST /audio/speech` accepts `mp3`, `pcm` (its default) and `wav` (Gemini TTS only); the other formats were typed but answered with a 400. `OpenRouterSpeechFormat` is now `'mp3' | 'pcm' | 'wav'`, and `openRouterAudioSpeech` refuses anything else before the request:

```ts
// Before (typed, rejected by OpenRouter)
await openRouterAudioSpeech({ model, input, voice, responseFormat: 'flac' });

// After
await openRouterAudioSpeech({ model, input, voice, responseFormat: 'mp3' });
```

### openrouter-stt-integer-speaker

**Who must act:** applications reading diarized `segments` / `words` from `openRouterAudioTranscription` in `stitchkit/agent-runtime/openrouter`.

OpenRouter returns a diarized speaker as a zero-based integer `speaker` plus an optional `speaker_label`. `openRouterAudioTranscription` now parses that shape and returns `segments` / `words` as typed projections (`OpenRouterTranscriptionSegment`, `OpenRouterTranscriptionWord`); the full wire objects stay on `raw`:

```ts
// Before (string speaker, wire objects with snake_case extras)
const who: string | undefined = result.words?.[0]?.speaker;
const logprob = result.segments?.[0]?.avg_logprob;

// After (integer index, provider label, wire extras on raw)
const who: number | undefined = result.words?.[0]?.speaker;
const label: string | undefined = result.words?.[0]?.speakerLabel;
const logprob = result.raw.segments?.[0]?.avg_logprob;
```

### openrouter-base-url-rule

**Who must act:** applications whose OpenRouter `baseUrl` uses plain `http:` to a non-loopback host, names the `/chat/completions` endpoint instead of the API root, or carries credentials, a query string or a fragment, in `stitchkit/agent-runtime/openrouter`; tests that derive a provider `baseUrl` from `createFaultProviderServer().url` in `stitchkit/agent-runtime/testing`.

Every OpenRouter path — `openRouterProvider`, the catalog and its cache, the spend helpers and the non-chat clients — now applies one rule: `https:`, or `http:` only to `localhost`, `127.0.0.0/8` or `[::1]`; no `user:pass@`, `?…` or `#…`. Move a gateway behind TLS (or onto loopback), and send what the query carried as a header:

```ts
// Before (key in clear text to a remote host; the query rode along on every request)
openRouterProvider({ apiKey, baseUrl: 'http://gateway.internal/api/v1?team=a' });

// After
openRouterProvider({
  apiKey,
  baseUrl: 'https://gateway.internal/api/v1',
  headers: { 'x-team': 'a' },
});
```

`baseUrl` is the API root: every path appends its own endpoint (`/chat/completions`, `/models`, `/audio/speech`, …), so a `baseUrl` ending in `/chat/completions` is refused with a `TypeError` when the provider or client is created. Pass the root:

```ts
// Before
openRouterProvider({ apiKey, baseUrl: 'https://openrouter.ai/api/v1/chat/completions' });

// After
openRouterProvider({ apiKey, baseUrl: 'https://openrouter.ai/api/v1' });
```

`createFaultProviderServer()` from `stitchkit/agent-runtime/testing` now answers `url` as that root (`http://127.0.0.1:<port>/v1`) instead of the `/v1/chat/completions` endpoint. Pass it to any provider as is; drop a path you derived from it:

```ts
// Before
anthropicProvider({ apiKey: 'test-key', baseUrl: new URL('/v1', server.url).toString() });

// After
anthropicProvider({ apiKey: 'test-key', baseUrl: server.url });
```

### openrouter-one-transport

**Who must act:** applications that catch `OpenRouterHttpError`, type a fetch as `OpenRouterCatalogFetch`, read the request URL in a custom `OpenRouterFetch` as a string, catch the catalog's `RangeError` for an oversized body, or pass `fetcher` to `openRouterModelCatalog`, `loadOpenRouterCatalogSnapshot`, `fetchOpenRouterModelEndpoints`, `createOpenRouterCatalogCache` or `createOpenRouterSpendReconciler`, in `stitchkit/agent-runtime/openrouter`.

Chat, catalog, spend and non-chat clients share one transport and one error class. Check the status on `AgentProviderError`, use `OpenRouterFetch` everywhere, read its first argument as a `URL`, and pass it as `fetch` (the catalog, snapshot, cache and spend reconciler called it `fetcher`):

```ts
// Before
import { OpenRouterHttpError, type OpenRouterCatalogFetch } from 'stitchkit/agent-runtime/openrouter';
if (error instanceof OpenRouterHttpError && error.status === 404) return undefined;
const fetcher: OpenRouterCatalogFetch = (url) => fetch(url);
const custom: OpenRouterFetch = (input) => fetch((input as string).replace('/v1', '/v1beta'));
await loadOpenRouterCatalogSnapshot({ apiKey, fetcher });

// After
import { AgentProviderError } from 'stitchkit/agent-runtime';
import type { OpenRouterFetch } from 'stitchkit/agent-runtime/openrouter';
if (error instanceof AgentProviderError && error.statusCode === 404) return undefined;
const fetcher: OpenRouterFetch = (url) => fetch(url);
const custom: OpenRouterFetch = (url) => fetch(url.href.replace('/v1', '/v1beta'));
await loadOpenRouterCatalogSnapshot({ apiKey, fetch: fetcher });
```

### deferred-tools-explicit-repair

**Who must act:** applications using `createDeferredAgentToolSurface` from `stitchkit/agent-runtime` that relied on inactive-call repair without passing `repairToolCall`.

The repair used to ride on the mounted tool set as a hidden property, which a spread of the search tool lost and which, across two merged mounts, always resolved to the first surface. It is now only the hook the controller returns; pass it where the loop takes `repairToolCall`. Without it, a call to a known but inactive tool fails like an unknown one instead of taking the `SEARCH_REQUIRED` round:

```ts
// Before (repair found on the mounted tools)
createAgentRuntime({
  tools: (runContext) => deferred.mount(runContext, mountConfig),
  loop: { prepareStep: deferred.prepareStep() },
});
await completeText({ driver, prompt, tools });

// After
createAgentRuntime({
  tools: (runContext) => deferred.mount(runContext, mountConfig),
  loop: { prepareStep: deferred.prepareStep(), repairToolCall: deferred.repairToolCall() },
});
await completeText({ driver, prompt, tools, repairToolCall: deferred.repairToolCall() });

// Two surfaces, the application's hook first
const repairToolCall = first.repairToolCall(second.repairToolCall(applicationRepairToolCall));
```

### linux-deny-paths-inside-mounts

**Who must act:** Linux applications whose `createProcessSandbox` `denyPaths` name a path strictly inside a mounted directory (the workspace, `readOnlyPaths`, `writableDirs`, `privateTmpDir` or a system root such as `/usr`), in `stitchkit/agent-runtime/sandbox`.

Such a deny now fails `wrapCommand` with `SandboxError('SANDBOX_UNAVAILABLE')` naming the path and the mount: Bubblewrap could hide it only until the host renamed a file over it or created it after start. Move the secret out of every mounted tree, or deny a whole mounted path:

```ts
// Before (the mask was lost after an atomic rewrite of /srv/ws/.env on the host)
createProcessSandbox({ profile: 'workspace-strict', workspace: '/srv/ws', denyPaths: ['/srv/ws/.env'] });

// After: the secret lives outside the mounted workspace, where nothing is visible
createProcessSandbox({ profile: 'workspace-strict', workspace: '/srv/ws', denyPaths: ['/srv/secrets/.env'] });

// Or: deny the whole mounted directory, which is then replaced by an empty tmpfs
createProcessSandbox({
  profile: 'workspace-strict',
  workspace: '/srv/ws',
  readOnlyPaths: ['/srv/shared'],
  denyPaths: ['/srv/shared'],
});
```

macOS Seatbelt matches `denyPaths` by path and keeps accepting paths inside the workspace.

### sandbox-gateway-https-origins

**Who must act:** applications whose sandbox network policy (`createBubblewrapSandboxBackend` `create({ network })`, `setNetworkPolicy`, `createSandboxSession`) allows a plain-`http:` origin on a host other than `localhost`, `127.0.0.0/8` or `[::1]`, in `stitchkit/agent-runtime/sandbox`.

Such a policy is now refused when it is parsed (a `ZodError` at `allow[i].origin`): the gateway would send the rule's headers and the guest's request in clear text. Point the rule at the upstream's `https:` origin; guests keep speaking HTTP to the gateway socket, and the host establishes TLS:

```ts
// Before
await handle.session.setNetworkPolicy({
  allow: [{ origin: 'http://api.internal', headers: { authorization: hostCredential } }],
});

// After
await handle.session.setNetworkPolicy({
  allow: [{ origin: 'https://api.internal', headers: { authorization: hostCredential } }],
});
```

An upstream without TLS stays reachable only through a loopback origin on the host (for example a local TLS-terminating proxy at `http://127.0.0.1:8080`).

### bubblewrap-no-nested-user-namespaces

**Who must act:** Linux applications in `stitchkit/agent-runtime/sandbox` (`createBubblewrapSandboxBackend`, `createProcessSandbox`) that run software needing its own user namespace inside the sandbox, or whose hosts run a setuid `bwrap` or cannot give Bubblewrap a user namespace.

Bubblewrap now starts with `--unshare-user --disable-userns`, so `unshare -U`, a nested `bwrap` or a browser's namespace sandbox fails inside the sandbox (`ENOSPC`). Run such software with its own namespace sandbox turned off, or outside the StitchKit sandbox. On a host where `probeProcessSandbox` now reports `available: false`, install the non-setuid `bwrap` and allow it unprivileged user namespaces (for example the distribution's AppArmor profile for `bwrap`); the sandbox has no mode without the lock. Check a host with:

```sh
bwrap --unshare-all --unshare-user --disable-userns --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 -- /usr/bin/true && echo ok
```

### stream-complete-parts-mode

**Who must act:** applications in `stitchkit/agent-runtime` that await `streamComplete(...).result` without iterating `parts`.

`streamComplete` no longer infers whether `parts` will be read from whether it was read before 64 parts had passed. By default it backpressures from the first part, so a late `for await` gets every part instead of an overflow error — and a run nobody reads pauses at the full buffer. Say result-only explicitly:

```ts
// Before (buffer dropped silently after 64 parts)
const { text } = await streamComplete({ driver, prompt, onPart }).result;

// After
const { text } = await streamComplete({ driver, prompt, onPart, parts: 'ignore' }).result;
// or, with no stream handle at all
const { text } = await completeText({ driver, prompt, onPart });
```

### one-model-step-loop

**Who must act:** applications in `stitchkit/agent-runtime` that use `loop.retry` and expect a retry to start the run's model steps over (or `prepareStep` to run again for it), subscribers with a hand-written `attempt-reset` reducer, and standalone completions that rely on having no idle deadline.

The runtime and the standalone completions run one loop of model steps. A retry repeats the failed call of one step with the request already prepared; earlier steps and their tools stand. Code that counted `prepareStep` calls or reset state in `onAttemptDiscarded` for a fresh start sees one call per step instead:

```ts
// Before: a 503 in step 2 after a tool ran in step 1 ended the run as provider_failure;
// a 503 in step 0 re-ran prepareStep and every step from 0.
// After: the failed call of that step is resent as prepared; attempt counts that step's calls.
loop: {
  retry: { maxAttempts: 3, delayMs: () => 500 },
  onAttemptDiscarded: ({ attempt, reason }) => log.warn({ attempt, reason }),
}
```

A subscriber with its own reducer drops only what an `attempt-reset` withdraws — the failed call's tail — and keeps the earlier steps instead of clearing the run. Count from the end: a subscriber that joined mid-run holds less than the whole run.

```ts
// Before
case 'attempt-reset': return { text: '', reasoning: '' };
// After
case 'attempt-reset':
  return event.withdrawn === undefined
    ? { text: '', reasoning: '' }
    : {
        text: view.text.slice(0, Math.max(0, view.text.length - event.withdrawn.text)),
        reasoning: view.reasoning.slice(
          0,
          Math.max(0, view.reasoning.length - event.withdrawn.reasoning),
        ),
      };
```

Standalone completions now stop a silent provider after 60 000 ms, as the runtime does:

```ts
// Before (no deadline unless passed)
await completeText({ driver, prompt });

// After: same call, 60 s idle deadline; keep none explicitly
await completeText({ driver, prompt, idleTimeoutMs: null });
```

## Released migration: 0.135.0

### explicit-deadline-propagation

**Who must act:** applications relying on per-call `timeout` or contract `endpoint.timeout` in `createHttpClient` or `createClient` to emit the outbound `x-stitchkit-timeout-ms` deadline budget header without setting `propagateDeadline: true`.

In `0.135.0` (ADR 0337), `timeout` and contract `endpoint.timeout` bound the local client request only and no longer implicitly send `x-stitchkit-timeout-ms` (which triggered unexpected CORS preflights on third-party origins). Opt in explicitly at the client or call site:

```ts
// Before (implicitly emitted x-stitchkit-timeout-ms when timeout was set)
const http = createHttpClient({ baseUrl: '/api' });
await http.get('/reports', { timeout: 5_000 });
const api = createClient(reportsContract, { baseUrl: 'https://downstream.example' });
await api.reports.list.withOptions({ timeout: 5_000 });

// After (explicit opt-in at client or call level)
const http = createHttpClient({ baseUrl: '/api', propagateDeadline: true });
await http.get('/reports', { timeout: 5_000 });
// Or per call:
await api.reports.list.withOptions({ timeout: 5_000, propagateDeadline: true });
```

### toolkit-without-ai-peer

**Who must act:** applications calling `toolkit.mountAgent(...)` on an instance returned by `createToolkit<AppContext>()` from `stitchkit/tools/toolkit`.

In `0.135.0` (ADR 0338), `createToolkit` drops `mountAgent` so `stitchkit/tools/toolkit` never imports `ai` and installs cleanly with only `@modelcontextprotocol/server`. Replace `toolkit.mountAgent(...)` with peer-free `toolkit.mountAgentTools(...)`, or import `mountAgent` directly from `stitchkit/tools/agent` when driving a Vercel AI SDK loop:

```ts
// Before
const tools = createToolkit<AppContext>();
const sdkTools = tools.mountAgent(services, { context, access });

// After (peer-free StitchKit agent-runtime)
const tools = createToolkit<AppContext>();
const agentTools = tools.mountAgentTools(services, { context, access });

// After (Vercel AI SDK loop)
import { mountAgent } from 'stitchkit/tools/agent';
const sdkTools = mountAgent(services, { context, access });
```

### openrouter-separated-cache-write-price-ceiling

**Who must act:** applications using `evaluateOpenRouterModelAdmission`, `listOpenRouterModels`, or `resolveOpenRouterModelCeiling` from `stitchkit/agent-runtime/openrouter` that relied on `maxPromptUsdPerMillion` rejecting expensive cache-write rates or on `listOpenRouterModels` ignoring tiered prompt ceilings.

In `0.135.0`, `promptUsdPerMillion` ceilings and `maxPromptUsdPerMillion` check prompt rates only (including conditional tiers), while 5m/1h cache-write rates have their own `cacheWriteUsdPerMillion` ceiling and `maxCacheWriteUsdPerMillion` limit shared identically by admission and catalog filtering:

```ts
// Before (maxPromptUsdPerMillion also rejected cacheWrite/cacheWrite1h in admission only)
evaluateOpenRouterModelAdmission({ snapshot, modelId, policy: { maxPromptUsdPerMillion: 6 } });

// After (declare explicit cache-write cap when desired; both admission and listOpenRouterModels share semantics)
evaluateOpenRouterModelAdmission({
  snapshot,
  modelId,
  policy: { maxPromptUsdPerMillion: 6, maxCacheWriteUsdPerMillion: 6 },
});
listOpenRouterModels(snapshot, { maxPromptUsdPerMillion: 6, maxCacheWriteUsdPerMillion: 6 });
```

### openrouter-strict-chat-stream-end

**Who must act:** applications pointing `openRouterProvider({ baseUrl })` from `stitchkit/agent-runtime/openrouter` at an OpenAI-compatible server whose Chat Completions stream ends after `finish_reason` with neither a usage chunk nor `data: [DONE]`. OpenRouter itself and servers that end with `data: [DONE]` need no change.

Since 0.135.0 such an ending is a stream cut: the step fails with a retryable `AgentProviderStreamCutError` (`classifyProviderFailure` → `reason: 'stream-cut'`) instead of finishing with the usage silently missing, so a retry policy retries it and a server that always ends that way fails every step. Make the server terminate its stream:

```text
// Before (accepted by 0.134.x, a stream cut since 0.135.0)
data: {"choices":[{"index":0,"delta":{"content":"Answer"},"finish_reason":"stop"}]}

// After (either ending completes the step)
data: {"choices":[{"index":0,"delta":{"content":"Answer"},"finish_reason":"stop"}]}
data: [DONE]
```

## Released migration: 0.134.0

### agent-runtime-native-model-port

**Who must act:** applications using `stitchkit/agent-runtime` or `stitchkit/agent-runtime/harness` with AI SDK `LanguageModel`, `ToolSet`, `ModelMessage`, or `LanguageModelUsage` types.

`stitchkit/agent-runtime` now executes models exclusively through `AgentModelDriver` (one provider call per step, zero AI SDK dependencies). Migrate cleanly in two steps:

#### Step 1 — Mechanical compatibility (keep existing AI SDK models and tools)

1. Rename `AgentLanguageModelProvider` to `AgentModelDriverFactory` and `AgentResolvedModel.model` to `AgentResolvedModel.driver`.
2. Wrap any AI SDK `LanguageModel` (`ai@7`, specification `v4`) with `fromAiSdkModel` and any AI SDK `ToolSet` (including `mountAgent(...)`) with `fromAiSdkTools` from `stitchkit/agent-runtime/ai-sdk`.
3. Update `history.resolveFile` to return tagged `AgentModelFileData` (`{ type: 'data', data }`, `{ type: 'url', url }`, `{ type: 'reference', reference }`, or `{ type: 'text', text }`), and read `AgentGeneratedFile` (`file.mediaType`, `file.data`, `file.uint8Array`, `file.base64`, `file.url`) in `persistGeneratedFile`.
4. Update `prepareStep` and `stopPolicies` to read peer-free `AgentStepResult` / `AgentModelMessage` / `AgentInstructions`. `AgentRuntimeStopPolicy<CONTEXT>` now takes a single `<CONTEXT>` generic (removing the unused first generic), and all tool events in `AgentModelStreamPart` and `CompleteStreamPart` use unified `toolCallId`.

```ts
// Before
import { mountAgent } from 'stitchkit/tools/agent';

const runtime = createAgentRuntime({
  models: { resolve: () => ({ descriptor, model: aiSdkModel }) },
  tools: (ctx) =>
    mountAgent(services, {
      context: ctx.context,
      access: { gate: ctx.toolFenceLifecycle },
    }),
  // ...
});

// After (Step 1: compatibility adapter)
import { fromAiSdkModel, fromAiSdkTools } from 'stitchkit/agent-runtime/ai-sdk';
import { mountAgent } from 'stitchkit/tools/agent';

const runtime = createAgentRuntime({
  models: { resolve: () => ({ descriptor, driver: fromAiSdkModel(aiSdkModel) }) },
  tools: (ctx) =>
    fromAiSdkTools(
      mountAgent(services, {
        context: ctx.context,
        access: { gate: ctx.toolFenceLifecycle },
      }),
    ),
  // ...
});
```

#### Step 2 — Full peer-free migration (remove `ai` and `@openrouter/ai-sdk-provider`)

1. Replace `fromAiSdkModel(...)` with one of the three peer-free native providers:
   - `openRouterProvider` from `stitchkit/agent-runtime/openrouter`
   - `openAiProvider` from `stitchkit/agent-runtime/openai`
   - `anthropicProvider` from `stitchkit/agent-runtime/anthropic`
2. Replace `fromAiSdkTools(mountAgent(...))` with `mountAgentTools(...)` from `stitchkit/tools`, and replace custom AI SDK `tool(...)` declarations with `defineAgentTool(...)` from `stitchkit/tools`.
3. Replace direct `generateText` / `generateObject` helper calls with `completeText` / `completeObject` from `stitchkit/agent-runtime`, and replace `wrapLanguageModel` middleware with `wrapModelDriver` / `composeModelDrivers`.
4. Check for every remaining `ai`-requiring `stitchkit` entrypoint — `stitchkit/tools/agent`, `stitchkit/tools/toolkit`, and `stitchkit/agent-runtime/ai-sdk` — before removing `ai` and `@openrouter/ai-sdk-provider` from `package.json`:
   - `stitchkit/tools/toolkit` (`createToolkit`) deliberately requires **both** `@modelcontextprotocol/server` and `ai` because it composes the MCP server factories and AI SDK `mountAgent` together (ADR 0284). Keeping a `stitchkit/tools/toolkit` import after removing `ai` fails clean installs and bundling (`Could not resolve: "ai"`).
   - If you used `createToolkit<AppContext>()` without AI SDK `mountAgent`, replace it with the narrow entrypoints directly:
     - MCP servers (`createMcpHandler`, `buildMcpServer`, `mountMcp`, `createStdioMcpServer`) → import from `stitchkit/tools/mcp` (requires only `@modelcontextprotocol/server`) and annotate the `context` factory return type (`context: (auth): AppContext => ({ ... })`).
     - Peer-free agent tools (`mountAgentTools`, `defineAgentTool`) → import from `stitchkit/tools` (zero optional peers).
     - CLI (`createCli`, `createCliInvoker`) → import from `stitchkit/cli` (zero optional peers; annotate `context: (auth): AppContext => ({ ... })`).
   - Once no imports of `stitchkit/tools/agent`, `stitchkit/tools/toolkit`, or `stitchkit/agent-runtime/ai-sdk` remain (`rg "stitchkit/(tools/agent|tools/toolkit|agent-runtime/ai-sdk)" .`), remove `ai` and `@openrouter/ai-sdk-provider` from `package.json`.

```ts
// After (Step 2: completely peer-free)
import { openRouterProvider } from 'stitchkit/agent-runtime/openrouter';
import { defineAgentTool, mountAgentTools } from 'stitchkit/tools';

const openrouter = openRouterProvider({ apiKey: env.OPENROUTER_API_KEY });

const runtime = createAgentRuntime({
  models: {
    resolve: () => ({ descriptor, driver: openrouter.create(descriptor.modelId) }),
  },
  tools: (ctx) =>
    mountAgentTools(services, {
      context: ctx.context,
      access: { gate: ctx.toolFenceLifecycle },
    }),
  // ...
});
```

### openrouter-native-driver

**Who must act:** applications using `stitchkit/agent-runtime/openrouter` with `baseURL`, `extraHeaders`, `provider_api_keys`, or `@openrouter/ai-sdk-provider`.

`openRouterProvider` now talks directly to OpenRouter's Chat Completions SSE endpoint over Web `fetch` and requires no optional peers. Update settings keys to camelCase and uninstall `@openrouter/ai-sdk-provider`:

```ts
// Before
const provider = openRouterProvider({
  apiKey: env.OPENROUTER_API_KEY,
  baseURL: 'https://openrouter.ai/api/v1',
});

// After
const provider = openRouterProvider({
  apiKey: env.OPENROUTER_API_KEY,
  baseUrl: 'https://openrouter.ai/api/v1',
  appName: 'my-app',
  appUrl: 'https://example.com',
  providerApiKeys: { anthropic: env.ANTHROPIC_BYOK_KEY },
});
```

`OpenRouterProviderAccess.sessionPerConversation` now reads `request.correlation.conversationId` directly and no longer requires configuring `invocations`.

### tools-agent-tool-model-output

**Who must act:** callers of `stitchkit/tools` referencing `RuntimeAgentModelOutput` or returning legacy deprecated AI SDK tool-output shapes (`file-data`, `image-data`, `file-url`, `image-url`, `file-id`, `image-file-id`) from `present.agent`.

1. Rename `RuntimeAgentModelOutput` imports to `AgentToolModelOutput` from `stitchkit/tools`.
2. Replace deprecated content part kinds inside `present.agent` with canonical `{ type: 'file', data, mediaType, filename? }`:

```ts
// Before
import type { RuntimeAgentModelOutput } from 'stitchkit/tools';
const output: RuntimeAgentModelOutput = {
  type: 'content',
  value: [
    { type: 'image-data', data: base64Png, mediaType: 'image/png' },
    { type: 'file-url', url: 'https://example.com/report.pdf', mediaType: 'application/pdf' },
  ],
};

// After
import type { AgentToolModelOutput } from 'stitchkit/tools';
const output: AgentToolModelOutput = {
  type: 'content',
  value: [
    { type: 'file', data: { type: 'data', data: base64Png }, mediaType: 'image/png' },
    {
      type: 'file',
      data: { type: 'url', url: new URL('https://example.com/report.pdf') },
      mediaType: 'application/pdf',
    },
  ],
};
```

Applications using `mountAgent` (`stitchkit/tools/agent`) with their own AI SDK loop continue to work unchanged and receive non-deprecated `{ type: 'file', data, mediaType }` tool outputs.

### agent-runtime-testing-replay-driver

**Who must act:** tests calling `createReplayAgentProvider` from `stitchkit/agent-runtime/testing` expecting an AI SDK `LanguageModel` instead of an `AgentModelDriver`.

`createReplayAgentProvider` now returns an `AgentModelDriverFactory` whose `.create(modelId)` returns an `AgentModelDriver`. Assign it to `AgentResolvedModel.driver` (or pass it to `completeText`/`completeObject`). For scripted multi-step tests with direct request inspection, use `createScriptedModelDriver` from `stitchkit/agent-runtime/testing`:

```ts
import { createScriptedModelDriver } from 'stitchkit/agent-runtime/testing';

const driver = createScriptedModelDriver({
  steps: [
    [
      { type: 'text-delta', id: 't1', delta: 'Hello' },
      {
        type: 'finish',
        finishReason: 'stop',
        usage: {
          inputTokens: { value: 10, provenance: 'provider-reported' },
          outputTokens: { value: 2, provenance: 'provider-reported' },
        },
      },
    ],
  ],
});
```

### executor-acp-plan-and-tool-provider

**Who must act:** every caller of `stitchkit/agent-executor` that switches exhaustively on `ExecutorDelta['type']`, and every operator running an executor and its server on different releases across `0.134.0`.

`ExecutorDeltaSchema` / `ExecutorDelta` now includes `ExecutorPlanDeltaSchema` (`{ type: 'plan', action, planId?, entries, ... }`) for structured ACP plan lifecycle updates (`plan`, `plan_update`, `plan_removed`), and `ExecutorToolResultDeltaSchema` (plus `AgentToolResultPartSchema`) now carries an optional `provider` envelope for ACP tool metadata (`title`, `kind`, `locations`). `projectExecutorDeltas` ignores `plan` deltas automatically; add a `case 'plan':` branch to any custom exhaustive `switch (delta.type)`.

**Upgrade the server before any executor.** Every object on the executor ↔ server wire contract is strict (ADR 0334), so a server on `0.133.x` or older refuses a whole `report` carrying either `deltas[].type = 'plan'` or `tool-result.provider`. An older executor writes neither key and keeps working against a `0.134.0` server. In the reverse direction (`server → executor`), `offer.input` now permits an optional `provider` envelope on `text` and `tool-result` parts (because `AgentMessagePartSchema` parts are non-strict, an older executor strips those keys rather than rejecting the offer, so upgrade executors too if you rely on forwarding them). See the full release matrix in the [API reference](../api/reference.md#version-skew-between-an-executor-and-its-server).

## Released migration: 0.133.0

### executor-testing-claude-sdk-subpath

**Who must act:** tests that import `createFakeClaudeSdkQuery`, `createStubClaudeSdkSession` or a `FakeClaudeSdk*` type from `stitchkit/agent-executor/testing`.

Import them from `stitchkit/agent-executor/testing/claude-sdk`. Nothing else changes: the functions, their options and `StubOverrides` (still exported by `stitchkit/agent-executor/testing`) are the same.

```ts
// Before
import { createFakeClaudeSdkQuery, createStubClaudeSdkSession } from 'stitchkit/agent-executor/testing';
// After
import { createFakeClaudeSdkQuery, createStubClaudeSdkSession } from 'stitchkit/agent-executor/testing/claude-sdk';
```

`stitchkit/agent-executor/testing` no longer names the types of `@anthropic-ai/claude-agent-sdk`, so a project that tests a Codex or ACP driver needs neither the SDK nor `skipLibCheck`.

### executor-profile-env-sanitizer

**Who must act:** callers of `sanitizeProfileEnv` from `stitchkit/agent-executor`.

The function is removed: it dropped a variable whose name the profile schema refuses, so one bad name had two outcomes. Pass the variables to the profile and let `ExecutorProfileConfigSchema` refuse a bad name, or filter in the application where dropping is a decision:

```ts
// Before
const env = sanitizeProfileEnv(untrusted);
// After
const env = Object.fromEntries(
  Object.entries(untrusted).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === 'string' && EXECUTOR_ENV_KEY_PATTERN.test(entry[0]),
  ),
);
```

### executor-conformance-lifecycle

**Who must act:** tests that run `runAgentEngineConformance` (`stitchkit/agent-executor/testing`) on a driver written outside this package.

The kit now proves what a driver does when its session stops, and fails by the name of the rule a driver breaks. The drivers of this package and the replay driver pass. For your own driver, make each of these true:

- `open({ signal })` rejects with `signal.reason` when the signal is already aborted, and when it aborts while `open` runs — the kit aborts it from `onStartupPhase`. A driver that reports no startup phase is not asked the second.
- An abort while a turn runs fails that turn's `deltas` with `signal.reason`; afterwards `turn.respond()` and `session.startTurn()` reject with the same reason.
- `turn.interrupt()` resolves, without an error, once the turn ended, the signal aborted or the session closed.
- `session.close()` during a turn fails the turn's `deltas` instead of leaving them open, resolves when called twice at once and again later, and `onStartupPhase` is not called after it.
- `(await driver.info()).capabilities` equals `driver.capabilities` — both absent, or the same object by value.

```ts
// Before: nothing followed the caller's signal, and the kit did not ask.
async open(input) {
  return openSession(input.profile, input.cwd);
}
// After
async open(input) {
  input.signal?.throwIfAborted();
  const session = await openSession(input.profile, input.cwd);
  input.signal?.addEventListener('abort', () => session.fail(input.signal?.reason), { once: true });
  return session;
}
```

Each wait in these checks is bounded at 10 s and a hang fails as `… did not settle within 10000 ms`; give the conformance test a timeout above that (the tests of this package use 30–60 s), or the runner's own timeout reports the hang without the name.

### codex-owned-thread-unsubscribe

**Who must act:** callers of `stitchkit/agent-executor/codex` that call `unsubscribeThread` on a thread their own driver opened.

`CodexSession.unsubscribeThread()` without a `threadId`, with the session's own id, or with the id of any thread open on the same shared server now rejects with `TypeError`. Close the session instead: `close()` interrupts the thread's turn, answers what it still holds and unsubscribes it, and a shared server frees its slot.

```ts
// Before: detached the thread behind the driver; a shared server kept counting it.
await session.unsubscribeThread();
await server.unsubscribeThread({ threadId: session.nativeThreadId });
// After: one way to detach a thread the driver opened.
await session.close();
```

A thread the driver did not open — an external TUI thread, a sibling client's thread — is still unsubscribed with one raw `thread/unsubscribe`.

### process-bootstrap-rename

**Who must act:** single-file applications (a `bun build` output that routes its own argv) that import `stitchkit/process/owner-loss`.

The narrow bootstrap entry now carries every invocation the package starts for itself — the owner-loss guard of `runNativeCommand` and the process root of `stitchkit/service-host/work` — so both the subpath and the function are renamed. Nothing else changes: call it once before your argv dispatcher and skip the dispatcher when it returns `true`.

```ts
// Before
import { bootstrapNativeCommandOwnerLoss } from 'stitchkit/process/owner-loss';
if (!bootstrapNativeCommandOwnerLoss()) await main();
// After
import { bootstrapPackageProcess } from 'stitchkit/process/bootstrap';
if (!bootstrapPackageProcess()) await main();
```

The rename is mechanical; these two commands find every site:

```bash
rg "stitchkit/process/owner-loss" .
rg "bootstrapNativeCommandOwnerLoss" .
```

An application that does not bundle itself into one file, or that never imported the old subpath, has nothing to do.

### client-artifact-package-option

**Who must act:** builds that call `buildClientArtifact` (`stitchkit/files/packaging`) with `package` or `executable`, or read `artifact.package`.

`buildClientArtifact` now builds the self-contained file and its hash, nothing else. Find the calls:

```bash
rg "buildClientArtifact" .
```

1. A call with `executable` and no `package`: rename the option.

   ```ts
   // Before
   await buildClientArtifact({ entry, outFile, executable: '/opt/bun/bin/bun' });
   // After
   await buildClientArtifact({ entry, outFile, executables: { bun: '/opt/bun/bin/bun' } });
   ```

2. A call with `package`: the npm archive is built by `buildClientPackage`. It builds from the
   entry itself, not from the bundled file, so keep the `buildClientArtifact` call only if you
   still ship the single file.

   ```ts
   // Before
   const artifact = await buildClientArtifact({
     entry: 'src/api-client.ts',
     outFile: 'dist/api-client.js',
     forbiddenModules: ['src/terminal/'],
     package: { name: '@acme/api-client', version: '1.4.0', outDir: 'dist', exports: ['createApiClient'] },
   });
   publish(artifact.package.tarball);
   // After
   const client = await buildClientPackage({
     name: '@acme/api-client',
     version: '1.4.0',
     entries: { '.': 'src/api-client.ts' },
     tsconfig: 'tsconfig.json',
     peerDependencies: { zod: '^4.6.0' },
     forbiddenModules: ['src/terminal/'],
     outDir: 'dist',
     proof: { exports: { '.': ['createApiClient'] } },
   });
   publish(client.tarball);
   ```

What differs from the old archive, and may refuse a client the old one packed:

- The entry is a `.ts` or `.tsx` module under the directory of `tsconfig`, and a `typescript`
  package is installed in the project: the archive now carries declarations.
- A package the client imports is bundled unless you list it in `peerDependencies` or
  `dependencies`. A public type that names a package you did not list is refused as
  `declaration-dependency` — list it, usually as a peer.
- The main module moves from `index.js` to `dist/<path under the tsconfig directory>.js`, behind
  `exports`. A consumer that imports the package by name is unaffected; one that reached for
  `<package>/index.js` imports the package name instead.
- A failure is a `ClientPackageError` with a `reason` (`missing-export` for a name in
  `proof.exports`), not an `Error` to match by message.

[The guide](native-io.md#a-typed-client-as-an-npm-package) describes the options and every refusal.

## Released migration: 0.132.0

### saved-sync-cursor-zero

**Who must act:** users of `stitchkit/sync` whose cursor reader returns zero for an uninitialized replica, or whose `beginFullSync` resets the saved cursor to zero.

Return `null` until the first snapshot completes. A saved `0` requests the incremental feed after version zero.
`beginFullSync` follows the same rule: reset the saved cursor to `null`, not to `0`, or a session
restarted before the snapshot's first page was saved reads the feed instead of starting the snapshot again.

```ts
// Before: a missing row and a completed snapshot at zero shared the same marker.
readCursor: () => row?.version ?? 0
// After: preserve every published server version.
readCursor: () => row?.version ?? null
// Before: the reset wrote the same marker a completed snapshot at zero has.
beginFullSync: () => db.run('UPDATE sync_state SET version = 0')
// After: the reset is "no completed snapshot".
beginFullSync: () => db.run('UPDATE sync_state SET version = NULL')
```

If an old store persisted zero for both states and has no completion marker, perform one full
snapshot for those ambiguous rows. Preserve pending operations and active snapshot resume tokens.
Adapters that added one to wire versions can now pass them directly. If the offset was applied
only at the port boundary, remove the translation there and keep the stored server versions.

## Released migration: 0.131.0

### codex-typed-control-dtos

**Who must act:** every caller of `stitchkit/agent-executor/codex` that treats `CodexControlClient` / `CodexSession` / `CodexControlConnection` / `CodexSharedServer` RPC replies as raw `JsonRpcValue`, reads `CodexThreadContext.sandbox` as a plain string or `approvalPolicy` as raw `JsonRpcValue`, or passes an untyped `JsonRpcValue` to `CodexTurnInput.sandboxPolicy`.

`CodexControlClient` methods (all 19 inspection/thread/turn RPCs, including `listTurns` → `CodexTurnsPage`, and empty-object mutators `injectItems`, `archiveThread`, `setThreadName` → `Promise<void>`) now validate and return typed loose Zod DTOs, throwing `CodexProtocolError` on malformed replies. `CodexThreadContext.sandbox` and `CodexTurnInput.sandboxPolicy` now use `CodexSandboxPolicy` (`{ type: 'workspaceWrite' | 'readOnly' | 'dangerFullAccess' | 'externalSandbox' | string }`), `CodexThreadContext.approvalPolicy` uses `CodexApprovalPolicy`, and `thread` uses `CodexThread`:

```ts
// before
const raw = (await session.readThread({ threadId })) as { thread?: { id?: string } }
const mode = session.threadContext.sandbox // string
const archived: JsonRpcValue = await session.archiveThread({ threadId })

// after
const { thread } = await session.readThread({ threadId })
const policyType = session.threadContext.sandbox?.type
await session.archiveThread({ threadId }) // Promise<void>
```

### claude-sdk-03332-and-typed-permission-controls

**Who must act:** every caller of `stitchkit/agent-executor/claude-sdk` that assigns `ClaudeSdkSession.setPermissionMode` to `() => Promise<void>`, mutates `ClaudeSdkPermissionRequestMeta.input` in place or builds it from non-JSON `unknown` values, or pins `@anthropic-ai/claude-agent-sdk` below `0.3.332`.

Upgrade `@anthropic-ai/claude-agent-sdk` to `^0.3.332`, read the optional effective mode returned by `setPermissionMode`, and treat `ClaudeSdkPermissionRequestMeta.input` as `Readonly<Record<string, JsonRpcValue>>`:

```ts
// before
meta.input.command = 'rewritten' // mutable Record<string, unknown>
const done: void = await session.setPermissionMode('acceptEdits')

// after
const updatedInput = { ...meta.input, command: 'rewritten' } // Readonly<Record<string, JsonRpcValue>>
const applied = await session.setPermissionMode('acceptEdits')
const effectiveMode = applied?.mode ?? 'acceptEdits'
```

### plan-limits-due-clean-answers

**Who must act:** every caller of `planLimitsDue` from `stitchkit/agent-executor` that relied on clean `no-plan-limit` or `unpublished` answers returning `true` once `maxAgeMs` elapsed.

`planLimitsDue` now returns `false` when `limits.answer !== 'known'` and `limits.error === undefined`. Re-poll explicitly when credentials change or an active session opens, or keep relying on `planLimitsDue` for `known` and errored reads:

```ts
// before
// planLimitsDue returned true for no-plan-limit / unpublished once maxAgeMs passed

// after
const shouldPoll =
  limits === undefined ||
  planLimitsDue({ limits, now, maxAgeMs })
```

## Released migration: 0.130.0

### executor-status-delta

**Who must act:** every caller of `stitchkit/agent-executor` that switches exhaustively on `ExecutorDelta['type']`, and every operator who runs an executor and its server on different releases across `0.130.0`.

`ExecutorDeltaSchema` / `ExecutorDelta` now includes `ExecutorStatusDeltaSchema` (`{ type: 'status', phase, ... }`) for structured startup lifecycle deltas. `phase` is an open label of 1–64 trimmed characters: the drivers emit `spawning`, `initializing` and `verifying`, and a reader treats any other label as a phase it does not know rather than refusing it. `projectExecutorDeltas` ignores `status` deltas automatically; add a `case 'status':` branch to any custom exhaustive `switch (delta.type)`:

```ts
// before
switch (delta.type) {
  case 'text':
  // ...
  case 'window':
    break;
}

// after
switch (delta.type) {
  case 'text':
  // ...
  case 'status':
  case 'window':
    break;
}
```

**The wire changed in both directions, not only by the `status` delta.** Every object of the
executor ↔ server contract is strict, so a reader on `0.129.x` refuses a whole message that carries
a key `0.130.0` added:

| Travels | Message | A `0.129.x` reader refuses |
|---------|---------|----------------------------|
| executor → server | `hello` | `engines[].capabilities` — written by every driver, so the handshake itself fails |
| executor → server | `report` | a `status` delta; `threadDisposition` on `turn-end` and on `failure`; `cacheCreationInputTokens`, `thinkingTokens`, `totalTokens`, `total` and `modelUsage` on a `usage` delta |
| server → executor | `reply` | `scope` and `updatedInput` on `approve`; `interrupt` on `deny` |

Upgrade the server before any executor: an older executor writes none of these keys and keeps
working. Until every executor is upgraded, the server sends `scope: 'session'`, `updatedInput` and
`interrupt` only to an executor whose `hello` declared `sessionApproval`, `updatedToolInput` and
`interruptOnDeny` for the engine — an engine announced without `capabilities` is on `0.129.x`.
`0.131.0` added `plan` and `windows[].scope` to `planLimits` in `hello` the same way. The rule
and the table of every release are in the
[API reference](../api/reference.md#version-skew-between-an-executor-and-its-server) (ADR 0334).

## Released migration: 0.129.0

### codex-plan-window-keys

**Who must act:** every caller of `codexPlanWindows` or `createCodexDriver` (`status()`) from
`stitchkit/agent-executor/codex` that matches plan window names against `'primary'` or
`'secondary'`.

`codexPlanWindows` now unfolds the full `account/rateLimits/read` response envelope (including
per-model `rateLimitsByLimitId` buckets) as well as bare `RateLimitSnapshot` objects, keying each
window as `<limitId|limit>:<windowDurationMins>m` (falling back to `<limitId|limit>:<slot>` when
duration is absent, or `<limitId|limit>:<windowDurationMins>m:<slot>` when both slots share a
duration) and populating optional `windowDurationMins` and `label` on `PlanWindow`:

```ts
// before
const fiveHour = status.planLimits?.windows.find((w) => w.name === 'primary')
const weekly = status.planLimits?.windows.find((w) => w.name === 'secondary')

// after
const fiveHour = status.planLimits?.windows.find(
  (w) => w.windowDurationMins === 300 || w.name === 'limit:primary',
)
const weekly = status.planLimits?.windows.find(
  (w) => w.windowDurationMins === 10080 || w.name === 'limit:secondary',
)
```

## Released migration: 0.128.0

### invocation-payload-lifecycle

**Who must act:** every caller of `createModelInvocationLedger` from `stitchkit/agent-runtime`
that reads `readPayload`, reads `sent.artifactId` on `provider/request` or top-level `artifactId`
on `provider/response` (`ModelInvocationRecord`), passes `authorize` to `ModelInvocationConfig`,
or relies on `maxPayloadBytes` aborting the provider call.

1. **`readPayload` returns a discriminated status:** encrypted payloads redacted by
   `purgePayloads` / `store.purgeExpiredPayloads` stay readable as `{ status: 'expired', expiredAt }`
   while live payloads return `{ status: 'available', payload }`:

```ts
// before
const payload = await ledger.readPayload({ conversationId, artifactId }, ctx)
console.log(payload.payload)

// after
const result = await ledger.readPayload({ conversationId, artifactId }, ctx)
if (result.status === 'available') {
  console.log(result.payload)
} else {
  console.log('expired at', result.expiredAt)
}
```

2. **`sent.artifactId` (`provider/request`) and top-level `artifactId` (`provider/response`) are optional when oversized:** exceeding
   `maxPayloadBytes` no longer aborts or prevents the provider call. Instead, the ledger omits the
   encrypted body, records `payloadOmitted: 'max-payload-bytes'` (with `artifactId` absent and
   `payloadSha256` preserved), and reports `InvocationPayloadTooLargeError` via `complete().receiptError`:

```ts
// before
const id: string = record.sent.artifactId

// after
if (record.sent.artifactId !== undefined) {
  await ledger.readPayload({ conversationId, artifactId: record.sent.artifactId }, ctx)
} else if (record.sent.payloadOmitted === 'max-payload-bytes') {
  // body was intentionally omitted past maxPayloadBytes
}
```

3. **`ModelInvocationConfig.authorize` handles `'purge-payloads'`:** if your `authorize` callback
   switches exhaustively on `input.action`, handle the new `'purge-payloads'` variant alongside
   `'complete'`, `'agent'`, `'read'`, and `'read-payload'` (single-argument `input: ModelInvocationAuthorizationInput` carrying `input.context`):

```ts
authorize: (input) => {
  switch (input.action) {
    case 'complete':
    case 'agent':
    case 'read':
    case 'read-payload':
    case 'purge-payloads':
      return allow(input.context, input)
  }
}
```

### cli-option-projections-error-field

**Who must act:** every caller of `extractCliGlobalOptions` or `scanCliInvocation` from
`stitchkit/cli` that caught a thrown `CliArgumentError` on call or on `.argv` access (→ ADR 0327).

Both projections now return malformed CLI syntax on an explicit `error?: CliArgumentError` field
with fail-closed empty routing fields (`argv: []` on `extractCliGlobalOptions`; `command: undefined`
and `commandTokens: []` on `scanCliInvocation`) instead of throwing on call or via a getter on `.argv`:

```ts
// before
let parsed
try {
  parsed = extractCliGlobalOptions(argv, globals)
  void parsed.argv
} catch (err) {
  if (err instanceof CliArgumentError) {
    parsed = { globals: {}, argv: [] }
  } else {
    throw err
  }
}

// after
const parsed = extractCliGlobalOptions(argv, globals)
if (parsed.error) {
  // handle parsed.error, or pass raw argv to createCli(...) for exit-code-2 reporting
}
```

### declaration-single-version

**Who must act:** every repository whose `project.json` is validated by `stitchkit/declaration`
and still carries `identity.version`, or whose server/CLI code reads `declaration.identity.version`.

The root `package.json` is the single source of truth for the repository version (whether SemVer or
CalVer). `ProjectIdentitySchema` no longer accepts `identity.version`:

```jsonc
// before (project.json)
{
  "identity": {
    "slug": "my-app",
    "name": "My App",
    "version": "0.1.0",
    "description": { "en": "My App." }
  }
}

// after (project.json)
{
  "identity": {
    "slug": "my-app",
    "name": "My App",
    "description": { "en": "My App." }
  }
}
```

Read your application version from the root `package.json` for a single-version application — or
from the package's own `package.json` if that package is released independently — instead of
`identity.version` (for example, in OpenAPI `info.version`, MCP `serverInfo.version`, and
`createCli({ version })`).

### read-only-surface-inspection

**Who must act:** optional — hosts and test suites that currently mount a tool surface with
`access: { open: 'local-operator' }` solely for read-only surface inspection.

Pass `access: { inspect: true }` to `mountAgent`, `mountMcp`, `buildMcpServer`, `createToolInvoker`,
`createCli`, `createCliInvoker`, or `createDeferredAgentToolSurface().mount` whenever a caller only
needs catalogs, schemas, `--help`, `--schema`, or `commands`. Every tool execution fails closed with
`FORBIDDEN` before extensions, hooks, durability, multi-round resolvers, or auth run. Keep
`access: { gate }` for authenticated execution surfaces and `access: { open: 'local-operator' }` for
tests or local tools that genuinely execute handlers.

## Released migration: 0.127.0

### branch-application-key-modes

**Who must act:** every caller of `branchConversation` from `stitchkit/agent-runtime`
that passes `applicationKeys`.

Each key becomes one declaration. A name that was data keeps refusing a source
identity under the default mode; a record of the past that names the source
conversation, its runs or its messages takes `sourceIdentity: 'retain'`:

```ts
// before
store.branchConversation({ …, applicationKeys: ['messageId', 'reference'] })

// after
store.branchConversation({
  …,
  applicationKeys: [
    { key: 'messageId' },
    { key: 'reference' },
    { key: 'runId', sourceIdentity: 'retain' },
  ],
})
```

A key repeated in the list, or a name outside `reference`, `conversationId`,
`runId`, `messageId`, `callId`, `toolCallId`, `approvalId`, `operationId` and
`artifactId`, is now refused by the schema: drop the repeat, and drop a name the
branch never reads. A declared application file reference under a key now
refuses like any other source identity.

### runtime-tools-take-the-run

**Who must act:** every host that calls `createAgentChildTools`,
`createAgentScheduleTools`, `createAgentStateTools`, `createAgentEventSearchTools`,
`createSqliteAgentChildManager`, `createAgentScheduleService` or
`createSqliteAgentSpillStore` with `toolCallId` from `stitchkit/agent-runtime`.

Create the built-in tools inside `tools()`, from the run context it receives:

```ts
// before
const tools = [
  ...createAgentChildTools(manager),
  ...createAgentScheduleTools(service),
  ...createAgentStateTools({ conversationId, state }),
  ...createAgentEventSearchTools({ conversationId, search, store }),
]
createAgentRuntime({ ...config, tools: () => mountAgent([], { runtimeTools: tools }) })

// after
createAgentRuntime({
  ...config,
  tools: (run) =>
    mountAgent([], {
      access: { gate: run.toolFenceLifecycle },
      runtimeTools: [
        ...createAgentChildTools({ manager, run }),
        ...createAgentScheduleTools({ service, run }),
        ...createAgentStateTools({ state, run }),
        ...createAgentEventSearchTools({ run, search, store }),
      ],
    }),
})
```

Every tool acts for the conversation of the run that called it. The tools' input
schemas have no `parentConversationId` or `conversationId`; a model that sends one
is refused by the schema. A factory refuses a run context that no runtime issued,
so a tool set built once outside `tools()` and shared between conversations no
longer exists; build it per run.

Give the child manager and the schedule service their limits and the store's
companion host, and rename the child manager:

```ts
// before
createSqliteAgentChildManager({ sqlite, spawn })
createAgentScheduleService({ sqlite, dispatch })

// after
createAgentChildManager({
  store: sqlite.store,
  host: sqlite.host,
  spawn,
  remainingBudget: (parentConversationId) => ({ usd: budgetLeft(parentConversationId) }),
  maxActiveChildren: 4,
})
createAgentScheduleService({
  host: sqlite.host,
  dispatch,
  maxActivePerConversation: 20,
  minIntervalMs: 60_000,
})
```

`remainingBudget` is what the parent may still give: a child's budget is the
requested one clamped to it, a dimension the model leaves out takes it, and a
budget that names no limit or a dimension at `0` refuses the spawn. A child past
`maxActiveChildren`, a repeat shorter than `minIntervalMs` and a schedule past
`maxActivePerConversation` refuse with the limit in the message. The tool
factories take no limits: the manager and the service own them.

Drop `toolCallId` from `createSqliteAgentSpillStore` (now `createAgentSpillStore`): each spill now records the
call whose output it holds. A hand-written `AgentCodingArtifactStore` may read the
new `toolCallId` field of `write`.

### companions-take-the-host

**Who must act:** every host that calls `createSqliteAgentProjectionStore`,
`createSqliteAgentEventSearch`, `createSqliteAgentChildManager` or
`createSqliteAgentSpillStore`, reads `database` or calls `transaction` on a
SQLite store handle, or calls `listChildren`, a projection store's `load` /
`list`, a spill store's `authorization` / `search` or a schedule service's
`start` without awaiting it.

The companions take the store's companion host, and run on the SQLite and the
Postgres store alike:

```ts
// before
createSqliteAgentProjectionStore({ sqlite })
createSqliteAgentEventSearch({ database: sqlite.database })
createSqliteAgentSpillStore({ sqlite, conversationId })
await sqlite.transaction(async (scope) => {
  scope.database.prepare(sql).run(...values)
  await scope.appendEvent(event)
})
const children = manager.listChildren(parentConversationId)

// after
createAgentProjectionStore({ store: sqlite.store, host: sqlite.host })
createAgentEventSearch({ host: sqlite.host })
createAgentSpillStore({ host: sqlite.host, conversationId })
await sqlite.host.transaction(conversationId, async (scope) => {
  await scope.run(sql, values)
  await scope.appendEvent(event)
})
const children = await manager.listChildren(parentConversationId)
```

`SqliteAgentChildManagerConfig` is `AgentChildManagerConfig`. A test that
inspects the SQLite file opens the connection itself and passes it to
`createSqliteAgentRuntimeStore({ database })`; the store no longer hands its
connection out. A record id containing NUL (`\0`) is now refused by the schema
on every store; choose another id.

### child-blocking-unavailable

**Who must act:** every caller of `listChildBlocking` on a child manager from
`stitchkit/agent-runtime`, every caller of `respondToChildBlocking` or `sendMessage` whose
child host can take longer than 10 s, and code that spawns one child id twice at once.

`listChildBlocking(parentConversationId)` resolves `{ pending, unavailable }`.
Read the pending requests from `pending`; `unavailable` lists the live children
whose host did not say what it has pending — `reason: 'timeout'` when it did not
answer within the stop bound, `reason: 'failed'` with its `cause` when it threw,
rejected or reported a malformed request. Their pending set is unknown, not empty:
ask again, or treat the child as unreachable.

```ts
// before
const requests = await children.listChildBlocking(parentId)

// after
const { pending: requests, unavailable } = await children.listChildBlocking(parentId)
```

`respondToChildBlocking` and `sendMessage` reject when the child's host does not answer within
10 s, the bound a stop has; they waited without end. The bound ends the wait, not the host's
work: a rejected response leaves its request pending, and a rejected message is journaled as
`message-sent` if the host takes it late. While that answer or message is still with the host,
a second answer to the request, or another message to the child, is a `TypeError`: answer again
once the first has settled, or treat the child as unreachable.
A second `spawnChild` of an id still being spawned is a `TypeError`; await the first spawn.

```ts
// before
await children.sendMessage(parentId, childId, text)

// after
await children.sendMessage(parentId, childId, text).catch(reportUnreachableChild)
```

### agent-usage-projection-v2

**Who must act:** every caller that reads `agentUsageProjection` from
`stitchkit/agent-runtime`.

`agentUsageProjection` is bumped to `version: 2` and now folds canonical
`AgentUsage` records instead of flat numbers that always summed to zero. Read
token counts and cost through `value.usage` and check `provenance`:

```ts
// before
const { inputTokens, outputTokens, cost } = projected.value

// after
const { records, usage } = projected.value
const inputTokens = usage.inputTokens.value
const outputTokens = usage.outputTokens.value
const costUsd = usage.cost?.provenance === 'unavailable' ? undefined : usage.cost?.value
```

Existing `version: 1` rows stored in SQLite are ignored on `load()` and
automatically re-folded from sequence 1 on the next `advance()`.

`usage.cost` is `unavailable` when a provider answered without a price. A run that
ended without an answer, measured nothing and holds no provider output is not counted
in `records` and does not make the cost of other runs `unavailable`.

### session-credentials-refresh-ahead

**Who must act:** every project calling `createSessionCredentials` from `stitchkit`.

1. Add `read(): Promise<{ session: TSession; credentials: TCredentials } | null>` to the `storage` object passed to `createSessionCredentials`. Return `null` when no session is stored and throw when the store cannot be read (such as a locked keychain); `restore()` reports `'unreadable'` without calling `storage.clear()` or `scope.clear()`.
2. Update any caller or test expecting `refresh(operation)` to reject on a storage write failure or `storageTimeoutMs`: once the server has rotated credentials, `refresh()` resolves with the new credentials, emits `{ type: 'storage-failed', ... }` through `onEvent`, retries persistence every `storageRetryMs` and blocks further rotations until flushed. `login()` and `logout()` still reject on storage errors.

### portable-handler-and-runtime-floor

**Who must act:** every server reading `RequestContext.startedAt` from
`stitchkit/observability` or running on Node `< 22.3.0` / Bun `< 1.4.0`.

1. Upgrade Node.js to `>= 22.3.0` or Bun to `>= 1.4.0` so
   `process.getBuiltinModule('async_hooks')` is available.
2. Replace nanosecond `bigint` arithmetic on `RequestContext.startedAt` with
   millisecond `number` arithmetic against `performance.now()`:

```ts
// before
const durationMs = Number(process.hrtime.bigint() - ctx.startedAt) / 1_000_000

// after
const durationMs = performance.now() - ctx.startedAt
```

### step-spend-and-child-budget-policy

**Who must act:** applications passing `cost` to `agentChildBudgetStopPolicy(...)` or
reading `event.response` unconditionally on `AgentStepFinishedEvent` from
`stitchkit/agent-runtime`.

1. Remove the `cost` callback from `agentChildBudgetStopPolicy({ manager, childConversationId })`.
   Provide per-step usage/cost normalization once on the model provider's `normalizeUsage` hook
   (for example via `openRouterProvider` or a custom `AgentLanguageModelProvider`), which now feeds
   `onStepSpend`, `observe`, run totals and child USD budgets together.
2. Branch on `event.phase` in `step-finished` observability events. `'step'` and
   `'abandoned-attempt'` always carry `modelId`, `provider` and `response`; `'compaction'` is billed
   spend without a provider answer and carries none of them, with the number of the step it
   prepared. A consumer that counted model steps by `step-finished` counts `phase === 'step'`.
   `AgentStepSpend`, the fact `onStepSpend` receives, is a union on the same `phase`: read `model`,
   `provider` and `response` after narrowing it.

```ts
// before
observe.write = (event) => {
  if (event.type === 'step-finished') record(event.step, event.response.id)
}

// after
observe.write = (event) => {
  if (event.type === 'step-finished' && event.phase === 'step') record(event.step, event.response?.id)
}
```

### cli-broken-boolean-boundary

**Who must act:** scripts or tests that place a bare boolean framework flag before a
stripped command name or application option followed by a positional `true` or `false`
(e.g. `app --dry-run inspect false` or `app inspect --dry-run --profile demo false`).

Pass either an explicit inline value or `--` before the positional:

```sh
# before (silently rewrote the boundary)
app --dry-run inspect false
app inspect --dry-run --profile demo false

# after
app --dry-run=true inspect false
app inspect --dry-run --profile demo -- false
```

Adjacent `app inspect --dry-run false` continues to set `dryRun = false` and execute
the command.

An entry point that parses argv itself reads the same refusal from the projection it calls:

```ts
// extractCliGlobalOptions: `globals` is always readable; reading `argv` throws
// CliArgumentError when a lifted global stood between a bare framework boolean
// and true/false. Other boundaries it lifted travel in `separatedBefore`.
try {
  const lifted = extractCliGlobalOptions(argv, GlobalsSchema)
  // routeCliArgv: the refusal is in `error`, and `commandArgv` is empty.
  const route = routeCliArgv(lifted.argv, {
    defaultCommand: 'help',
    separatedBefore: lifted.separatedBefore,
  })
  if (route.error !== undefined) return refuse(route.error) // exit 2
  if (route.command === undefined || route.topLevelHelp) return showHelp()
  const parsed = parseCliArgs(route.commandArgv, inputFor(route.command), {
    separatedBefore: route.separatedBefore,
  })
  return run(route.command, parsed)
} catch (error) {
  if (!(error instanceof CliArgumentError)) throw error
  return refuse(error.message) // exit 2
}
```

An entry point that only needs the globals and then hands the whole argv to `createCli` with
`globalOptions` reads `lifted.globals` and passes `argv`, not `lifted.argv`: `createCli` reports the
refusal and exits `2` itself.

### cli-pre-call-view-columns

**Who must act:** CLI callers and tests invoking `--table`, `--sort`, `--sum`,
`--count-by`, or `--top --by` with an unknown column name against a command whose
output schema defines an unambiguous object collection (including empty results).

Fix the column name (the error lists `available: ...`). Commands with an unambiguous
output collection now fail with exit code `2` before calling the handler, including when
the collection would have been empty (previously exit code `0`).

### cli-native-views

**Who must act:** callers passing `--table`, `--sort`, `--sum`, `--count-by`, or `--top`
to native `defineCliCommand` commands.

Native commands with an `output` schema now apply the requested view; native commands
without an `output` schema now refuse view flags with exit code `2` instead of silently
ignoring them. Declare an `output` schema on the command or drop the view flag.

### cli-unix-delivery-exit-codes

**Who must act:** scripts that branch on the exit code of a `stitchkit/cli` command that calls
its application through `createUnixClientTransport`.

Such a command exited `1` for every transport failure. It now exits `9` when the request never
left (the application is not listening, or the socket was refused), `10` when it may have reached
the application before the connection dropped, and `1` when an answer came back
([ADR 0325](../decisions/0325-a-local-cli-exit-code-says-whether-the-request-left.md)). Branch on
the new codes, or keep `1`:

```ts
createCli({
  …,
  exitCodes: { UNIX_CONNECT_FAILED: 1, UNIX_TARGET_REFUSED: 1, UNIX_DELIVERY_UNCERTAIN: 1 },
})
```

### cli-invoker-global-errors

**Who must act:** callers of `createCliInvoker` from `stitchkit/cli` that catch `ZodError`
on invalid global options or pre-parse JSON strings for structured global options.

Catch `CliArgumentError` instead of `ZodError` when validating global options through
`createCliInvoker`. JSON-encoded strings for structured global options now parse using
the same coercer as `createCli`.

### cli-public-projections

**Who must act:** entry points from `stitchkit/cli` that call `routeCliArgv` with a default
command, that rely on `parseCliArgs` leaving `--flag=<not a boolean>` to Zod, that branch on
exit code `1` for an unknown command, or that pass `createCliInvoker` native commands
`createCli` refuses.

1. Pass the default command by name. Search `routeCliArgv(` with a second argument:

   ```ts
   // before
   routeCliArgv(argv, 'help')
   // after
   routeCliArgv(argv, { defaultCommand: 'help' })
   ```

2. Carry lifted boundaries through the route instead of shifting indices by hand:

   ```ts
   const lifted = extractCliGlobalOptions(argv, Globals)
   const route = routeCliArgv(lifted.argv, { separatedBefore: lifted.separatedBefore })
   parseCliArgs(route.commandArgv, schema, { separatedBefore: route.separatedBefore })
   ```

3. `parseCliArgs(['--verbose=maybe'], schema)` throws `CliArgumentError` for a pure boolean field;
   catch it where `createCli`'s exit `2` is expected. A field that is a union of boolean and string
   still takes the word.

4. An unknown command exits `4` (`UNKNOWN_OPERATION`) from `createCli`, as from `createCliInvoker`.
   Keep `1` with `exitCodes: { UNKNOWN_OPERATION: 1 }`.

5. `extractCliGlobalOptions(['--profile', 'a', '--', 'inspect'], Globals).argv` is now
   `['--', 'inspect']`; `routeCliArgv` refuses it with `A command is required before "--"`.

6. `createCliInvoker` throws when it is created for a native command `createCli` would refuse: a
   name declared twice or shared with a managed command, `commandSettings` aliases or positionals
   naming a field the command does not have, an alias of the passthrough field. Fix the
   declaration the error names. `invoker.commands` no longer lists a managed command with an
   `unavailableReason`; it was never invocable.

### cli-option-before-command

**Who must act:** a script that writes a command option before the command name on a
`stitchkit/cli` CLI without a default command, or a CLI that declares a command named in
option syntax.

1. Move the option after the command name; framework options (`--json`, `--quiet`, …) may
   stay before it:

   ```sh
   # before
   myapp --verbose inspect
   # after
   myapp inspect --verbose
   ```

2. Rename a command whose name starts with `-` (`--custom` → `custom`).
3. A script that branched on exit `4` for such a line reads exit `2`.

### connections-top-level-union

**Who must act:** callers of discovered MCP or OpenAPI tools whose top-level input schema
uses `oneOf` or `anyOf`.

Top-level `oneOf`/`anyOf` object schemas are now merged (together with any root
`properties`/`required`) and validated locally instead of accepting arbitrary objects.
Pass fields matching one of the declared object branches; non-object top-level branches
are skipped with an explicit reason in `onSkippedTool`. A root object schema with `allOf`,
`minProperties`, `maxProperties`, `propertyNames` or `patternProperties` keeps those
constraints: an argument that breaks one is refused before the call leaves, and a root that is
not one object is refused at discovery. Pass arguments the server's schema allows.

### connections-unknown-schema-keywords

**Who must act:** every host that mounts discovered MCP or OpenAPI tools
(`mountConnections`, `defineMcpClientConnection`, `defineOpenApiConnection`) from servers whose
input or output schemas carry keywords outside JSON Schema draft-07, draft 2020-12 and the
OpenAPI 3.0 Schema Object.

Such a tool is no longer mounted. Vendor annotations — `enumNames`, `markdownDescription`,
`propertyOrdering` — count, as do `$anchor`, `$dynamicRef` and `$dynamicAnchor`; `x-*` extensions
do not. `onSkippedTool` names each skipped tool with the keyword that refused it; without it the
same line goes to stderr.

```ts
await mountConnections(connections, {
  onSkippedTool: (skipped) => logger.warn('connection tool skipped', skipped),
})
```

Where the server is yours, write the annotation as an `x-*` extension (`x-enumNames`) or drop it.
Where it is not, the tool stays out until its author does; nothing on the consuming side turns the
check off.

### unix-socket-ownership-checks

**Who must act:** every `createServer({ unix })` whose socket stands in a directory other users
can write (`/tmp`), and every `createUnixClientTransport` that dials a socket or a directory owned
by another user — a system daemon under `/run`, another service account's socket.

The server refuses to bind and the client refuses to connect (`UNIX_TARGET_REFUSED`,
`delivery: 'not-dispatched'`) unless the directory is a real directory owned by the calling user
with no group or world write, and — for the client — the socket has the same owner. Put the socket
in a directory that user owns:

```ts
// before
createServer({ unix: '/tmp/app.sock', services })

// after — $XDG_RUNTIME_DIR, or a directory the service creates with mode 0700
createServer({ unix: join(runtimeDir, 'app.sock'), services })
```

A client that has to reach a socket owned by another user cannot use `createUnixClientTransport`:
the check has no switch. A path longer than 103 UTF-8 bytes is refused on every platform.

An exhaustive `switch` or `satisfies Record<UnixClientTransportErrorCode, …>` map adds the new code:

```ts
// before
const hint = { …, UNIX_CONNECT_FAILED: 'start the server' } satisfies Record<UnixClientTransportErrorCode, string>;

// after
const hint = {
  …,
  UNIX_CONNECT_FAILED: 'start the server',
  UNIX_TARGET_REFUSED: 'move the socket into a directory you own',
} satisfies Record<UnixClientTransportErrorCode, string>;
```

### application-schemas-and-renames

**Who must act:** projects importing from `stitchkit/application/schemas`, calling
`notificationOutboxStateSchema` from `stitchkit/application`, or calling
`postgresTelegramUpdateStoreSchema` from `stitchkit/telegram`.

1. Replace `stitchkit/application/schemas` imports with `stitchkit/application`
   (already browser-clean since ADR 0157):

```ts
// before
import { ApplicationSnapshotSchema } from 'stitchkit/application/schemas'

// after
import { ApplicationSnapshotSchema } from 'stitchkit/application'
```

2. Rename the two schema/DDL factories:
   - `notificationOutboxStateSchema` → `createNotificationOutboxStateSchema`
   - `postgresTelegramUpdateStoreSchema` → `postgresTelegramUpdateStoreDdl`

### agent-sandbox-probes-relocated

**Who must act:** projects importing process-sandbox probe helpers or schemas from
`stitchkit/agent-runtime`.

Import `AgentSandboxGradeSchema`, `AgentSandboxGrade`, `AgentSandboxRestrictionSchema`,
`AgentSandboxRestriction`, `probeAgentProcessSandbox`, `missingSandboxRestrictions`,
and `recordAgentSandboxProbe` from `stitchkit/agent-runtime/sandbox`:

```ts
// before
import { probeAgentProcessSandbox } from 'stitchkit/agent-runtime'

// after
import { probeAgentProcessSandbox } from 'stitchkit/agent-runtime/sandbox'
```

### remove-app-error-helper

**Who must act:** every project calling `appError(...)` from `stitchkit`,
`stitchkit/contract`, `stitchkit/server`, or `stitchkit/node`, or
relying on `new AppError(code)` defaulting to HTTP `500` for codes listed in
`STITCH_ERROR_STATUS`.

`new AppError(code, options?)` now derives its default `status` from
`STITCH_ERROR_STATUS[code]` (falling back to `500` for custom codes; an explicit
`status` still wins), and the redundant `appError(...)` helper is removed.

```ts
// before
appError('CONFLICT', 'Already exists', { id })

// after
throw new AppError('CONFLICT', { message: 'Already exists', details: { id } })
```

`appError` returned `never`, so it also stood where an expression is expected, and `throw` is a
statement. Each position has its own rewrite:

```ts
// a statement, or a returned call: throw instead
appError('CONFLICT', 'Already exists')
return appError('CONFLICT', 'Already exists')
// →
throw new AppError('CONFLICT', { message: 'Already exists' })

// an arrow body: give it a block
const refuse = () => appError('FORBIDDEN', 'Not yours')
// →
const refuse = () => {
  throw new AppError('FORBIDDEN', { message: 'Not yours' })
}

// the right side of ??, ||, or a ternary branch: test first, then use the value
const user = found ?? appError('NOT_FOUND', 'No such user')
// →
if (found === undefined || found === null) {
  throw new AppError('NOT_FOUND', { message: 'No such user' })
}
const user = found
```

A mechanical starting point for calls that are statements (`^\s*` anchors the match to the start
of a line, so an expression position is left for the rewrites above; a message that itself holds a
comma or a parenthesis needs a hand edit; review custom domain codes and consider `defineErrors`):

```text
Regex (1 arg):  ^(\s*)(?:return\s+)?appError\(\s*([^,()]+)\s*\)
Replace:        $1throw new AppError($2)
Regex (2 args): ^(\s*)(?:return\s+)?appError\(\s*([^,()]+)\s*,\s*([^,()]+)\s*\)
Replace:        $1throw new AppError($2, { message: $3 })
Regex (3 args): ^(\s*)(?:return\s+)?appError\(\s*([^,()]+)\s*,\s*([^,()]+)\s*,\s*([^()]+)\)
Replace:        $1throw new AppError($2, { message: $3, details: $4 })
```

### store-driver-contract-step-1

**Who must act:** authors of custom `AgentRuntimeStore` drivers and callers of
`runAgentStoreConformance` from `stitchkit/agent-runtime/testing`.

1. Implement required `history.hasMessage(tx, { conversationId, messageId })` and
   `events.find(tx, { conversationId, eventId })` on your driver (backed by a unique
   index on `(conversation_id, event_id)`). Fallback scans have been removed.
2. Pass required `capabilities: { branch, planBranch }` and
   `commitConflict: { arm() } | { impossible: 'single-writer' }` to
   `runAgentStoreConformance` (replacing optional `armCommitConflict`).

### durable-tool-status

**Who must act:** code that reads `tool-status` events from `stitchkit/agent-runtime`
or `stitchkit/agent-runtime/browser` (a custom view reducer, a cursor of its own).

A `tool-status` event now carries `eventId` and `snapshotVersion`, like
`assistant-checkpoint`, and no longer `runtimeEpoch` or `sequence`. Treat it as
durable: deduplicate by `eventId`, and after a reconnect read the call's status from
the snapshot's assistant message parts. The built-in controller and
`advanceAgentRuntimeEventCursor` already do.

### store-driver-contract-step-2

**Who must act:** callers of `runAgentStoreConformance` from
`stitchkit/agent-runtime/testing`, and code that catches the refusals of
`importConversation`, `branchConversation` or `planConversationBranch`.

1. Declare the two driver members in `capabilities`: `archive` (the driver has
   `archive.export` and `archive.import`) and `historyRestore` (it has
   `history.restore`). Read the answer from `store.capabilities` when unsure; the
   kit fails when the declaration and the store disagree.
2. A store without one of them now refuses an archive or a branch source that
   needs it with `AgentStoreUnsupportedCapabilityError` (still a `TypeError`;
   `.capability` is `'archive'` or `'historyRestore'`) instead of dropping spills
   and companion projections or reviving compacted history. Implement the member,
   or keep such archives away from that store.

### async-list-schedules

**Who must act:** implementations and callers of `AgentScheduleService.listSchedules`
from `stitchkit/agent-runtime`.

`listSchedules(conversationId)` now returns `Promise<readonly AgentSchedule[]>`. Mark
custom implementations `async` and `await` every call site.

### tool-expose-rename

**Who must act:** definitions of runtime tools (`defineRuntimeTool`), native tools
(`defineDownloadTool`, `defineUploadTool`, `defineWaitTool`, `defineViewFileTool`),
client connections (`defineMcpClientConnection`, `defineOpenApiConnection`), async
operation capability maps, and readers of `ToolNameEntry.transports`.

Rename `transports` to `expose`. Passing the old `transports` key now throws a
`TypeError` at definition/mount time. (`SocketIOServerConfig.transports`,
`SurfaceProbe.transports` and `summarizeTransports` are unrelated and unchanged.)

```ts
// before
defineMcpClientConnection({ name: 'api', transport: { url }, transports: ['CLI'] })
const names = listToolNames(surface).filter((entry) => entry.transports.includes('MCP'))

// after
defineMcpClientConnection({ name: 'api', transport: { url }, expose: ['CLI'] })
const names = listToolNames(surface).filter((entry) => entry.expose.includes('MCP'))
```

### cli-command-settings

**Who must act:** every `createCli` and `createCliInvoker` caller passing top-level
`optionAliases`, `positionals`, `results`, `passthrough`, or `wait`, and code typed against
`CliPresentationPolicyConfig`, which keeps only `commandSettings` for them.

Move per-command settings into the single typed `commandSettings` map (legacy top-level
keys throw `TypeError` at startup):

```ts
// before
createCli({
  name: 'app',
  version: '1.0.0',
  services,
  optionAliases: { logs: { f: 'follow' } },
  positionals: { logs: ['target'] },
  results: { logs: defineCliResult(LogsOutput, { present }) },
})

// after
createCli({
  name: 'app',
  version: '1.0.0',
  services,
  access: { gate: { beforeHandle: authHook } },
  commandSettings: {
    logs: {
      aliases: { f: 'follow' },
      positionals: ['target'],
      result: defineCliResult(LogsOutput, { present }),
    },
  },
})
```

A direct `parseCliArgs` caller renames the same option: `parseCliArgs(argv, schema, { optionAliases })`
becomes `parseCliArgs(argv, schema, { aliases })`, with the same `Map` of letter to field.

### discovered-mcp-structured-content

**Who must act:** MCP client connections (`stitchkit/tools/connections`) calling remote
MCP servers that advertise `outputSchema`, and code that maps every `StitchErrorCode`
(`satisfies Record<StitchErrorCode, …>`, an exhaustive `switch`).

Discovered tools with an object `outputSchema` now validate and return
`result.structuredContent` across MCP, Agent and CLI mounts (and count `outputSchema`
bytes toward `maxSchemaBytes`). For such a tool the structured value is the whole answer
on every transport: any sibling `content` parts (text, images) sent beside it are no
longer passed through. If an upstream server declares `outputSchema` but omits
`structuredContent` on a non-error call, the call fails loudly with
`MCP_STRUCTURED_CONTENT_MISSING` (`502`). The code is in `StitchErrorCode` and
`STITCH_ERROR_STATUS`; a map over every code adds it:

```ts
// before
const kind = { …, INTERNAL_SERVER_ERROR: 'internal' } satisfies Record<StitchErrorCode, string>;

// after
const kind = {
  …,
  INTERNAL_SERVER_ERROR: 'internal',
  MCP_STRUCTURED_CONTENT_MISSING: 'upstream',
} satisfies Record<StitchErrorCode, string>;
```

### mandatory-tool-access

**Who must act:** every caller of `mountAgent`, `mountMcp`, `buildMcpServer`,
`createMcpHandler`, `createStdioMcpServer`, `createToolInvoker`,
`createDeferredAgentToolSurface().mount`,
`createToolkit().{mountMcp,mountAgent,createCli}`, `composeToolLifecycle`, and any
managed `createCli` / `createCliInvoker` (with `services` or `runtimeTools`).

Replace optional `lifecycle` with mandatory `access` — either `{ gate }` with a
required `beforeHandle` auth hook, or an explicit `{ open: 'public' | 'local-operator' | 'remote', afterHandle? }`:

```ts
// before
createMcpHandler({ serverInfo, auth, services, lifecycle: { beforeHandle: authHook } })
mountAgent(services, { context })
const invoker = createToolInvoker(services, { transport: 'AGENT' })
await invoker.invoke('op', args, { lifecycle: { beforeHandle: authHook } })

// after
createMcpHandler({ serverInfo, auth, services, access: { gate: { beforeHandle: authHook } } })
mountAgent(services, { context, access: { gate: { beforeHandle: authHook } } })
const invoker = createToolInvoker(services, {
  transport: 'AGENT',
  access: { gate: { beforeHandle: authHook } },
})
await invoker.invoke('op', args)
```

`composeToolLifecycle(gate, ...rest)` now requires a `ToolGate` first and refuses
`undefined` at compile time and at runtime. Native-only CLIs (`commands` only, no
`services` or `runtimeTools`) take no `access`.

### openrouter-extra-body-policy-keys

**Who must act:** callers of `openRouterProvider` (`stitchkit/agent-runtime/openrouter`)
that pass `provider`, `reasoning`, `session_id` or `usage` inside `settings.extraBody`.

Move those keys into the request policy (`defaultPolicy` or `resolvePolicy`) passed as the
second argument to `openRouterProvider`, so per-request routing, reasoning and usage
policies are never silently overwritten by provider-level `extraBody`:

```ts
// before
openRouterProvider({
  apiKey,
  extraBody: { provider: { order: ['anthropic'] }, usage: { include: true } },
})

// after
openRouterProvider(
  { apiKey },
  { defaultPolicy: { provider: { order: ['anthropic'] } } },
)
```

### native-command-stdin-budget-reason

**Who must act:** callers of `stitchkit/process` that exhaustively switch on
`NativeCommandError.reason` when `code === 'COMMAND_LIMIT'`.

Streamed `stdin` (`ReadableStream<Uint8Array>`) in both `runNativeCommand` and
`streamNativeCommand` now enforces `maxStdinBytes` with
`NativeCommandError('COMMAND_LIMIT', ..., { reason: 'stdin-budget' })` instead of an
untyped `Error`. Handle the new `'stdin-budget'` member alongside `'deadline'` and
`'output-budget'`:

```ts
// before
switch (error.reason) {
  case 'deadline':
  case 'output-budget':
    break;
}

// after
switch (error.reason) {
  case 'deadline':
  case 'output-budget':
  case 'stdin-budget':
    break;
}
```

### telegram-html-link-rules

**Who must act:** every caller of `sanitizeTelegramHtml`, `parseTelegramHtml`,
`splitTelegramHtml` or `truncateTelegramHtml` from `stitchkit/telegram/html` whose
links can hold a raw space or tab, or a bare `tg:` / `mailto:`.

An `href` with whitespace or a control character anywhere, or a `tg:` / `mailto:`
with nothing after the scheme, is no longer a link: its words stay, the `<a>`
goes. Encode the space before the markup reaches the parser.

```ts
// before
sanitizeTelegramHtml('<a href="https://x.test/a b">docs</a>') // <a href="https://x.test/a b">docs</a>
// after
sanitizeTelegramHtml('<a href="https://x.test/a b">docs</a>') // docs
sanitizeTelegramHtml('<a href="https://x.test/a%20b">docs</a>') // <a href="https://x.test/a%20b">docs</a>
```

### telegram-html-split-atom

**Who must act:** every caller of `splitTelegramHtml` from `stitchkit/telegram/html` whose markup
can hold a custom emoji (`<tg-emoji>`) or a `<tg-time>` with more visible characters than `limit`.

Such an atom cannot be cut. `splitTelegramHtml` returned it as a part over the limit, followed by an
empty part — both refused by Telegram; it now throws `RangeError`. Pass a `limit` the longest atom
fits in, or catch the `RangeError` where the markup comes from outside. `truncateTelegramHtml` is
unchanged: it cuts before the atom.

An atom whose text begins with a space or a line break was dropped with the break a cut was made at,
leaving an empty part. The cut now goes before it, so the atom is sent, and no part is empty: code
that skipped empty parts of `splitTelegramHtml` before sending can drop that filter.

```ts
// before
splitTelegramHtml('ab <tg-emoji emoji-id="1">abcdefghij</tg-emoji> cd', { limit: 5 })
// ['ab', '<tg-emoji emoji-id="1">abcdefghij</tg-emoji>', '', 'cd']
// after: RangeError — a custom emoji or a time is longer than the limit
```

### operator-channel-flood-wait

**Who must act:** a reader of `TelegramOperatorDrop.reason` from `stitchkit/telegram` with an
exhaustive `switch`, or a bot that must wait out a long flood wait on its operator chat.

1. Add a `'flood-wait'` case where drops are switched on:

   ```ts
   // before
   case 'over-budget':
   // after
   case 'over-budget':
   case 'flood-wait':
   ```

2. To wait longer than a minute, pass `maxRetryAfterMs` (at most 2147483647 ms) to
   `createTelegramOperatorChannel`.

### timer-options-one-rule

**Who must act:** code that catches the refusal of a timer option by its error class:
`reconcileTimeoutMs` (`stitchkit/tools`), a connection's `timeoutMs` / `idleTimeoutMs`
(`stitchkit/tools/connections`), a streaming route's `heartbeatMs` (`stitchkit/server`), an
observability drain `timeoutMs` (`stitchkit/observability`), `watchdogTimeoutMs` and
`runSurfaceProbes`' `timeoutMs` (`stitchkit/testing`), a realtime request `timeoutMs` (`stitchkit`),
`authorizationTimeoutMs` (`stitchkit/agent-runtime/realtime`), `expiresInMs`
(`stitchkit/telegram/screens`), `maxWaitMs` (`stitchkit/telegram`), `verifyTimeoutMs`
(`stitchkit/cli`), the `timeoutMs` of `openRouterModelCatalog` and
`createOpenRouterSpendReconciler` (`stitchkit/agent-runtime/openrouter`), and the timer options of
`createBoundedAdmission`, the diagnostic journal, `createTelegramBotTransport`,
`createAgentRuntime`, `createAgentController` and `createAgentRaceBarrier`; `createManagedFileBoundary`'s
`inspectionTimeoutMs` (`stitchkit/files`), `createUnixClientTransport`'s `headersTimeoutMs`
(`stitchkit/server`, `stitchkit/node`), the `close()` budgets of `AgentRuntime` and
`createAgentSessionCoordinator` (`stitchkit/agent-runtime`), `createCacheBridge`'s `freshWindow`
(`stitchkit/react`), a credit window's `acquire` `timeoutMs` (`stitchkit/application`),
`createTelegramUpdateIntake`'s `leaseMs` / `sweepEveryMs` (`stitchkit/telegram`); and code that passes an
HTTP client, endpoint or request `timeout`, `reconnectOnServerDisconnect`, `uploadInChunks`'
`retryDelayMs`, a `BackoffPolicy` delay (`stitchkit`, `stitchkit/http`, `stitchkit/realtime`), or a wait
tool `defaultTimeout` / wait `timeoutSec` (`stitchkit/tools`, `stitchkit/cli`) outside the timer range;
code that catches the plain `Error` of a download or view-file tool `timeoutMs`,
`createSecureClientMetadataFetcher`, a stream endpoint, a `defineEvents` topic or
`createDecisionPipeline` (`stitchkit/tools`, `stitchkit/contract`, `stitchkit/live`,
`stitchkit/application`); and code that passes a watch, GeoIP reload, release-watcher, tracking,
`applyCliUpdate` or shutdown/restart schema delay (`stitchkit/live`, `stitchkit/application`,
`stitchkit/geo`, `stitchkit/release`, `stitchkit/tracking`, `stitchkit/cli`, `stitchkit/server`,
`stitchkit/node`) outside the timer range; and code that passes a fractional, negative or `NaN`
`maxFileBytes` / `staleAfterMs` to `createChunkSpool` (`stitchkit/files`) or `maxQueued` /
`maxAttempts` / `minIntervalMs` to `createTelegramOperatorChannel` (`stitchkit/telegram`).

1. Search for `reconcileTimeoutMs` next to `instanceof TypeError`; branch on `RangeError`
   instead. A fractional value (`1.5`) is now refused too — pass an integer.
2. A connection `timeoutMs` / `idleTimeoutMs` that is not a number (read from JSON as a string)
   now throws `TypeError`; parse it to a number before defining the connection.
3. Every other timer option answers the same way: a value that is not a number is a `TypeError`; a
   number that is not an integer from 1 (0 for a drain bound, a run timeout or a retry delay) to
   2147483647 is a `RangeError`. Where you branch on `TypeError` for `heartbeatMs: 0` or a drain
   `timeoutMs: -1`, branch on `RangeError`. Where you branch on `RangeError` for a value that is not
   a number — a realtime request `timeoutMs`, `expiresInMs`, `maxWaitMs`, `verifyTimeoutMs` — branch
   on `TypeError`. A value above 2147483647 used to pass and end the wait at once; pass at most
   2147483647 (about 24.8 days).
4. The same `TypeError` → `RangeError` move covers `inspectionTimeoutMs`, `headersTimeoutMs` and the
   `gracePeriodMs` / `forceTimeoutMs` of `AgentRuntime.close()` / `createAgentSessionCoordinator().close()`
   (a `NaN`, a negative or a fraction; 0 stays valid). A `leaseMs` / `sweepEveryMs` of
   `createTelegramUpdateIntake` that is not a number is now a `TypeError` (it was a `RangeError`).
5. `createCacheBridge`'s `freshWindow` answered with a plain `Error` and a credit window's
   `acquire(bytes, { timeoutMs })` with a `ZodError`; both are now the timer rule's `RangeError` /
   `TypeError`. `instanceof Error` still holds for both; a message match or an `instanceof ZodError` does
   not.
6. Newly refused, where nothing checked them: `createHttpClient` / `createClient` / endpoint / request
   `timeout`, `createSocketIOClient`'s `reconnectOnServerDisconnect`, `uploadInChunks`' `retryDelayMs`
   (0, a negative, `NaN` or past 2147483647 — such a value fired at once), and a `BackoffPolicy`'s
   delays past 2147483647 (`ZodError`). Pass the delay you meant, at most 2147483647.
7. A wait tool's `defaultTimeout` and a wait's `timeoutSec` are seconds: negative, not finite, or past
   2147483.647 (the timer ceiling in seconds) they are a `RangeError` when the tool is defined or before
   the first poll; pass at most that, or a `--wait-timeout` within it.
8. A plain `Error` became the timer rule's `RangeError` (a `TypeError` when not a number), and a fraction
   is refused too: the `timeoutMs` of `defineDownloadTool`, `mountDownload`, `defineViewFileTool` and
   `mountViewFile` (now when the tool is defined, not at the first fetch), of
   `createSecureClientMetadataFetcher`, a stream endpoint's `lifetimeMs` / `heartbeatMs`, a
   `defineEvents` topic's `listenerTimeoutMs` and `createDecisionPipeline`'s `policyTimeoutMs`.
   `instanceof Error` still holds; a message match does not.
9. Newly refused where they are taken: `createWatchClient`'s `holdMs` / `openTimeoutMs`,
   `createWatchHub`'s `holdMs` and `backoff`, `createGeoIpResolver`'s `reload.intervalMs` (turn reloading
   off with `reload: false`, not `intervalMs: 0`), `createReleaseWatcher`'s `maxDeferMs`,
   `createTrackingClient`'s `heartbeatMs`, `deliverTrackingBatch`'s `retryDelayMs`,
   `createPerformanceCollector`'s `earlyDelayMs` and `applyCliUpdate`'s `timeoutMs` / `idleTimeoutMs`
   (before the download). `ShutdownOptionsSchema`, `ApplicationRestartInputSchema`,
   `createNotificationOutbox`'s `pollIntervalMs` and a fault plan's `timeout-before-first-byte`
   `milliseconds` refuse a value past 2147483647 with their `ZodError`. Pass the delay you meant, at
   most 2147483647.
10. A count, a byte size or an age is a safe integer, refused when the factory is created
    ([ADR 0324](../decisions/0324-a-count-a-size-or-an-age-is-a-safe-integer-refused-where-it-is-taken.md)):
    `createChunkSpool`'s `maxFileBytes` (positive) and `staleAfterMs` (0 allowed), and
    `createTelegramOperatorChannel`'s `maxQueued` and `maxAttempts` (positive) are a `TypeError`
    when fractional, negative or `NaN`; its `minIntervalMs` follows the timer rule (0 allowed).
    Round a computed value: `staleAfterMs: Math.round(hours * 3.6e6)`.

### deferred-surface-projection

**Who must act:** every caller of `createDeferredAgentToolSurface().mount` from `stitchkit/agent-runtime`
that passes `extend` or `flattenUnionInput`.

1. Move both keys, unchanged, from the `mount` config into the `createDeferredAgentToolSurface({ … })`
   config — one value for every surface of the registry. A `mount` that still names one throws
   `TypeError`.

   ```ts
   // before
   const deferred = createDeferredAgentToolSurface({ runtimeTools, search, activation })
   deferred.mount(runContext, { access, extend, flattenUnionInput: true })
   // after
   const deferred = createDeferredAgentToolSurface({
     runtimeTools, search, activation, extend, flattenUnionInput: true,
   })
   deferred.mount(runContext, { access })
   ```

2. `activation.maxSchemaBytes` now measures the projected schemas. A ceiling sized against the old,
   unprojected manifest may be refused at creation (`base tools exceed maxSchemaBytes`) or per step
   (`AgentContextOverflowError`): raise it to the `activeSchemaBytes` that `observe` reports.

### retry-max-attempts

**Who must act:** a runtime from `stitchkit/agent-runtime` whose `loop.retry.maxAttempts` is `0`, negative,
a fraction, `NaN` or `Infinity`, and a caller of `recordAgentRetryDecision` with such a policy.

Write the number of attempts as a positive integer: `1` for no retry, a finite ceiling instead of
`Infinity`. Any other value is refused with `TypeError` when the runtime is created.

### spool-file-over-its-bound

**Who must act:** every `createSpooledSink` from `stitchkit/observability` whose spool file is
larger than its `maxFileBytes` (default 64 MiB) — one a long outage left under 0.126, which read
the file whole, or one whose bound was lowered — anything that watches `recover()`, and every
writer whose store can be down for longer than `maxPendingEntries` (default 10 000) records or
`maxFileBytes` of them: 0.126 spooled every one, 0.127 keeps the bound (ADR 0323).

`recover()` reads the file line by line. A debt that fits the bound is replayed and the file
compacted as before. A debt that does not fit is moved beside the file,
`<path>.<milliseconds>.overflow`, and `recover()` names it in `quarantined`; the spool goes on with
an empty file, so new records are spooled while the store is down. `onSpoolError` reports it as
`SPOOL_QUARANTINED`. Records the replay offered and left owed are counted in `failed`; records of a
file too large to read within the bound are not offered, so treat `quarantined` as owed work. A file
that cannot be read at all (a permission, a directory in its place) is not an empty debt either:
`recover()` sets `unread: true`, reports `SPOOL_UNREADABLE` with the read error as `cause`, and
leaves the file as it is:

```ts
// before
const { failed } = await sink.recover();
if (failed > 0) alert(`${failed} audit rows are still owed`);

// after
const { failed, quarantined, unread } = await sink.recover();
if (failed > 0 || quarantined || unread) alert(`audit rows are still owed${quarantined ? ` in ${quarantined}` : ''}`);
// The moved file is a spool of its own: replay it with a bound it fits.
if (quarantined)
  await createSpooledSink({ path: quarantined, maxFileBytes: 1024 * 1024 * 1024, write }).recover();
```

A record past `maxPendingEntries` or `maxFileBytes` is not spooled. It is still offered to the store;
when the store refuses it too, it is kept nowhere and `write` says so: it rejects with code
`SPOOL_UNSPOOLED` and the store's error as `cause`, where a row on disk rejects with the store's own
error. `onSpoolError` reports `SPOOL_FULL` with the bound (`entries` or `bytes`). Size the bounds for
the longest outage the audit must survive, and keep or alert on a row it could not hold:

```ts
// before — every rejection meant "on disk, replayed by recover()"
try { await sink.write(event); } catch { /* recover() will deliver it */ }

// after
const sink = createSpooledSink({ path, write, maxPendingEntries: 100_000, maxFileBytes: 512 * 1024 * 1024 });
try {
  await sink.write(event);
} catch (error) {
  if (error instanceof Error && 'code' in error && error.code === 'SPOOL_UNSPOOLED')
    keepElsewhere(event); // not saved anywhere
}
```

### double-failure-aggregate-error

**Who must act:** code that branches on the class of a rejection from a SQLite agent store
(`stitchkit/agent-runtime/sqlite/bun`, `stitchkit/agent-runtime/sqlite/node`) or from
`createSessionCredentials().login()` (`stitchkit`).

When an operation fails and its cleanup fails too, the rejection is one `AggregateError`: `errors`
holds the first failure, then the cleanup's, and `cause` is the first failure. A SQLite transaction
or schema initialization whose `ROLLBACK` fails (other than "no transaction is active") threw the
rollback's error before and lost the failure that ended the transaction. A `login()` whose storage
write fails and whose clear of the stored session fails too rejected with the write failure.

```ts
// before
catch (error) {
  if (error instanceof StorageQuotaError) showQuotaHint()
}

// after
catch (error) {
  const first = error instanceof AggregateError ? error.cause : error
  if (first instanceof StorageQuotaError) showQuotaHint()
}
```

## Released migration: 0.126.0

### watch-read-request

**Who must act:** every server that passes `read` to `createWatchHub` from
`stitchkit/application`.

`read` receives one `WatchReadRequest` instead of three positions. Destructure
what the old signature named and pass `signal` on to whatever performs the read:

```ts
// before
createWatchHub({ read: (operation, args, scope) => dispatch(operation, args, scope), … })

// after
createWatchHub({
  read: ({ operation, args, scope, signal }) => dispatch(operation, args, { scope, signal }),
  …
})
```

The signal aborts when the key's last subscriber leaves or the hub closes. What the
read settles with after that is dropped, so a read that rejects on abort needs no
special handling. A read that ignores the signal keeps working as before; it only
cannot stop early.

### branch-conformance-application-files

**Who must act:** authors of a hand-written `AgentRuntimeStore` that implements
`branchConversation` itself and runs `runAgentStoreConformance` from
`stitchkit/agent-runtime/testing`. Stores built on the shipped memory, SQLite or
driver-backed store need nothing.

The conformance kit's branch case now carries a file part the application stores.
The store must accept `applicationFiles` on `branchConversation`, write each declared
`destinationReference` into the branch, refuse a file part that is neither a spill nor
declared before any write, and fingerprint the declaration with the request.
Delegating to the shipped branch planner does all four.

## Released migration: 0.125.0

### cli-framework-option-command-names

**Who must act:** shell CLI authors who use framework option spellings as
command names, and callers of native commands in a CLI with a managed factory
and no default command.

Rename matching native, contract or runtime CLI commands and update callers.
For example, change `name: '--quiet'` to `name: 'quiet-mode'` and
`app --quiet inspect` to `app quiet-mode inspect`. Include factory-supplied
names in the check. Native and static CLI declarations are checked at startup.
A factory reports the conflicting name when its managed catalogue is loaded.

For a native command beside a managed factory, use `app whoami --quiet`
in place of `app --quiet whoami` if the CLI has no default command. Putting
the command first keeps it available without opening the catalogue.

When moving a bare boolean flag next to a positional `true` or `false`, make
the flag's value explicit. Migrate `app --dry-run inspect false` to
`app inspect --dry-run=true false`. This previews the call with the string
`false`. The separate form `app inspect --dry-run false` executes the command.

## Released migration: 0.124.0

### media-block-file-name

**Who must act:** code that builds or reads an `image` or `audio` block of
`McpMediaContentSchema` with a `name` — a tool that returns such a block, or a reader of a
`defineViewFileTool`, `mountViewFile` or `resolveMedia` result. The field exists only in 0.123.7.

The file name of a media block lives in the block's `_meta`, under the key
`MCP_FILE_NAME_META_KEY` (`stitchkit/fileName`), and the block has no `name`. The block is now
exactly what MCP declares, so the same block reaches a handler's caller, an Agent,
`structuredContent` and MCP `content`; the `name` field never reached `content`.

```ts
import { MCP_FILE_NAME_META_KEY } from 'stitchkit/tools/contract'

// before
const block = { type: 'image', data, mimeType: 'image/png', name: 'shot.png' }
const fileName = block.name

// after
const block = {
  type: 'image',
  data,
  mimeType: 'image/png',
  _meta: { [MCP_FILE_NAME_META_KEY]: 'shot.png' },
}
const fileName = block._meta?.[MCP_FILE_NAME_META_KEY]   // unknown: check it is a string
```

A block that still carries `name` is not refused: the schema drops the field, and a CLI's
`--output-dir` then names the file `<type>-<sha256><extension>`. An object typed
`McpMediaContent` does not compile with `name`, which is where TypeScript code finds every
site; search untyped code for `name:` beside `type: 'image'` or `type: 'audio'`. A test that
compared MCP `content` with `structuredContent` minus `name` compares them whole.

## Released migration: 0.123.0

### unknown-operation

**Who must act:** HTTP callers and `onError` code maps that read `NOT_FOUND` to mean "no such
route", callers of `createCliInvoker`, `--wait` and `createToolInvoker` that read `NOT_FOUND` for
an unknown command or tool name, and contract-client callers that branch on the router's
`METHOD_NOT_ALLOWED`.

A call no surface can route is answered `UNKNOWN_OPERATION`; `NOT_FOUND` is left to handlers.

- The server answers an unmatched route `404 UNKNOWN_OPERATION` with `details: { method, path }`.
- A contract client reports both routing refusals of its own call — that `404` and the router's
  `405` — as `UNKNOWN_OPERATION` with `details.operation`. A `405` thrown by a handler is
  unchanged.
- `createCliInvoker().invoke`, an unknown `--wait` target and `createToolInvoker` answer
  `UNKNOWN_OPERATION` for a name they do not have. The CLI exit code for it is `4`, as it was for
  `NOT_FOUND`.

```ts
// before
if (error.code === 'NOT_FOUND') showMissingPage()

// after
if (error.code === 'UNKNOWN_OPERATION') showMissingPage()   // no such route, command or tool
if (error.code === 'NOT_FOUND') showMissingRecord()         // the handler's own answer
```

A `createErrorHook` `codeMap` that spells `NOT_FOUND` for clients adds
`UNKNOWN_OPERATION: 'not_found'` to keep the previous wire code.

### cli-schema-option

**Who must act:** applications whose CLI exposes a command with an input field named `schema`.

`--schema` is a framework option that prints a command's JSON Schema, so a command field of that
name can no longer receive a value. A contract command declaring it fails at startup; a
runtime-catalogue command becomes unavailable with the reason in help. Rename the field.

```ts
// before
input: z.object({ schema: z.string() })     // app export --schema public

// after
input: z.object({ schemaName: z.string() }) // app export --schema-name public
```

## Released migration: 0.122.0

### read-view-refusal

**Who must act:** scripts and agents that read stdout after a managed CLI command exits with
`CLI_PRESENTATION_FAILED` (`8` by default) when that command is a `GET` endpoint or a tool
declaring `annotations.readOnlyHint: true`. Commands with an effect and native
`defineCliCommand` presenters change nothing.

A read no longer prints its complete result when the requested view is refused; stdout is
empty and the diagnostic carries `details.resultOnStdout: false`.

```sh
# before: the full list arrived on stdout beside the diagnostic
app user_list --table id,nosuchcolumn > users.json   # exit 8, users.json holds every record

# after: repeat the read with a field the diagnostic names
app user_list --table id,nosuchcolumn                # exit 8, stdout empty
app user_list --table id,name
```

A `GET` endpoint whose call has an effect that must not be repeated declares it, and keeps
its result on stdout:

```ts
tool: { name: 'token_rotate', annotations: { readOnlyHint: false } }
```

## Released migration: 0.121.0

### bounded-coding-search

**Who must act:** hosts that construct a complete `AgentCodingToolLimits` value, inspect exact
`list_directory`, `glob` or `search_files` output objects, rely on symlink cwd aliases, call `glob` on a path that may not exist, or send regex named backreferences or counted repetition above 1,000.

Partial `limits` still fill finite defaults. Complete values add:

```ts
maxSearchDirectories: 1_000,
maxSearchEntries: 20_000,
maxSearchBytes: 16_777_216,
maxSearchOutputBytes: 65_536,
searchTimeoutMs: 5_000,
```

Read `coverage.complete` on list, glob and search before interpreting an empty result.
List raw enumeration is also capped by `maxListEntries`; glob patterns have a 4,096-unit ceiling.
The ordinary command cwd is a pinned directory, so descendant symlink cwd aliases are refused;
use the real relative directory name. Custom sandbox launchers own atomic cwd capture.
`coverage.reasons` names stopped
budgets, cancellation, denial, unreadable files and lines beyond the searchable byte ceiling.
`coverage.scope` names the workspace-relative include, exclusion policy and symlink policy;
directory/entry/read-byte counters report work reached by the bounded reader. Denied and error
lists can themselves be truncated. The entire UTF-8 JSON result fits `maxSearchOutputBytes`
(minimum 1,024); an input whose minimum envelope cannot fit refuses before I/O.

Regex queries keep JavaScript syntax, `(?ims-ims:…)` modifiers and Annex B forms, and their
cost is bounded per line: a line whose backtracking work, repetition capped at the line's length,
stays within 2^24 steps runs natively, any other line in linear time. Named backreferences,
counted repetition above 1,000 and patterns needing the automaton with more than 16,384 automaton states, 65,536
construction steps (nested repetition of an empty group such as `(?:(?:){1000}){1000}`) or
4,194,304 overlapping character-set memberships now return `BAD_REQUEST`
before authorization or file access, as
numbered backreferences and lookaround already did. Spell the repeated text out, for example
replace `{ query: '(?<w>ab)\\k<w>', regex: true }` with `{ query: '(ab)ab', regex: true }`.

`glob` with a `path` that is missing, a file or a symlink now refuses (`NOT_FOUND` or
`BAD_REQUEST`, with a hint) instead of returning no paths; treat that refusal as "nothing
there". `run_command` refuses such a `cwd` the same way.

Glob matching preserves `**`, `*`, `?` and literal punctuation, including embedded `**`.
A pattern that prunes directories may produce an explanatory `hint` without counting unseen
files. `glob` confines traversal to its requested path and viable pattern prefixes.

Traversal checks cancellation and deadlines at CPU checkpoints and races asynchronous waits.
Late opened handles are closed; in-flight operating-system calls are not claimed to be interrupted.
Reaching an entry or result ceiling conservatively reports partial coverage without a lookahead.

## Released migration: 0.120.0

### tools-barrel-subpaths

**Who must act:** code importing the MCP server, `mountAgent` or `createToolkit` from
`stitchkit/tools`. Imports of the registry, tool names, manifest, runtime and native tools, the
invoker, the OAuth provider and the durability engine stay where they are.

`stitchkit/tools` now loads no optional peer, so an application without
`@modelcontextprotocol/server` and `ai` can import it. Move each adapter import to its subpath:

```ts
// before
import { createMcpHandler, listToolNames, mountAgent } from 'stitchkit/tools'
import { createToolkit } from 'stitchkit/tools'
// after
import { listToolNames } from 'stitchkit/tools'
import { createMcpHandler } from 'stitchkit/tools/mcp'
import { mountAgent } from 'stitchkit/tools/agent'
import { createToolkit } from 'stitchkit/tools/toolkit'
```

| Names | New subpath | Peers it needs |
|-------|-------------|----------------|
| `createMcpHandler`, `createMcpHttpRoute`, `buildMcpServer`, `mountMcp`, `mountMcpResource`, `validateMcpSchemas`, `createStdioMcpServer`, `bindStdioProcessSignals`, `inlineMcpAppBundle`, `mcpCatalogMeta`, `readMcpCatalogStamp`, `EXT_APPS_BUNDLE_PLACEHOLDER`, `MCP_CATALOG_META_KEY`, `RESOURCE_MIME_TYPE` and their config types, `McpServer`, `IncompatibleSchemaPolicy`, `McpSchemaValidationConfig` | `stitchkit/tools/mcp` | `@modelcontextprotocol/server` |
| `mountAgent`, `AgentMountConfig`, `AgentContext` | `stitchkit/tools/agent` | `ai` |
| `createToolkit`, `Toolkit` | `stitchkit/tools/toolkit` | `@modelcontextprotocol/server`, `ai` |

The move is mechanical: `bunx stitchkit upgrade --from 0.119.0` lists every import it touches, and
`tsc` names any name still imported from `stitchkit/tools`. Behaviour is unchanged.

## Released migration: 0.119.0

### factory-default-exposure

**Who must act:** code passing arguments to `createContractFactory`, depending on its fixed-string
policy types or the renamed exposure types, calling HTTP clients of endpoints typed as the broad
`EndpointDef` / `FactoryScopedEndpoint`, or declaring multipart endpoints with non-HTTP exposure or
tool options.

Scope and default transports are inferred separately. Replace the constructor configuration:

```ts
// before
const { defineContract } = createContractFactory<AppScope>({ toolExposure: 'explicit' })
// after: preserve the same curated HTTP-only default
const { defineContract } = createContractFactory<AppScope>().configure({
  toolExposure: { default: ['HTTP'] },
})
```

To deliberately expose ordinary operations through HTTP and CLI, choose `default: ['HTTP', 'CLI']`
and remove redundant matching endpoint arrays. Explicit arrays replace, rather than extend, the
default. Raw responses, multipart, raw bodies, response metadata, response streams and HEAD get only
HTTP from implicit defaults; a CLI-only or empty default leaves them hidden on every transport.
Explicit contradictions fail at definition; remove non-HTTP transports and tool options from multipart
endpoints rather than relying on their silent omission from tool catalogs.

`ExplicitToolExposureEndpoints` and `ExplicitScopedDefineContract` are renamed
`ConfiguredToolExposureEndpoints<Endpoints, Defaults>` and `ConfiguredScopedDefineContract<Scope, Defaults>`:
they describe materialization from any default tuple, their second generic, and HTTP-only when it is
omitted.
An optional or conditional endpoint override remains an alternative in the returned type. It does not
guarantee an HTTP client method unless every alternative includes HTTP.

HTTP clients and URL builders no longer assume a widened `Transport[]` contains
HTTP. Pass the literal array directly to `configure` when the HTTP surface is static;
its const generic infers the tuple. An annotation or `satisfies ContractFactoryConfig`
on a separately stored configuration does not preserve the tuple by itself.
Optional capabilities likewise retain the filtered alternative in endpoint types.

The rule reads the endpoint's type, with or without a factory. An endpoint returned by a helper
annotated `(): EndpointDef` or `(): FactoryScopedEndpoint<Scope>`, or holding a stored
`readonly Transport[]`, has no HTTP client method or URL, because that type allows an exposure
without HTTP. Keep the literal type with a const generic helper:

```ts
// before
const read = (): FactoryScopedEndpoint<AppScope> => ({ method: 'GET', path: '/', desc: 'Read', output })
// after
const endpoint = <const Endpoint extends FactoryScopedEndpoint<AppScope>>(value: Endpoint) => value
const read = () => endpoint({ method: 'GET', path: '/', desc: 'Read', output })
```

If every endpoint already has an explicit array, removing the constructor configuration alone also
preserves exposure. [ADR 0283](../decisions/0283-factory-default-exposure-is-materialized-by-capability.md).

Search patterns: `createContractFactory`, `toolExposure`, `ExplicitToolExposureEndpoints`,
`ExplicitScopedDefineContract`, `: EndpointDef`, `: FactoryScopedEndpoint`, and multipart endpoints
with `expose` or `tool`.

### geo-full-snapshot

**Who must act:** code comparing `stitchkit/geo` results by equality, parsing them with a strict
schema of its own, mutating a returned `GeoAttribution`, or relying on empty labels.

The default mapper returns everything the City + ASN record states: continent, the registered
country as its own fields, GeoNames identifiers, `accuracyRadiusKm` and `localizedNames` with every
language. A record that used to give `{ city: 'Bangkok' }` now also gives
`localizedNames: { city: { en: 'Bangkok' } }`.

```ts
// before: an application's copy of the shape
const StoredGeo = z.strictObject({ city: z.string().optional(), countryCode: z.string().optional() })
// after: the framework's schema, importable from shared code
import { GeoAttributionSchema } from 'stitchkit/geo/contract'
```

`GeoAttribution` is readonly to its nested dictionaries; copy before changing a field. Empty labels
and coordinates outside ±90° / ±180° are omitted. The located country never borrows the registered
one; write `countryCode ?? registeredCountryCode` where a country for every address is wanted.

Search pattern: `stitchkit/geo`, `mapGeoIpRecord`, `GeoAttribution`, `resolve(`.

### raw-tracking-attribution

**Who must act:** code passing `referrerMap` or `hostname` to `resolveAttribution`, importing
`ReferrerRule` or `parseReferrer`, relying on inferred, lowercased or retained UTM, or reading `utm`
from an event batch on the server.

Tracking sends raw attribution facts. Remove `referrerMap`, `ReferrerRule`, `parseReferrer` and the
resolver's `hostname`; `TrackingPageContext` and `browserTrackingHost()` no longer require or return
`hostname` either. Classify `referrer` and campaign tags on your server instead. Configure the
click-marker names your application recognises:

```ts
// before
createTrackingClient({ ...config, referrerMap: [{ pattern: /search\.example/, source: 'search', medium: 'organic' }] })
// after
createTrackingClient({ ...config, clickIdParams: ['gclid', 'msclkid'] })
```

Bootstrap and both touches carry `clickId`, the configured parameter's name without its value. Extend
your bootstrap DTO or stored attribution shape if you previously copied the framework's fields. No
marker is recognised unless configured. Real UTM retains its case and whitespace, and a tag without
`utm_source` is no longer discarded. Keep any channel normalisation in the server classifier.

`currentTouch` is the current capture's context; an untagged entry has no campaign even when a prior
one did. Implement last-non-direct retention on the server if required. First-touch storage uses a
versioned format and resets unversioned records once, because inferred and real tags in those records
cannot be distinguished. Without browser storage, current landing facts still reach bootstrap.

An event batch (`TrackEventsRequest`, the `request` schema of `createTrackingSchemas`) carries
`buildId` and `events` only. A server that read `request.utm` attributes events through their visit:
store the bootstrap entry's `utm`, `referrer` and `clickId` with the visit and join on `visitId`.

Search pattern: `referrerMap`, `ReferrerRule`, `parseReferrer`, `resolveAttribution`, `currentTouch`,
`request.utm`, `input.utm`.

## Released migration: 0.118.0

### telegram-due-cursor

**Who must act:** an application with its own `TelegramUpdateStore`. A bot on `memoryTelegramUpdateStore`,
`sqliteTelegramUpdateStore` or `postgresTelegramUpdateStore` needs no change.

`due` returns one page of a queue whose rows stay due until claimed, and the intake reads the next page from
`afterUpdateId`, until a page comes back empty. A store that ignores the cursor fails `start` and every sweep
with a `TypeError`, reported to `onStoreError`, as soon as a row is due. Continue strictly after it, in
`update_id` order:

```ts
// before
where: { OR: dueRows }
// after
where: { OR: dueRows, ...(query.afterUpdateId !== undefined && { updateId: { gt: query.afterUpdateId } }) }
```

`checkTelegramUpdateStore` reports the rule as `due continues strictly after its cursor`.

Search pattern: an object with a `due(` method passed as `store` to `createTelegramUpdateIntake`.

## Released migration: 0.117.0

### telegram-chat-pause

**Who must act:** code that relied on a 429 to one chat to stop the token's other chats. A bot that
only sends needs no change: its other chats stop waiting.

`run` pauses the `chat_id` of a refused send; the token pauses when `tokenPauseChats` chats are refused
inside `tokenPauseWindowMs`, or when the call has no chat
([ADR 0278](../decisions/0278-a-telegram-429-holds-the-chat-that-got-it.md)). A second budget kept under a
derived key to isolate one group is no longer needed: remove it. Where one refusal must still stop everything,
say so:

```ts
// before
await api.sendMessage(chatId, text)
// after
await api.sendMessage(chatId, text).catch((error) => {
  budget.pauseAfter(error)
  throw error
})
```

The catch belongs at the `Api` call, where grammY has turned a returned refusal into a thrown one. A raw
`budget.run` around a client transformer's `send` gets that refusal as a value.

Search pattern: `budget.run`, and budgets created under a key derived from the token.

### tracking-contract-entry

**Who must act:** code that imports `createTrackingContract` or a tracking schema or wire type from
`stitchkit/tracking`. Code that only uses the browser client needs no change.

The wire shapes moved to `stitchkit/tracking/contract`, so a page that sends events no longer carries `zod`
([ADR 0280](../decisions/0280-real-visitor-speed-is-collected-after-the-page.md)):

```ts
// before
import { createTrackingContract, createTrackingSchemas } from 'stitchkit/tracking'
// after
import { createTrackingContract, createTrackingSchemas } from 'stitchkit/tracking/contract'
```

Search pattern: imports from `stitchkit/tracking` naming `createTrackingContract`, `createTrackingSchemas`,
`UtmData`, `AttributionData`, `TrackingEventEnvelope`, `TrackingDisposition`, `TrackEvents*`, `VisitEntryContext`,
`VisitBootstrapResponse`, `TrackingOutboxState` or `DEFAULT_BUILD_ID_PATTERN`.

## Released migration: 0.116.0

### send-only-telegram-pause

**Who must act:** code that relied on a 429 from `editMessage*`, `deleteMessage` or a read to stop a
token's sends. Code that only sends needs no change.

`run` pauses the token only on a method that spends the budget
([ADR 0277](../decisions/0277-a-telegram-budget-serves-replies-first.md)). Where an edit must still stop
the sends, say so:

```ts
// before
await budget.run('editMessageText', payload, signal, send)
// after
await budget.run('editMessageText', payload, signal, send).catch((error) => {
  budget.pauseAfter(error)
  throw error
})
```

Search pattern: `budget.run` next to edit and read methods.

## Released migration: 0.115.0

### contained-cli-downloads

**Who must act:** a CLI that uses `--output-dir` on Windows, from a macOS bundle or compiled binary
built without `createNativePackaging`, into a directory it cannot write or over bind-mounted files;
a coding-tools host that allows `edit` but refuses `read` for a path; and code or CSS that reads
`aria-orientation` of a `role: 'none'` zone. A CLI writing into its own directory on Linux or
unbundled macOS, and every CLI command without a download, need no change.

`--output-dir` now writes through a pinned directory descriptor
([ADR 0276](../decisions/0276-a-download-writes-through-its-root-capability.md)). There is no
path-based fallback, so a platform without that backend refuses the download: the operation still
succeeds, its result stays on stdout, stderr names the refusal and the exit is non-zero.

1. On macOS, build a bundled or compiled CLI with the native packaging plugin:

   ```ts
   // before
   await Bun.build({
     entrypoints: ['src/cli.ts'],
     compile: { target: 'bun-darwin-arm64', outfile: 'dist/cli' },
   })
   // after
   import { createNativePackaging } from 'stitchkit/files/packaging'

   const native = createNativePackaging({
     platform: 'darwin', architecture: 'arm64', delivery: 'embedded',
   })
   if (native.state !== 'ready') throw new Error(native.code)
   await Bun.build({
     entrypoints: ['src/cli.ts'],
     compile: { target: 'bun-darwin-arm64', outfile: 'dist/cli' },
     plugins: [native.plugin],
   })
   ```

   A JS bundle uses `delivery: 'companion'`; every shape is in the [native I/O guide](./native-io.md). Search pattern:
   `createCli` with a `download` option in a project that runs `bun build` for macOS.
2. On Windows, run the download through Linux or macOS, or read the URLs from the operation's
   JSON result and fetch them yourself. StitchKit offers no weaker path on that platform.
3. A download now replaces a file rather than rewriting it. Give the process write permission on
   the output directory, and do not point it at a bind-mounted file: that refuses with `EBUSY`. A
   replaced file belongs to the process user, and a read-only file is replaced like any other.
4. Read the orientation you configured. A zone with `role: 'none'` has no attribute, and a default
   would silently turn a horizontal zone vertical:

   ```ts
   // before
   const axis: ZoneOrientation = zone.zoneProps['aria-orientation']
   // after
   const axis: ZoneOrientation = options.orientation ?? 'vertical'
   ```

   Search pattern: `aria-orientation` next to `useNavZone`, and `[aria-orientation]` in CSS and
   test selectors. Type-check: a read typed as `ZoneOrientation` fails to compile.
5. In a coding-tools `authorize`, answer `read` for every path you answer `edit` for. `edit_file`
   asks both, `read` first.

## Released migration: 0.114.0

**Who must act:** code with an exhaustive `switch` or `Record` over
`TelegramSendFailureReason` or `TELEGRAM_SEND_FAILURE_REASONS`. Code that only
reads `retryable` and `recipientUnreachable` needs no change.

`classifyTelegramSendFailure` now returns `reason: 'bot-to-bot-disabled'` for a
`400 USER_BOT_TO_BOT_DISABLED` ([ADR 0274](../decisions/0274-a-telegram-token-has-one-outbound-budget.md)).
It is permanent for that send, so it is not retried; it is **not**
`recipientUnreachable`, because Telegram disables bot-to-bot messaging when
either bot has not enabled its Bot to Bot setting, and the missing setting may
be the sender's.

1. Add the reason to every exhaustive mapping:

   ```ts
   // before
   const code: Record<TelegramSendFailureReason, string> = { /* … */ unknown: 'E_UNKNOWN' }
   // after
   const code: Record<TelegramSendFailureReason, string> = {
     /* … */ 'bot-to-bot-disabled': 'E_BOT_TO_BOT', unknown: 'E_UNKNOWN',
   }
   ```

   Search pattern: `TelegramSendFailureReason`, `TELEGRAM_SEND_FAILURE_REASONS`
   and every `switch` over a send-failure reason.
2. Type-check: the exhaustive table without the new member fails to compile.
3. If the application wants one outbound budget per bot token, opt in at the
   one transformer that already owns its Bot API calls:

   ```ts
   import { telegramOutboundBudget } from 'stitchkit/telegram'

   const budget = telegramOutboundBudget({ token: env.BOT_TOKEN })
   api.config.use((previous, method, payload, signal) =>
     budget.run(method, payload, signal, () => previous(method, payload, signal)),
   )
   ```

   Remove the old limiter rather than running it beside this one. See the
   [Telegram guide](telegram.md#one-token-one-outbound-budget).

## Released migration: 0.113.0

**Who must act:** custom `AgentRuntimeStoreDriver` adapters and custom `AgentRuntimeStore` implementations of `seedConversationInput`. The built-in memory and SQLite stores already implement the contract.

`seedConversationInput({ placement: 'after-settled' })` emits one `insert` history mutation per message. A driver's `history.apply` places the message ahead of the active row named `beforeMessageId`, or at the end when it is absent, and replaces a message already present in place:

```ts
// after: one more branch in history.apply
if (mutation.type === 'insert') {
  if (await exists(mutation.message.id)) return replaceInPlace(mutation.message)
  if (mutation.beforeMessageId === undefined) return appendAtEnd(mutation.message)
  const anchor = await activePosition(mutation.beforeMessageId) // refuse when missing
  await shiftPositionsFrom(anchor) // every row at or after it moves one down
  return insertAt(anchor, mutation.message)
}
```

A custom `AgentRuntimeStore` that implements `seedConversationInput` itself places `'after-settled'` messages after the settled history and ahead of the first message of any active run, and keeps `'lead'` (or an absent `placement`) as before. Run `runAgentStoreConformance` against the adapter; `examples/agent-store-prisma/adapter.ts` shows the Prisma form.

## Released migration: 0.112.0

**Who must act:** scripts using an array option together with bare positional arguments without a declared `positionals` policy, including calls to `parseCliArgs`.

An array flag consumes one value. Automatic schema-order positionals cannot distinguish additional array elements from values intended for unrelated fields, so the combination is refused before any handler or stdin read. The rule is independent of token order, includes aliases, dotted array leaves and whole-array JSON, and `--` does not bypass it. See [ADR 0268](../decisions/0268-named-cli-arrays-require-explicit-positional-destinations.md).

```sh
# before: the last two words could populate unrelated fields
app resolve --references alpha.md beta.md gamma.md
# after: repeat the option or assign the whole array
app resolve --references alpha.md --references beta.md --references gamma.md
app resolve --references:='["alpha.md","beta.md","gamma.md"]'

# before: even an intended scalar positional has an implicit destination
app resolve project-one --references alpha.md
# after: name it
app resolve --projectId project-one --references alpha.md
```

Applications that intend positional syntax declare its destinations on the available command:

```ts
createCli({ ...config, positionals: { resolve: ['projectId'] } })
// app resolve project-one --references alpha.md

createCli({ ...config, positionals: { resolve: ['references'] } })
// app resolve alpha.md beta.md gamma.md
```

A declared trailing array accepts all remaining positional elements. Giving that same field both a flag and positional elements remains an error. An empty policy accepts flags only. Policies still target exact available command names: a partial dynamic catalogue needs no policy for an unavailable command to enforce this admission rule.

## Released migration: 0.111.0

**Who must act:** applications whose raw routes call `parseBody` on JSON larger than 1 MiB, and applications whose OAuth clients send `/register` or `/token` bodies larger than 64 KiB.

### Bounded raw and OAuth bodies

`parseBody` reads at most 1 MiB and returns `null` for a larger body, where it used to read any size. A route that takes larger JSON states its limit:

```ts
// before
const body = await parseBody(req, Schema)
// after
const body = await parseBody(req, Schema, { maxBytes: 8 * 1024 * 1024 })
```

`mountOAuthProvider` reads at most 64 KiB of a `/token` or `/register` body and answers `413` with `invalid_request` for a larger one. A deployment whose clients register larger metadata raises the limit:

```ts
// before
mountOAuthProvider({ issuer, signingSecret, resource, codes, authorizeUser })
// after
mountOAuthProvider({ issuer, signingSecret, resource, codes, authorizeUser, maxRequestBodyBytes: 256 * 1024 })
```

Both limits must be a positive safe integer; anything else is refused when the route is built or called.

## Released migration: 0.110.0

### Interrupted process drains

**Who must act:** applications with exhaustive switches or schemas over `LifecycleTermination` or `PreviousExit` from `stitchkit/application`.

A successor that closes an abandoned `draining` run now reports `interrupted`, rather than `abnormal` (or `startup-failed` before readiness). Add an `interrupted` case for an unfinished shutdown. `abnormal` still describes an abandoned active run. Handoff and same-pid hot reload retain their meaning.

`StartFact.previousDrainUpperBoundMs` measures from recorded admission stop to successor start, or is `null` without those facts. It is an upper bound: the ledger does not observe the actual kill signal, supervisor deadline, or death time. Before: `previousExit === "abnormal"` included unfinished drains; after: handle `previousExit === "interrupted"` separately.


## Released migration: 0.109.0

### free CLI record leaves are lexical

**Who must act:** scripts that pass dotted values into a free `record<string, unknown>` and rely on
stitchkit guessing numbers or booleans from their spelling. Declared object leaves and whole-object
JSON keep their typed behavior.

Free record values have no schema type to justify coercion. They now preserve argv text, so values
such as `007`, `1e3`, `true` and `false` arrive exactly as written.
See [ADR 0257](../decisions/0257-cli-dotted-values-follow-their-declared-schema.md).

1. Pass typed free-record values as one JSON object:

   ```sh
   # before: produced { count: 5 } by spelling-based inference
   app command --data.count=5
   # after: JSON says explicitly that 5 is a number
   app command --data='{"count":5}'
   ```

2. If dotted flags are the intended interface, declare their object shape; a `z.number()` or
   `z.boolean()` leaf still coerces and validates its own CLI value.

### Opting into Telegram attempt fencing

Existing `handle(update)` callbacks and the six-method `TelegramUpdateStore` need no change. The
new capability is opt-in
([ADR 0256](../decisions/0256-a-telegram-attempt-is-fenced-by-a-persisted-claim.md)).

1. To fence a domain write, move only that handler to the explicit context-aware option:

   ```ts
   createTelegramUpdateIntake({
     store,
     handleAttempt: async (update, { fence, ownerLost }) => {
       ownerLost.throwIfAborted()
       await domainTransaction(async (tx) => {
         if (await transactionStore(tx).owns(fence, Date.now())) await apply(tx, update)
       })
     },
   })
   ```

2. A direct grammY handler remains `handle: bot.handleUpdate.bind(bot)`; stitchkit does not pass its
   attempt context into grammY's optional webhook-envelope parameter.

3. A custom store used by `handleAttempt` implements `claimOwned`, `renewOwned`, `owns` and
   `settleOwned` over the full `{ updateId, attempt, claimId }` identity. If it also delivers
   `handleExhaustion`, implement `exhaust`, `dueExhaustions` and `acknowledgeExhaustion`. Run
   `checkTelegramUpdateStore` against a fresh database; it checks base, fenced and durable rules
   according to the methods the store exposes.

4. SQLite stores add `claim_id` automatically. PostgreSQL stores with the default
   `createTable: true` do the same. When migrations own a PostgreSQL table, apply the returned
   schema before enabling `handleAttempt` or `handleExhaustion`:

   ```ts
   await sql.unsafe(postgresTelegramUpdateStoreSchema('telegram_updates'))
   // Equivalent addition for an existing table:
   // ALTER TABLE telegram_updates ADD COLUMN IF NOT EXISTS claim_id TEXT;
   ```

   Legacy `handle(update)` continues to use base operations that do not reference `claim_id`, so
   the migration is required only when the new capability or an explicit base
   `claim(..., { durableExhaustion: true })` is enabled.

## Released migration: 0.108.0

### a request that never left is its own send outcome

**Who must act:** code with an exhaustive `switch` or `Record` over `TelegramSendFailureReason` or
over `TelegramSendFailure['evidence']` (`stitchkit/telegram`). Code that reads `retryable` and
`recipientUnreachable` needs no change.

`classifyTelegramSendFailure` now returns `reason: 'not-dispatched'` with `evidence: 'transport'`
for a `TelegramNotDispatchedError`: the request never left, so it is `retryable` and repeating it
cannot duplicate a message
([ADR 0253](../decisions/0253-a-telegram-request-that-never-left-is-safe-to-repeat.md)). Only
`createTelegramBotTransport` throws that error; with the default `fetch` nothing changes at run time.

1. Add the reason and the evidence to every exhaustive mapping:

   ```ts
   // before
   const code: Record<TelegramSendFailureReason, string> = { /* … */ unknown: 'E_UNKNOWN' }
   // after
   const code: Record<TelegramSendFailureReason, string> = {
     /* … */ 'not-dispatched': 'E_NOT_SENT', unknown: 'E_UNKNOWN',
   }
   ```

   Search pattern: `TelegramSendFailureReason`, `TELEGRAM_SEND_FAILURE_REASONS` and `evidence ===`.
2. Type-check: a `Record` or an exhaustive `switch` without the new members fails to compile.
3. To use the distinction, pass `fetch: createTelegramBotTransport()` to the senders that need it
   (see the [Telegram guide](telegram.md#a-transport-that-knows-whether-a-request-left)).

### a packaging plugin packages only its own installation

**Who must act:** builds that call `createNativePackaging` (`stitchkit/files/packaging`) from a
`stitchkit` installation other than the one the bundled entry imports — typically a build tool that
carries its own copy. Builds whose entry and plugin come from one installation are unchanged.

Such a build used to succeed and ship the other installation's default Darwin loader, which refuses
the addon on macOS at run time. It now fails, naming both versions and roots
([ADR 0254](../decisions/0254-a-packaging-plugin-owns-one-loader-and-names-what-it-finds.md)).

1. Create the plugin from the `stitchkit` the entry resolves, not from the build tool's copy:

   ```ts
   // before: the build tool's own stitchkit
   import { createNativePackaging } from 'stitchkit/files/packaging'
   // after: resolved from the project that owns the entry
   const { createNativePackaging } = await import(
     Bun.resolveSync('stitchkit/files/packaging', projectRoot)
   )
   ```

   Search pattern: `createNativePackaging` in build tooling that is installed apart from the project.
2. Check the artifact with `inspectNativeArtifact`: a correct build reads `packaged`. An artifact
   built by 0.107.0 or earlier carries no loader marker and reads `no-loader` whatever it holds, so
   rebuild before relying on the check; a test of `=== 'unpackaged'` alone passes such an artifact.

## Released migration: 0.107.0

### embedded native packaging names no paths

**Who must act:** builds that call `createNativePackaging` (`stitchkit/files/packaging`) with
`delivery: 'embedded'`. Companion delivery is unchanged.

A standalone executable carries the Darwin addon inside itself, so the embedded form takes only
`platform`, `architecture` and `delivery`. `entryPath` and `assetPath` were required before but
changed nothing in the executable; passing them now is a type error and a schema refusal. The
ready result names the embedded addon by `NativePackagingEmbeddedAsset` (`bytes`, `size`,
`sha256`), without `outputPath`, since nothing is written beside the executable.

1. Drop the two paths from the embedded call:

   ```ts
   // before
   createNativePackaging({
     platform: 'darwin', architecture: 'arm64', delivery: 'embedded',
     entryPath: 'cli.js', assetPath: 'native/darwin-arm64.node',
   })
   // after
   createNativePackaging({ platform: 'darwin', architecture: 'arm64', delivery: 'embedded' })
   ```

   Search pattern: `delivery: 'embedded'`.
2. Code that read `asset.outputPath` from an embedded result reads `bytes`, `size` and `sha256`
   only; an annotation `NativePackagingOptions` / `NativePackagingResult` on an embedded call
   becomes `NativePackagingEmbeddedOptions` / `NativePackagingEmbeddedResult`.
3. Rebuild every artifact made without the plugin by 0.105.0–0.106.1: it carries the build
   machine's package path (see [Darwin native assets in JS distributions](#darwin-native-assets-in-js-distributions)).

## Released migration: 0.106.0

### a stopped leader settles as stopped

**Who must act:** code passed to `onLeaderSettled` of `runNativeCommand` (`stitchkit/process`) that
reads `kind: 'error'` as "the command was stopped". Code that only handles `kind: 'exit'`, or does
not pass `onLeaderSettled`, needs no change.

A command stopped by a caller abort, its `timeoutMs`, an exceeded output budget or a failing sink
used to settle at once as `{ kind: 'error', cause }`. It now waits for the stop signals and settles
as `{ kind: 'stopped', cause, exitCode, signal }`, with how the kernel reported the leader's end
([ADR 0248](../decisions/0248-a-stopped-leader-settles-with-its-exit-and-a-command-may-join-the-callers-group.md)).
`'error'` is left for a leader whose exit was never observed.

1. Where the hook handled a stop under `'error'`, handle `'stopped'` there, and take the exit from
   the event instead of reading the child process:

   ```ts
   // before
   onLeaderSettled: (event) => {
     if (event.kind === 'exit') record(event.exitCode, event.signal)
     else stopped(event.cause)
   }
   // after
   onLeaderSettled: (event) => {
     if (event.kind === 'error') return failed(event.cause)
     record(event.exitCode, event.signal)
     if (event.kind === 'stopped') stopped(event.cause)
   }
   ```

   Search pattern: `onLeaderSettled` together with `kind === 'error'` or `kind !== 'exit'`.
2. Type-check: an exhaustive `switch (event.kind)` without a `'stopped'` case fails on the new kind.
3. A hook that stops an external scope on a stopped command now runs once the leader is gone,
   still bounded by `cleanupTimeoutMs`; no change is needed unless the leader waited for that scope
   to exit (it gets KILL when the grace ends either way).

## Released migration: 0.105.0

### CLI publication has its own entrypoint

**Who must act:** code that imports `publishCli`, `CliPublicationOptions`, `CliPublicationPhase` or
`CliPublicationResult` from `stitchkit/cli`. Everything else in `stitchkit/cli` — `createCli`, the
manifest schemas, signatures, `renderCliInstaller` and the updater — is unchanged.

`publishCli` is release infrastructure, so it now ships from the evolving entrypoint
`stitchkit/cli/publish` instead of the stable `stitchkit/cli`
([ADR 0245](../decisions/0245-cli-publication-is-an-evolving-leaf.md)). Its options, result and
behaviour are the same.

1. Move the publication names to the new specifier; keep every other CLI import where it is:

   ```ts
   // before
   import { publishCli, type CliPublicationOptions, verifyCliManifest } from 'stitchkit/cli'
   // after
   import { verifyCliManifest } from 'stitchkit/cli'
   import { publishCli, type CliPublicationOptions } from 'stitchkit/cli/publish'
   ```

   Search pattern: `\b(publishCli|CliPublication(Options|Phase|Result))\b` in files that import
   from `'stitchkit/cli'`.
2. Type-check: an import left on `stitchkit/cli` fails with "has no exported member".
3. `stitchkit/cli/publish` is evolving: read its breaking entries in each minor you upgrade across.

### a command stops by its `stop` policy

**Who must act:** callers of `runNativeCommand` (`stitchkit/process`) that pass `killGraceMs`.
Callers that omit it need no change: the default stop is the same TERM to the group, 100 ms, KILL.

1. Replace `killGraceMs: N` with a group stop of the same grace:

   ```ts
   // before
   await runNativeCommand({ executable, args, signal, killGraceMs: 500 })
   // after
   await runNativeCommand({ executable, args, signal, stop: { target: 'group', graceMs: 500 } })
   ```

   Search pattern: `killGraceMs:\s*(\d[\d_]*)` → `stop: { target: 'group', graceMs: $1 }`.
2. If your own wrapper signals only the leader and waits a long grace (cooperative cancellation),
   replace it with `stop: { target: 'leader', signal: 'SIGINT', graceMs }` (up to one hour). Pass
   `killOn` with your shutdown signal so an application that stops sooner kills the group first.
3. The result of a stopped command rejects once the group is gone, up to `graceMs` plus
   `cleanupTimeoutMs` after the abort; size your caller deadlines on that sum.

### a command stops what its leader left

**Who must act:** callers of `runNativeCommand` (`stitchkit/process`) whose command starts a helper
in its own process group that must keep running after the command returns. A daemon that detaches
with `setsid` (as `daemon(3)` does) is not in the group and needs
no change.

`descendants` now defaults to `'terminate-after-leader'`
([ADR 0246](../decisions/0246-a-command-stops-its-descendants-by-default.md)): when the leader
exits, the members it left in the group are stopped by the command's `stop` policy before the
pipes drain.

1. Find the commands that start a background helper on purpose (a `&` in a shell script, a spawned
   child the leader does not wait for) and declare `'leave'` on them:

   ```ts
   // before
   await runNativeCommand({ executable, args, timeoutMs })
   // after
   await runNativeCommand({ executable, args, timeoutMs, descendants: 'leave' })
   ```

2. Remove an explicit `descendants: 'terminate-after-leader'`, or keep it: it is now the default.
3. A command whose helper inherited stdout or stderr used to wait for that helper until its
   deadline. It now completes when the leader exits; drop a workaround that killed the helper from
   `onLeaderSettled`.

### native packaging verifies published digests

**Who must act:** build scripts that call `createNativePackaging` (`stitchkit/files/packaging`) and
read `asset.sourcePath`, hash the addon themselves, switch over the refusal `state`/`code`, pass a
`platform` other than the literal `'darwin'`, or parse `node_modules/stitchkit/native-assets.json`.

The package now publishes the `size` and SHA256 of each Darwin addon, computed when StitchKit is
built, in `native-assets.json` at `formatVersion: 2`. `createNativePackaging` reads each selected
addon once, compares it with that digest and returns the verified bytes. An installed addon that
differs refuses with `NATIVE_ASSET_DIGEST_MISMATCH`.

1. Replace every read of `asset.sourcePath` with `asset.bytes`, and delete your own re-hash of the
   addon: the result's `sha256` is the published digest and `bytes` already match it.

   ```ts
   // before
   const bytes = readFileSync(asset.sourcePath)
   if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw …
   copyFileSync(asset.sourcePath, destination)
   // after
   writeFileSync(destination, asset.bytes)
   ```

2. Handle the third refusal. A `switch` over `result.state` gains `'mismatch'`
   (`code: 'NATIVE_ASSET_DIGEST_MISMATCH'`); treat it as a failed build, never as a missing addon.
   It carries the differing `architecture` with `expected` (published) and `actual` (installed)
   `{ size, sha256 }`; log both pairs.
3. Pass the target platform as the literal `'darwin'`. `platform` is a closed enum, so a free
   string (a target name read from configuration, `process.platform`) no longer type-checks, and
   another platform throws instead of returning `unsupported`. Skip packaging for non-Darwin
   targets before the call:

   ```ts
   // before
   const native = createNativePackaging({ platform: target.platform, architecture, … })
   if (native.state === 'unsupported') return
   // after
   if (target.platform !== 'darwin') return
   const native = createNativePackaging({ platform: target.platform, architecture, … })
   ```

   `unsupported` now means only an architecture the package has no addon for.
4. Call `createNativePackaging` once per build and pass the result (its `assets` and `plugin`)
   where it is needed. Each call reads and hashes the selected addons again.
5. If you read `native-assets.json` directly, read `assets.<arch>.path`, `.size` and `.sha256`
   instead of a bare path per architecture; an architecture with no entry is not published.

### exclusive locks publish their owner first

**Who must act:** callers of `withExclusiveLock` (`stitchkit/files`) that rely on a lock file with no
readable owner being taken by age, and anything that puts lock files on a filesystem without hard
links. Every other caller needs no change.

A lock is now written to a private `.lock-<id>.tmp` file in the lock's directory, then hard-linked to
the lock name. The name never exists without a complete owner record, so `ownerlessGraceMs` defaults
to `null` instead of 5 000 ms: a lock file with no readable owner is never taken because of its age.

1. If you depended on age-based reclaim of an empty lock file left by an older writer, opt in:

   ```ts
   // before: an empty lock older than 5 s was taken by default
   await withExclusiveLock(path, run)
   // after: say so; only legacy empty files need it
   await withExclusiveLock(path, run, { ownerlessGraceMs: 5_000 })
   ```

2. Keep lock directories on a filesystem that supports hard links (local ext4, xfs, APFS and the
   like). `link` failing with `EPERM` or `ENOTSUP` fails the acquisition.
3. Expect a `.lock-*.tmp` sibling only after a holder was killed between writing its record and
   publishing it. It is not a lock; the next reclaim in that directory removes the ones whose owner
   is gone on this machine. Exclude the pattern from directory-size caps or backups if you have any.

### one runtime-tool declaration

**Who must act:** code that names `RuntimeToolExecution`, `RuntimeToolExecutionWithOutput`,
`RuntimeMcpToolDefinition`, `RuntimeMcpToolDefinitionWithOutput` or `ToolSurfaceDefinition`; code
that annotates a definition carrying `present` as `RuntimeToolDefinitionWithOutput<I, O>` from
`stitchkit/tools`; imports of `stitchkit/agent-runtime/harness-tools`; code that compares agent
control error codes; and callers that send a JSON array as text to a string-or-array tool field.
Definitions returned by `defineRuntimeTool` / `createRuntimeToolFactory`, native CLI `commands` and
contract tools need no change.

A runtime tool now has one declaration, `RuntimeToolDefinitionWithOutput` /
`RuntimeToolDefinitionWithoutOutput`, exported with the same name from `stitchkit/cli`,
`stitchkit/tools` and `stitchkit/tools/mcp`. It carries no SDK type: the presenters are the adapter's
extension, named as the fourth type argument. `RuntimeToolDefinition` is the one registration type.

1. Replace each removed name.

   | before | after |
   |---|---|
   | `RuntimeToolExecutionWithOutput<I, O>` (`stitchkit/cli`) | `RuntimeToolDefinitionWithOutput<I, O>` |
   | `RuntimeToolExecution` (`stitchkit/cli`) | `RuntimeToolDefinition` |
   | `RuntimeMcpToolDefinitionWithOutput<I, O>` (`stitchkit/tools/mcp`) | `RuntimeToolDefinitionWithOutput<I, O, undefined, RuntimeMcpToolPresenters<z.output<O>>>` |
   | `RuntimeMcpToolDefinition` (`stitchkit/tools/mcp`) | `RuntimeToolDefinition` |
   | `ToolSurfaceDefinition` (`stitchkit/tools`) | `ToolSurfaceProjection<RuntimeToolDefinition>` |

2. In `stitchkit/tools`, a type that names a definition with presenters passes the presenter type:

   ```ts
   // before
   const tool: RuntimeToolDefinitionWithOutput<typeof input, typeof output> = defineRuntimeTool({ …, present })
   // after: let defineRuntimeTool infer it, or name the presenters
   const tool = defineRuntimeTool({ …, present })
   const named: RuntimeToolDefinitionWithOutput<typeof input, typeof output, undefined, RuntimeToolPresenters<z.output<typeof output>>> = tool
   ```

3. An inline handler in `runtimeTools: [...]` needs no wrapper: it is typed by the parsed object.
   To type `input` from the schema, construct with `defineRuntimeTool` (or
   `satisfies RuntimeToolDefinitionWithOutput<typeof input, typeof output>`) before registering.

4. Replace `createAgentHarnessTools` (`stitchkit/agent-runtime/harness-tools`) with the call it made:

   ```ts
   // before
   tools: createAgentHarnessTools(({ context }) => ({ services: [svc], context, lifecycle: auth }))
   // after
   import { composeToolLifecycle, mountAgent } from 'stitchkit/tools'
   tools: ({ context, toolFenceLifecycle }) =>
     mountAgent([svc], { context, lifecycle: composeToolLifecycle(auth, toolFenceLifecycle) })
   ```

5. Agent control codes: `ACCESS_DENIED` is `FORBIDDEN`, and `CONNECTION_CLOSED` is returned for a closed
   connection. `AgentControlErrorCode` lists every code. `authorize` now runs once per request; after you
   withdraw someone's access, call `binding.revoke(conversationId, matches?)` so an open stream is
   re-authorized and ends with an `access-denied` delivery.

6. A string-or-array field that receives `'["a","b"]'` now fails with `VALIDATION_ERROR` ("`paths` is a
   list written as text"). Send the array itself. A string that is not a list the array member accepts
   (`[preview].png`) is still one plain string.

### flattened unions keep declaration order

**Who must act:** consumers that use `flattenUnionInput: true` and keep snapshot tests, golden
files or provider prompt caches of flattened tool schemas.

A flattened union now lists its properties, enum values and branch labels in the order they first
appear across the variants, not alphabetically. Declaration order often encodes priority, so the
model now reads the order you wrote. Alternatives of different kinds (`anyOf`) keep their
canonical order, independent of variant order.

1. Regenerate every snapshot or golden file of a flattened tool listing (`buildToolManifest`,
   `listToolNames`, MCP `tools/list`, Agent tool schemas) and review the diff: only ordering moves.
2. Expect one provider prompt-cache miss per flattened tool after the upgrade.
3. To keep an order you prefer, declare the variants and fields in that order.

### connection limits are validated

**Who must act:** callers that pass `timeoutMs` or `maxResponseBytes` to a connection and relied
on an invalid value silently becoming the default.

`stitchkit/tools/connections` throws a `RangeError` when `timeoutMs` is not a positive integer
within timer range (at most 2 147 483 647) or `maxResponseBytes` is not a positive safe integer.
Before 0.104.0 a value of 0, a negative number, a fraction or an out-of-range number fell back to
the default without a message.

```ts
// Before: { timeoutMs: 0 } meant "use the default" by accident.
// After: omit the option to take the default, or pass a real limit.
{ timeoutMs: 30_000 }
```

### one canonical JSON serializer

**Who must act:** tests that call `serializeSurfaceValue` from `stitchkit/testing`, and code that
puts a value nested deeper than 100 levels into agent store events, archives or projections
through `canonicalAgentJson`.

`canonicalJson` from `stitchkit/primitives` is the package's one canonical serializer. It
admits dense arrays, plain objects, strings, booleans, `null` and finite numbers; an `undefined`
object member is omitted. It refuses everything else with a `CanonicalJsonError`, a `TypeError`
whose `reason` says why: `'depth'`, `'nodes'` and `'bytes'` are the limits you set, while
`'cycle'`, `'negative-zero'` and `'not-json'` say the value is not JSON data.

`serializeSurfaceValue` is removed. It produced the same bytes without limits:

```ts
// Before
import { serializeSurfaceValue } from 'stitchkit/testing'
const text = serializeSurfaceValue(manifest)
// After: the limits default to 100 levels, 100 000 nodes and 1 MiB; raise them for a large manifest
import { canonicalJson } from 'stitchkit/primitives'
const text = canonicalJson(manifest, { maxBytes: 16 * 1024 * 1024 })
```

`canonicalAgentJson` in `stitchkit/agent-runtime` is `canonicalJson` with the node and byte
limits at their maximum. A value both accepted has the same bytes as before, so stored digests
and archives still match: like `z.json()` before it, the store hashes `-0` as `0` and drops an
own `__proto__` member (the public `canonicalJson` refuses `-0` and keeps `__proto__`). What
changed is the refusal table: an `undefined` object member used to fail and is now omitted, and
a value nested deeper than 100 levels is now refused.

```ts
// Before: canonicalAgentJson({ a: undefined }) threw a ZodError
// After:  canonicalAgentJson({ a: undefined }) === '{}'
//         canonicalAgentJson(nestedBeyond100Levels) throws CanonicalJsonError (reason 'depth')
```

### directory inbox entries

**Who must act:** producers that drop hard links into an inbox directory, and callers that pass
`accept` the output of a transforming schema.

A file dropped into the inbox directory with more than one link is set aside as `invalid`
(detail `managed file has multiple links`). Another name can still rewrite such a file after it
was validated, so it is never trusted. Write each entry as its own regular file: a temporary
name in the same directory, then a rename onto `<name>.json`.

`accept` takes the schema's input type, stores that input as given and parses it with the
schema on delivery. A schema without a transform has the same input and output type and needs
no change. With a transform, pass the input:

```ts
const schema = z.object({ amount: z.string().transform(Number) })
// Before: accept({ source, key, entry: { amount: 42 } })   // typed as the output; `z.string()` refused it
// After:  accept({ source, key, entry: { amount: '42' } })  // delivered as { amount: 42 }
```

A name that is already in `rejected/` no longer stops the pass: identical bytes are the entry
already set aside, different bytes are kept as `rejected/<name>.<16 hex digits>`.

### journal startup scan

**Who must act:** operators that read `status.recovery` right after `createDiagnosticJournal` to
find damaged rows in the middle of a file.

Opening a journal reads only the last line of the active file and of every retained
generation (`startupScan: 'tails'`, the default). A crash tears the end of a file, so a torn tail
is still reported and still rotated away, and opening no longer parses and validates every
line of every generation. It still reads each file once in large blocks to count lines, so the time
grows with the bytes retained, at read speed. Pass `startupScan: 'full'` to read and validate every line as before:

```ts
// Before: every open parsed every line of every generation.
// After:  the same full scan, on request.
const journal = await createDiagnosticJournal({ path, eventSchema, limits, startupScan: 'full' })
```

### journal startup quarantine

**Who must act:** operators of a journal that is a source of truth and must not start over
damaged retained files; code that constructs `DiagnosticJournalRecoveryError` or reads its
`recovery`; protocols that embed `DiagnosticJournalRecoveryStatusSchema`, and their readers.
A diagnostic journal needs no change.

Opening a journal no longer refuses to start over a torn active file with `maxFiles: 1`, a
generation name that is not a regular file or a retained file it cannot read. It renames the file
to `<file>.quarantined-<epoch>` beside the journal, starts, and lists the move in
`getStatus().recovery.quarantined`. Quarantined files are outside retention and never deleted;
every later open lists them again, without a `reason`, until you remove them.

1. A journal whose damage must stop the process declares the old behaviour:

   ```ts
   // Before: refusing was the only behaviour.
   await createDiagnosticJournal({ path, eventSchema, limits })
   // After:
   await createDiagnosticJournal({ path, eventSchema, limits, onStartupRefusal: 'fail' })
   ```

2. Branch on the refusal's `reason` instead of its message or error class. Every startup refusal
   about retained evidence is a `DiagnosticJournalRecoveryError`, including the former plain
   `Error` for a non-file generation and the raw `EACCES` for an unreadable one (now in `cause`):

   ```ts
   // Before: catch (error) { if (error instanceof DiagnosticJournalRecoveryError) use(error.recovery) }
   // After:
   catch (error) {
     if (error instanceof DiagnosticJournalRecoveryError && error.reason === 'torn-without-retention-slot') use(error.recovery)
   }
   ```

   `recovery` is present only for `torn-without-retention-slot`. The constructor takes one
   options object: `new DiagnosticJournalRecoveryError({ reason, file, recovery?, cause? })`.

3. A protocol that embeds `DiagnosticJournalRecoveryStatusSchema` carries the new optional
   `quarantined` array (at most 32 entries, `reason` optional) and `quarantinedUnlisted` count.
   The schema is `.strict()`: upgrade every reader that parses it with its own copy before a
   writer on this version sends a status with either field, or bump your protocol version.

### error constructors take named options

**Who must act:** code that constructs an `AppError` or an `ApiError` with anything beyond its
code, and classes that extend `AppError` and call `super(code, message, status, …)`. Code that
only throws the `notFound`, `badRequest`, `unauthorized`, `forbidden`, `conflict` and
`rateLimited` helpers, or only reads `code`, `status`, `details`, `hint`, `traceId`,
`retryable` and `cause` from a caught error, needs no change.

`AppError` (`stitchkit/contract`, `stitchkit/server`, `stitchkit/node`) and `ApiError`
(`stitchkit`) keep the code as the one positional argument. Every other value is a named
option, so a call site reads without the signature open. `new AppError(code)` and
`new ApiError(code)` are unchanged. The compiler finds every old call: a string or number
in the second position is a type error.

1. `AppError`: move `message`, `status`, `details`, `hint`, `traceId` and `retryable` into one
   object after the code. `status` defaults to 500 and `message` to the code.

   ```ts
   // before
   throw new AppError('CONFLICT', 'Selection is stale', 409, { revision: 7 })
   throw new AppError('BUSY', 'Try later', 503, undefined, undefined, undefined, true)
   // after
   throw new AppError('CONFLICT', { message: 'Selection is stale', status: 409, details: { revision: 7 } })
   throw new AppError('BUSY', { message: 'Try later', status: 503, retryable: true })
   ```

2. A subclass passes the same object to `super`:

   ```ts
   // before
   super('FEATURE_LOCKED', 'locked', 403)
   // after
   super('FEATURE_LOCKED', { message: 'locked', status: 403 })
   ```

3. `ApiError`: the old order was `code, status, details, message, hint, traceId, errorOptions,
   retryable`. Name each value; `status` defaults to 0 and the former `ErrorOptions` argument
   is now the `cause` option.

   ```ts
   // before
   new ApiError('RATE_LIMITED', 429, undefined, 'slow down', 'wait', 'trace-1', { cause }, true)
   new ApiError('VALIDATION_ERROR', 0, { issues }, 'bad input')
   // after
   new ApiError('RATE_LIMITED', { status: 429, message: 'slow down', hint: 'wait', traceId: 'trace-1', retryable: true, cause })
   new ApiError('VALIDATION_ERROR', { status: 0, details: { issues }, message: 'bad input' })
   ```

4. Both classes accept the standard `cause`, which `error.cause` returns; omit the option to
   leave the property absent.

## Released migration: 0.104.0

JS bundles carrying Darwin native capabilities also need the
[delivery migration first affected in 0.103.13](#released-migration-010313).
Consumers upgrading from 0.103.12 or earlier must apply it even if their TypeScript API is unchanged.

### CLI runtime-tool construction

**Who must act:** callers writing a schema-dependent handler or MCP/AI `present` directly
inside an annotated `CliConfig.runtimeTools` or `CliInvokerConfig.runtimeTools` object.
Native `commands` and values returned by `defineRuntimeTool` / `createRuntimeToolFactory`
remain valid. Execution, auth, validation and the invocation result envelope keep their behavior.

Construct a CLI-only managed definition with the neutral schema-aware type before registration:

```ts
import type { CliInvokerConfig, RuntimeToolExecutionWithOutput } from 'stitchkit/cli'
import { z } from 'zod'

const input = z.object({ text: z.string() })
const output = z.object({ size: z.number() })
// Before: handler receives the heterogeneous registry context.
const config: CliInvokerConfig = {
  name: 'app',
  runtimeTools: [{
    name: 'measure', description: 'Measure text',
    identity: { serviceName: 'text', action: 'measure', method: 'POST' },
    transports: ['CLI'], input, output,
    handler: ({ input }) => ({ size: String(input.text).length }),
  }],
}
// After: handler input and output derive from the construction schemas.
const measure = {
  name: 'measure', description: 'Measure text',
  identity: { serviceName: 'text', action: 'measure', method: 'POST' },
  transports: ['CLI'], input, output,
  handler: ({ input }) => ({ size: input.text.length }),
} satisfies RuntimeToolExecutionWithOutput<typeof input, typeof output>
const nextConfig: CliInvokerConfig = { name: 'app', runtimeTools: [measure] }
```

For a shared MCP/AI tool, construct the definition with `defineRuntimeTool` from
`stitchkit/tools`, including its typed SDK `present` callbacks, then pass the returned value
to `runtimeTools`. Install the corresponding SDK peers for that integration. A CLI-only
consumer needs `stitchkit`, `zod` and its ordinary Node type tooling.

`RuntimeToolExecution` names the heterogeneous registration contract. Call a registered
operation through `createCli` or `createCliInvoker`; its erased handler input is `never`
because the managed runner owns schema validation before execution. For a managed void
definition, use `RuntimeToolDefinitionWithoutOutput<typeof input>`.

### MCP construction, state stores and delivery

**Who must act:** schema-dependent runtime tool literals written directly inside MCP mount
configuration, MCP presenters returning malformed content or metadata, custom `StateStore`
implementations, file-store consumers using retired lock
options, broadcast consumers reading `halt` or retrying unknown send outcomes, and consumers
that validate HTTP error envelopes with a closed schema. Applications collecting raw tool
causes from `console.error` must configure an internal tool hook sink.

MCP-only code can import the existing server factories from `stitchkit/tools/mcp` and
construct its schema-aware tool before heterogeneous registration:

```ts
import { buildMcpServer, type RuntimeMcpToolDefinitionWithOutput } from 'stitchkit/tools/mcp'
import { z } from 'zod'
const input = z.object({ value: z.number() })
const output = z.object({ doubled: z.number() })
// Before: runtimeTools: [{ input, output, handler, present }]
const double = {
  name: 'double', description: 'Double a number',
  identity: { serviceName: 'numbers', action: 'double', method: 'POST' },
  input, output,
  handler: ({ input }) => ({ doubled: input.value * 2 }),
  present: { mcp: ({ doubled }) => ({ content: [{ type: 'text', text: String(doubled) }] }) },
} satisfies RuntimeMcpToolDefinitionWithOutput<typeof input, typeof output>
const server = buildMcpServer({ serverInfo: { name: 'numbers', version: '1' }, services: [], runtimeTools: [double] })
```

Full MCP/AI integrations keep `defineRuntimeTool` from `stitchkit/tools`; those typed values
remain accepted by the MCP leaf and CLI. The leaf requires the MCP SDK and Zod, with no AI peer.

`RuntimeMcpPresentation` preserves the official SDK's required `content` and typed `_meta`
fields. A presenter returning `{}` must return `{ content: [] }`; text blocks require string
text, and metadata must be an object. `structuredContent` and `isError` remain framework-owned.
This restores SDK checks that an indexed mapped type previously erased.

Unexpected tool causes remain in `hooks.onToolError` and the `error` field of
`hooks.afterToolCall`. Protocol stderr carries safe errors. MCP resolver failures use those
same observers without executing the handler or its lifecycle again. HTTP's default
unexpected-error logging retains its behavior.

A custom state adapter's `update` must invoke `transition(current, context)` while it still
owns the serialized transaction. `context.assertHeld()` checks the actual transaction or lock
generation and refuses after completion, rollback or ownership loss. A no-op guard cannot
satisfy this contract. Existing transition callbacks may keep one parameter. For the owning
file adapter, replace `{ staleLockMs, retryMs, lockTimeoutMs }` with `{ lockTimeoutMs }`:
the remaining budget controls acquisition waiting, never expiry of a live transaction.
Unknown legacy PID locks and historical temporary files are preserved; recover them only
after independently proving their owner is gone.

Broadcast consumers change `report.halt.reason` checks to the closed `halt.kind` union:
`retry-after`, `transient`, `permanent` or `ambiguous`. A custom MTProto adapter can classify
an acknowledged flood refusal as `{ kind: 'retry-after', retryAfterMs: wait }`; the exact
provider wait is respected. A wait over `maxRetryDelayMs` halts with the recipient pending.
Unknown write outcome becomes `uncertain`; restarting the same broadcast does not send it
again. A retry classification must certify that the attempt did not apply the external effect.

HTTP errors gain optional boolean `error.retryable`; framed contract streams use the same
field. Update closed consumer schemas before producers declaring it. `false` on 502 and
`true` on 409 remain explicit recommendations through the remote tool path. An absent field
retains prior status-derived defaults; the field does not change the HTTP client's retry policy.
The existing seventh `ApiError` constructor argument remains `ErrorOptions`; retryability is
the new eighth argument.

Caller cancellation now reaches `implementRemote`'s existing HTTP call. Applications bind
signals to `createCli` / `createCliInvoker` and cooperative handlers observe `ctx.signal`.
`REQUEST_ABORTED` is nonretryable and exits 130. A disconnected caller does not prove that
an origin ignoring cancellation or an external provider stopped; keep resource leases until
that work actually completes.

## Released migration: 0.103.13

### Darwin native assets in JS distributions

**Who must act:** Bun builds that import `stitchkit/server`, `stitchkit/files` or
`stitchkit/process` (Linux-only server apps included) and use `--outfile`, copy only
`outputs[0]`, or package a single file; custom single-file/archive packagers and installers
delivering native process/files capabilities.
First affected publication: **0.103.13**, through **0.104.2**. It shipped as a patch; its
changed delivery graph requires this migration despite unchanged API signatures.

In those versions every Bun bundle that reaches the lock or process-identity code,
`stitchkit/server` included, carries both Darwin `.node` addons as extra outputs on every
operating system. `bun build --outfile` then fails with
`cannot write multiple output files without an output directory`, and `--outdir` writes the
addons next to a Linux artifact. Releases after 0.104.2 resolve the default loader at run time,
so these bundles are one JS file with no `.node` output again. The static loader exists only
in a build that uses the `stitchkit/files/packaging` plugin.

```sh
# Before: one JS file was assumed to be the entire distribution.
bun build src/native.ts --target=bun --outfile=dist/native.js
# After: retain every output, with its relative path.
bun build src/native.ts --target=bun --outdir=dist --entry-naming=native.js
```

For `Bun.build`, copy **all** `result.outputs`, not just the JS entry or `outputs[0]`.
A single-file JS distribution cannot embed a native `.node` addon automatically.
An archive may contain JS plus companion assets, materialized together before execution.
Custom output layout uses the evolving build-only packaging contract in the
[native IO guide](native-io.md#public-native-packaging).

Three deliveries have different rules: an ordinary npm install retains the package's
native assets; a JS distribution must ship its complete output graph; a Bun compiled
executable embeds the matching addon and may still use `--outfile`. In 0.103.13–0.104.2 a plain
`bun build` carries the addon without a plugin. Later releases load it from a bundle only when
the build uses `createNativePackaging` (`delivery: 'companion'` for JS, `'embedded'` for a
compiled executable). Without the plugin, Bun may still copy the addon's bytes into a compiled
executable, but the loader never uses them, so their presence proves nothing.

What an unpackaged bundle does depends on the release:

- **0.105.0–0.106.1:** the bundle carries the absolute path of the package on the build machine,
  because the loader read `__dirname`. It looks for the addon there, so it works only on that
  machine, and the path itself leaks into a distributed artifact. Rebuild with a later release.
- **0.107.0 and later:** no build path is in the artifact, and the first call that needs the
  addon reports the Darwin backend `unavailable` with stage `packaging`.

Only macOS is affected, and only process identity (`observeProcessInstance`,
`probeProcessOwner`), exclusive locks and contained Agent file operations load the addon. The
managed file boundary, atomic writes and the chunk spool never do. The
[native IO guide](native-io.md#libraries-with-a-zod-only-runtime) is the canonical recipe and
shows how to check an artifact by its loader without running it on a Mac. Check the resulting
artifact offline outside the build tree and `node_modules`, including process identity,
live-owner lock refusal, dead-owner recovery and contained IO. A missing or corrupt addon
remains `unavailable`, never evidence that an owner died.

### CLI: repeated options are refused

**Who must act:** wrappers, aliases and scripts that append `--json`, `--profile X` or an
application global to arguments the user may already have given, and anything that passes the
same global twice.
First affected publication: **0.103.13**. It shipped as a patch; the change in grammar needs
this migration.

A repeated option that is not an array field is an argument error:
`--json --json` and `--profile a --profile b` fail with `--json was passed 2 times`. Before
0.103.13 the last value won, for framework globals, application globals and repeated
`kind: 'other'` fields alike. Array fields, and untyped passthrough fields that keep their
raw-list grammar, still repeat.

```sh
# Before: a wrapper appended its default and the last value won.
mytool deploy --profile staging "$@" --profile production
# After: build the argument list once, so each option appears once.
mytool deploy --profile "${PROFILE:-production}" "$@"
```

Dotted leaves such as `--filter.name` follow the same rule as their parent field. Declare a
field as an array when repetition is meant.

## Released migration: 0.103.0

### Diagnostic journal startup preserves torn evidence and inspects archives

**Who must act:** operators using `maxFiles: 1` who can encounter a torn active
file, or whose retained files are unreadable by the writer. Clean single-file
journals continue to work; successful startup now requires read access to every
retained generation.

```ts
import { createDiagnosticJournal } from 'stitchkit/application/diagnostic-journal'

// Before: a torn active file could be discarded during startup.
await createDiagnosticJournal({ ...config, limits: { ...config.limits, maxFiles: 1 } })
// After: retain the torn file while the fresh writer starts in a new active file.
await createDiagnosticJournal({ ...config, limits: { ...config.limits, maxFiles: 2 } })
```

With single-file retention, a torn active file throws `DiagnosticJournalRecoveryError`
from `stitchkit/application`, carrying `recovery` observations and releasing its lock
without deleting evidence. Inspection I/O errors also fail startup and release the
lock; restore filesystem access rather than treating that failure as a bad JSON row.
Normal rotation retains the configured finite eviction policy.

For archive inspection, replace ad hoc line parsing with `readDiagnosticJournal`
from the same filesystem leaf. Handle its `frame | anomaly` stream explicitly;
missing files, permissions and unsafe paths still throw. See the
[journal guide](application-kernel.md#bounded-local-diagnostic-journal).

## Released migration: 0.102.0

### `view_file` receives an array, not an array encoded as text

**Who must act:** callers sending `paths` as a JSON-encoded array string, or
matching the former media-extension refusal for that input. Managed MCP,
Agent and CLI surfaces now reject it as `VALIDATION_ERROR` before IO; raw MCP
reports an input-validation error. Correct single paths and arrays need no change.

```ts
// Before
{ paths: '["image.png"]' }
// After
{ paths: ['image.png'] }
// One file may also be a string
{ paths: 'image.png' }
```

The same rule applies to an array element containing another encoded array.
Do not change generic string-union coercion: path strings remain strings.
A legitimate filename such as `[preview].PNG` is still accepted. Local
unsupported-extension errors now include the caller's path and extension;
match the error code rather than the former generic message.


## Released migration: 0.101.0

### `TelegramInitDataUser` is `TelegramUser`

**Who must act:** code that names the type `TelegramInitDataUser` from
`stitchkit/telegram`. The record is the same; its name now says it is any
Telegram user, since `parseTelegramUser(ctx.from)` returns it for a Bot API user
too.

```ts
// Before
import type { TelegramInitDataUser } from 'stitchkit/telegram'
function ensureAccount(user: TelegramInitDataUser) {}
// After
import type { TelegramUser } from 'stitchkit/telegram'
function ensureAccount(user: TelegramUser) {}
```

### `TELEGRAM_BOT_TOKEN_PATTERN` matches the secret half only

**Who must act:** code that uses `TELEGRAM_BOT_TOKEN_PATTERN` to find or cut a
whole token. It now matches what follows `<bot id>:`, so a masking replace keeps
the bot's id — `123456:[redacted]`. Masking needs nothing any more: `redact` and
every logger on it mask bot tokens by shape; remove the pattern from
`sensitiveUrlPatterns`, and use `redactTelegramBotToken(text)` for a string of
your own.

```ts
// Before
createJsonLogger({ sensitiveUrlPatterns: [TELEGRAM_BOT_TOKEN_PATTERN] })
text.replace(new RegExp(TELEGRAM_BOT_TOKEN_PATTERN.source, 'g'), '[redacted]')
// After
createJsonLogger({})
redactTelegramBotToken(text)
```

## Released migration: 0.100.0

### watch capacity and session/live/delivery adoption

**Who must act:** watch consumers exceeding 1024 hub sources, 1024 hub subscribers,
1024 client keys or 128 listeners per key. These previously unbounded collections
now refuse excess admission. Choose explicit positive finite limits, for example:

```ts
// Before: no hub-wide capacity bounds.
createWatchHub({ read, watchable });
// After: explicitly budget a larger workload.
createWatchHub({ read, watchable, maxSources: 4096, maxSubscribers: 4096 });
// Client limits are configured independently.
createWatchClient({ ...clientConfig, maxKeys: 2048, maxListenersPerKey: 256 });
```

The remaining steps apply only to applications opting into session lifetimes,
scoped watched reads, managed subscriptions or multi-action notification delivery.
Existing clients within the limits and single-send outboxes need no migration.

Replace local session generation counters with one `createSessionScope`; share it
with `createSessionCredentials`. Guard transport attempts, complete asynchronous
operations and final synchronous delivery. Route credential persistence through
one coordinator. Keep provider-specific error classification and bounded command
retry in the application. Coordination is per client instance.

Upgrade both watch endpoints before enabling session-scoped watches: strict older
servers reject the new optional `WatchKey.instance`. Server-verified scope controls
sharing; the client instance is only routing identity. Bind exact watched handles
to session-qualified cache keys. Existing delta/reconnect behavior stays in place.
For applications needing more than 1024 hub sources/subscribers or client keys, set
explicit finite capacity options. Enable a reconciliation interval when lost hints
must recover without a reconnect.

For multi-action outboxes, enqueue new items with a versioned delivery plan and
return small JSON receipts from `send`. Existing queued single-send items should
be drained before enabling a delivery executor on that queue, or migrated under
the store's atomic transition. When a new executor version ships, list the old
version's projection in `delivery.retiredVersions` until its queued items drain;
a plan version with no executor waits, reported to `onError` as
`NotificationPlanVersionError` (from 0.100.1).
Make projection idempotent. Provider idempotency/reconciliation remains necessary
for a crash between remote success and checkpoint. These APIs are available starting with 0.100.0.

### exclusive lock recovery

New lock and reclaim-guard records include `owner.process`: kernel boot identity,
process birth token and namespace. `readDiagnosticJournalLockDiagnosis(error)`
adds `identity` to distinguish matched lifetime evidence, PID reuse, a different
boot, an absent PID, a legacy record or unavailable identity. Legacy `alive` only
means the PID is present; it does not prove that the recorded writer still exists.

**Who must act:** deployments recovering a legacy lock with a reused live PID,
or bundling file-lock consumers into a standalone Darwin executable. Legacy
records cannot safely infer their missing boot/start identity from `acquiredAt`.
Stop all writers to that resource, verify exclusive ownership, preserve the old
lock for incident evidence outside the active lock path, and restart with the
new package. Never delete a lock merely because it is old. New acquisitions
write the modern record; no journal data migration is needed.

Darwin distributions must retain the package's architecture-matched native
`.node` asset for process birth measurement, as for contained filesystem access.
If native/proc identity cannot be read, new locks explicitly record null and
recovery refuses rather than treating unknown ownership as death. From 0.100.1 a
Linux kernel without time namespaces (before 5.6) records the PID namespace alone
instead of null, so its locks recover like any other. Existing
`refuse` policy and the separately configured ownerless-file grace are unchanged.

## Released migration: 0.99.0

### structural alternatives in flattened tool schemas

**Who must act:** applications using `flattenUnionInput: true` with schema
walkers, snapshots or provider restrictions that assume there is no nested
`anyOf`. Applications without that assumption need only update the dependency.

Colliding object/array fields retain their complete structural alternatives:

```ts
// Before: loses both field vocabulary and array items.
{ type: ['object', 'array'] }
// After: structural alternatives live inside the property schema.
{ anyOf: [
  { type: 'array', items: {
    type: 'object', properties: { id: { type: 'string' } }, required: ['id'],
  } },
  { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
] }
```

Alternatives come in kind order, independent of variant order. The same shape
covers every collision of different kinds, scalars included: `string` against
`string[]` becomes `{ anyOf: [{ type: 'array', items: { type: 'string' } }, { type:
'string' }] }`. A nullable field keeps `null` in each alternative's `type`, and
differing nested object unions remain nested `anyOf` inside the alternatives. Update
snapshots to this order.

Traverse each nested alternative when inspecting schemas and regenerate schema
snapshots. Verify the actual manifest with the chosen provider. Keep flatten
enabled when a top-level discriminated union needs to be advertised as an
object; do not erase `items` or introduce consumer-specific schema patches.
The root object, discriminator enum, requiredness hints and strict runtime
contract validation are unchanged. See ADR 0205.

## Released migration: 0.98.0

### automatic stdin availability

**Who must act:** CLI applications or scripts relying on automatic stdin routing
from a producer that can take more than 250 ms to write its first byte.

Automatic routing now probes for the first byte for 250 ms. An empty open pipe
leaves the required field unset and normal validation reports its name. Once
data arrives, the entire stream is read until EOF without a total deadline.

```sh
# before: may now fail if the producer starts late
slow-producer | myapp generate
# after: provide the value explicitly after the producer completes
myapp generate --prompt "$(slow-producer)"
```

For large input that should stay in a pipe, supply a `CliConfig.stdin` reader
that waits for the producer and EOF; this existing hook is not wrapped in the
availability probe. A custom reader owns its limits and error handling.
`-` remains literal data. TTY and empty EOF produce ordinary validation errors;
explicit arguments skip stdin. JSONL stream/batch commands, MCP/serve and
long-running handlers have no new deadline. See ADR 0203.

## Released migration: 0.97.0

### schedule delivery

**Who must act:** consumers of `createAgentScheduleService`, exhaustive switches on
`AgentSchedule.state`, and operators opening existing agent-runtime SQLite stores.

- Stop old scheduler processes and back up SQLite before startup. The store migrates
  transactionally to v4; old binaries cannot open it. Rollback uses the backup.
- Handle `failed` as a terminal schedule state. To refuse future delivery (including
  recurring delivery), return `{ status: 'terminal', reason: 'destination closed' }`.
  The occurrence remains unadvanced; `schedule/failed` carries `terminal: true`.
- A throw or `{ status: 'retry', reason: 'temporarily unavailable' }` retries the same
  key after 1, 2, 4, 8, 16, 32, then 60 seconds. `nextAt` remains the original due time;
  `retryAt`, `attempts` and `lastError` expose retry diagnostics. Success clears them.
- Resolve `void` only after durable consumer admission. Honor the supplied `signal`:
  dispatch has a 30-second deadline and a 60-second lease. Durable deduplication by
  `idempotencyKey` is required even after abort or crash; do not implement sleeps in dispatch.
- Stale/cancelled attempts emit no `schedule/fired` or `schedule/late`. Observe the
  cancellation event instead of relying on a synthetic cancelled firing.

```ts
// before
async function dispatch(request) {
  if (await destinationClosed(request.conversationId)) throw new Error('closed')
  await admit(request)
}
// after: use this callback as createAgentScheduleService({ dispatch, ... })
async function dispatch(request) {
  if (await destinationClosed(request.conversationId)) {
    return { status: 'terminal', reason: 'destination closed' }
  }
  await admit({ ...request, signal: request.signal }) // durably deduplicates idempotencyKey
}
```

## Released migration: 0.96.0

### resource-context-admission

One breaking change in `stitchkit/application`: `ManagedResourceContext` gains a
required `admission`. Every context the kernel hands a resource already carries
it; only a context built by hand needs it.

1. **Give a hand-built resource context an `admission`.** **Who must act:** a
   project whose tests call a resource's phase directly with a context object
   they wrote themselves (`resource.close?.({ applicationId, signal, … })`).
   The type checker names each one:

   ```ts
   // before
   await resource.close?.({ applicationId: 'test', signal, now, reportHealth, use })
   // after
   await resource.close?.({
     applicationId: 'test',
     signal,
     now,
     reportHealth,
     use,
     admission: { acquire: () => null, acquireWhenAccepting: () => new Promise(() => {}) },
   })
   ```

   A test that needs real admission starts the resource inside
   `createApplication` instead.

2. **Nothing to do for grammY polling, but know what changed.** **Who must
   act:** nobody. `grammyPollingResource` now admits updates by batch: it does
   not fetch while the application is not accepting, and finishes the batch in
   hand before `bot.stop()`. A project that wrote its own `getUpdates`
   transformer for this (waiting on `app.admission` before returning a batch)
   deletes it; keeping both waits twice and is harmless.

## Released migration: 0.95.0

One breaking change in `stitchkit/application`: the process lifecycle ledger
counts downtime as the window nobody answered in, and gains the `draining`
phase and the `startup-failed` outcome. A ledger file written by an earlier
version loads unchanged — the new `unavailableAt` reads as `null`.

1. **Read downtime from the ready fact.** **Who must act:** a project that
   reads `downtimeMs` from a `started` fact. It is gone from `StartFact`; the
   number it carried is `processGapMs`. The downtime now arrives with the new
   run's readiness:

   ```ts
   // before
   ledger.subscribe((fact) => {
     if (fact.type === 'started') report(fact.previousExit, fact.downtimeMs);
   });
   // after
   ledger.subscribe((fact) => {
     if (fact.type === 'started') previousExit = fact.previousExit;
     if (fact.type === 'ready') report(previousExit, fact.downtimeMs);
   });
   ```

2. **Handle the new values.** **Who must act:** a project that switches
   exhaustively over `LifecycleTermination` (new: `draining`,
   `startup-failed`), `PreviousExit` (new: `startup-failed`) or
   `ProcessLifecycleFact` (new: `DrainingFact`, `type: 'draining'`). The type
   checker names each switch. An open run is `active` or `draining`; a check
   written as `termination === 'active'` to mean "still running" becomes
   `termination === 'active' || termination === 'draining'`.
   `TransitionReadyInput` is renamed `TransitionRunInput` — the same fields,
   now also taken by `transitionProcessDraining`; rename the import.

3. **Record the drain and the readiness when driving the ledger by hand.**
   **Who must act:** only a project that calls `createProcessLifecycleLedger`
   methods itself instead of mounting `lifecycleLedgerResource`. Call
   `recordDraining()` where the application stops admitting work, before it
   drains; without it downtime is counted from the recorded stop. Call
   `recordReady()` when the run serves; a run stopped without it now ends
   `startup-failed`, not `clean`.

## Released migration: 0.94.0

One breaking minor that consolidates: tool options move into one group, and
names that were exported from two entrypoints keep only their owner. Every step
is an edit a type checker or `defineContract` points at; the few behaviour
changes that need no edit are under Changed and Fixed in the changelog.

1. **Move endpoint tool options into `tool`.** **Who must act:** every project
   with an endpoint that sets `toolName`, `ui`, `annotations` or `mcp`. Run the
   codemod from a checkout of this repository, then typecheck:

   ```bash
   bun packages/core/scripts/codemod-tool-group.ts --check path/to/your/src   # list
   bun packages/core/scripts/codemod-tool-group.ts path/to/your/src           # rewrite
   ```

   ```ts
   // before
   { method: 'GET', path: '/', desc: 'List', toolName: 'user_list', mcp: { inputRequired } }
   // after
   { method: 'GET', path: '/', desc: 'List', tool: { name: 'user_list', mcp: { inputRequired } } }
   ```

   The codemod leaves two kinds of endpoint for a person and prints where: one
   built with a spread (`{ ...base, toolName }`), and one exposed on HTTP only,
   whose tool options never reached a tool — delete them there. Anything left
   over fails at startup, by name — a key moved into the group under its old
   name (`tool: { toolName }`) included:

   ```text
   Contract "users": endpoint "list" sets `toolName` — tool options live in `tool` since 0.94.0: use tool.name
   ```

   `expose` does not move. `MethodDef` — what hooks and runtime tools see — keeps
   `toolName`, `ui`, `annotations` and `mcp` at the top level, so hook code does
   not change. A tool view is declared only with `withToolView`, which now puts
   it in `tool.view`.

2. **Change imports of moved names.** **Who must act:** projects importing any
   of these; the compiler lists every site.

   | Name | From | To |
   |---|---|---|
   | `RuntimeToolTransport`, `ToolSurfaceTransport`, `ToolInvokerTransport` | `stitchkit/tools`, `stitchkit/tools/invoker`, `stitchkit/tools/connections` | `ToolTransport` from `stitchkit/contract` |
   | `createCli`, `defineCliCommand`, `CliConfig`, `CliSurfaceSource`, `CliPresentationPolicyConfig`, `CliWaitConfig`, `ExitCodeMap`, `CliCommand*` | `stitchkit/tools` | `stitchkit/cli` |
   | `parseSSE`, `ParseSSEOptions` | `stitchkit/server` | `stitchkit` |
   | `runAgentStoreConformance`, `AgentStoreConformance*`, `createAgentRace*`, `AgentRace*` | `stitchkit/testing` | `stitchkit/agent-runtime/testing` |
   | `createLocalStepDurability`, `LocalStepDurability`, `LocalStepDurabilityOptions`, `StepDurabilityLedger` | `stitchkit/agent-runtime` | `stitchkit/tools` |

3. **Regenerate a surface snapshot only if it reports drift.** **Who must act:**
   a project whose committed snapshot has an object with integer-like keys
   (`"9"`, `"10"`) — they are now sorted like every other key. Every other
   snapshot, CLI manifest signature and agent-store archive is byte-identical.

## Released migration: 0.93.0

1. **Regenerate every committed surface snapshot, once.** `manifestVersion` is
   `3` and each operation row gained `mcp` — the rounds it declares before it
   runs. Most rows get `null`, so the first diff is large and mechanical.
   **Who must act:** anyone with a committed snapshot. A snapshot on the older
   version is refused by name rather than failing a schema literal:

   ```text
   Surface snapshot is manifestVersion 2; this build writes 3. Regenerate it
   and review the diff — the format changed, so the first regeneration is
   expected to be large.
   ```

   ```ts
   // before — a declared round left no trace, so declaring or removing one
   // passed review invisibly
   manifest.operations[0]
   // after
   manifest.operations[0].mcp
   // null | { inputRequired: [{ key, message, schema }] }
   //      | { inputRequired: 'resolved-per-call' }
   ```

   A project that kept its own test for "declared `inputRequired` implies a
   configured state key" can drop it: the snapshot holds that link now.

2. **Nothing else to do.** Native commands that declare `output` became
   invokable in process; a name that answered `NOT_FOUND` from
   `createCliInvoker` in 0.92.0 may now resolve. If an application relied on
   native commands being unreachable there, stop passing them to the invoker.

## Released migration: 0.92.0

1. **`RequestEvent.method`, `path` and `statusCode` are optional.** Work that did
   not arrive over a transport now records their **absence** instead of inventing
   values — a background loop used to write `method: 'AGENT'`, which is not a
   verb. **Who must act:** anyone whose `RequestEventSinkConfig.write` puts these
   into NOT NULL columns, or whose filter reads `event.method`.

   ```ts
   // before
   write: (event) => db.audit.create({ data: { method: event.method, path: event.path, status: event.statusCode } })
   // after — a job has none of the three; `kind` says which kind of row it is
   write: (event) => db.audit.create({ data: {
     kind: event.kind,
     name: event.name ?? null,
     method: event.method ?? null,
     path: event.path ?? null,
     status: event.statusCode ?? null,
   } })
   ```

   A filter written as `event.method !== 'GET'` keeps jobs (`undefined !== 'GET'`),
   which is usually what you want. To exclude them deliberately:
   `event.kind === 'request' && event.method !== 'GET'`.

2. **`applyCliUpdate` needs the manifest when given a trust root.** The signature
   covers the manifest and every asset digest together, so an asset alone cannot
   be verified. **Who must act:** only callers adopting signature verification;
   the unsigned call is unchanged.

   ```ts
   // before
   await applyCliUpdate({ asset })
   // after
   await applyCliUpdate({ asset, manifest: check.manifest, trust })
   ```

3. **An MCP continuation minted before this release is refused once.** The signed
   round state now carries a fingerprint of the question plan, checked on every
   round, so a plan that moved between rounds is a refusal rather than a
   different question asked under the previous one's key. A conversation already
   in flight at deploy time has no fingerprint and gets
   `INVALID_REQUEST_STATE`; the host re-asks and the second attempt succeeds.
   **Who must act:** nobody — but expect a small number of these in the minutes
   after a deploy, and do not read them as tampering.

## Released migration: 0.91.0

1. `STITCH_ERROR_STATUS` gained `NOT_IMPLEMENTED` (501). An **exhaustive** error
   vocabulary must name it — without the row `defineErrors({ mapping: { exhaustive:
   true } })` stops compiling and then throws at startup. Nothing else in this
   release requires action.

   ```ts
   // before
   map: { …, WAIT_TIMEOUT: 'timeout' }
   // after
   map: { …, NOT_IMPLEMENTED: 'not_implemented', WAIT_TIMEOUT: 'timeout' }
   ```

   The code is thrown only by the new dev-only `onMissingHandler: 'stub'` policy;
   a vocabulary that is not exhaustive is unaffected.

## Released migration: 0.90.0

1. `stitchkit.watch.value` is a discriminated union on `kind` — `full`, `delta`,
   `unchanged` — and every frame carries `fingerprint`. **Both ends must come from
   the same major.** A client older than this release reads a `delta` frame as a
   value of `undefined`, silently; upgrade the hub and the pages that talk to it
   together, or set `deltaMemoryBytes: 0` on the hub until they are.

   Applications using `createWatchClient` need no code change: it rebuilds the
   value and hands the listener the whole answer as before. Code that reads
   `WatchValueFrame.value` directly — a hand-written subscriber, a test double —
   narrows on `kind` first.

   ```ts
   // before: frame.value
   // after:
   if (frame.kind === 'full') hold(frame.value);
   else if (frame.kind === 'delta') hold(applyWatchDelta(held, frame.delta));
   // 'unchanged' leaves what you hold standing
   ```

2. `AttachedWatcher.open` takes an optional third argument, `have`. A custom
   server binding that forwards `stitchkit.watch.open` should pass the payload's
   `have` through; omitting it costs a whole value on every reconnection and is
   otherwise harmless.

## Released migration: 0.89.0

1. Custom `AgentRuntimeStore` adapters implement `seedConversationInput`; custom
   `AgentRuntimeStoreDriver` adapters implement `seeds.load` and `seeds.create` together
   with atomic, ordered history insertion. Use the maintained Prisma example and run
   `runAgentStoreConformance` against the adapter. Built-in memory and SQLite
   stores already implement the contract; SQLite migrates to schema version 3.
2. OpenRouter usage normalization consumes each completed SDK step's `usage`, including
   `raw`, rather than aggregate usage. Missing counters stay `unavailable`.

   ```ts
   // before: normalizeOpenRouterUsage(await result.usage, metadata)
   // after:
   for (const step of await result.steps) {
     const usage = normalizeOpenRouterUsage(step.usage, step.providerMetadata);
     // Persist the step's measured usage with its provenance.
   }
   ```

3. Durable step bodies return lossless JSON. Convert dates explicitly, reject invalid
   numbers upstream, and return `null` after an effect-only operation.

   ```ts
   await context.step('send', async () => {
     await sendIdempotently();
     return null;
   });
   ```

   First execution, replay and concurrent callers receive detached values. Persistence
   does not make external effects transactional; the host retains idempotency and recovery.


How to move a consuming project from one stitchkit version to another — including
across many versions at once (a project frozen on an old version, then jumped
forward). The process is mechanical: stitchkit marks every breaking change in one
place and one format, so you can recover the full migration from the version diff.

## The one rule that makes this work

A release that breaks a public API leads its `CHANGELOG.md` entry with a
**`### ⚠️ Breaking changes`** section (exact heading), each item carrying a
**before → after** snippet. A version with **no** such section is **purely
additive** — adopting it changes nothing in your code. (See
[`AGENTS.md` → Breaking changes](../../AGENTS.md).) So the list is recoverable
mechanically, and the package recovers it for you:

```bash
bunx stitchkit@latest upgrade    # or: npx stitchkit@latest upgrade
```

Run it inside the project that depends on stitchkit. It reads your installed
version out of `node_modules`, reads the changelog **shipped inside the
package**, and prints every breaking section your range crosses, oldest first,
each with its **Who must act** line — the list this guide's migrations expand
on — and then the fixes of that range that name what they touch. Nothing to clone, nothing to be told: `--from` / `--to` override either end
of the range if you want a different one.

A build made before its release, such as `1.2.0-rc.1`, is a target too: the changes that are not
released yet are listed under its version.

So upgrading is: read the `### ⚠️ Breaking changes` of every version *above* your
current one *up to* your target, and apply each snippet.

### Does an item touch your project?

Every breaking item since 0.104.0 carries one machine line, `**Affects:**`, naming what it changes
in a form that is read without guessing from prose:

```md
**Affects:** `stitchkit/files/packaging` createNativePackaging(delivery: 'embedded')
**Affects:** `stitchkit/contract`, `stitchkit/server` AppError; `stitchkit` ApiError
**Affects:** `stitchkit/process` behaviour
**Affects:** `stitchkit/agent-runtime/harness-tools` *
```

Targets are separated by `; `. Each starts with one or more backticked entrypoints, then lists the
exports it changes (an optional parenthesised qualifier names the option or member), or says
`behaviour` for a change of semantics no import name reveals, or `*` for every import of a removed
entrypoint. `stitchkit upgrade` reads your project's imports (`--cwd`, default `.`; TypeScript, JavaScript,
Vue and Svelte files; not `node_modules`, and not a `dist`, `build`, `out` or `coverage` folder
beside a `package.json`, which is build output) and gives each item one verdict:

- **affects this project** — with every `path:line` that imports a named export, or a namespace;
- **not used here** — nothing imported matches;
- **behavioural — check by hand** — with the files that import the entrypoint;
- **not declared — check by hand** — an item from before the line existed, with the files that
  import the entrypoints it leads with.

A fix that names what it touches gets the same verdicts. Since 0.110.7 every `### Fixed` item that
leads with an entrypoint carries the `**Affects:**` line, and `upgrade` prints them in a second
section, **Fixes that touch this project** (`fixes` in `--json`): a fix to `runNativeCommand` is
listed with the `path:line` that imports it, or as *not used here*. Fixes of earlier releases that
carry no line are not judged; one line counts them (`fixesWithoutAffects` in `--json`).

`--json` prints the same verdicts per item for a CI step. The scan reads static `import` and
`export … from` declarations, bare imports and `import()` / `require()` of a literal specifier; a
specifier built at run time is invisible to it, and so is a file of another kind (`.astro`,
`.mdx`). A directory or file the process may not read is
listed under **Not scanned** (`unscanned` in `--json`) instead of ending the plan: the verdicts do
not cover it.

## Released migration: 0.88.0

Two mechanical edits, and only if your project builds these values rather than only reading them.

A completed step event now carries the provider's response identity, and the field is required:

```ts
// before
{ type: 'step-finished', step: 0, usage }

// after
{ type: 'step-finished', step: 0, usage, response: { id: generationId } }
```

Every event the runtime emits already has it, so a sink that only reads them needs no change. A
fixture, a test double or a pipeline that re-validates events persisted by an earlier version does:
give the older records a response identity, or keep parsing them with the schema they were written
under.

If you implement the whole `AgentRuntime` interface — usually a mock — add the new method:

```ts
// before
const fake: AgentRuntime = { submit, interrupt, recover, close }

// after
const fake: AgentRuntime = { submit, interrupt, abandon, recover, close }
```

No data migration is involved, and nothing in the store changes shape.

## Released migration: 0.87.0

Only if your project implements `AgentConversationReader` itself. A message page
now names which of its messages compaction removed:

```ts
// before
return { items, ...(nextCursor && { nextCursor }) }

// after
return { items, compacted: [], ...(nextCursor && { nextCursor }) }
```

An empty array is the honest answer for a reader that pages only the active
history; it is what the SQLite reader returns unless the caller asks for
`includeCompacted`. Calling the reader needs no change, and no data migration is
involved.

## Released migration: 0.86.0

Only if you branch on `AgentTerminalReason` or show it to a person. Three
failures that used to arrive as `provider_failure` now arrive as themselves:

```ts
// before
if (run.terminalReason === 'provider_failure') showOutage()

// after
switch (run.terminalReason) {
  case 'provider_failure':
    showOutage()
    break
  case 'storage_conflict':
    // Another writer took this run's revision, or the store refused the write.
    retryOrReport()
    break
  case 'output_rejected':
    // Your own `protocol.acceptTerminal` refused the finished message.
    reportRejectedAnswer()
    break
  case 'runtime_failure':
    // The runtime, or a check the SDK ran on what it was handed, failed
    // before the provider was reached.
    reportInternal()
    break
}
```

A run that never reached the provider can no longer report `provider_failure`,
so an alert keyed on that value stops firing for causes that were never the
provider's.

If you implement `AgentRuntimeStore` directly, add the event-ledger surface:

```ts
const store: AgentRuntimeStore = {
  // existing normalized operations
  appendEvent,
  readEvents,
  exportConversation,
  importConversation,
}
```

If you implement an `AgentRuntimeStoreDriver` (Prisma, Postgres, any external
database), the ledger is yours to keep: `events` is a required member, and it
needs a table.

```ts
// before
const driver: AgentRuntimeStoreDriver<Tx> = { transaction, head, runs, admissions, history, scanRecoverable }

// after
const driver: AgentRuntimeStoreDriver<Tx> = {
  transaction, head, runs, admissions, history, scanRecoverable,
  events: {
    // One row per event; `seq` is per conversation, starts at 1, and is
    // assigned inside the caller's transaction so concurrent appends cannot
    // share or skip a number.
    append: async (tx, draft) => {
      // Two transactions that both read max(seq) and both insert max + 1
      // collide on the primary key; under SERIALIZABLE the snapshot predates
      // any lock you take here. Treat a unique violation on this table as a
      // serialization conflict and re-run the whole transaction — see
      // `runTransaction` in examples/agent-store-prisma/adapter.ts.
      const seq = (await tx.event.aggregate({ _max: { seq: true }, where: { conversationId: draft.conversationId } }))._max.seq ?? 0
      await tx.event.create({ data: { ...draft, seq: seq + 1, payload: JSON.stringify(draft.payload) } })
      return { ...draft, seq: seq + 1 }
    },
    // Ordered by `seq`, bounded by `fromSeq`/`toSeq`/`limit`; `nextSeq` when
    // more remain.
    list: async (tx, input) => { /* see examples/agent-store-prisma/adapter.ts */ },
  },
}
```

The table carries `eventId` (unique), `conversationId`, `seq`, `schemaVersion`,
`kind`, `occurredAt`, `ignorable` and `payload`. `runAgentStoreConformance`
from `stitchkit/testing` now exercises it — contiguous `seq` under twenty
concurrent appends, bounded reads, the `ignorable` flag, a byte-stable export
— so run it against your driver before deploying. Expect one more insert per
run operation (`runtime/transition`) and one per model step
(`provider/request`) on the hot path; there is no opt-out.

If you operate a built-in SQLite store file:

1. Back the file up. The first open by 0.86.0 migrates it to schema 2 in one
   transaction and there is no way back: a 0.85.x package refuses a migrated
   file with `Unsupported StitchKit agent-runtime SQLite schema version 2`.
2. Check the build for FTS5 before deploying:

   ```sql
   SELECT sqlite_compileoption_used('ENABLE_FTS5');
   ```

   A build without it is refused at open with `requires FTS5 support`. On the
   machine this was verified, Bun 1.3 `bun:sqlite` and Node 24.18 `node:sqlite`
   both carry it; verify your own build rather than assuming — the table of
   supported runtimes says Node ≥ 22.5, and FTS5 there is not verified here.
3. Know what the migration wrote. Each existing conversation becomes one
   `runtime/baseline` event at `seq 1`, dated when the migration ran, with
   `asOf` inside the payload naming the last message it describes. Event
   search and projections address that conversation's pre-migration history as
   one snapshot at `seq 1`; event-level precision begins with the first event
   after the migration.

If you subscribe to `AgentRuntimeEvent` and switch over `event.type`
exhaustively, add the transient `attempt-reset` case — drop the run's
transient text — or the reducer stops compiling; a reducer that ignores it
keeps a failed attempt's partial text on screen.

New in this release, not a migration: child runs cascade only when the manager
is given to the runtime —
`createAgentRuntime({ ...config, children: createSqliteAgentChildManager({ sqlite, spawn }) })`
— and the SQLite companions take the store handle (`{ sqlite }`), whose
`database` and `transaction` they share.

## Released migration: 0.85.0

Only if you implement `AgentRuntimeStore` directly. Add the new durable
operation mutation beside the existing run mutations:

```ts
// before
const store: AgentRuntimeStore = {
  checkpointRunAssistant,
  commitRunTerminal,
  // ...
}

// after
const store: AgentRuntimeStore = {
  checkpointRunAssistant,
  recordRunOperation,
  commitRunTerminal,
  // ...
}
```

It must atomically replace `AgentRun.lastOperation`, increment the run revision
and conversation snapshot version, and enforce the supplied owner, fencing
token and expected revision. Adapters built with `createAgentRuntimeStore`
already receive the reference implementation; no driver method is added.

## What your range does, and does not, do for you

A caret range (`"stitchkit": "^0.71.0"`) is a real gate: it resolves `< 0.72.0`,
so a plain `install` picks up every patch — fixes, new API, no code changes —
and **never** crosses a minor. Crossing one is always something you chose.

**An exact pin (`"stitchkit": "0.71.0"`) is a different arrangement, and it is
easy to mistake for a safer version of the same one.** It does not opt you out
of breaking changes; it opts you out of *every* change, patches included. No
install will move you, nothing will warn you, and the gap grows quietly — a
project pinned exactly for a few months is typically several minors behind and
has had no signal at all that this is so. That is a legitimate choice, but it
makes one thing your job rather than the resolver's:

- **Check deliberately.** `npm view stitchkit version` against your pin, on
  whatever cadence suits the project. Nothing else will raise it.
- **Then upgrade across the whole gap at once**, exactly as below: apply the
  `### ⚠️ Breaking changes` of every version above your pin up to your target,
  in order. A pin held across four minors is four migrations, not one, and
  three of them may be a single snippet each.

The mechanical part is identical either way. Only the *noticing* differs, and an
exact pin moves it onto you.

## Released migration: 0.84.0

Only if you call `createAgentCodingTools`.

```bash
rg -n "createAgentCodingTools"
```

**1. Backslashes are refused.** If anything in your system hands the tools a Windows-style path,
it now gets `FORBIDDEN`. Convert to `/` at the boundary:

```ts
// before: read_file({ path: 'src\\index.ts' })   // reached openat as two segments
// after:  read_file({ path: 'src/index.ts' })
```

This is the half that matters most: until now a backslash bypassed your **required**
`authorize({ operation, path })` callback, not just `authorizePath`. A rule denying
`credentials/token.txt` refused that spelling and served — and overwrote — the same file spelled
`credentials\token.txt`. If your policy denies specific files, re-read your audit logs for
backslash spellings.

**2. Denying a directory now denies everything under it — and a policy must admit every directory
on the way to a file**, the way POSIX needs `+x` on each directory in a path.

If your policy is a DENY-list, it now does what it read as:

```ts
authorizePath: ({ path }) => path !== 'credentials'
// before: hid `credentials` from glob, served `credentials/token.txt` to read_file
// after:  refuses `credentials/token.txt`, `credentials/nested/deep.txt` and writes under it
```

If you relied on the old behaviour — a directory hidden from discovery but readable directly — you
were relying on a defect, and the two halves of one callback disagreeing. Name the paths you
actually want reachable instead.

If your policy is an ALLOW-list, widen it to the directories it leads through, or nothing under
them is reachable:

```ts
// before: allowed src/index.ts, because only the leaf was ever asked
authorizePath: ({ path }) => path.startsWith('src/')
// after: `src` itself is asked first and refused, so the file is refused too
authorizePath: ({ path }) => path === 'src' || path.startsWith('src/')
```

The workspace root is not asked about — it is the boundary the tools already own.

**3. The policy is called more often.** A path of depth N costs N+1 calls (`.`, then each ancestor,
then the leaf), outermost first, stopping at the first refusal. A policy that logs or meters will
see a different sequence, and will no longer see the leaf once an ancestor has refused.

## Released migration: 0.83.0

Two things, both mechanical, and only if you touch an observability sink.

```bash
rg -n "createObservability|createApplicationEventSink|createApplicationSnapshotSink|createAgentRuntimeEventSink|createAgentObservability"
```

**1. `flush()` returns `Promise<boolean>`.** `await sink.flush()` needs no
change. Only a declared type does:

```ts
// before
const flushAudit: () => Promise<void> = observability.flush
// after
const flushAudit: () => Promise<boolean> = observability.flush
```

**2. `ObservabilityDrainReport` carries `drained`.** The framework builds it, so
reading code is unchanged. A hand-built report — a test double, or one persisted
and re-parsed through `ObservabilityDrainReportSchema` — needs the field:

```ts
// before
{ request, tools, total, durationMs }
// after
{ request, tools, total, durationMs, drained: true }
```

Then take the thing this release exists for. Every drain now accepts
`{ timeoutMs?, signal? }`, so a shutdown can give the audit drain the same
deadline it gives every other step:

```ts
const report = await observability.close({ timeoutMs: 5_000 })
if (!report.drained) {
  logger.warn('audit drain incomplete', {
    unwritten: report.total.received - report.total.filtered - report.total.completed,
  })
}
```

The bound ends the **waiting**, not the writes: a sink's `write` is handed no
cancellation, so an outstanding one keeps running against whatever you close
next. Racing `close()` against your own timer looks equivalent and is not — it
discards the report along with the wait.

## Released migration: 0.82.0

One thing, and only if you mount MCP or agent tools from a `createTrackingContract` contract.

```bash
rg -n "createTrackingContract"
```

The event ingest (`track`, `POST /events`) is now `expose: ['HTTP']`, which is
what its sibling `bootstrap` always declared. Before, it declared nothing — and
an endpoint with no `expose` is a tool on MCP and AGENT by default, so the
mounted surface carried a `track_<prefix>` tool. Since this contract is built
inside the framework, an application that had made every tool opt-in for the
endpoints *it* authors could not have opted this one out.

**If you pin a tool-surface digest or count**, it moves by one; re-record it.
**If you assert on tool names**, `track_<prefix>` is gone. **If nothing in your
project mounts tools from this contract**, there is nothing to do — the HTTP
routes, the client and the schemas are unchanged.

Un-declaring the tool was never the intent, so there is no option to keep it. If
an agent in your system genuinely needs to record something, give it your own
endpoint with your own schema: the browser ingest trusts a client-minted event
id and a visit lease, and an agent holds neither.

## Released migration: 0.81.0

**Path literals own string params.**

An endpoint whose path contains `:id` or a terminal `*rest` no longer needs a
duplicate `params: z.object({ …string() })` declaration. Remove schemas that do
nothing beyond repeating path names:

```ts
// before
{ path: '/projects/:projectId/*filePath',
  params: z.object({ projectId: z.string(), filePath: z.string() }) }

// after
{ path: '/projects/:projectId/*filePath' }
```

Keep an explicit schema when it validates or coerces. It must cover every name
in the path — an explicit schema that misses one now fails at `defineContract`
with the path and the missing field named. Client calls and handler contexts
infer the string fields from the literal, so a call that omitted one becomes a
compile error instead of building a URL with an unresolved segment. Measured
across three consuming applications before release (373 endpoints with path
segments), no explicit schema missed a field: the migration is deleting
schemas that only repeated the path, or nothing.

## Released migration: 0.80.0

One thing, and only if you parse an async-operation snapshot.

```bash
rg -n "createAsyncOperationSnapshotSchema"
```

`progress` on a parsed snapshot used to be `unknown`. The factory built its
object shapes with a conditional spread, and the narrowing inside it widened
your schema back to a bare `ZodType`, so the emitted declaration threw the type
argument away. It is now the output of the schema you configured.

```ts
const schema = createAsyncOperationSnapshotSchema({
  progress: z.object({ done: z.number(), total: z.number() }),
  failure: z.object({ code: z.string() }),
})
const snap = schema.parse(body)
if (snap.phase === 'running') {
  // before: `snap.progress` was `unknown` — this needed a cast or a narrow
  // after:  it is `{ done: number; total: number } | undefined`
  console.log(snap.progress?.done)
}
```

**If you cast it**, delete the cast — it was working around the erased type.
**If you assigned something else to it**, the compiler now refuses, and it was
already a value the schema rejected at run time.

**If you pass explicit type arguments**, the no-progress form takes one now, not
two: the factory is two overloads. Pass none.

```ts
// before: createAsyncOperationSnapshotSchema<undefined, typeof Failure>({ failure: Failure })
// after:  createAsyncOperationSnapshotSchema({ failure: Failure })
```

Nothing about parsing moves. A snapshot configured without `progress` still
strips an unexpected `progress` rather than refusing it — that behaviour is why
this is overloads and not one normalised key.

**If you compile with `skipLibCheck: false`**, this is also the release that
makes `stitchkit/tools/contract` compile at all: it carried five `TS2344`
errors, one per phase, from the same conditional spread.

## Released migration: 0.79.0

One thing, and only if you assert on the whole snapshot.

```bash
rg -n "getSnapshot\(\)|projectApplicationStatus|status\(\)" --glob '*.test.ts' --glob '*.spec.ts'
```

`ApplicationSnapshot` and `ApplicationStatusProjection` each gained a
`restarting` field — ids in the snapshot, a count in the projection. A reader
that names the fields it wants is unaffected. A test that compares the whole
object with `toEqual` fails until it adds the field:

```ts
// before
expect(body).toEqual({ id, lifecycle: 'ready', /* … */ resources: { total: 1, ready: 1, degraded: 0, failed: 0 } })
// after
expect(body).toEqual({ id, lifecycle: 'ready', /* … */ resources: { total: 1, ready: 1, degraded: 0, failed: 0 }, restarting: 0 })
```

It is zero except while a restart is running, and then it names the subtree being
replaced. That is the point: a snapshot taken mid-restart used to be
indistinguishable from a resource that had failed on its own, so a dashboard read
a planned replacement as an outage.

**If you watch a hub across a restart**, nothing to change, but the behaviour is
different and better: closing a hub now tells its subscribers `unavailable` /
`source-unavailable` instead of dropping them, so a page stops showing a value
that will never update again.

**If you need a tool contract in a browser**, `stitchkit/tools/contract` now
carries the async-operation helpers, its schemas and the view-file input/output
without the runtime. `stitchkit/tools` still exports all of them.

## Released migration: 0.78.0

Two mechanical edits. Find them both:

```bash
rg -n "createDecisionPipeline|createDiagnosticJournal" --glob '*.ts' --glob '*.tsx'
```

**1. `createDecisionPipeline` takes a deadline.**

```ts
// before
createDecisionPipeline([policyA, policyB])
// after
createDecisionPipeline([policyA, policyB], { policyTimeoutMs: 2_000 })
```

Pick a number your slowest policy comfortably beats. There is no default on
purpose: a policy that never settles hangs every caller of the operation it
guards, and the framework has no basis for choosing that number for you.

Past the deadline — and on a throw, and on a non-decision — the pipeline raises
`DecisionPolicyError` naming the policy, with the trace so far. If you already
catch that for a bad return value, you now catch two more cases with it.

**2. `createDiagnosticJournal` moved.**

```ts
// before
import { createDiagnosticJournal } from 'stitchkit/application'
// after
import { createDiagnosticJournal } from 'stitchkit/application/diagnostic-journal'
```

Only the factory moved. `DiagnosticJournalConfig`, every
`DiagnosticJournal*Schema` and `readDiagnosticJournalLockDiagnosis` stay where
they were.

**If you restart resources**, nothing to change — but three things that did not
work now do: a managed schedule can be restarted, a restarted keyspace accepts
writes again, and a restarted managed server is actually shut down at exit. If
you pass `managedServerResource` a server *instance*, a restart is now refused
by name; pass a factory (`server: (context) => …`) to restart it.

## Released migration: 0.77.0

Two type renames, and only if you named them. Nothing runtime moved.

```bash
rg -n "EventDecision|EventUndecided" --glob '*.ts' --glob '*.tsx'
```

```ts
// before
import type { EventDecision, EventUndecided } from 'stitchkit/live'
// after
import type { PolicyDecision, UndecidedOutcome } from 'stitchkit/live'
```

The shapes are identical — `{ outcome: 'allow' } | { outcome: 'deny', reason } | { outcome: 'defer' }`
and `'allow' | 'deny'`. If you only ever *return* decisions from listeners and never named the
type, the search above finds nothing and there is nothing to do.

They were renamed because `createDecisionPipeline` (new in this release) votes with exactly the
same three outcomes, and two identical types under two names is the thing that makes a search for
either one return half the truth.

## Released migration: 0.76.0

One change, and only if you hand `createWatchClient` a transport you wrote yourself.

```bash
rg -n "createWatchClient" --glob '*.ts'
```

If the `transport:` you pass is a bound realtime client — `bindRealtimeClient(...)` or
`createRealtimeClient(...)` — there is nothing to do: it already carries
`onConnectionChange`. If it is an object you assembled, add the fourth member:

```ts
onConnectionChange(listener: (connected: boolean, reason?: string) => void): () => void
```

It is required because the client recovers through it: on a drop it publishes
`unavailable` to subscribers and forgets what was opened, and on a fresh
connection it re-opens every key that still has a listener. Without it a watch
stays "open" on the client after a server restart while the hub remembers
nothing, and the face stops updating without saying so.

## Released migration: 0.75.0

Two mechanical renames and one option that has to move. Nothing about a passing
request changes.

### 1. A route group's `onRequest`

```bash
rg -n "hooks:\s*\{[^}]*onRequest" --glob '*.ts'
```

Any match **inside a `groups: [...]` entry** must move. The hook was accepted and
never dispatched, so the behaviour you have today is "no hook"; the fix is to
decide which one you meant:

```ts
// refuse before dispatch, for the whole server
createServer({ groups, hooks: { onRequest: gate } });

// gate this group once the endpoint is known
groups: [{ pathPrefix: '/admin', services, hooks: { authorize: gate } }]
```

A group that still declares `onRequest` fails at startup with that message.

### 2. The SQLite boundary type

```bash
rg -l "AgentRuntimeSqlite(Database|Statement|Value)" | xargs sed -i \
  -e 's/AgentRuntimeSqliteDatabase/SqliteDatabase/g' \
  -e 's/AgentRuntimeSqliteStatement/SqliteStatement/g' \
  -e 's/AgentRuntimeSqliteValue/SqliteValue/g'
```

Type-only: the same three methods, the same structural compatibility with
`bun:sqlite` and a `node:sqlite` wrapper, imported from the same entrypoints.
`initializeAgentRuntimeSqlite` keeps its name — it really is the agent runtime's
schema.

### 3. Nothing else

`stitchkit/live`, the watch hub, the keyspace and the trust fence are all
additive. Adopt them when you want them; the guide is
[Live data](./live.md).

## Released migration: 0.74.0

One change, and it only reaches you if you catch a refusal the **client** raised — one it made while
planning the request, before anything was sent. A server refusal is unchanged.

### If you match on the text of a client-side refusal

A missing path param, a missing scoped prefix key, a non-flat field in a `GET` input, a missing or
invalid multipart file: each used to arrive as a plain `Error` carrying only a sentence. They now
arrive as an `ApiError` in the same shape a server validation failure uses.

```ts
// before
catch (e) {
  if (/Missing path param/.test(e.message)) …
}

// after
catch (e) {
  if (e.code === 'VALIDATION_ERROR' && e.status === 0) …   // refused here, nothing was sent
}
// e.details.issues[0].path === 'id'
```

`status` is what separates the two worlds, and it is not new — `0` has always meant *this never
reached the server*, as `REQUEST_ABORTED` and `REQUEST_TIMEOUT` already used it:

| | `code` | `status` |
|---|---|---|
| the client refused your arguments | `VALIDATION_ERROR` | `0` |
| the server refused your arguments | `VALIDATION_ERROR` | `400` |

`details.issues` is the same `{ path, code, message }` array on both, so one rendering serves both —
and `zodIssues` / `ZodIssueSummary` are now importable from `stitchkit` itself, not only from
`stitchkit/server`.

### If you are on `createHttpClient` and your call site relied on a synchronous throw

This is the sharp one, because it is invisible in a diff. Those refusals used to be thrown
**synchronously** on the Ky-backed client — before the call returned a promise — so
`api.upload({}).catch(handler)` never reached the handler, while the same mistake on the bare-fetch
client rejected normally. They now reject on both.

```ts
// before, on createHttpClient only
try {
  api.upload({})            // threw here
} catch (e) { … }

// after, on both transports
await api.upload({}).catch(handler)
```

A `try/catch` around an `await`ed call keeps working. A `try/catch` around an un-awaited call no
longer catches anything — which was already true on the other transport.

Not a migration, but worth knowing: a missing multipart file used to be reported as
`UNKNOWN_ERROR`, the code that means *this client cannot tell you what happened*, on the one refusal
where it is certain nothing was sent. → ADR 0148 carries the reasoning, including why argument
validation stays on the server.

## Released migration: 0.73.0

Two breaking changes. Nothing you send to a server changed, and only one of these
can reach a call site the compiler already checks.

### If you call `withOptions` from a call site that lost its types

`withOptions` takes one argument on an endpoint with no contract input, two when
there is one. Passing two to a no-input endpoint used to succeed and silently
drop the options: the request went out **uncancelled**, the caller still received
`REQUEST_ABORTED` — cancellation is decided from the signal it was handed, not
from what the transport did — and the server ran the operation to its own
deadline. Every symptom then points at the transport, and the investigation goes
there. It now throws a `TypeError` naming the endpoint and the correct shape.

```ts
// before — the options were dropped and the request was never cancelled
api.ping.withOptions({}, { signal })

// after
api.ping.withOptions({ signal })
```

A typed call site already refused the wrong arity, so this reaches only code that
does not have the types: a `Record<string, …>` view of the client, a hand-written
double, a dynamic dispatch. The guard counts arguments and never reads them, so a
method handed to a callback API behaves exactly as before.

### If you match on `ApiError.message`

An `ApiError` that nothing explained used to carry `API Error: ${code}` — a
string that reads like an explanation while only restating the code, so a caller
could not tell an origin that explained a failure from one that said nothing. It
now says which it is.

```ts
// before
err.message === 'API Error: INVALID_INPUT'

// after
err.message === 'INVALID_INPUT (no message supplied)'   // better: match err.code
```

Match `err.code` instead: it is the contract, and it did not change. An error
carrying a real message is untouched. An empty message now counts as no message,
for the same reason — an empty string is not an explanation either.

### If a diagnostic journal lock file is already on disk

One operator step, and only on a host that has been **renamed** since its lock was written.

A lock written before this version carries no machine identity, so there is nothing to compare and
the host name is all that is left. If the name still matches, the lock reclaims exactly as it always
did and there is nothing to do. If the name has changed, the lock is `unattributable` and is refused
— the same refusal this release exists to end, except that this particular file predates the fix and
cannot be repaired from the inside. Delete it once:

```sh
rm <journal path>.lock   # only when the host was renamed since the file was written
```

Locks written from this version on carry the machine identity, so the situation cannot recur. To see
which case you are in without guessing, read the refusal instead of the file:
`readDiagnosticJournalLockDiagnosis(err)` returns `attribution: 'unattributable'` for exactly this
one, and `'another-machine'` for a lock that genuinely belongs elsewhere and must **not** be deleted.

Two related fixes need no migration, but change what you will see. An error the
transport raised through `createHttpClient` now carries the transport's own text
in `message` and the original error as `cause`, where before it carried neither
and filed the text under `details.message` alone; if you followed the retry rule
in [the client guide](./client.md) — inspect the adapter's `cause`, retry only
when it proves dispatch did not happen — that rule was not executable on this
transport and now is. And the client guide now states which direction validation
runs: responses are checked against `output`, arguments are **not** checked
before being sent.

## Released migration: 0.72.0

Nothing you *pass* changed. Both items are about types you read or build, and
both stop the compiler rather than surprising you at runtime.

### If you read `perKey` off `BoundedAdmissionPolicy`

`perKey` is now a union: the flat ceiling it always was, or `{ maxKeys, limits }`
where the ceiling is resolved from the key. Declaring one is unchanged; reading
one needs a narrowing.

```ts
// before
const ceiling = policy.perKey?.maxConcurrent

// after
const ceiling =
  policy.perKey && !('limits' in policy.perKey) ? policy.perKey.maxConcurrent : undefined
```

A shape carrying members of both branches — `{ maxKeys, maxConcurrent, limits }` —
is refused. **In 0.72.0 and 0.72.1 that refusal came only from
`createBoundedAdmission`**, not from `tsc`: an excess-property check against a
union admits any property some member declares, so the mixed shape typechecked
and threw when the admission was built. From **0.72.2** each branch declares the
other's members as `never`, so it is a compile error. Nothing about the runtime
changed — both branches always refused it — but on a path your tests do not
construct, the earlier versions would have told you in production.

### If you build a snapshot or a status by hand

`CreditWindowSnapshot` gained `waiting` (producers parked in the new waiting
`acquire`) and `DiagnosticJournalStatus` gained `lock`. Both are produced by the
framework, so reading them is unaffected — but a test double stops compiling:

```ts
// before
const snapshot: CreditWindowSnapshot = { state: 'open', capacityBytes: 100, /* … */ }

// after
const snapshot: CreditWindowSnapshot = { state: 'open', capacityBytes: 100, /* … */ waiting: 0 }
```

## Released migration: 0.71.0

The Agent coding tools. Two of the three changes are visible to the compiler;
the third is the one to read carefully, because nothing will point at it.

### If you implement `authorize`

The operation union gained `edit`, `list` and `glob` and lost `patch`. An
exhaustive matcher stops compiling and the compiler shows you every arm. **A
matcher with a default branch does not**, and that is the dangerous case:

```ts
// before — and after this upgrade, silently wrong in both directions
if (request.operation === 'patch') return reviewPatch(request)
return true            // now also authorizes edit, list and glob
// …or: return false   // now also kills edit_file
```

```ts
// after
switch (request.operation) {
  case 'edit':   return reviewEdit(request)   // the old `patch` payload, unchanged
  case 'list':
  case 'glob':   return true                  // or your own policy
  // …existing read / write / search / shell / artifact-read arms
}
```

`write` gained `createsDirectories` — the workspace-relative directories the
call would create, outermost first, reported **before** anything is created. A
host that wants to refuse implicit directory creation now can.

### If you call `apply_patch`

It is `edit_file`, and it is one call:

```ts
// before
const read = await readFile({ path })
await applyPatch({ path, baseSha256: read.sha256, oldText, newText, dryRun: true })
await applyPatch({ path, baseSha256: read.sha256, oldText, newText, dryRun: false })

// after
await editFile({ path, oldText, newText })
```

`expectedSha256` is optional and still refuses a stale base with `CONFLICT` when
you pass it; `edit_file` returns the resulting `sha256`, so a chain of edits
never needs to re-read. If you key an approval policy or a UI label on the string
`apply_patch`, update the key — nothing will fail loudly.

### If you match on `INTERNAL_SERVER_ERROR` from a coding tool

Ordinary outcomes no longer arrive that way. A missing file is `NOT_FOUND`, an
existing file without `overwrite` is `CONFLICT`, an ambiguous snippet is
`CONFLICT` with the occurrence count, a path outside the root is `FORBIDDEN`.
Code that treated any coding-tool failure as an internal fault will now see
codes it did not before; code that showed the model an empty error now has a
sentence and a `hint` to show it. Host-level causes are unchanged and still
scrubbed.

### If you write files into new directories

Nothing to change: `write_file` creates missing parents inside the root. Read
`createdDirectories` in the result if you want to notice a typo — a path that
was a failure before is now a successful write into a new tree.

### If you want a step to know its context budget

Opt in by reading it; nothing is injected for you:

```ts
loop: {
  prepareStep: ({ contextUsage }) => {
    const used = contextUsage?.usedTokens
    if (used?.provenance === 'unavailable') return {}      // no step has landed yet
    const fraction = (used?.value ?? 0) / (contextUsage?.contextWindow ?? 1)
    // …render it wherever you put it
    return {}
  },
}
```

Put it at the **tail** of the conversation rather than in the system
instructions unless you have a reason: changing the system prompt on every step
invalidates the provider's prefix cache for the whole conversation, and on a long
run that is a multiple of the input cost.

## Released migration: 0.70.0

### Descriptor-backed Agent filesystem containment

Built-in coding file/search tools and `createAgentHarnessFileResources` now require a runtime
that can address an opened directory descriptor: Linux `/proc/self/fd`, or the packaged macOS
Node-API backend added in 0.70.1. This is what keeps a mutable parent rename or outside-symlink replacement from changing
the authorized target between validation and the actual effect.

No call-site change is needed on those platforms. The 0.70.0 notes incorrectly inferred macOS and
FreeBSD support from `/dev/fd`; macOS is restored by 0.70.1 and FreeBSD remains unsupported. On
Windows or another platform without that
boundary, move the built-in filesystem operations to a supported worker or replace them with
application-owned tools backed by an equivalent native handle API. They fail closed rather than
falling back to path spelling. `run_command` remains separately available under its explicit
executable alias and authorization policy; this change does not claim an executable sandbox.

## Released migration: 0.69.0

### Direct coding-tool operation names

`createAgentCodingTools` no longer prefixes durable operation identity with `coding_`, and the
unguarded exact-string edit tool is gone. Update approval maps, presenters and tests together:

```ts
// before
{ coding_read_file: 'approved', coding_search: 'approved', coding_patch_file: 'user-approval' }

// after
{ read_file: 'approved', search_files: 'approved', apply_patch: 'user-approval' }
```

The full mapping is `coding_read_file → read_file`, `coding_write_file → write_file`,
`coding_search → search_files`, `coding_patch_file → apply_patch`, `coding_shell → run_command`,
`coding_read_artifact → read_output` and `harness_read_resource → read_resource`. Replace
`coding_edit_file` with `read_file` followed by guarded `apply_patch`; `read_file` now returns the
required SHA-256. If the host declares no executable aliases, expect `run_command` to be absent.

### Durable Agent approval message variants

If a renderer, store adapter or export pipeline exhaustively switches over
`AgentMessage.role`, add the `tool` branch. If it switches over
`AgentMessagePart.type`, add `tool-approval-request` and `tool-approval-response`.
They are durable provider-continuation evidence: preserve them in storage and provider history;
a UI may render them as approval state or intentionally omit their visual row.

```ts
// before
const unreachable: never = message.role

// after
if (message.role === 'tool') renderToolContinuation(message.parts)
else renderExistingRole(message)
```

No data migration is needed. The schema still accepts all earlier records, and applications that
do not exhaustively branch over these unions compile unchanged.

## Before you bump, if you implement an agent store

One step, and it is mechanical. If your project has an `AgentRuntimeStore` — a
Prisma adapter, an in-memory one, anything — run the conformance kit against it
**on the version you are leaving**, then again after the bump:

```ts
import { runAgentStoreConformance } from 'stitchkit/testing'

await runAgentStoreConformance({ createStore: () => yourStore })
```

The kit picks the conversation identities itself and hands them over **before**
the first mutation, so a store whose runtime rows hang off an application-owned
conversation row can provision the parents — and take them away again:

```ts
await runAgentStoreConformance({
  createStore: (context) => {
    for (const conversationId of context.conversationIds) createConversationRow(conversationId)
    return yourStore
  },
  cleanup: (context) => {
    for (const conversationId of context.conversationIds) deleteConversationRow(conversationId)
  },
})
```

`cleanup` runs exactly once, after the scenario, whether it passed or failed —
and a failure in it never replaces the scenario's own.

Green before and red after tells you the contract grew and where, in one run,
instead of one failure at a time in production. Green both times means the
upgrade owes you nothing on that surface — which is the usual answer if you
implement `AgentRuntimeStoreDriver` and compose the aggregate with
`createAgentRuntimeStore(driver)`, the supported shape (→ ADR 0111).

## Flow (agent or human)

1. **Find the current version.** In the consumer: the resolved `stitchkit` in
   `bun.lock` (authoritative), or `node_modules/stitchkit/package.json`. The range
   in `package.json` (`^0.6.0`) is intent, not the installed truth.
   > A `file:` link (`"stitchkit": "file:…"`) means the consumer tracks a **local
   > checkout**, not a published version — its effective version is whatever that
   > checkout's `package.json` says, and a plain `install` will not relink it after
   > the local version moves (`bun install --force` does). Prefer a real
   > `^x.y.z` range for reproducibility.

2. **Pick the target.** Latest published (`bun pm view stitchkit version`) or a
   specific `x.y.z`.

3. **Read the breaking sections in range.** In stitchkit's
   [`CHANGELOG.md`](../../CHANGELOG.md), for every version `> current` and
   `<= target`, read its `### ⚠️ Breaking changes`. Versions without that section
   are additive — skip them. (Fast scan: `grep -n "Breaking changes" CHANGELOG.md`.)

4. **Apply each migration** — the before → after snippet tells you exactly what to
   change at each call site. There are no deprecation shims to lean on; the old
   shape is gone, so every site must move.

   Then read this file's **`## Released migration: X.Y.Z`** section for each of
   those versions. That is the half the changelog does not carry: what else
   stops working because of the change, and what changes *silently* rather than
   at compile time — projected history returning fewer messages, a dashboard
   field going blank. `bun run check` in step 6 cannot see either.

5. **Bump and install.** `bun add stitchkit@<target>` (or update the range), then
   `bun install`. Note the caret: `^0.7.0` is `< 0.8.0`, so crossing a breaking
   minor is always an explicit version bump, never automatic.

6. **Verify.** `bun run check` (or per-package typecheck) — TypeScript catches the
   removed/renamed/retyped surfaces. Then a **runtime smoke** (typecheck ≠
   runtime): bootstrap the server, one HTTP request, and any feature you rely on
   (Socket.IO connect, an MCP tool call, a multipart upload, …).

## Released migration: 0.68.0

### Make Unix transport selection explicit outside Bun

The legacy `unix` option remains a Bun convenience, but on Node or another
runtime it now fails before dispatch. Replace it with the owned adapter and close
that adapter with the application:

```ts
// before — unsafe outside Bun: an unsupported fetch could dial baseUrl over TCP
const http = createHttpClient({ baseUrl, unix: '/run/service.sock' })

// after — Bun and Node; every dispatch and redirect stays on the socket
import { createUnixClientTransport } from 'stitchkit/server' // or stitchkit/node
const transport = createUnixClientTransport({ socketPath: '/run/service.sock' })
const http = createHttpClient({ baseUrl, fetch: transport.fetch })
// during shutdown
await transport.close()
```

Do not automatically replay `possibly-dispatched`: a timeout or connection loss
after bytes left the process does not prove that a write did not happen.

### Choose tolerant stream parsing explicitly

`parseNDJSON` and `parseSSE` now throw on malformed JSON, invalid UTF-8 and an
over-limit line. The default line ceiling is 1 MiB. If a feed deliberately skips
bad records, retain that policy explicitly:

```ts
// before — malformed input disappeared implicitly
parseNDJSON(response)

// after — ordinary fail-closed path
parseNDJSON(response, { maxLineBytes: 256 * 1024 })

// after — deliberately tolerant path
parseNDJSON(response, { onParseError: (raw, error) => report(raw, error) })
```

### Extend exhaustive framework-error handling

If a switch makes `StitchErrorCode` exhaustive, add
`STREAM_ITEM_INVALID`, `STREAM_FRAME_TOO_LARGE`,
`STREAM_TERMINAL_MISSING` and `STREAM_LIFETIME_EXCEEDED`. A partial application
status map needs no change (ADR 0105).

The admission/channel APIs and endpoint `stream` descriptor are additive; raw
responses and raw `streamingRoute` remain supported.

## Released migration: 0.67.0

Three application-kernel changes. Two of them fix silent failures, so the most
important part of this migration is not what the compiler points at — it is the
two things that change with no compile error at all: **when your server is
created**, and **which shutdown budget a signal spends**.

### If you gave `managedServerResource` a thunk

It is now called during `start`, after the resource's dependencies are ready —
the reading the type always suggested. Before, it was called on the way *down*,
so `app.start()` resolved, the snapshot said `healthy` and `ready`, and nothing
was bound to the port.

If your application looked like this, it was never listening:

```ts
// before — resolves clean, listens on nothing
managedServerResource({ id: 'http', dependsOn: ['database'], server: () => createServer(config) })
```

Nothing to change: the same code now binds the port. Check your startup logs for
a healthy report you never actually verified with a request.

If you used the spread workaround — this resource's phases over your own
`start` — it keeps working, and you can now delete it:

```ts
// before
let handle: ManagedServerHandle<T> | null = null
const shutdown = managedServerResource({ id: 'http', server: () => handle! })
const http = defineManagedResource({
  ...shutdown,
  dependsOn: ['database', 'socket-io'],
  start: () => { handle = createServer(config) },
})

// after
const http = managedServerResource({
  id: 'http',
  dependsOn: [database, socketIo],
  server: () => createServer(config),
})
```

An already-created handle is adopted exactly as before.

### If you passed `shutdown` to `bindProcessSignals`

`bindProcessSignals` used to fill in the schema's defaults for every budget you
omitted, which made `createApplication({ shutdown })` unreachable on the signal
path — the one path production stops through. An application declaring five
seconds took thirty-five.

Declare the budget once, on the application, and delete the repetition:

```ts
// before — the same two numbers in two places, and only one of them applied
const app = createApplication({ id: 'svc', resources, shutdown: SHUTDOWN_BUDGET })
bindProcessSignals(app, { shutdown: SHUTDOWN_BUDGET })

// after
const app = createApplication({ id: 'svc', resources, shutdown: SHUTDOWN_BUDGET })
bindProcessSignals(app)
```

**Check this even if you change nothing.** If you declared a budget on the
application and did not repeat it on the binding, your process has been stopping
on 30 s / 5 s and will now stop on what you declared. Compare it against the
supervisor timeout that watches it — `kill_timeout`, `TimeoutStopSec` — because
that number was probably calculated from the declaration.

Passing `shutdown` to the binding still works and still wins, key by key: one
key overrides that key alone and leaves the other at the declaration.

### If you read `resource.dependsOn`

Its type widened from `readonly string[]` to `readonly ManagedResourceDependency[]`
— `string | ManagedResource` — so a dependency can be declared as the resource
itself. Declaring stays compatible; reading needs one call:

```ts
// before
const ids: readonly string[] = resource.dependsOn ?? []

// after
import { managedResourceDependencyId } from 'stitchkit/application'
const ids = (resource.dependsOn ?? []).map(managedResourceDependencyId)
```

### If you thread a handle through a module-local

This is the pattern the change exists to remove, and it is opt-in — nothing
breaks if you keep yours:

```ts
// before
let socket: SocketHandle | null = null
const socketIo = defineManagedResource({
  id: 'socket-io',
  start: async () => { socket = await createSocketServer(config) },
})
const http = defineManagedResource({
  id: 'http',
  dependsOn: ['socket-io'],
  start: () => {
    if (!socket) throw new Error('socket is not initialized')   // unreachable
    server = createServer({ socket })
  },
})

// after
const socketIo = defineManagedResource({
  id: 'socket-io',
  start: async () => ({ value: await createSocketServer(config) }),
})
const http = defineManagedResource({
  id: 'http',
  dependsOn: [socketIo],
  start: (context) => {
    server = createServer({ socket: context.use(socketIo) })   // SocketHandle
  },
})
```

Declare the dependency with the **resource** when you intend to read from it —
that is the form `use` can type. `use` refuses a resource missing from
`dependsOn`, and refuses one that published no value; the second refusal is a
compile error too.

## Released migration: 0.66.0

Three changes, and only one of them is a feature. The other two are shapes that
would have had to break later: a vocabulary that described one fact with two
words, and a store whose only read was the whole conversation.

The compiler points at most of it. Two things change with no compile error —
what a **total** says about its own provenance, and the fact that token counts
are now validated where they were not.

### An input that joins a run in flight

#### If you matched exhaustively on `AgentTerminalReason`

`'absorbed'` is new. A run ends this way when a run already in flight took its
input on and answered it; its state is `'superseded'`, and `absorbedIntoRunId`
names the run that has the answer.

```ts
// after
switch (run.terminalReason) {
  // …
  case 'absorbed':
    // no assistant message of its own — follow run.absorbedIntoRunId
    break
}
```

A run record with `terminalReason: 'absorbed'` and no `absorbedIntoRunId` is
refused at parse time, and so is `absorbedIntoRunId` on any other reason.

#### If you render or export runs

An absorbed run has **no assistant message**. Anything that assumes "every
terminal run has one" needs the `absorbed` case — the answer is on the run
`absorbedIntoRunId` names, and `store.loadRun` resolves it.

#### If you want the policy

```ts
// after
runs: { inputPolicy: 'inject' }
```

It was withdrawn in 0.65.0 and is back with the ordering corrected: the
absorption commits with the terminal record, not at the step boundary. Read
*An input that joins a run in flight* in the agent-runtime guide before turning
it on — in particular what happens when the absorbing run does not complete, and
how it composes with `coalescePending`.

#### If you implement a store driver

Nothing to do, but know what changed underneath: one terminal commit can now
save **two** run records, and they must land in the same transaction. A driver
that persists one of the pair fails `runAgentStoreConformance`.

### A run read without its conversation

#### If you implement `AgentRuntimeStore` by hand

Two members to add. **If your adapter is an `AgentRuntimeStoreDriver` passed to
`createAgentRuntimeStore`, there is nothing to do** — the driver already had
everything both need.

```ts
// after
loadRun(input: { conversationId: string; runId: string }): Promise<AgentRunView | undefined>
listActiveRuns(conversationId: string): Promise<readonly AgentRun[]>
```

`AgentRunView` is `{ snapshotVersion, run, assistant? }`. `assistant` is the
retained terminal answer, so it is present exactly when the run has ended and
absent while it is live — a store that returns a live run's draft here lets the
terminal path resolve a run that has not finished. `listActiveRuns` orders by
`createdAt` then `id`, and must not report a run that has ended.
`runAgentStoreConformance` covers both, including the boundary cases.

#### If you have a store **double** in your tests

The runtime now reads `loadRun` where it used to read `loadSnapshot`. A double
that simulates a condition — a run drifting to another owner, a stale fencing
token — must apply it to both reads, or the code under test will not see it.
This is not hypothetical: it turned one of this repository's own fixtures into
an infinite retry loop, which is how the bounded retry below was found.

#### Nothing else changes

`loadSnapshot` behaves exactly as before, and still returns the whole
conversation — as does every mutation result. What it costs, and what bounds it,
is now written down in *Reading a conversation* in the agent-runtime guide.

### One provenance vocabulary, and integral tokens

#### If you match on `'measured'`

A **total** now says `computed`, because it is a sum this code performed rather
than a count it took — the same rule `AgentUsage` has always applied to a run's
spend. Two values change with no compile error:

```ts
// before
if (result.totalTokens.provenance === 'measured') { /* exact */ }
// after
if (result.totalTokens.provenance === 'computed') { /* exact, and derived */ }
```

It affects `AgentHistoryBudgetResult.totalTokens` and
`ComposedAgentPrompt.instructionTokens`. A per-message or per-section count is
still `measured` — only the totals moved. When any part was estimated the total
is still `estimated`: an estimate survives arithmetic, and that is the weaker
claim, so it wins.

#### If you produce token counts

They are validated now, in the places they were not. A fractional count throws
where it used to flow into the context-window arithmetic:

```ts
// refused from this release on
estimateTokens: (text) => ({ value: text.length / 4, provenance: 'estimated' })
// after
estimateTokens: (text) => ({ value: Math.ceil(text.length / 4), provenance: 'estimated' })
```

The same applies to `ComposeAgentPromptOptions.estimateFallback` and
`.historyTokens`, to `AgentPromptBudget.toolSchemas` / `.attachments` /
`.providerOverhead`, and to `AgentPromptBudget.contextWindow` /
`.reservedOutput`, which must now be non-negative safe integers.

`AgentUsageValue.value` is `z.int()` too, which matters if you build usage
records by hand or in a store double. A figure arriving from a **provider** is
not thrown — `normalizeSdkUsage` and the OpenRouter adapter turn a non-integer
into `{ provenance: 'unavailable' }`, so a run that already answered is not
failed over its own bookkeeping.

#### The new export

`AgentProvenanceSchema` / `AgentProvenance` is the whole vocabulary:
`provider-reported`, `measured`, `computed`, `estimated`, `unavailable`. Each
surface declares its subset, so nothing widened — `AgentUsageValue` still refuses
`measured` and `AgentTokenCount` still refuses `provider-reported`. Use it when
you want one switch over the question instead of two.

## Released migration: 0.65.0

The largest migration of the pre-1.0 line, and most of it is the compiler
pointing at things. One item is a feature withdrawal and two change behaviour
with no compile error at all.

### A projection a provider accepts, and a policy withdrawn

### If you compact, or use `system-note`, you were broken and now are not

No code change to adopt the fix — but **check your own code if you call
`projectAgentHistory` yourself.** System and summary records no longer appear in
`messages`; they come back in `system` and belong in the provider's instructions
channel, which is the only place `ai` accepts them:

```ts
// before — the provider refuses this outright
const messages = await projectAgentHistory(snapshot.messages)
streamText({ model, messages })

// after
const { messages, system } = await projectAgentHistoryDetailed(snapshot.messages)
streamText({
  model,
  instructions: system.map((content) => ({ role: 'system', content })),
  messages,
})
```

If you use `createAgentRuntime`, this is handled for you.

### `inputPolicy: 'inject'` is withdrawn

```ts
// before
runs: { inputPolicy: 'inject' }
// after
runs: { inputPolicy: 'queue' }
```

`'absorbed'`, `AgentRun.absorbedIntoRunId` and `AgentRuntimeStore.absorbQueuedRun`
go with it. A driver built on `AgentRuntimeStoreDriver` needs no change.

### Records must agree with themselves

If you construct `AgentRun` values — a store double, a fixture, a migration —
derive the state instead of setting it:

```ts
// after
import { runStateForTerminalReason } from 'stitchkit/agent-runtime'
AgentRunSchema.parse({ …run, terminalReason: reason, state: runStateForTerminalReason(reason) })
```

A terminal state with no reason, a queued run carrying one, and `policy_stop`
without a `terminalPolicyName` are now all refused at parse time.

### Enum and field changes the compiler will point at

- `AgentTerminalReason`: `'tool_failure'` removed (never produced),
  `'context_overflow'` added — this runtime's own refusal when the prompt does
  not fit, which used to report `provider_failure`.
- `AgentRunState`: `'absorbed'` removed.
- `AgentRunMetrics.usage` is required.
- `AgentHistoryBudgetDecision['reason']`: `'superseded'` → `'unspeakable'`.

### Two behaviour changes with no compile error

- **`loop.idleTimeoutMs` now defaults to 60 000.** A run whose provider stream
  goes quiet for a minute ends as `timeout` instead of holding the lane forever.
  Pass `null` for the old behaviour, and think about why you want it.
- **`advanceAgentRuntimeEventCursor` stops returning `gap` for durable events.**
  If you reload a conversation on `gap`, you were reloading after essentially
  every run. Transient events still report it, and there it is real.

## Released migration: 0.64.0

Two changes, and only one of them can break a build. Nothing was removed.

### An event that says which kind it is

### Narrow `AgentRunEvent` on `type`

```ts
// before
for (const event of events) record(event.usage?.cost?.value ?? 0)

// after — and the compiler will point at every site
for (const event of events) {
  if (event.type !== 'run-terminal') continue
  record(event.usage.cost.value ?? null)   // `usage` is present; unknown says so
}
```

`step` is now required on `step-finished`, `terminalReason` on `run-terminal`,
and `usage` on both. `queueWaitMs` exists only on `run-started`. Nothing was
removed — the fields that were optional because a *different* kind of event
lacked them are now simply on the kinds that have them.

Import `AgentRunTerminalEventSchema` (or the sibling schemas) if you construct
events in tests.

### If you implement `AgentRuntimeStore` directly, move to the driver

Not urgent and nothing breaks today — but the aggregate is no longer the
supported target, so its future growth will not be announced as breaking
(→ ADR 0111). The supported shape is one line:

```ts
const driver: AgentRuntimeStoreDriver<TransactionClient> = { /* six primitives */ }
export const store = createAgentRuntimeStore(driver)
```

Run `runAgentStoreConformance` against your adapter before and after any bump —
see *Before you bump, if you implement an agent store* above.

## Released migration: 0.63.0

Four changes to what a running system reports and how an input reaches a run
in flight. Nothing moves an export except one added store member, and only an
application implementing `AgentRuntimeStore` directly has to touch code.

### A spend figure that survives, and an input that joins

### `AgentRuntimeStore` has a ninth member

Only if you implement the aggregate interface directly — an adapter built on
`AgentRuntimeStoreDriver` needs no change, and the public conformance kit covers
the new operation.

```ts
// after
absorbQueuedRun(input: AbsorbQueuedRun): Promise<AgentStoreMutationResult>
```

It moves a queued successor's inputs into the run already answering, in one
mutation, and marks the successor `absorbed`. Two run records change in one
transaction — if your driver persists them one at a time, persist both.

### A provider failure says so

```ts
// before — an upstream error arrived as a policy stop with no policy
if (terminal.reason === 'policy_stop') retryLater()

// after
if (terminal.reason === 'provider_failure') retryLater()
if (terminal.reason === 'provider_stop') { /* a length cap or content filter */ }
```

`policy_stop` now always carries the `policyName` that caused it. If you switch
exhaustively on `AgentTerminalReason` or `AgentRunState`, add `'provider_stop'`
and `'absorbed'`.

### `partial` changed meaning

It used to tell you which event kind you were holding. It now tells you whether
the figure beside it is a confirmed total:

```ts
// after — true when the provider never reported the run finished
if (metrics.partial) treatAsFloor(metrics.usage)
```

Terminal events for runs that were superseded, interrupted, timed out or failed
before the provider finished now report `partial: true` where they reported
`false`.

### Checkpoint metrics are a running total

```ts
// wrong, and now wrong by more than it used to be
const spent = checkpoints.reduce((total, c) => total + (c.metrics.usage?.cost?.value ?? 0), 0)
// right
const spent = checkpoints.at(-1)?.metrics.usage?.cost?.value
```

### You can read a run's spend back from the store

`AgentRun.usage` is written at every checkpoint and with the terminal record, so
a dropped observability event no longer loses the number, and a process that dies
mid-stream leaves behind what it had already spent.

## Released migration: 0.62.0

Two groups of behaviour changes. Nothing moves an export — the surface is
strictly additive — and every item changes what a running system reports or
sends, which is what this heading is for. One of them changes a number you may
already be billing against.

### A run reports what it spent

Three changes to what the runtime says about cost and tokens. Nothing moves an
export; all three change numbers a running system reports, and one of them
changes a number you may already be billing against.

#### Multi-step cost was under-reported and is now summed

No code change is needed to get the fix — but check any predicate that reads
`provenance`:

```ts
// before — accepted a number that was one step's cost, not the run's
if (usage.cost?.provenance === 'provider-reported') bill(usage.cost.value)

// after — a sum stitchkit performed says so
if (usage.cost && usage.cost.provenance !== 'unavailable') bill(usage.cost.value)
```

`'computed'` means stitchkit added up provider-reported parts. It is not a guess
— `'estimated'` is the word for that — but it is deliberately not
`'provider-reported'`, because that label is what a caller filters on when it
wants a figure it can bill against unchanged, and a sum is not one.

Token totals moved with it. The AI SDK's `totalUsage` is a sum *it* performed
over per-step provider figures — not a run total any provider handed over — so
labelling it `provider-reported` was the same overstatement. **A run total on a
terminal event is always `computed`.** If you want a figure with the provider's
own word on it, read `step-finished`: each step carries what that call reported.

#### `usage` is always present on a terminal event

```ts
// before — absent when the run ended before the provider's `finish`
const spent = event.usage?.cost?.value ?? 0        // silently 0 for a real spend

// after — present, and it says what it does not know
event.usage?.cost?.provenance === 'unavailable'    // we spent, and cannot say how much
```

Keep the optional chaining: one `AgentRunEvent` shape covers `run-started`,
`step-finished` and `run-terminal`, so `usage` stays optional on the type. The
guarantee is about terminal events, and a schema shared with `run-started`
cannot express it.

**Do not read `unavailable` as zero.** A run aborted mid-stream has spent real
money that nobody has counted; a run that never reached the provider has not.
Both used to look the same and now do not.

#### A losing executor reports its own spend

An execution that loses the terminal compare-and-swap now emits an operator
`run-terminal` event, because it ran and it spent. If a sink treated those events
as "runs this process committed", that is no longer true — `AgentRuntimeResult.metrics`
is still `undefined` for a losing executor and remains the way to tell.

The *delivery* `terminal` event is unchanged and still fires only for the winner,
so nothing delivers a turn twice.

### An interrupted answer stops passing as a finished one

Two behaviour changes, one shared cause: a run ended by a newer input used to
leave its half-written answer in the conversation with no sign that it was cut
off, and the next request to the provider carried it as an ordinary assistant
turn.

#### The projection marks an interrupted turn

Nothing to change to adopt the fix — the default is the fixed behaviour. What to
check is whether the marker is the *right* form for your surface, and the
question that decides it is not "was the run interrupted" but **"did anyone see
what it produced"**.

```ts
// after — pick the form; the default is 'assistant-marked'
createAgentRuntime({ history: { interruptedAssistant: 'system-note' } })
```

- **The user pressed stop and the text was on their screen** — keep
  `'assistant-marked'`. The assistant turn is the truthful record of what the
  human read, and the model should stay consistent with it.
- **The partial never reached anyone** — a surface that sends nothing until the
  run is done — prefer `'system-note'`. An assistant turn in provider history is
  a commitment the model stays consistent with; a system line is context.

If you pass `history.project` you own the projection outright and none of this
applies — but the same question does.

#### A run ended by a newer input can now say so

```ts
// before
runs: { inputPolicy: 'interrupt' }   // ends the run, keeps its partial answer

// after — for a surface where a follow-up message invalidates the answer
// in flight rather than merely stopping it
runs: { inputPolicy: 'supersede' }   // ends the run, discards its partial answer
```

`inputPolicy` also accepts `(input) => policy`, which is how one application
gives two conversation surfaces different rules without the runtime learning
which is which.

A superseded run terminates with `terminalReason: 'superseded'`, state
`'superseded'` and an assistant message of status `'superseded'`. **If you switch
exhaustively on any of those enums, add the arm** — that is the part of this
release that can break a build rather than a behaviour. The record itself is
kept: it is excluded from the projection, not deleted, so an operator can still
see what was thrown away.

## Released migration: 0.61.0

Three behaviour changes between versions. None moves an export — the surface is
strictly additive — and all three change what a running system does, which is
what this heading is for.

### A failed `start()` now drains before it rejects

The rollback of a failed startup used to close every resource with a zero
budget: it returned almost at once, by severing requests the server had already
accepted. It now spends the application's shutdown budget, so a request already
in flight is answered rather than killed.

**What to check.** Nothing, if a failed startup has nothing in flight — the
rollback still returns immediately. The case to think about is a request that
never finishes: a hung upstream, a client ignoring a close frame, a streaming
subscription. Under the default 30s grace and 5s force, a `start()` that used to
reject in milliseconds can now take 35 seconds to reject.

If a fast failure matters more than draining — a supervisor waiting to restart,
a boot check in CI — declare a smaller budget. The same field is the default for
`shutdown()` with no options, so this is one decision, not two:

```ts
// before
createApplication({ id: 'app', resources })

// after
createApplication({
  id: 'app',
  resources,
  shutdown: { gracePeriodMs: 5_000, forceTimeoutMs: 1_000 },
})
```

The budget is a real bound: a `close` that never returns is abandoned when it
runs out and reported as a `close` failure, and the startup error remains the
`cause` of the `AggregateError` `start()` rejects with. → ADR 0107

### A refused realtime frame now answers its sender

A frame that fails the receiver's `args` schema used to be dropped where it
landed. If the event carries an acknowledgement, the receiver now answers it
with a reserved envelope and the sender's `request()` rejects at once with
`RealtimeRequestRejectedError`. → ADR 0106

**What to check before you upgrade one half of a distributed pair.** Look at the
`ack` schemas on the OLDER peer:

```ts
// safe: a contract-first acknowledgement refuses the envelope, so the older
// peer raises RealtimeRequestInvalidAcknowledgementError at once instead of
// waiting out its deadline. Different error, still an error, and sooner.
ack: z.object({ stored: z.boolean() })

// NOT safe: a schema that validates nothing accepts the refusal AS A VALUE.
// The older peer reads a refusal as a successful acknowledgement — silently.
ack: z.unknown()
ack: z.looseObject({})
```

If any acknowledgement on the older side is permissive, tighten it before the
rollout, or upgrade both halves together.

Also: the receiver now invokes the peer's raw acknowledgement callback for a
refused frame, including when the peer is a plain Socket.IO client. That
callback previously could not run on a refused frame and now can.

`RealtimeRejectedEvent['reason']` gained `'rejected-by-peer'`. If you `switch`
over it exhaustively with an `assertNever` default, that stops compiling — add
the case.

### Two smaller behaviour changes, easy to miss

**`streamSSE`'s `cancel` no longer awaits the generator.** Teardown is now
unordered relative to request completion. If your generator releases a resource
in `return()`/`finally` — a temp file, a pooled connection — and anything
downstream assumed that had finished by the time the response settled, it no
longer has. Release in the generator's own `finally` and do not depend on the
ordering.

**A `socket.io-client` peer that cannot load no longer kills the process.** With
`onConnectError` configured, the failure is delivered there with
`terminal: true` instead of crashing. If your handler logs and moves on, you now
have a live process whose client will never connect, where a supervisor used to
restart it. Treat `terminal: true` as fatal if that is what you want.

### `reportHealth` inside `start` is no longer discarded

Becoming ready assigned `healthy` unconditionally, throwing away whatever a
resource reported during `start`. It is now kept, and only a resource that
reported nothing is assumed healthy.

**How to find what this touches:** grep your `start` bodies for **every**
`reportHealth` call, not only the ones reporting `degraded`. The old
unconditional assignment was also a repair — a resource that reported
`'unhealthy'` early in `start` and never corrected itself was quietly fixed up
on the way to ready.

Two cases, and they need opposite fixes.

**1. A resource that is genuinely expected to start degraded** — up, but still
dialling something external. `required` defaults to **`true`**, and readiness
requires every required resource to be healthy, so such a resource now refuses
the whole startup where before its report vanished. That is the invariant
working as intended; what changed is that it can be reached. Say what it is:

```ts
// before: started, and its report was discarded
defineManagedResource({ id: 'dialling', start: ({ reportHealth }) => reportHealth('degraded') })

// after: says what it is, and does not gate the application
defineManagedResource({ id: 'dialling', required: false, start: ({ reportHealth }) => reportHealth('degraded') })
```

**2. A resource that reported `'unhealthy'` early and became healthy later** —
a pessimistic report before a connection settled. Here `required: false` is the
**wrong** fix: it would hide a real failure. Report the recovery instead:

```ts
start: async ({ reportHealth }) => {
  reportHealth('unhealthy')
  await connect()
  reportHealth('healthy')   // ← previously unnecessary; now it is the fix
}
```

**Also check your health endpoint.** An **optional** resource reporting
non-healthy during `start` now moves the application aggregate to `degraded`,
where before it stayed `healthy`. A readiness probe that maps `degraded` to a
non-200 will flip on upgrade — and a supervisor that restarts on that will loop.

The refusals now say which of the two happened: a resource that was never
healthy is told it "is not healthy" and pointed at `required: false`; one that
was healthy and stopped is told it "lost readiness" and pointed at
`onResourceFailure`.

## Released migration: 0.60.0

### close() says what it achieved

`AgentRuntime.close()` returned `Promise<void>` and its contract promised three
things that cannot hold together. It now returns
`{ settled, timedOut, remaining }`.

Nothing breaks if you ignore the value:

```ts
await runtime.close({ gracePeriodMs: 30_000, forceTimeoutMs: 5_000 })
```

What DOES change is any code that relied on the old sentence "`close()` never
returns while a run is still in flight" while naming a `forceTimeoutMs`. That
was never true — the force budget exists precisely to stop waiting — so if your
process exits straight after `close()`, read the result:

```ts
const closed = await runtime.close({ gracePeriodMs: 30_000, forceTimeoutMs: 5_000 })
if (!closed.settled) {
  // `closed.remaining` runs were still in flight. They stay recoverable
  // through `scanRecoverable`; close never marks them terminal on its own.
  logger.warn({ remaining: closed.remaining }, 'exiting with runs in flight')
}
```

If you want the old guarantee, omit `forceTimeoutMs`: that is the one
combination in which `close()` cannot return with a run in flight — and its wait
is unbounded, which is the trade.

A TypeScript consumer that wrote `const done: void = await runtime.close()` is
the only shape that stops compiling.

### one name per concept

`AgentModelDeclaration` was a bare alias of `AgentModelDescriptor`, so the same
type reached consumers under two exported names:

```ts
// before
defineModelRegistry<Record<string, AgentModelDeclaration>>({ … })
// after
defineModelRegistry<Record<string, AgentModelDescriptor>>({ … })
```

A find-and-replace covers it; there is no behavioural change. Kept name is
`AgentModelDescriptor`, the one paired with `AgentModelDescriptorSchema` and
returned by `registry.descriptor()`.

Two names that look like the same case and are **not** being merged:
`SocketEventMap` aliases Socket.IO's `EventsMap` so a vendor's name stays out of
our signatures, and `AgentRun.ownerId` holds the same value a runtime publishes
as `runtimeEpoch` on its events. The latter is one identity in two roles — "who
owns this run" and "which runtime emitted this event" — and both declarations
now say so. Renaming either would make the fencing comparison read worse.

### a reachable public surface

Three exports that the public API required and did not provide, plus one option
it accepted and ignored.

```ts
// before — identified by string, because the class was exported nowhere
if (error instanceof Error && error.name === 'AgentRuntimeConflictError') …
// after
import { AgentRuntimeConflictError } from 'stitchkit/agent-runtime'
if (error instanceof AgentRuntimeConflictError) …
```

`ActivityTokenBrand` is exported, so `ActivityProjection` can be implemented by
a test double. `STITCH_ERROR_STATUS` gained `APPLICATION_NOT_ACCEPTING` (503) —
only an exhaustive `satisfies Record<StitchErrorCode, …>` map stops compiling,
and the fix is one line. (`GRAMMY_WEBHOOK_NOT_ACCEPTING` joined it in 0.60.1,
under the same rule — see ADR 0105. This section briefly said the opposite: that
an adapter's code stays out of the registry. It does not, and leaving it out was
the worse of the two, because `isStitchErrorCode` then answered `false` and the
code reached the wire spelled stitchkit's way, past both `codeMap` and
`unmappedCode`.)

`application.shutdown()` no longer accepts `retryAfterSeconds`. Delete it from
the call — the kernel never read it. If you meant the HTTP `Retry-After` a
draining server sends, that lives on `managedServerResource({ retryAfterSeconds })`,
where it always did the work.

### one shutdown vocabulary

```ts
// before
await runtime.close({ drainTimeoutMs: 30_000, forceTimeoutMs: 5_000 })
// after
await runtime.close({ gracePeriodMs: 30_000, forceTimeoutMs: 5_000 })
```

The rename is mechanical. The behaviour change under it is not, and it is the
reason the rename waited: two combinations were traps.
`close({ drainTimeoutMs })` with no force budget aborted the runs and returned
**without waiting for them to settle** — so naming a budget gave a weaker
guarantee than naming none — and `close({ forceTimeoutMs })` with no drain
budget never read the force budget, leaving an unbounded wait. Both now behave
as their names say.

> **Superseded.** This section once ended "and `close()` never returns while a
> run is in flight". That was never true with a force budget — the budget exists
> to stop waiting — and `close()` now returns `{ settled, timedOut, remaining }`
> instead of promising it. See *Released migration: 0.60.0 → close() says what
> it achieved*, above.

If your shutdown path measured how long `close()` took, expect it to take
longer in exactly the case where it used to return early — that is the fix, not
a regression. Defaults stay per-surface: `ShutdownOptions.gracePeriodMs`
defaults to 30 seconds, and the runtime's omitted budget still means "abort
immediately", the behaviour `close()` has always had.

### unresolved attachments are omitted

`history.unresolvedFile` defaulted to `text`, and the placeholder it produced
carried the storage reference:

```ts
// before — the provider received your object key
// "[attachment: s3://bucket/tenants/42/invoice.pdf]"
history: {}
// after — omitted entirely by default; ask for a placeholder explicitly
history: { unresolvedFile: 'text' }   // "[attachment: invoice.pdf]"
```

Two things to check. If a prompt relied on the model seeing *something* where an
unresolved file was, set `unresolvedFile: 'text'` — behaviour otherwise changes
silently, since an omitted part produces no error. And if any stored transcript
or provider log contains the old placeholder, it contains your storage layout;
treat those as disclosed. The `error` policy still names the reference, because
it is thrown into your process rather than sent upstream.

### one bounded recoverable scan

`AgentRuntimeStore` had two scans: a mandatory unbounded one and an optional
paged one. The runtime only ever called the optional one, so implementing the
interface as written produced a store that threw on its first `recover()`:

```ts
// before — the mandatory member was dead, the needed one was optional
{
  scanRecoverable: () => loadEveryRecoverableSnapshot(),
  scanRecoverablePage: ({ cursor, limit }) => page(cursor, limit),
}
// after — one member, the bounded signature the driver already used
{ scanRecoverable: ({ cursor, limit }) => page(cursor, limit) }
```

Delete the unbounded implementation rather than porting it: loading every
recoverable conversation to start is the shape 0.59.0 and ADR 0101 moved away
from, and nothing calls it now. If you built on `createAgentRuntimeStore()` you
have nothing to do **if you only pass it to the runtime** — it implements the
bounded page for you from the same driver member. If you CALL it yourself, the
member changed shape: `scanRecoverable()` took no argument and returned
snapshots; it now takes `{ cursor?, limit }` — `limit` is required — and returns
one page of descriptors.
```ts
// before: const stale = await store.scanRecoverable()
// after:  const { items, nextCursor } = await store.scanRecoverable({ limit: 100 })
```

### published application status

`createApplicationHealthHandler` and `createApplicationOperationalHandlers` no
longer serialise the whole `ApplicationSnapshot`. They publish
`ApplicationStatusProjection` — the verdict plus resource counts:

```ts
// before — the response named every resource and its dependency edges
const { resources } = await fetch('/status').then((r) => r.json())
resources[0].dependsOn
// after — the topology is read in-process, where it always belonged
app.getSnapshot().resources[0].dependsOn
```

The consequence to check is not compilation — it is whatever already consumes
these routes. A dashboard that drew the dependency graph from `/status`, or an
alert keyed on `admission.pending`, goes blank rather than red: the fields are
absent, not zero. Both are available from `getSnapshot()`, so the fix is to read
them in the process that owns the application and publish them on a channel you
control. If a route was reachable from outside your network, treat the previous
payload as disclosed and rotate nothing but assume the topology is known.

## Released migration: 0.59.0

### Normalized agent runtime persistence

`AgentRuntimeStoreDriver` no longer reads and rewrites a lifetime `AgentStoredState` JSON
aggregate. Migrate that row and its recoverable/archive projections once:

1. Copy `conversationId` and `version` into the bounded runtime head.
2. Write every `AgentStoredState.runs[]` entry as one normalized run record.
3. Write every `AgentStoredState.admissions[]` entry as one admission receipt and copy its
   canonical input into that receipt.
4. For terminal runs, retain the canonical assistant on the run record before deleting any old
   history/archive rows.
5. Replace the recoverable projection with an index over normalized run `state`.
6. Cut the adapter over atomically; there is no compatibility driver or dual-write mode.

```ts
// before
createAgentRuntimeStore({
  state: { load, compareAndSwap },
  history: { load, loadById, apply },
  scanRecoverable,
})

// after
createAgentRuntimeStore({
  head: { load, compareAndSwap },
  runs: { load, loadByAssistantMessageId, loadMany, listActive, save },
  admissions: { load, loadByInputMessageId, create },
  history: { load, apply },
  scanRecoverable,
})
```

`AgentRuntimeHeadSchema`, `AgentStoredRunSchema` and `AgentAdmissionReceiptSchema` replace
`AgentStoredStateSchema` and `AgentAdmissionIdentitySchema`. Run
`runAgentStoreConformance()` against the migrated adapter before switching production traffic.
If an application implements `AgentRuntimeStore` directly, its duplicate result must also include
the canonical `run` and the retained `assistant` for a terminal run.

## Released migration: 0.58.0

### The default history projection rejects invalid chronology

`projectAgentHistory` no longer forwards records a provider contract cannot
accept. A completed assistant record before the first user message, and an
assistant record whose tool calls have no matching results, are omitted with an
inspectable decision instead of being sent upstream:

```ts
// before — a leading assistant record was forwarded as-is
projectAgentHistory(messages)
// after — opt in explicitly, and only where the provider contract permits it
projectAgentHistory(messages, { leadingAssistant: 'allow' })
```

Two consequences the changelog does not spell out. First, the projection can now
return **fewer** messages than the history holds, so any assertion or metric
that compared projected length against stored length will move; read the
detailed projection instead — it reports what was omitted and why, which is the
supported way to see the difference. Second, the omission is silent to the
provider but not to you: if a conversation suddenly loses its leading context,
the decision record is where that shows up, not the transcript.

### Operator events redact `internalCause` by default

Raw provider and tool failures no longer travel in operator events unless the
sink asks for them:

```ts
// before — internalCause was present
createAgentObservability({ write })
// after — an explicit operator-only opt-in
createAgentObservability({ write, includeInternalCause: true })
```

The consequence to check before upgrading: any dashboard, alert or log
processor keyed on `internalCause` goes blind the moment you upgrade, and it
goes blind quietly — the field is absent, not empty. Set the flag on the
operator sink you own. Product delivery stays redacted regardless of the flag;
this option cannot widen what reaches a user.

## Released migration: 0.57.0

### Duplicate admission results carry the complete identity

Custom `AgentRuntimeStore` adapters must persist and return the input and
assistant identities associated with an idempotency key:

```ts
// before
return { outcome: 'duplicate', runId, snapshot }

// after
return { outcome: 'duplicate', input, inputMessageId, runId, assistantMessageId, snapshot }
```

Prefer replacing the custom aggregate reducer with `createAgentRuntimeStore()`;
its admission record and transaction driver implement this contract
automatically. Historical note: 0.59.0 reshaped this driver again, so an adapter
crossing both versions should read that section first and migrate once.

### `AgentRuntimeEvent` adds a post-commit `admission` variant

Add it to any exhaustive publisher switch. Its `assistant` is either the pending
placeholder for a new assignment or the canonical persisted assistant for a
duplicate:

```ts
case 'admission':
  await persistProductProjection(event.input, event.run, event.assistant)
  break
```

The consequence for an exhaustive switch written without a `default` branch is a
compile error, which is the point. The consequence for a switch that *has* a
`default` is worse and silent: post-commit admissions fall into it and are
projected as an unknown event. Grep for publisher switches before upgrading.

## Released migration: 0.56.0

### Surface manifests are version 2

`operation.tools` could not describe a role-selected MCP surface, a different
Agent or CLI selection, or an advertised `extend` schema, so projections moved
out of the canonical operation:

```ts
// before
manifest.operations[0].tools.MCP
// after
manifest.toolSurfaces.find((s) => s.transport === 'MCP' && s.surface === null)?.tools

// before
buildSurfaceManifest({ mcpSurfaces: { admin: { services, extend } } })
// after
buildSurfaceManifest({ mcpSurfaces: { admin: { services } }, mcpPreparation: { extend } })
```

A committed snapshot is regenerated once, deliberately: `manifestVersion` is
`2`, and `ConformanceTransport` gained `REALTIME`, so any exhaustive
`Record<ConformanceTransport, …>` must handle it.

### `FILE_*` codes joined the error registry

`StitchErrorCode` gained `FILE_INVALID_PATH`, `FILE_OUTSIDE_ROOT`,
`FILE_NOT_FOUND`, `FILE_NOT_REGULAR`, `FILE_INSPECTION_REJECTED`,
`FILE_TOO_LARGE` and `FILE_EXISTS`. Only exhaustive maps break:

```ts
// before — compiled while the registry had no file codes
const copy: Record<StitchErrorCode, string> = { …, RATE_LIMITED: '…' }
// after — add the seven managed-file codes (or use Partial<Record<…>>)
```

Unexpected IO stays scrubbed as `INTERNAL_SERVER_ERROR`: the new codes are the
caller-safe ones only.

### `ScopedAuthHook` is nominal

A hand-written function shaped like an auth hook is no longer assignable —
identity now comes from the factory, so scope ownership and the inferred
context cannot drift apart:

```ts
// before — a structural stand-in
const auth: ScopedAuthHook<Scopes> = async (ctx, endpoint) => { … }
// after — create it, then compose domains
const auth = createAuthHook({ resolve, rules })
const composed = composeAuthHooks({ hooks: [auth, billingAuth], defaultScope: 'public' })
```

### Managed-file inspectors also run on reads

An inspector is no longer write-only, and it has a finite default deadline
(15 s). Make it read-aware and idempotent — a read carries no
`declaredMediaType`:

```ts
// before
inspect: ({ declaredMediaType }) => inspectDeclaredType(declaredMediaType!)
// after
inspect: ({ prefix, declaredMediaType, signal }) =>
  inspectBytes(prefix, { declaredMediaType, signal })
```

Set `inspectionTimeoutMs` explicitly when 15 seconds is the wrong budget.

### Direct async-operation binding needs a wire-stable ID

A direct binding reuses the start output as the follow-up wire input, so the ID
schema must parse to itself (`z.input` equals `z.output`, no transform,
coercion, default or overwrite). Anything else is parsed twice:

```ts
// before — a transform silently ran on start and again on every follow-up
defineAsyncOperationContract({ binding: 'direct', id: z.string().transform(Number) })
// after — keep the wire shape, adapt explicitly
defineAsyncOperationContract({
  binding: 'adapted',
  id,
  adapters: { idFromStart, inputFor },
})
```

## Released migration: 0.55.0

### Peer-free `implementRemote`

`implementRemote` now has one canonical, optional-peer-free owner. This keeps
MCP SDK and AI SDK modules out of CLI bundles that only proxy HTTP calls:

```ts
// before
import { implementRemote } from 'stitchkit/tools'
// after
import { implementRemote } from 'stitchkit/remote'
```

### Managed file boundary and strict auth returns

Create one boundary during application bootstrap and pass the capability, never
a per-call directory or host path:

```ts
import { createManagedFileBoundary } from 'stitchkit/files'

const files = await createManagedFileBoundary({ root: '/srv/app-files' })

// before
defineDownloadTool({ defaultDir: '/srv/app-files', resolveUrl, ...common })
defineUploadTool({ upload: (path) => provider.uploadFile(path), ...common })
defineViewFileTool({ baseDir: '/srv/app-files', ...common })

// after
defineDownloadTool({ files, resolveUrl, ...common })
defineUploadTool({ files, upload: ({ bytes }) => provider.upload(bytes), ...common })
defineViewFileTool({ files, ...common })
```

Downloaded `path` is now relative to the boundary and MIME metadata is named
`mediaType`. Update raw `mountDownload`/`mountUpload`/`mountViewFile` configs the
same way. Auth predicates must explicitly return `true`, `false`, or a plain
object of context fields; replace accidental `undefined` fallthroughs with the
intended boolean.

## Released migration: 0.53.0

### Realtime `emit` returns `boolean` instead of `void`

Every **call site** compiles and behaves exactly as before — the return value
is new information (`true` = accepted by the transport, `false` = dropped
while the browser client was disconnected), not a behavior change. What breaks
is **implementing** the interfaces: a test mock or app-side adapter of
`SocketIOClient` / `RealtimeClient` / `ValidatedRealtimeSocket` /
`RealtimeServer` whose `emit` returns `void` no longer typechecks.

```ts
// before — a void mock satisfied the interface
const mock: Pick<RealtimeClient<S, C>, 'emit'> = { emit: () => {} }
// after — report acceptance (true is what a live server-side emit reports)
const mock: Pick<RealtimeClient<S, C>, 'emit'> = { emit: () => true }
```

While migrating, consider replacing hand-rolled `if (client.connected)` guards
with the new honest surface: check `client.emit(...) === false`, or observe
drops centrally with `onDroppedEmit`.

## Released migration: 0.50.0

### The factory's scope union now covers per-endpoint overrides

`createContractFactory<Scope>()` already required a typed `scope` on the
contract. It now holds a per-endpoint `scope` override to the same union. Nothing
to migrate unless an override is outside the union — which was always a bug: the
scope reached no auth rule, and `createAuthHook` threw
`[stitchkit] auth: no rule for scope "…"` on the first request to it.

```ts
const { defineContract } = createContractFactory<'public' | 'user' | 'admin'>()

defineContract({ prefix: 'posts', scope: 'user' }, {
  // before: compiled; failed at request time
  // after:  compile error naming the scope (TypeScript even suggests 'admin')
  purge: { method: 'DELETE', path: '/all', desc: 'Purge', scope: 'admn', output },
})
```

Fix the typo, or widen the factory union if the scope is real. Contracts built
with plain `defineContract` are unaffected.

### A declared `defineErrors` message is now used

`ErrorDefinition` accepts `message`. Nothing to migrate unless a registry already
wrote that key: it type-checked before (excess-property checking does not fire
through a `const` generic) and was ignored, so the code itself went on the wire.

```ts
const { errors } = defineErrors({ GONE: { status: 410, message: 'Long gone' } })
// before: errors.GONE().message === 'GONE'
// after:  errors.GONE().message === 'Long gone'
```

If a registry carried `message` as a note to the reader rather than as
user-facing text, either fix the text or drop the key. A code with no `details`
schema also shows that text to a model (its tool `details` is `{ message }`).

### Optional: adopt `createScopedImplement`

If the app declares one superset handler context because different scopes inject
different fields, replace it with a scope map. This is additive — `createImplement`
still works.

```ts
// before — one context for every scope; `ctx.userId` is typed even in a
// `public` handler, where the runtime never injects it
interface AppContext extends RuntimeContext { userId: string; isAdmin: boolean }
export const implement = createImplement<AppContext>()

// after — each handler typed by its endpoint's effective scope
export const implementFor = createScopedImplement<{
  public: object
  user: { userId: string }
  admin: { userId: string; isAdmin: boolean }
}>()
```

`'public'` must be a key (a contract with no `scope` is `'public'`). Write
endpoints inline in the contract literal: an endpoint hoisted into a variable
widens its `scope` to `string` and is reported as undeclared.

## Released migration: 0.49.0

### The server handle became managed

`createServer()` and `serveNode()` return a handle that owns admission, HTTP
drain, realtime closure and one deadline-bounded runtime stop:

```ts
// before
server.stop()
await socket.io.close()
// after
await server.shutdown({ gracePeriodMs: 30_000 })
```

The runtime-specific instance stays reachable at `.runtime`, so an escape hatch
you already rely on does not disappear — but code that closed transports itself,
in its own order, is now racing the handle. Delete the manual closes rather than
keeping both; the handle's result tells you what it drained and what it forced.

### Socket.IO mounts through the whole handle

```ts
// before
createServer({ websocket: socket.websocket, rawRoutes: [socket.route] })
// after
createServer({ socket })
```

One owner for the route, the WebSocket attachment and the closure. For a raw Bun
lane, keep the composed `websocket` handler and pass `socket` beside it.

### Bun native `routes` are gone

Native routes run before the Fetch handler, so they bypassed managed admission —
which means they also bypassed shutdown, logging and observability, and that is
why they had to go rather than be wired up:

```ts
// before
createServer({ routes: { '/health': () => Response.json({ ok: true }) } })
// after
createServer({ rawRoutes: [{ method: 'GET', path: '/health', handler: () => Response.json({ ok: true }) }] })
```

### The handshake policy takes a Web `Request`

```ts
// before
createSocketIOServer({ serverOptions: { allowRequest: (req, done) => done(null, allowed(req)) } })
// after
createSocketIOServer({ allowRequest: (request) => allowed(request) })
```

The Node-shaped callback is gone, and the policy is now composed with shutdown
admission on both runtimes: a handshake arriving during drain is refused for
you.

## Released migration: 0.48.0

### Typed-client request options move to `.withOptions`

Generated endpoint methods reserve their ordinary call signature for contract
variables. This keeps them directly assignable to callback APIs whose runtime
supplies its own second context argument, including `react-query-kit` and
TanStack Query. Move imperative cancellation to the callable's explicit method:

```ts
// before — endpoint with arguments
await api.create({ name: 'Max' }, { signal })

// after
await api.create.withOptions({ name: 'Max' }, { signal })

// before — endpoint without arguments
await api.health({ signal })

// after
await api.health.withOptions({ signal })
```

Direct query and mutation composition remains unchanged:

```ts
createMutation({ mutationFn: api.create })
createQuery({ queryKey: ['search'], fetcher: api.search })
```

There is no positional-options alias. Ordinary generated methods ignore extra
runtime callback arguments; only `.withOptions` reads `ClientRequestOptions`.

## Released migration: 0.47.0

### HTTP auth moves to the pre-body `authorize` phase

Move the HTTP wiring of `createAuthHook` from `beforeHandle` to `authorize`.
This lets StitchKit reject an unauthorized JSON or multipart request after path
parameter validation but before reading a body chunk. Keep application
preconditions that depend on validated input in `beforeHandle`.

```ts
const auth = createAuthHook({ authenticate, authorize })

// before
createServer({ services, hooks: { beforeHandle: auth } })

// after
createServer({ services, hooks: { authorize: auth } })
```

Tool transports already receive parsed input, so their wiring does not move:

```ts
createMcpHandler({ services, lifecycle: { beforeHandle: auth } })
```

If a custom HTTP authorization hook read `ctx.input`, `ctx.files` or raw body
state, split it: identity/scope checks belong in `authorize`; validated payload
preconditions belong in `beforeHandle` or the domain service.

### Multipart uses a typed descriptor and `ctx.files`

Replace every string multipart declaration, top-level `maxUploadBytes` and
`ctx.file`. The descriptor is now the only source of request, per-file,
cardinality and declared media-type policy.

```ts
// before
upload: {
  method: 'POST',
  path: '/',
  multipart: 'file',
  maxUploadBytes: 25 * 1024 * 1024,
}
upload: ({ file, input }) => store(file, input)

// after
upload: {
  method: 'POST',
  path: '/',
  multipart: {
    maxRequestBytes: 25 * 1024 * 1024,
    files: {
      file: {
        maxBytes: 20 * 1024 * 1024,
        contentTypes: ['image/*', 'application/pdf'],
      },
    },
  },
}
upload: ({ files, input }) => store(files.file, input)
```

Multiple files are repeated under one multipart field name and arrive in the
same order:

```ts
files: {
  attachments: { multiple: true, maxFiles: 8 },
}

await api.upload({ attachments: [firstFile, secondFile] })
// handler: files.attachments is File[]
```

For direct-to-storage delivery, set `delivery: 'stream'` and implement the
endpoint with `defineMultipartStream`. A receiver must consume its Web Stream
and return `{ value, cleanup }`; the final handler sees only receiver values.
There is no deprecated overload or buffered compatibility path under the old
contract shape.

## Worked example — frozen on 0.3, jumping to 0.7

1. `bun.lock` → consumer resolves `stitchkit@0.3.x`.
2. Target: `0.7.0`.
3. Scan CHANGELOG `### ⚠️ Breaking changes` for 0.4.0 … 0.7.0 → **none** (every
   release was additive — new exports, an extra hook argument, opt-in fields).
4. Nothing to migrate.
5. `bun add stitchkit@^0.7.0`, `bun install`.
6. `bun run check` green → runtime smoke → done. New surfaces
   (`STITCH_ERROR_STATUS`, `serveFile`, `scopePrefixes`, `afterToolCall`'s
   `MethodDef`, `maxUploadBytes`) are available to adopt, not required.

## Released migration: 0.46.0

### `REALTIME_CONTRACT_VIOLATION` joined the error registry

Realtime contract failures use the framework error model instead of a bare
`ZodError`, so an exhaustive map stops compiling until the code is added:

```ts
// before
{ …, INTERNAL_SERVER_ERROR: 'internal' } satisfies Record<StitchErrorCode, string>
// after
{ …, INTERNAL_SERVER_ERROR: 'internal', REALTIME_CONTRACT_VIOLATION: 'internal' } satisfies Record<StitchErrorCode, string>
```

Only an exhaustive map breaks. Since 0.56.1 `codeMap` itself is partial, so a
map without the `satisfies` keeps compiling and lets the code travel as itself.

### `RealtimeRejectedEvent.error` is an `AppError`

```ts
// before
onRejected: ({ error }) => error.issues
// after
onRejected: ({ error }) => error.details?.issues   // the ZodError moves to error.cause
```

The envelope gained `reason` and `fault`. The consequence worth checking: code
reading `.issues` directly does not fail to compile if the handler is loosely
typed — it silently reads `undefined`. Grep for `.issues` on rejection handlers.

### CLI construction refuses reserved names

A contract field or tool named `json`, `wait`, `quiet`, `dry-run`, `help`,
`version`, `wait-timeout` or `output-dir` now **throws while the CLI is built**,
instead of being silently shadowed:

```ts
// before: app schedule_job --wait 2h  → {"path":"2h"}, exit 0
// after:  building a CLI over a contract with a "wait" field throws
```

This one fires at startup, not at call time, so an application shipping such a
field crashes on boot after the upgrade. That is deliberate — the old behaviour
corrupted arguments silently — but it means the upgrade is not safe to deploy
without building the CLI once locally.

### `createToolLogger` writes to stderr

stdout is the JSON-RPC channel of a stdio MCP server, and the previous
`console.info` default corrupted it. Pass `log` to redirect if your process
collected tool logs from stdout.

## Released migration: 0.44.0

### MCP TypeScript SDK v2 and protocol `2026-07-28`

This is a hard cut: there is one StitchKit API and no v1 aliases. Applications
that expose MCP install the split server package; applications that implement an
MCP host or run client E2E install the split client package.

```bash
bun remove @modelcontextprotocol/sdk
bun add @modelcontextprotocol/server@^2 ai@^7
# MCP hosts and client-side E2E only:
bun add -d @modelcontextprotocol/client@^2
```

Direct SDK imports move to the split packages too:

```ts
// before
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

// after
import { McpServer } from '@modelcontextprotocol/server'
```

MCP Apps additionally install `@modelcontextprotocol/ext-apps`. That adapter may
carry its own isolated v1-era transitive/peer relationship while the ecosystem
finishes its cutover; it does not permit application code to import the removed
monolithic SDK. Application-owned MCP server and client code uses the v2 split
packages exclusively.

```ts
// before
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { createMcpHandler } from 'stitchkit/tools'

const handleMcp = createMcpHandler({
  serverInfo,
  auth,
  services,
  sessionMode: 'stateless',
})
rawRoutes: [{ method: 'ALL', path: '/mcp', handler: handleMcp }]

// after
import { Client } from '@modelcontextprotocol/client'
import { createMcpHandler, createMcpHttpRoute } from 'stitchkit/tools'

const mcp = createMcpHandler({
  serverInfo,
  auth,
  services,
  legacy: 'serve',
})
rawRoutes: [createMcpHttpRoute({ path: '/mcp', handler: mcp })]
// graceful shutdown: await mcp.close()
```

Keep the owned handle and close it from the same shutdown path as the HTTP
server. A minimal runtime smoke should list tools before shutdown and prove the
closed handler no longer serves requests:

```ts
const mcp = createMcpHandler(config)
const route = createMcpHttpRoute({ path: '/mcp', handler: mcp })

const beforeClose = await route.handler(listToolsRequest)
if (!beforeClose.ok) throw new Error('MCP list-tools smoke failed')

await mcp.close()
```

Remove `@modelcontextprotocol/sdk`, `sessionMode`, `McpSessionMode`, session
stores and all `Mcp-Session-Id` handling. HTTP is always request-isolated and
stateless. `legacy: 'serve'` (default) lets the official SDK negotiate supported
pre-2026 stateless clients on the same endpoint; `legacy: 'reject'` makes it
modern-only. This is not a stateful compatibility transport.

#### Output shape depends on the negotiated protocol era

StitchKit always validates the handler result against the declared output
schema. The negotiated MCP era determines only its wire representation:

| Negotiated era | Non-object `structuredContent` |
|---|---|
| MCP `2026-07-28` | the exact schema-valid JSON root: array, scalar or `null` |
| supported legacy era | the official SDK codec adapts it to `{ result: value }` |

Object roots keep their object shape in both eras. Do not change every consumer
expectation to the modern shape while `legacy: 'serve'` remains enabled. Pin
both protocol versions in the consumer's transport E2E and assert the boundary
explicitly:

```ts
await expectToolOutputForProtocol('2026-07-28', ['a', 'b'])
await expectToolOutputForProtocol('2025-11-25', { result: ['a', 'b'] })

async function expectToolOutputForProtocol(
  protocolVersion: '2026-07-28' | '2025-11-25',
  expected: unknown,
) {
  const client = await connectConsumerMcpClient({ protocolVersion })
  const result = await client.callTool({ name: 'list_notes', arguments: {} })
  expect(result.structuredContent).toEqual(expected)
  await client.close()
}
```

`connectConsumerMcpClient` represents the consumer's real HTTP or stdio setup;
configure its official client with `versionNegotiation.mode.pin` so the test
cannot silently negotiate a different era.

The stdio helper now returns an owned lifecycle handle:

```ts
// before
await createStdioMcpServer(config)

// after
const stdio = await createStdioMcpServer({ ...config, legacy: 'serve' })
await stdio.close()
```

OAuth client registration is now one explicit policy object. CIMD is secure and
enabled by default; DCR is disabled unless supplied:

```ts
// before
mountOAuthProvider({ ...oauth, clients, codes, refreshTokens })

// after
mountOAuthProvider({
  ...oauth,
  clientRegistration: {
    preRegistered: { get: clients.get },
    // optional: dcr: { register: clients.register, get: clients.get }
  },
  codes,
  refreshTokens,
})
```

A URL client id must be HTTPS and serve a document whose `client_id` exactly
matches that URL, with explicit `redirect_uris` and
`token_endpoint_auth_method: 'none'`. Do not keep a consumer-side metadata
fetcher or DCR fallback; StitchKit owns SSRF-safe resolution and caching.

Multi-round input is opt-in on the operation and does not change Agent, CLI or
ordinary HTTP handlers:

```ts
const ConfirmationSchema = z.object({ confirmed: z.boolean() })

mcp: {
  inputRequired: [{
    key: 'confirmation',
    message: 'Confirm this action',
    schema: ConfirmationSchema,
  }],
}
```

Configure `multiRound.state` on the MCP server with a key of at least 32 bytes
and a stable authenticated `principal`. Read accepted typed content from
`ctx.mcpInput.confirmation`. Multiple declarations run in array order, the
aggregate remains exactly typed by key, keys must be unique, and declarations
must fit `multiRound.serving.maxRounds` (default `10`). Do not execute a
destructive side effect before the complete aggregate is accepted. A modern
request missing the declared elicitation capability receives JSON-RPC error
code `-32021`. The official per-request legacy HTTP bridge cannot issue
server-to-client elicitation, so it returns a deterministic failed tool result;
multi-round input is never silently treated as complete.

#### Compatibility matrix

| Host / transport | Tools and Apps | Multi-round input | Continuity |
|---|---|---|---|
| `2026-07-28` HTTP | yes | yes | request-isolated |
| supported legacy stateless HTTP | yes | unsupported result | request-isolated |
| `2026-07-28` stdio | yes | yes | one process connection |
| supported legacy stdio | yes | official SDK bridge | one process connection |
| Agent / CLI / ordinary HTTP | unchanged | not exposed | unchanged |

Subscriptions, cross-request progress and resumable stateful SSE are not
implemented or advertised.

#### Consumer checklist

1. Replace the monolithic SDK with `@modelcontextprotocol/server@^2` and, only
   for hosts/tests, `@modelcontextprotocol/client@^2`.
2. Replace raw MCP route wiring with `createMcpHttpRoute`; retain and close the
   returned handler/stdio handle during shutdown.
3. Delete all session mode, event-store and session-id code.
4. Move OAuth client policy under `clientRegistration`; publish CIMD or enable
   DCR explicitly.
5. Make `authorizeUser` return the exact consented scope subset. The framework
   validates that it is a subset of the request before saving the authorization
   code:

   ```ts
   // before
   authorizeUser: async () => ({ userId })

   // after
   authorizeUser: async (_req, request) => ({
     userId,
     approvedScopes: request.scope?.split(' ') ?? [],
   })
   ```

6. Snapshot `listToolNames`, run one contract tool, one runtime tool, any raw
   multimodal tool and every MCP App resource you use.
7. Exercise modern HTTP and stdio with protocol `2026-07-28`; exercise legacy
   only if `legacy: 'serve'` is part of your support policy.
8. Run the consumer's typecheck and runtime gates. A browser/HTTP-only consumer
   must continue to work without either MCP package.

## Historical breaking migrations through 0.44.0

HTTP observability now completes inside the framework handler instead of a
nested fetch wrapper. Configure request and tool sinks explicitly:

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

Body capture changed from always-on for body methods to opt-in. Set
`includePayload: true` only when the request sink needs the sanitized JSON body.
There is no `createAuditHook` or `audit.http` compatibility path;
`wrapInRequestContext` remains only for custom fetch pipelines.

Tool introspection now accepts one object-shaped contract/runtime surface. Stop
calling the internal contract collector or merging a locally converted runtime
manifest:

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

`ToolNameEntry` adds `kind: 'contract' | 'runtime'`. `TransportSummary` is now
`{ contractServices, runtimeTools, totals, sources }`; replace `services` and
`perService` reads with the explicit counts and mixed-source breakdown. There
is no positional overload and no `buildRuntimeToolManifest`: StitchKit owns the
combined order, transport filtering, canonical presentation schema and
cross-origin collision checks.

`defineErrors` now uses one Zod-first definition object and returns constructors
instead of positional throwers. Add explicit `throw`, move message/details/hint
into one options object, and declare a details schema when that code carries
structured context:

```ts
// before
const { errors } = defineErrors({ QUOTA_EXCEEDED: 429 })
errors.QUOTA_EXCEEDED('Try later', { retryAfterSeconds: 30 }, 'Wait')

// after
const { errors, definitions } = defineErrors({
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

There is no positional overload. A code without `details` forbids them; use an
optional object schema when the details object itself is optional. Read status
and schemas from the frozen `definitions` registry instead of maintaining a
parallel map.

Managed MCP runtime tools are now declared as immutable data. Move protected
registrar calls to `runtimeTools`; rename deliberate raw SDK registration to
`rawTools`. There is no registrar alias:

```ts
// before — protected
createMcpHandler({
  services,
  nativeTools: ({ registerTool }) => registerTool(preview),
})

// after — protected and prepared with the rest of the surface
createMcpHandler({ services, runtimeTools: [preview] })

// before — deliberate raw SDK opt-out
nativeTools: ({ rawServer }, auth) => mountRaw(rawServer, auth)

// after — still a deliberate raw SDK opt-out
rawTools: (server, auth) => mountRaw(server, auth)
```

When identity selects from a bounded set, replace a repeatedly prepared
`services(auth)` factory with a finite registry:

```ts
createMcpHandler({
  surfaces: {
    admin: { services: allServices, runtimeTools: [preview] },
    member: { services: memberServices, runtimeTools: [preview] },
  },
  selectSurface: (auth) => auth.isAdmin ? 'admin' : 'member',
})
```

Keep direct `services(auth)` / `runtimeTools(auth)` only for genuinely
unbounded definitions; StitchKit intentionally does not cache arbitrary auth
values.

Contract success bodies are now determined by the presence of `output`, not by
the handler's runtime value. A nullable output returns JSON `null` with status
`200`; `undefined` with a declared output and non-null data without an output
schema are contract violations:

```ts
// nullable JSON data: 200 with body `null`
session: {
  method: 'GET', path: '/session', desc: 'Current session',
  output: SessionSchema.nullable(),
}

// bodyless operation: 204 with no body
logout: {
  method: 'POST', path: '/logout', desc: 'End the session',
}
```

Add an output schema to every handler that returns data. Omit `output` and
return nothing for bodyless operations; runtime tools follow the same rule and
type no-output handlers as `void`.

`createToolInvoker` now separates immutable registry preparation from per-call
runtime state. Move source/context/lifecycle/hooks/output-strip reporting from
the factory config to the third invocation argument. Use `invokeOrThrow` when a
nested operation should preserve the normalized `AppError` instead of returning
a model-facing failure envelope:

```ts
// before
const invoker = createToolInvoker(services, {
  transport: 'AGENT', context: { identity }, lifecycle, hooks,
})
const result = await invoker.invoke(name, args)

// after
const invoker = createToolInvoker(services, { transport: 'AGENT' })
const result = await invoker.invoke(name, args, {
  context: { identity }, lifecycle, hooks,
})
const data = await invoker.invokeOrThrow(name, args, {
  context: { identity }, lifecycle, hooks,
})
```

There is no static runtime-config overload: request identity must not be retained
by a reusable compiled registry.

Entity cache handlers now require the cached list shape and CRUD policies. Move
`listKey` under `list`, make detail keys event-aware, and state the list-item
identity/projection explicitly:

```ts
// before
createEntityCacheHandlers<Entity>({
  getId,
  listKey: ['entities'],
  detailKey: (id) => ['entities', id],
})

// after
createEntityCacheHandlers<Entity, EntityListItem>({
  getId,
  getListItemId: (item) => item.id,
  toListItem: (entity) => ({ id: entity.id, name: entity.name }),
  list: {
    key: ['entities'],
    shape: 'paginated',
    createAt: 'start',
    updateMissing: 'skip',
  },
  detailKey: (event) => ['entities', event.id],
})
```

Choose `array`, `paginated`, `infinite-array` or `infinite-paginated` to match
the actual cached data. A dynamic `list.key` / `detailKey` receives a
discriminated event and can derive scoped keys from the created/updated entity
or deleted payload. Add `compare` only when the backend has a canonical order;
the framework does not guess it or mutate pagination metadata.

Protected native MCP operations now use the transport-neutral runtime tool
definition. Return the schema-owned value from the handler and move MCP content
or metadata into `present.mcp`; `structuredContent` and `isError` are
framework-owned:

```ts
// before
registerTool({ input, output, handler: async () => ({
  content: [{ type: 'image', data, mimeType: 'image/png' }],
  structuredContent: { assetId },
}) })

// after
const preview = defineRuntimeTool({
  name: 'render_preview', description, identity, input, output,
  handler: async () => ({ assetId, data }),
  present: {
    mcp: (result) => ({
      content: [{ type: 'image', data: result.data, mimeType: 'image/png' }],
    }),
  },
})
runtimeTools: [preview]
```

The removed `NativeMcp*` types have no aliases. Use `RuntimeToolDefinition`,
`RuntimeToolIdentity`, `RuntimeToolHandlerContext` and
`RuntimeMcpPresentation`. The same definition can now be passed to
`mountAgent(services, { runtimeTools: [preview] })`; add `present.agent` only
when the model needs rich text/file content instead of the neutral JSON result.

Trailing wildcards must be named consistently across the path and params schema:

```ts
// before
path: '/app/:slug/*'
params: z.object({ slug: z.string(), '*': z.string() })
ctx.params['*']
api.app({ slug: 'foo', '*': 'a/b' })

// after
path: '/app/:slug/*filePath'
params: z.object({ slug: z.string(), filePath: z.string() })
ctx.params.filePath
api.app({ slug: 'foo', filePath: 'a/b' })
```

Bare wildcards have no compatibility alias; raw routes use the same named form.

### Expected-401 matchers

`HttpClientConfig.authEndpoints` is removed. Replace manual path prefixes with
the operations whose 401 response is expected:

```ts
// before
createHttpClient({ baseUrl, authEndpoints: ['/api/auth/'] })

// after
createHttpClient({
  baseUrl,
  suppressUnauthorizedFor: contractEndpointMatchers(authContract, ['login', 'verify']),
})
```

There is no implicit `/auth/` suppression. Omit `suppressUnauthorizedFor` when
every 401 should emit the global `unauthorized` event.

## The 0.37 migration

Tool presentation is no longer an executable Zod parser. Replace the removed
flatten helpers with the JSON Schema compiler, and choose the explicit
`MountableTool` surface when using the advanced collection API:

```ts
// before
const flat = flattenUnionsDeep(zodSchema)
mountable.schema

// after
const flat = flattenToolJsonSchema(
  z.toJSONSchema(zodSchema, { target: 'draft-07', io: 'input' }),
)
mountable.presentationSchema // model/MCP/manifest JSON Schema
mountable.argumentSchema     // executable CLI argument adapter only
```

Contract and native handlers keep their original Zod schemas; MCP and agent SDK
adapters now forward raw arguments so defaults, coercions, refinements and
transforms execute exactly once inside StitchKit. There are no compatibility
exports for `flattenDiscriminatedUnion`, `flattenUnionsDeep` or
`MountableTool.schema`. → ADR 0050

Tool-call hooks now take one options object. Migrate all three callbacks; there
are no positional overloads:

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

### MCP schema validation

The standalone validator now takes one object and live MCP configs carry the
same rules under `schemaValidation`. Migrate every positional call and every
`onIncompatibleSchema` field; there is no old-shape overload:

```ts
// before
validateMcpSchemas(services, 'throw', logger, { requireTypedProperties: true })
createMcpHandler({ services, onIncompatibleSchema: 'throw' })

// after
validateMcpSchemas({ services, policy: 'throw', logger, requireTypedProperties: true })
createMcpHandler({ services, schemaValidation: { policy: 'throw' } })
```

Put `extend` and `flattenUnionInput` beside `services`, not inside
`schemaValidation`. The handler applies the profile to the exact prepared schema
it advertises. Add `requirePortableFormats: true` when every custom JSON Schema
format must be rejected before a client sees it.

Native MCP registration also changed shape in 0.37. Move protected tools to the
framework registrar; keep an SDK-raw tool only by naming the opt-out:

```ts
// before
nativeTools: (server, auth) => server.registerTool(name, config, handler)

// after — lifecycle, hooks and schema policy apply
nativeTools: ({ registerTool }, auth) => registerTool({
  name, description, identity, input, output, handler,
})

// after — intentionally raw
nativeTools: ({ rawServer }, auth) => rawServer.registerTool(name, config, handler)
```

If a tool hook annotated `endpoint` as `MethodDef`, remove that annotation or
use `OperationIdentity`: native operations have service/action/scope/method but
no HTTP path.

### Node-facing server types

`stitchkit/server` remains Bun-concrete: an explicitly annotated `RawRoute`
still receives `BunServer`. `stitchkit/node` no longer drags Bun declarations
into a Node project. Its raw routes default the host server to `unknown`, and
its Socket.IO handle exposes only Node capabilities:

```ts
// before — Node entry still leaked Bun-only fields and ambient types
const route: RawRoute = { handler: (_req, ctx) => ctx.server?.upgrade(...) }
const socket = await createSocketIOServer(config)
socket.websocket

// after — name a custom embedding host only when one exists
const route: RawRoute<MyHostServer> = {
  handler: (_req, ctx) => useHost(ctx.server),
}
const socket = await createSocketIOServer(config)
socket.io
socket.attach(nodeHttpServer)
```

Node consumers can remove `@types/bun` unless another dependency independently
requires it.

### Managed server shutdown

`createServer()` and `serveNode()` now return the same structural managed
lifecycle. Replace every direct runtime stop and parallel Socket.IO close:

```ts
// before — split ownership
const socket = await createSocketIOServer(config)
const server = createServer({
  services,
  websocket: socket.websocket,
  rawRoutes: [socket.route],
})
server.stop()
await socket.io.close()

// after — one owner and one total deadline
const socket = await createSocketIOServer(config)
const server = createServer({ services, socket })
const result = await server.shutdown({ gracePeriodMs: 30_000 })
```

On Node, keep the same `socket` field and replace `handle.close()` with
`handle.shutdown()`. Runtime-specific diagnostics move under `handle.runtime`;
do not use it as a second shutdown path. Standalone CLI/tools that create a
Socket.IO handle without an HTTP server call `await socket.close()`.

If Bun Socket.IO shares the port with a raw lane, keep the explicit composition
but let the server mount the Socket.IO route:

```ts
createServer({
  services,
  socket,
  websocket: composeWebSocketHandlers([
    webSocketLane({ match: isRaw, handlers: rawHandlers }),
    socketIoLane(socket.websocket),
  ]),
  rawRoutes: [rawUpgradeRoute],
})
```

Move native Bun `routes` entries to `rawRoutes`. Native routes run before the
Fetch handler and therefore cannot participate in admission or drain. Wire
`SIGTERM`/`SIGINT` in the application; the first signal starts `shutdown()`, and
a later signal may abort the same controller. Close MCP, databases and queues
after the server result—those resources remain application-owned.

Move a handshake policy from the Node-only callback shape inside
`serverOptions` to the runtime-neutral top-level policy. It receives a Web
`Request`, may be async, and returns whether to admit the handshake:

```ts
// before
serverOptions: { allowRequest: (request, done) => done(null, allowed(request)) }

// after
allowRequest: (request) => allowed(request)
```

## Your handlers may be returning more than the contract declares

stitchkit validates every handler's return value against the endpoint's `output`
schema and **passes on the parsed result** — so any field the schema does not
declare is silently removed. That is deliberate (the contract is the published
shape of the response), but when you are moving a *live* API onto stitchkit it is
invisible: TypeScript does not reject excess properties, nothing logs it, and the
client just receives fewer fields.

While migrating, turn the diagnostic on:

```ts
createServer({ services, warnOnOutputStrip: true })   // off by default
```

Every removed key is logged as a dot-path with the endpoint that produced it
(`notes.get: secret, nested.alsoSecret`). Tool transports strip identically —
`mountMcp` / `mountAgent` take `onOutputStrip: (toolName, paths) => …`. Read the
list, then either widen the contract or stop returning the field, and turn the
flag back off: it is for the migration window, not for production.

## Tool names may shift between versions

Derived tool names are part of your public surface — an MCP client config or an
agent prompt refers to them by string. Before and after any upgrade that touches
name derivation, diff them mechanically:

```ts
import { listToolNames } from 'stitchkit/tools'
console.log(JSON.stringify(listToolNames({ services, runtimeTools }), null, 2))
```

`listToolNames` never throws on an illegal name — that is deliberate, so it can
show you the offending row when a mount would refuse it. Pin it in a snapshot
test and a shift fails your build instead of your clients.

## When you author a breaking change in stitchkit

You are on the other side of this flow — see
[`AGENTS.md` → Breaking changes & migration](../../AGENTS.md). In short: it is
allowed; write the `### ⚠️ Breaking changes` block with a before → after snippet,
bump the minor (pre-1.0), and migrate the controlled consumers in the same pass.

### Where the migration section goes while the version has no number

Write it here, immediately under the flow above, as
**`## Unreleased migration: <short slug>`**. The slug matters: several unreleased
migrations may sit side by side, and each one belongs to whoever wrote it. Do
**not** reuse an existing `Unreleased migration` heading for a different change —
that is how the 0.57.0 migration was lost, overwritten by the next author before
anyone promoted it.

At release, the release commit promotes every `Unreleased migration` heading into
one `## Released migration: X.Y.Z`, each former heading becoming a `###`
subsection under it. This is the same move the changelog makes when `[Unreleased]`
becomes `## [X.Y.Z]`, and it happens in the same commit.

A release carrying `### ⚠️ Breaking changes` and no matching
`## Released migration: X.Y.Z` is refused by `bun scripts/release-plan.ts` — in
`pre-push` and again in the publishing workflow. The check starts at `0.44.0`;
breaking versions older than that are covered by the summary sections near the
end of this file.
