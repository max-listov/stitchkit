# Local services

A local service is one process on the owner's machine that holds something other programs want to use: the devices of a home, a signed-in account, a browser. `stitchkit/local-service` is what such a service keeps about those programs:

- **clients** — who may call and what each one may do;
- **command receipts** — a command that is repeated runs once;
- **a journal** — who asked for what, and how it ended.

The rest of this page is what surrounds them: how a program connects, how the service knows its caller, and how it runs on a Mac.

To start from a project that has all of it, run `bun create stitchkit my-service --template local-service`.

All three stand in the application's own SQLite database. The application writes the contract, the words and the screens.

```ts
import { Database } from 'bun:sqlite';
import { runSqliteMigrations } from 'stitchkit/application';
import {
  createActivityJournal,
  createCommandReceipts,
  createLocalClientStore,
  LOCAL_SERVICE_MIGRATIONS,
} from 'stitchkit/local-service';
import { z } from 'zod';

const db = new Database('/path/to/home.db', { create: true });
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
runSqliteMigrations(db, LOCAL_SERVICE_MIGRATIONS);

const PolicySchema = z.object({ rooms: z.array(z.string()), control: z.boolean() });

const clients = createLocalClientStore({
  db,
  policySchema: PolicySchema,
  defaults: { rooms: [], control: false },
  widens: (current, next) =>
    (next.control && !current.control) ||
    next.rooms.some((room) => !current.rooms.includes(room)),
  keyPrefix: 'home_',
});
const receipts = createCommandReceipts({ db });
const journal = createActivityJournal({ db });

receipts.recover();
journal.recover();
```

The tables have their own migration ledger, so they stand beside your own migrations and neither list numbers its versions by the other. On Node the handle is `DatabaseSync` from `node:sqlite`.

## Clients

A program connects once and keeps its key. The key is in the answer and nowhere else: the database holds its hash.

```ts
const { client, key, request } = clients.connect({
  name: 'Wall panel',
  policy: { rooms: ['kitchen'], control: true },
});
```

A new client always starts with `defaults`. If it asked for more, `request` waits for the owner. To give a newcomer nothing at all before the owner has seen it, make `defaults` a policy that allows nothing.

On every call, turn the key into the client:

```ts
const client = clients.authenticate(ctx.req ?? ''); // 401 CLIENT_KEY_UNKNOWN or CLIENT_KEY_REVOKED
if (!client.policy.control) throw new Error('This client only reads');
```

`client.id` never changes. Use it for everything you store; the name is for people and may be changed with `rename`.

### Ask the owner only for more

`widens(current, next)` answers one question: does `next` allow anything that `current` does not? A policy that gives up one room and asks for another is wider.

| Call | Who makes it | What happens |
|---|---|---|
| `requestPolicy(clientId, policy)` | the client | not wider: takes effect, answers `null`. Wider: a request that waits |
| `accept(requestId)` / `deny(requestId)` | the owner | the client gets the requested policy, or keeps its own |
| `setPolicy(clientId, policy)` | the owner | takes effect without a request |
| `revoke(clientId)` | the owner | the key stops working and waiting requests are closed |

Serve the owner's calls where a client cannot reach them. StitchKit does not know who the owner is; it only keeps the two groups of calls apart.

A request ends in one of five ways: `accepted`, `denied`, `expired` after `requestTtlMs`, `replaced` when the client asked for something else, `revoked`. Accepting a request that has ended is refused with `409 CLIENT_REQUEST_CLOSED`, so the owner's answer never lands on something they were not shown.

`waitForDecision(requestId, { timeoutMs, signal })` lets a program wait for the answer. `onChange(listener)` tells the owner's screen to read `waiting()` again.

### When the policy changes shape

Policies are stored as JSON and read with `policySchema`. The schema has to read what it wrote before. A stored policy it refuses stops `createLocalClientStore` with the client's ID in the message, so the problem is found at start and not in a client's call. Migrate the stored JSON together with the schema.

## Commands that must not run twice

A client that lost an answer sends the same command again. `idempotent: true` in a contract allows the client to do that; it does not make the server recognise the repeat. `receipts.run` does.

Put the ID into the contract's input. The client makes a new one for each command and repeats it unchanged:

```ts
import { CommandRequestIdSchema } from 'stitchkit/local-service';

const SetPumpInput = z.object({ requestId: CommandRequestIdSchema, on: z.boolean() });
```

```ts
const outcome = await receipts.run(
  {
    clientId: client.id,
    requestId: input.requestId,
    operation: 'pump.set',
    input,
    result: z.object({ on: z.boolean() }),
    signal: request.signal,
  },
  async (command) => {
    const pump = await findPump(); // an error here: nothing was sent
    command.sent();
    const answer = await pump.set(input.on); // an error here: nobody knows
    if (!answer.ok) throw command.failed('PUMP_DRY', 'There is no water');
    return { on: answer.on };
  },
);
```

Every call with this client and this ID gets the same outcome: one made while the command runs waits for it, one made later reads it, also after a restart. `outcome.repeated` says that this call did not run the command. The same ID with another operation or input is refused with `409 REQUEST_ID_REUSED`.

### Write `sent()` before anything leaves

`sent()` is written to disk before it returns. After a crash it is the only thing that tells the two cases apart:

| What happened | Outcome |
|---|---|
| the function returned | `succeeded` with the result |
| it threw before `sent()`, or the process died before it | `rejected`: nothing happened, a new command is safe |
| it threw `command.failed(…)` | `failed`: the other side said no |
| it threw anything else after `sent()`, or the process died after it | `unknown`: read the device, do not send again |

`outcome.retryable` says whether a new command could succeed: what the error said, `true` when the service was stopped before `sent()`, `null` when nobody said, and always `false` for `unknown`.

An `AppError` keeps its code and message in the outcome. Any other error is logged and becomes `INTERNAL_SERVER_ERROR`, so its text does not reach the client.

`signal` ends the wait of one call. The command runs on, and a repeat gets its outcome.

### Send it from a program

The program makes the ID, and it must not read a broken connection as «not done». `sendCommand` does both:

```ts
import { sendCommand } from 'stitchkit/local-service';

const sent = await sendCommand((requestId) => clients.home.setPump({ requestId, on: true }));
if (sent.state === 'answered') show(sent.answer);
else showUnknown(); // read the pump; do not send a new command
```

| What happened | What the program gets |
|---|---|
| the service answered | `answered`, or the service's own error |
| nothing was sent, because nobody listens | the error of the connection |
| the command left and the answer was lost | the same command again with the same ID for up to `repeatForMs`, five seconds by default; the service runs it once and answers with its outcome |
| still no answer | `unknown` |

When your service throws failed outcomes instead of returning them, say how to know one with `isOutcome: (error) => …`. Any other error of a repeat, such as a key that was revoked in between, says nothing about the command, and the answer is `unknown`.

### Limits

- A finished command is remembered for `retentionMs`, seven days by default. A repeat after that runs again, so keep it longer than any client keeps trying.
- A client may have `maxPerClient` remembered commands, 10 000 by default. One more is refused with `429 COMMAND_RECEIPTS_FULL`.
- A result is JSON of at most 64 KiB. One that is larger, or that `result` refuses, cannot be given to a repeat, so the outcome is `unknown` and the reason is logged.
- One process at a time runs commands on a database. Do not call `receipts.run` or `recover` from a second one, such as a command-line tool; let it call the service.
- After a power cut `sent()` is as durable as your `PRAGMA synchronous`. With `NORMAL` the last commits can be lost, and a sent command would read as `rejected`. Use `FULL`.

## Journal

Begin an entry before the call runs and finish it after. A call that takes the service down is then still in the journal.

```ts
import { extractReportedClient } from 'stitchkit/server';

const reported = extractReportedClient(request);
const id = journal.begin({
  operation: 'pump.set',
  kind: 'change',
  target: 'Cellar pump',
  client: { id: client.id, name: client.name },
  origin: { via: 'screen', agent: reported.harness, session: reported.session },
});
journal.finish(id, { outcome: 'succeeded' });
```

`client` is the one the key proved. `origin` is what the caller says about itself, and nothing checks it: show the two differently.

`list` answers by page, the newest first, with the number of all matching entries in `total`. Pass `nextBefore` as `before` for the next page:

```ts
const page = journal.list({ kind: 'change', outcomes: ['failed', 'unknown'], limit: 50 });
const pump = journal.list({ target: 'Cellar pump' });
```

`retention` counts changes and reads apart, 50 000 and 20 000 by default, so a program that polls does not push out the history of changes. Do not put message texts or other content into `target` or `details`: entries are kept.

## Connect a program

A program needs the socket, a key and patience while the service starts. `connectLocalService` is all three:

```ts
import { connectLocalService } from 'stitchkit/local-service';

const { clients, close } = await connectLocalService({
  socketPath: '/path/to/state/home.sock',
  keyPath: '/path/to/state/clients/wall-panel.key',
  contracts: { home: homeContract },
  register: async ({ home }) => (await home.connect({ name: 'Wall panel' })).key,
  headers: { 'x-client-session': 'kitchen' },
});

await clients.home.set({ lamp: 'kitchen', on: true });
```

- **The key.** Without a key file it calls `register` and writes the answer with mode `0600`. Several processes of one program share the file and stay one client. When the service answers `CLIENT_KEY_UNKNOWN`, because its database is new, the program registers again. A revoked client does not.
  - A program that was given its key passes `key` instead of `keyPath` and `register`. No file is written, and an unknown key is refused. The owner's socket asks for no key, because the mode of its file guards it: pass `key: null`.
- **Waiting.** While nobody listens on the socket, a call waits for up to `startTimeoutMs`, ten seconds by default. This covers a restart too. Only a call that was never sent is sent again; one that may have arrived fails, and [`sendCommand`](#send-it-from-a-program) repeats it safely.
  - A function decides for each request: `startTimeoutMs: ({ method }) => (method === 'GET' ? 10_000 : 0)`. A lamp that comes on eight seconds later is worse than a refusal.
- **A slow answer.** Once a call is sent, it may take as long as the `timeout` of its operation in the contract, 30 seconds without one. There is no second limit to set.
- **Who is speaking.** `headers` may be a function. It is asked before each request, so one program can speak for a screen, a voice and a rule.
- **Live state.** Follow a [live feed](live.md#live-feeds) with `followLiveFeed` over `clients.home.watch`. Each one holds a connection; `maxConnections` is 32.

On the server, `clients.authenticate(ctx.req)` reads the key of the request:

```ts
implement(homeContract, {
  set: (ctx) => {
    const client = clients.authenticate(ctx.req ?? '');
    // …
  },
});
```

## Ask the person first

Some calls of the owner give a program more freedom, and a person should see that before it happens. Name the reasons, and the call is refused until it is confirmed:

```ts
import { requireConfirmation } from 'stitchkit/local-service';

allow: (ctx) => {
  requireConfirmation(ctx.req, opensGuard(ctx.input) ? ['Wall panel will see the cameras'] : []);
  // …
};
```

In a command-line tool, wrap the `fetch` of its client:

```ts
import { confirmInTerminal } from 'stitchkit/cli';

const fetch = confirmInTerminal(transport.fetch);
```

It lists the reasons, waits for `yes` and sends the call again with the header `CONFIRMATION_HEADER`. Without a terminal nobody is asked and the refusal stands. An app shows its own dialog and sends the same header.

This makes an interface ask; it does not prove who agreed. Who may make the call at all is the next section.

## Know the program that calls

A key says which client calls. It does not say which program holds the key, and any program of the same user can read a key file. For calls that matter, ask the kernel: `serveNode({ unix })` accepts the connection itself, reads the process on the other end and hands the connection to the HTTP server of the runtime.

```ts
import { implement, serveNode, unixPeerOf } from 'stitchkit/node';

const server = await serveNode({
  unix: { path: '/path/to/state/owner.sock', mode: 0o600 },
  services: [
    implement(ownerContract, {
      whoami: (ctx) => {
        const peer = unixPeerOf(ctx); // { pid: 4711, executable: '/Applications/Home.app/…' }
        return { program: peer?.executable ?? null };
      },
    }),
  ],
});
```

`serveNode` needs the `srvx` package. The peer is read once per connection, when it is accepted. A caller cannot set it: nothing in the request reaches `unixPeerOf`.

It is `undefined` for a request that did not come over the socket, and always on Node, which cannot ask the kernel. Treat `undefined` as a caller nobody knows, and refuse.

**A caller over TCP** has no such mark on its connection. `loopbackPeerOf` searches for the process that holds the other end, among the processes of this account, on Bun and, on Linux, on Node too:

```ts
import { createServer, defineRequestIngress, type LoopbackPeer, loopbackPeerOf } from 'stitchkit/server';

const caller = defineRequestIngress<LoopbackPeer>('caller');
const server = createServer({
  hostname: '127.0.0.1',
  port: 3033,
  services: [home],
  wrapFetch: (next) => (request, bun) => {
    const from = bun?.requestIP(request);
    const peer = from && loopbackPeerOf({ ...from, serverPort: bun?.port ?? 0 });
    if (peer) caller.attach(request, peer);
    return next(request, bun);
  },
});
// caller.from(ctx) → { pid: 4711, executable: '/usr/bin/curl', name: 'curl', workingDirectory: '/path/to/project' }
```

It is `undefined` for an address that is not a loopback one, for a connection that is already closed and for a process the system does not show to this account. It takes a few milliseconds, more on a machine with thousands of open files, so call it only where the answer is used. Do not keep the answer by port: the next program may get the same one. Behind a reverse proxy on this machine the proxy is the caller.

The search sees the connection as it is now, and the kernel notes the peer of a Unix socket when it is opened. Name callers in a journal by either; for the calls of the owner's app prefer the socket.

### Let only your own app decide

Whoever can press «allow» owns the service, so the owner's calls must not be open to every program with a key. On macOS, check that the caller is your app:

```ts
import { unixPeerOf } from 'stitchkit/node';
import { AppError } from 'stitchkit/server';
import { verifyPeerApp } from 'stitchkit/service-host/macos';

async function requireOwnerApp(ctx: { req?: Request }): Promise<void> {
  const peer = unixPeerOf(ctx);
  if (!peer) throw new AppError('OWNER_APP_REQUIRED', { status: 403 });
  await verifyPeerApp(peer, {
    bundleIdentifier: 'com.example.home',
    teamIdentifier: 'A1B2C3D4E5',
  }).catch((cause) => {
    throw new AppError('OWNER_APP_REQUIRED', { status: 403, cause });
  });
}
```

`verifyPeerApp` asks the system about the running process, not about its file. A program with the same name, the same path or a copied bundle does not pass: the signature has to come from your Developer ID, and the hardened runtime has to be on, so no other code can be loaded into the app.

It starts `codesign` twice, so keep the answer for the connection when the owner's app calls often: `unixPeerOf` returns the same object for every request of one connection.

What it does not prove is a person. A program can press a button of the right app. Before a decision that matters, the app asks for Touch ID; [`generateSwiftSDK({ ownerCheck: true })`](server.md#swift-clients) adds the call:

```swift
guard try await StitchOwnerCheck.pass(reason: "allow Wall panel to switch lamps") else { return }
try await client.owner.accept(input: .init(requestId: request.id))
```

## Run it on a Mac

macOS gives access to the local network, the microphone or a folder to a signed identity. An unsigned program has none that survives an update, so both the service and the owner's app are signed. The functions are in `stitchkit/service-host/macos` and need Apple's command-line tools and a Developer ID certificate.

### Build an app

```ts
import { buildMacosApp } from 'stitchkit/service-host/macos';
import { generateSwiftSDK } from 'stitchkit/server';

const app = await buildMacosApp({
  outputDirectory: '/path/to/project/macos/.build.noindex',
  name: 'Home',
  bundleIdentifier: 'com.example.home',
  version: '1.0.0',
  presence: 'menu-bar',
  program: {
    kind: 'swift',
    sources: ['/path/to/project/macos/Home/Main.swift'],
    generated: generateSwiftSDK({ services: { owner: { contract: ownerContract } }, unixSocket: true }),
  },
});
// { appPath, executablePath, signature: { teamIdentifier, cdHash, … } }
```

The service is built the same way around a finished program:

```ts
const service = await buildMacosApp({
  outputDirectory: '/path/to/project/macos/.build.noindex',
  name: 'Home Service',
  executableName: 'home-service',
  bundleIdentifier: 'com.example.home.service',
  version: '1.0.0',
  presence: 'background',
  program: { kind: 'file', path: '/path/to/project/dist/home-service' }, // bun build --compile
  signing: { entitlementsPath: '/path/to/project/macos/bun.entitlements' },
  infoPlist: {
    NSLocalNetworkUsageDescription: 'Home controls the lamps and sockets in your network.',
    NSBonjourServices: ['_hap._tcp', '_matter._tcp'],
  },
});
```

A program compiled by Bun runs JavaScript, so under the hardened runtime it needs the entitlements `com.apple.security.cs.allow-jit` and `com.apple.security.cs.allow-unsigned-executable-memory`.

A build that fails leaves the previous app as it was. End the output directory in `.noindex`, or Spotlight shows the build as a second installed app.

### Have Apple check it

An app that other people download has to be notarized, or macOS refuses to open it:

```ts
import { notarizeMacosApp } from 'stitchkit/service-host/macos';

await notarizeMacosApp({
  path: app.appPath,
  credentials: { keychainProfile: 'home-release' }, // or { keyPath, keyId, issuer } of App Store Connect
});
// { submissionId, stapled: true }
```

It sends the app, waits up to `timeoutMs` (half an hour), attaches the answer and checks it. `notarytool` ends with code 0 also when Apple refuses; here a refusal is `MacosAppError` with `NOTARIZATION_REFUSED`, its text has the command that shows the reasons, and `error.submissionId` names the submission. No answer in time is `NOTARIZATION_PENDING`. The credentials are in neither.

`path` may be a `.dmg` too, or a signed program without an app. Nothing can be attached to a bare program, so `stapled` is `false` and macOS asks Apple at the first start. Build with Apple's timestamp, which is the default of `buildMacosApp`.

### Install an app

```ts
import { installMacosApp } from 'stitchkit/service-host/macos';

await installMacosApp({
  source: app.appPath, // or a .zip that holds the app
  bundlePath: '/Users/example-user/Applications/Home.app',
  bundleIdentifier: 'com.example.home',
  teamIdentifier: app.signature.teamIdentifier,
  open: true,
});
// { state: 'installed' | 'updated' | 'current', … }
```

The signature is checked before the running app is asked to quit, so a damaged or foreign build changes nothing. An app of another product at that place is refused with `FOREIGN_OWNER`. `inspectMacosApp` reads what is installed; `uninstallMacosApp` quits and removes it.

`open: true` opens the app as a person does, so a menu bar app shows its window after every update. Give the arguments with which it starts without one, and an app that ran without a Dock icon stays that way:

```ts
await installMacosApp({ ...options, open: true, quietArgs: ['--menu-only'] });
```

`StitchApp` of [`stitchkit-macos`](https://github.com/max-listov/stitchkit/tree/master/packages/macos#readme) understands `--menu-only`; another app has to read the argument itself.

### Run the service

```ts
import { createMacosService } from 'stitchkit/service-host/macos';

const bundlePath = '/Users/example-user/Applications/Home Service.app';
const home = createMacosService({
  label: 'com.example.home.service',
  bundle: {
    path: bundlePath,
    identifier: 'com.example.home.service',
    install: () =>
      installMacosApp({
        source: service.appPath,
        bundlePath,
        bundleIdentifier: 'com.example.home.service',
        teamIdentifier: service.signature.teamIdentifier,
        running: 'leave', // launchd would start it again
      }),
  },
  program: { executable: 'home-service', args: ['serve'] },
  logPath: '/Users/example-user/Library/Logs/home.log',
  ready: async (signal) => {
    const { build } = await askUntilItAnswers(signal); // your own call over the socket
    return build === thisBuild ? 'current' : 'outdated';
  },
});

await home.install(); // also the update; 'unchanged' when nothing had to be done
await home.status(); // { installed, running, pid, lastExit, … }
await home.restart();
await home.stop(); // stays installed
await home.uninstall({ app: 'remove' });
```

launchd starts the service at login and again after a crash. After `stop` it starts with `restart`, `install` or the next login. `install` leaves a service alone that is up to date and answers; one that hangs is started again. It waits for `ready` and otherwise fails with `NOT_READY` and the path of the log; the service stays installed, so the log can be read. Set `processType: 'Interactive'` for a service that has to answer a person or a device in time; without it macOS puts light limits on its processor and disk use. 

In a checkout, `bundle.install` can call `ensureSignedBundle`, which makes a small signed launcher around `bun`. Two things are then different:

- **The code changes and the app does not.** Let `ready` compare builds and answer `outdated`; `install` then restarts the service.
- **Every checkout has the same app path.** Name yours with `installation: '/path/to/checkout'`. The service of another one is refused with `FOREIGN_OWNER` and not replaced; `error.owner` says whose it is. If that checkout is gone, `uninstall({ owner: 'any' })` removes its service.

**A command line program can be the service itself.** Leave `bundle` out and name the signed file with `program.path`:

```ts
const browser = createMacosService({
  label: 'com.example.browser.service',
  program: { path: '/Users/example-user/.local/bin/browser', args: ['serve'] },
  associatedApp: 'com.example.browser', // its name and icon in the settings of macOS
  logPath: '/Users/example-user/Library/Logs/browser.log',
  ready,
});
```

There is no second app to sign and no process around the program. When its own updater replaces the file, let `ready` answer `outdated` and call `install`; or give `program.install`, which puts the file there. `associatedApp` may name an app that is not installed yet, signed by the same developer. `uninstall` leaves the file.

A changed `HOME` is refused with `FOREIGN_HOME`: launchd has one list of services for an account, and a test in another home directory would replace the real one.

### Look after it while it runs

```ts
import { keepServiceLogShort, onWake } from 'stitchkit/local-service';

keepServiceLogShort({ path: '/Users/example-user/Library/Logs/home.log' });
onWake(() => home.readEverythingAgain());
```

launchd never cuts the log. `keepServiceLogShort` runs in the service itself and leaves the newest megabyte of a file that passed five; started from a terminal it does nothing. `onWake` tells the service that the computer slept: a connection that was open and a command that waited mean nothing then.

### Compile a program that is no app

`buildSwiftProgram` compiles the same sources without an app around them, for example to take pictures of the app's views:

```ts
import { buildSwiftProgram } from 'stitchkit/service-host/macos';

await buildSwiftProgram({
  outputPath: '/path/to/project/macos/.build.noindex/HomeSnapshots',
  sources: [...appSources, '/path/to/project/macos/Snapshots/Main.swift'],
  generated,
  flags: ['-D', 'CHECKS'],
});
```

### Keep the app and the contract together

```ts
import { checkOperationCoverage } from 'stitchkit/testing';

test('the app calls every operation', () => {
  const by = { sources: swiftFiles.map((path) => readFileSync(path, 'utf8')) };
  const exceptions = { 'home.connect': 'a program calls it for itself' };
  expect(checkOperationCoverage({ contracts: { home: homeContract }, by, exceptions })).toEqual({
    missing: [],
    stale: [],
  });
});
```

`by: { surface: 'CLI' }` asks the same of the command line. An exception needs a reason, and one that nobody needs any more is `stale`.
