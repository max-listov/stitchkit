# Local services

A local service is one process on the owner's machine that holds something other programs want to use: the devices of a home, a signed-in account, a browser. `stitchkit/local-service` is what such a service keeps about those programs:

- **clients** — who may call;
- **rights** — what each one may do, where and for how long, and what waits for the owner;
- **command receipts** — a command that is repeated runs once;
- **a journal** — who asked for what, and how it ended.

The rest of this page is what surrounds them: how a program connects, how the service knows its caller, and how it runs on a Mac.

To start from a project that has all of it, run `bun create stitchkit my-service --template local-service`.

All of it stands in the application's own SQLite database. The application writes the contract, the words and the screens.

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

## Rights

A right says who may do what: which program, where, which ability, which action and for how long. `createLocalAccessStore` keeps such rights, asks the owner for them and answers before every action. What is not in it is closed.

The policy of a client stays for what is said of the client as a whole, such as the machine it works on. Whatever the owner allows a program belongs here.

### Say what can be allowed

Declare the places and the abilities in the package your service and its clients share:

```ts
import { defineAccess } from 'stitchkit/local-service/contract';
import { z } from 'zod';

export const homeAccess = defineAccess({
  where: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('device'), deviceId: z.string() }),
    z.strictObject({ kind: z.literal('devices') }), // all of them
  ]),
  abilities: {
    camera: { title: 'Camera', actions: { watch: { words: 'watch small live pictures' } } },
    buzzer: { title: 'Buzzer', actions: { beep: { words: 'beep' } } },
    state: { title: 'State', actions: { see: { words: 'see the state', uncounted: true } } },
  },
});
```

A new ability is one more line. It needs no table, no operation and no request of its own. An ability that belongs to some places only is refused elsewhere by `fits: (want) => …`.

### Keep the rights

```ts
import { createLocalAccessStore } from 'stitchkit/local-service';

const access = createLocalAccessStore({
  db,
  access: homeAccess,
  journal,
  clients: {
    find: (id) => {
      const client = clients.list().find((one) => one.id === id);
      return client && { machineId: client.policy.machineId };
    },
    onChange: clients.onChange,
  },
  covers: (given, wanted) =>
    given.where.kind === 'devices' || isSamePlace(given.where, wanted.where),
});
```

`find` answers `undefined` for a program the owner has stopped. Everything it had ends then.

`machineId` is the client that stands for the machine the program works on, and `null` on the machine of the service. A program on another machine needs the right, and so does its machine. A right of the machine alone gives its programs nothing.

Without `covers` a right holds in its own place alone. It is asked for the same ability and action only.

### Ask before an action

```ts
const use = access.use(client.id, {
  where: { kind: 'device', deviceId },
  ability: 'buzzer',
  action: 'beep',
});
const id = journal.begin({ operation: 'buzzer.beep', kind: 'change', client, grantId: use.grant.id });
await use.run(() => buzzer.beep());
journal.finish(id, { outcome: 'succeeded' });
```

`use` throws when nothing allows it. End every use in one of three ways:

| End | For | A right for one use is spent |
|---|---|---|
| `run(work)` | a command | when it succeeds, not when it throws |
| `follow(source)` | a stream | when the reader leaves or the source ends, not when it fails |
| `end({ spent })` | anything else | as you say |

When the right ends, `use.signal` aborts and `follow` breaks the stream off without waiting for its next item. The program gets the reason:

| Code | What happened |
|---|---|
| `ACCESS_REQUIRED` | nothing allows it |
| `ACCESS_OVER_MACHINE` | the program has the right, its machine does not |
| `ACCESS_IN_USE` | the right is for one use, and that use goes on |
| `ACCESS_REVOKED`, `ACCESS_EXPIRED` | the right ended while it was used |

`find` of the store answers the same question without using anything. Use it to leave out what a program may not see.

Call `access.close()` before the server closes. Streams then break off with `SERVICE_INTERRUPTED`, and a right for one use is still there after the restart. A service that was killed has spent nothing either.

### Give a right to a project or a whole machine

A program can come under several names: a session, the project it works in, the machine it runs on. Name them all, the program itself first, and one that has the right is enough:

```ts
const holders = [`session:${session}`, `project:${machine}/${project}`, `machine:${machine}`] as const;

const use = access.use(holders, want); // use.grant.clientId says which of them had it
const request = access.ask(holders, { wants: [want], reason }); // asked by the session
access.accept(request.id, { clientId: holders[1], once: false, until: null }); // for the project
```

These names need no client of their own. `clients.find` decides about each of them, so a service that verifies its callers another way answers `{ machineId: null }` for the names it accepts. Take the names from what you have verified, never from what the caller says of itself.

The first name stays the limit: its machine must have the right too, and when the owner stops it the other names open nothing for it. `find`, `state` and `watch` take the same list.

### Ask the owner

A program asks for all it needs with one reason. The same question again is the same request:

```ts
const request = access.ask(client.id, {
  wants: [{ where: { kind: 'device', deviceId: 'board' }, ability: 'buzzer', action: 'beep' }],
  reason: 'To say that the TV is on',
}); // null: it has all of it already
```

The owner answers with what they give, which may be less, another place or a shorter time:

```ts
const given = { wants: request.wants, once: false, until: null };
const more = access.adds(request.clientId, given);
requireConfirmation(
  ctx.req,
  more.map((want) => `${name} can ${homeAccess.action(want.ability, want.action)?.words}`),
);
access.accept(request.id, given);
```

`adds` names what the program would get more than it has, also a longer time. When it is empty there is nothing to confirm. One use is less than any right that holds for a while. `accept` only adds: a right that already gives more stays as it is, and the answer names it. `allow` gives a right without a request, and the same right again changes its time, also to a shorter one. `revoke` takes one back and needs no confirmation.

`accept` and `allow` take `confirmedBy`, a word of yours for how the owner said yes, such as `touch-id` or `window`. The right shows it. It is the word of the last yes, and `null` when you gave none.

A request that was denied is answered with the same refusal for `deniedForMs`, ten minutes by default. One that nobody answered expires after `requestTtlMs`, seven days by default. A program may have 20 questions waiting.

### Show who may do what

`overview()` has every right and every request, and `state(clientId)` those of one program. Both have the same shape, `homeAccess.schemas.state`, and both can be watched:

```ts
const feed = liveFeedStream({
  state: homeAccess.schemas.state,
  change: homeAccess.schemas.state,
  maxFrameBytes: 1024 * 1024,
});
// in the handlers
watchAccess: () => access.watchOverview(), // the owner's window
watchMine: (ctx) => access.watch(authenticated(ctx).id), // the program itself
```

`used` is how often a right was used in the last 24 hours and when last, counted from the journal entries that name it. `journal.list({ grantId })` shows those entries. It is `null` for an action marked `uncounted`. `open` is `false` while the machine of the program lacks the right.

### What it does not protect from

A program of the same user can write into the database file and read the key files of other programs. The rows are not signed, because a signature would not notice an older row that was put back. Give the service [an account of its own](#keep-a-secret-from-the-programs-of-the-person) when the programs of the person are not to be trusted.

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
import { connectLocalService, programKeyPath } from 'stitchkit/local-service';

const { clients, close } = connectLocalService({
  socketPath: '/path/to/state/home.sock',
  keyPath: programKeyPath('/path/to/state/clients', 'Wall panel'),
  contracts: { home: homeContract },
  register: async ({ home }) => (await home.connect({ name: 'Wall panel' })).key,
  headers: { 'x-client-session': 'kitchen' },
});

await clients.home.set({ lamp: 'kitchen', on: true });
```

- **The first call.** `connectLocalService` answers at once and opens nothing. The first call reads the key or gets one, and dials. When it fails, the next call tries again.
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

## Let other products use it

A product that needs what this service can do installs its client and calls a function. It knows no socket path, no order of steps and no text of a command line. That client is a package of its own, `@<product>/sdk`, built from the contract the service already has.

The template `local-service` has all of it. For a product named `StitchLights`:

```ts
import { createStitchLightsClient } from '@stitchlights/sdk';

const lights = createStitchLightsClient({ name: 'Wall panel', policy: { control: true } });

const { switches } = await lights.service.list();
const sent = await lights.set({ name: 'desk', on: !switches.desk });
if (sent.state === 'unknown') showUnknown(); // look at the lamp; do not send it again
```

- **`name` and `policy` are what the owner is asked to allow.** No product has a path past the owner.
- **`service` has every operation with its types.** Beside it stand the ones that change something: they go through [`sendCommand`](#send-it-from-a-program), so a lost answer is `unknown` and never a second command.
- **The product's own command line and MCP server use the same client,** so a mistake in it is found at home.
- **The client reads no environment variable.** It runs inside another product, and a `STATE_DIR` there belongs to that product. A test or a second copy passes `stateDirectory`.
- **The owner's operations are not in it.** A program that may ask must not be able to answer.

### Pack it

`bun run sdk:pack` writes the archive to `dist/sdk`. It is [`buildClientPackage`](native-io.md#a-typed-client-as-an-npm-package) with these answers:

```ts
await buildClientPackage({
  name: '@stitchlights/sdk',
  version: packageJson.version,
  entries: { '.': 'src/sdk.ts', './contract': 'src/contract.ts' },
  tsconfig: 'tsconfig.json',
  peerDependencies: { stitchkit: `>=${stitchkit.version} <1.0.0`, zod: `^${zod.version}` },
  forbiddenModules: ['@stitchlights/core', 'packages/core/', 'bun:sqlite', 'node:child_process'],
  proof: { typecheck: ['scripts/sdk-consumer-probe.ts'] },
  outDir: 'dist/sdk',
});
```

The archive appears only after it was installed in an empty project, imported in Node and Bun, and `sdk-consumer-probe.ts` compiled against it. Write into that file the calls that others rely on: a change that breaks them stops the build. `forbiddenModules` keeps the service, its database and native code at home.

### Take it into another product

After a release the other product installs the version from the registry. Before one, give it the archive. With StitchDevKit:

```bash
# "@stitchlights/sdk": "^0.1.0" stands in the package.json of the package that calls it
devkit preview add ../stitchlights/dist/sdk/stitchlights-sdk-0.1.0.tgz --confirm
```

Without it, `bun add ./vendor/stitchlights-sdk-0.1.0.tgz` does the same for one package. Do not import from a neighbour's checkout and do not copy its files: neither has a version, and both break when the neighbour moves a file.

When the client lacks something, add it there. A way around it in the product that calls is knowledge about the mechanism in the wrong place.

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
        const peer = unixPeerOf(ctx); // { pid: 4711, uid: 501, executable: '/Applications/Home.app/…', … }
        return { program: peer?.executable ?? null };
      },
    }),
  ],
});
```

`serveNode` needs the `srvx` package. The peer is read once per connection, when it is accepted. A caller cannot set it: nothing in the request reaches `unixPeerOf`.

It is `undefined` for a request that did not come over the socket, and always on Node, which cannot ask the kernel. Treat `undefined` as a caller nobody knows, and refuse.

**A connection that leaves HTTP** goes to `onUpgrade`: a program asks for `Connection: Upgrade` and speaks its own protocol from there on, for example the plain bytes of an SSH `ProxyCommand`.

```ts
import { connect } from 'node:net';

const server = await serveNode({
  unix: { path: '/path/to/state/owner.sock', mode: 0o600 },
  services,
  onUpgrade: ({ request, socket, peer }) => {
    if (request.url !== '/tunnel' || !peer || !mayTunnel(peer)) {
      const refusal = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
      socket.end(refusal, () => socket.destroy()); // `end` alone waits for the caller to close too
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: raw\r\n\r\n');
    const far = connect({ host: 'far-machine', port: 22, allowHalfOpen: true });
    far.on('error', () => socket.destroy());
    socket.on('close', () => far.destroy());
    socket.pipe(far).pipe(socket);
  },
});
```

- `peer` is what `unixPeerOf` says of a request, and `undefined` where nobody could tell. `allowedUids` holds here too.
- No route, hook or `wrapFetch` runs before it, so check the path and the caller yourself.
- Either side may end first and still read what the other sends. The first bytes of the caller are already in `socket`.
- `shutdown()` waits `realtimeCloseTimeoutMs` for these connections, one second by default, and then cuts them.
- Without `onUpgrade` such a request goes to your routes like any other. Beside `socket` it is refused, because a realtime server answers every upgrade.

**A service of its own user** keeps its secrets from every program of the person. Its callers then belong to somebody else, and the socket has to let them in: put it into a directory they may enter, and name who may connect:

```ts
unix: { path: '/path/to/service/run/owner.sock', mode: 0o666, allowedUids: [501] },
```

The directory stays writable by the service alone. A connection of any other user is closed before a byte of it is read. `unixPeerOf` and `verifyPeerApp` know a caller of another user as they know one of their own; `loopbackPeerOf` does not, because macOS hides the sockets of other users.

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

`verifyPeerApp` asks the system about the running process, not about its file. A program with the same name, the same path or a copied bundle does not pass: the signature has to come from your Developer ID, and the hardened runtime has to be on, so no other code can be loaded into the app. A process that has started another program since it connected is refused too.

It starts `codesign` twice, so keep the answer for the connection when the owner's app calls often: `unixPeerOf` returns the same object for every request of one connection.

What it does not prove is a person. A program can press a button of the right app. Before a decision that matters, the app asks for Touch ID; [`generateSwiftSDK({ ownerCheck: true })`](server.md#swift-clients) adds the call:

```swift
guard try await StitchOwnerCheck.pass(reason: "allow Wall panel to switch lamps") else { return }
try await client.owner.accept(input: .init(requestId: request.id))
```

### Ask the owner through the app

An owner who is in a terminal or in another program does not see your app. The service can ask there, in the same call: it holds the call, the app asks for Touch ID, and with a yes the call goes on.

```ts
import { defineContract } from 'stitchkit/contract';
import { macosOwnerEndpoints } from 'stitchkit/service-host/macos/contract';

// What the app hears and says, on the socket of the owner.
export const ownerAsksContract = defineContract(
  { prefix: 'owner-asks', scope: 'owner' },
  macosOwnerEndpoints,
);
```

```ts
import { createMacosOwnerAsks } from 'stitchkit/service-host/macos';

const owner = createMacosOwnerAsks({
  app: { bundlePath, bundleIdentifier: 'com.example.home' },
  teamIdentifier: 'A1B2C3D4E5',
  installHint: 'Install it: home app install',
});

implement(ownerAsksContract, {
  asks: (ctx) => owner.asks(unixPeerOf(ctx)),
  answer: (ctx) => owner.answer(unixPeerOf(ctx), ctx.input),
});

implement(programsContract, {
  async remove({ input, signal }) {
    const decision = await owner.ask({ reason: `remove ${nameOf(input.id)}` }, { signal });
    if (decision !== 'confirmed') throw new AppError('CANCELLED', { status: 409 });
    return programs.remove(input.id);
  },
});
```

The answer is one of five, and only `confirmed` allows anything:

| Decision | What happened |
|---|---|
| `confirmed` | The owner agreed, to this one action |
| `declined` | The owner said no |
| `expired` | Nobody answered within two minutes (`answerMs`) |
| `withdrawn` | The caller left, or the service stops |
| `already-asked` | The same `key` stands already; its answer belongs to the call that asked first |

When the owner cannot be asked at all, `ask` throws a code of `macosOwnerErrors`: `OWNER_APP_MISSING`, `OWNER_APP_SILENT`, `OWNER_APP_REQUIRED` for an app that is not signed as expected, or `OWNER_NOT_ASKED` when macOS could not ask.

- **Who is asked, and when, is yours to decide.** Call `ask` after a person did something, not for every call of a program: whoever can call it can put a window of Touch ID on the screen.
- **The words come from the service.** Build `reason` from what will really happen, never from a text the caller sends along. Only the app hears them. The app shows one question at a time.
- **The app has to run from its place.** A copy elsewhere, or a development build of the same developer, neither hears a question nor answers one. `requireApp` is the same check for the other calls of the app, so an app that asked by itself is not asked again.
- **A closed app is opened** behind whatever the person does, with `--menu-only`. On a Mac without the app decide yourself, for example with [a confirmation in the terminal](#ask-the-person-first).
- **The caller waits**, so its timeout has to be longer than `answerMs`. Tell the person in the terminal where the question is.
- **`key` names what the question is about.** `isAsking(key)` and `onChange` let other screens say that the owner is asked right now.

In a test, `createTestMac` of `stitchkit/testing/macos` gives `app.runner`: no real app starts, and its processes have the signature you give them. A caller you make up needs the resolved path in `peer.executable`, as the kernel gives it: the temporary folder of a Mac is a link, so pass the folder through `realpathSync` first, or the app is refused with `OWNER_APP_REQUIRED`.

The app's side is [`StitchOwnerAsks`](https://github.com/max-listov/stitchkit/tree/main/packages/macos#a-question-to-the-owner) of `stitchkit-macos`. → [ADR 0408](../decisions/0408-the-owner-answers-inside-the-call-that-asked.md)

### Let a phone answer

An owner who is not at the Mac can answer from an iPhone. The phone shows the question and signs it after Face ID. The app on the Mac checks the signature, and the service goes on.

> **What it does not stop.** Whoever can sign with your developer certificate on this Mac can build an app that passes for yours and answers for the owner, by Touch ID and by phone alike. Say so next to the switch that turns the phone on.

> **Not tried with a real iPhone yet.** The refusals are proven by tests and the list of phones by probes on a Mac. The whole way with Face ID is not. Keep the switch of your product off until you have tried it there.

```ts
const owner = createMacosOwnerAsks({
  app: { bundlePath, bundleIdentifier: 'com.example.messages' },
  teamIdentifier: 'A1B2C3D4E5',
  phone: { programName: 'Messages', machine: { id: machineId, name: 'Desk' } },
});

const questionOf = (request: Request) => ({
  key: request.id,
  reason: `send a message to ${request.to.name}`,
  details: [
    { label: 'Account', value: request.account },
    { label: 'Text', value: request.text },
  ],
  // What will be carried out. A digest stands for each attachment.
  content: { to: request.to.id, text: request.text, files: request.digests },
});

implement(requestsContract, {
  // The phone opened the question. Carry the answer to it as it is.
  challenge: ({ input }) => owner.phone.challenge(questionOf(requests.get(input.id))),
  async allow({ input, signal }) {
    const request = requests.get(input.id);
    const decision = await owner.phone.confirm(questionOf(request), input.proof, { signal });
    if (decision === 'confirmed') await requests.send(request);
    return { decision };
  },
});
```

The schemas for the contract are in `stitchkit/service-host/macos/contract`: `macosOwnerPhoneChallengeSchema` for the output of `challenge`, `macosOwnerProofSchema` for `input.proof` (`ask` of the challenge, `keyId`, `signature`), and `macosOwnerPhoneDecisionSchema` for `decision`. Only `confirmed` allows anything:

| Decision | What happened |
|---|---|
| `confirmed` | A phone the owner allowed has signed this, for this one action |
| `refused` | The signature was not accepted: no phone of the list has given it. After three of them the challenge is over |
| `changed` | What would be carried out is not what the phone showed: give it a new challenge |
| `expired` | Older than two minutes (`answerMs`), used already, or unknown after a restart |
| `withdrawn` | Answered at the Mac or closed meanwhile, or the caller left |
| `already-asked` | The same signature is being checked for another call |

- **Ask for the challenge when the person opens the question,** not when the question arises. That call also opens a closed app, so `confirm` finds it ready.
- **Whoever carries the bytes is not trusted.** They go to the phone as they are, and the phone reads what it shows out of them.
- **`details` is all the owner sees.** Name the account, who gets it and every attachment.
- **Tell `owner.phone.end(key)`** when the question was refused or closed without the app. An `ask` with the same `key` does it by itself, and a yes on the phone takes the question back from the Mac.
- **An answer that did not arrive is unknown,** not a no. Let the phone read the state of the request and never send the yes again by itself.

The list of phones is in the keychain, in a group that macOS opens only to apps of your team. The app needs a provisioning profile of Apple for its App ID, and three entitlements: `com.apple.application-identifier`, `com.apple.developer.team-identifier` and `keychain-access-groups`. A profile allows every group that starts with the identifier of your team, so the App ID needs no capability for it. Without the profile macOS does not start the app:

```ts
await buildMacosApp({
  // …
  signing: {
    entitlementsPath: '/path/to/app.entitlements',
    provisioningProfilePath: '/path/to/messages.provisionprofile',
  },
});
```

Several apps of one team can share the group, so the owner allows a phone once, with the QR code that connects it, a face and a finger. Leave the group out of a development build. The parts for the app and for the iPhone are [`StitchPhones` and `StitchPhoneKey`](https://github.com/max-listov/stitchkit/tree/main/packages/macos#an-answer-from-the-phone) of `stitchkit-macos`. → [ADR 0423](../decisions/0423-the-owner-answers-from-a-phone.md), [ADR 0441](../decisions/0441-a-phone-is-allowed-with-a-face-and-a-finger.md)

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

The service is two files: an app that holds a launcher, and the program.

```ts
const service = await buildMacosApp({
  outputDirectory: '/path/to/project/macos/.build.noindex',
  name: 'Home Service',
  bundleIdentifier: 'com.example.home.service',
  version: '1.0.0',
  presence: 'background',
  // home-launcher, which starts the program with `serve` and nothing else
  program: {
    kind: 'launcher',
    product: 'home',
    commands: [['serve']],
    programIdentifiers: ['com.example.home.service.program'],
  },
  infoPlist: {
    NSLocalNetworkUsageDescription: 'Home controls the lamps and sockets in your network.',
    NSBonjourServices: ['_hap._tcp', '_matter._tcp'],
  },
});
```

### Build the program

`buildBunProgram` makes the program:

```ts
import { buildBunProgram } from 'stitchkit/service-host';

const program = await buildBunProgram({
  entry: '/path/to/project/src/service.ts',
  outputPath: '/path/to/project/dist/home',
  signing: { identifier: 'com.example.home.service.program' },
});
// { path, signature: { teamIdentifier, cdHash } }
```

It compiles like `bun build --compile`, puts the native addon of StitchKit into the file and closes what a compiled program otherwise reads where it starts: a `bunfig.toml` there loads any file into it. `target` names another system: `bun-darwin-x64` is the other kind of Mac, and `bun-linux-x64` or `bun-linux-arm64` is for [Linux](#run-it-on-linux), where nothing is signed.

`__dirname` and `__filename` are `/$bunfs/root` and the program in it, as `import.meta` says. Bun alone writes the directory of the building machine there for every CommonJS package. `define` gives them another value.

`files` puts more into the program, each under the name it then has in `Bun.embeddedFiles`:

```ts
files: { 'parts.tar.gz': '/path/to/project/dist/parts.tar.gz', views: '/path/to/project/views' },
```

#### Start a thread in it

Write the path of the thread out where it starts, and the program carries it:

```ts
const thread = new Worker(new URL('./detector.ts', import.meta.url));
```

This works from any folder of the code, from a package and from another thread. The address may stand in a constant of the same module. One that comes from another module, or a path that is put together at run time, is not found: the program is built, and the thread fails when it starts. The build is refused when one of `plugins` makes the code that starts the thread.

#### Give it a small guard

```ts
const { path, guard } = await buildBunProgram({ entry, outputPath, signing, guard: true });
// dist/home and dist/home-guard
```

A command started with `ownerLoss: 'terminate'` has a guard above it, which ends it when the program is gone. A compiled program is its own guard: it starts itself once more, and that is a whole Bun for each command that runs. With `guard: true` the build puts a native file of some 70 KB beside the program, signed like it as `<identifier>.guard`, and the program uses that.

Release both files, side by side. `installMacosProgram` and `installProgram` take the guard along, refuse one of another developer and remove it when the next version has none. `home-guard` of [`processes`](#name-its-processes) is then this file and not the program. Only a guard that stands beside the program as `<program>-guard` is found, so rename both together.

#### Stop a build

```ts
await buildBunProgram({ entry, outputPath, signal, timeoutMs: 120_000 });
```

`signal` ends the build with a `BunProgramError` of code `CANCELLED`, and `timeoutMs` with `TIMEOUT`. The compiler is killed, nothing of the build stays, and the previous program is as it was. A command that signs is let finish first. Without `timeoutMs` there is no limit: the first build for another system loads the runtime of that system.

Your process stays in its directory meanwhile, and several builds may run at the same time.

#### Make it start faster

Bun reads all of the code of a program before its first line runs, so a command with much code answers late. Two settings help, best together:

```ts
bytecode: true,
splitting: true,
```

`bytecode` compiles the code during the build. The file grows, and nothing else changes.

`splitting` makes a part of its own of what an `import()` loads. The program reads a part when it gets there, so a command that is called often reads only its own code:

```ts
if (process.argv[2] === 'status-line') await import('./status-line');
else await import('./cli');
```

A module that two parts share stands in the program once. It may run before the module that is imported above it, so with `splitting` order is no longer a way to say that one module needs another. A module that needs `./environment` to run first imports it itself. Without `splitting` the order is the written one.

`minify` makes the code smaller. An error then names functions `a` and `b` in its stack; `{ whitespace: true, syntax: true }` keeps their names.

`plugins` takes plugins of Bun, for example one that makes a module during the build. They run in your process, while the compiler has one of its own. `onBeforeParse` is native code of the compiler, so a plugin with it is refused. An addon that such a plugin hands over itself, instead of leaving its file to Bun, is not signed, and macOS does not load it into a signed program.

**Every native addon in the program is signed like the program.** Under the hardened runtime macOS loads only a library of the same developer. Bun writes an addon into the folder for temporary files and takes the one that is there already without looking into it, so any program of the account can replace it. The signature is what keeps the replacement out. For that reason do not give the program `com.apple.security.cs.disable-library-validation`: with it macOS loads whatever lies there.

**A program for an Intel Mac has no signature without `signing`.** Bun for Intel carries that of its authors, and compiling leaves it although the file is another one then. `buildBunProgram` takes it out, on every system it builds on. A program for Apple silicon, which has to have one, gets it from Bun.

**The same code is the same program.** A signature has its time in it, so an addon signed again would make another program. The signed ones stay in `~/.cache/stitchkit/signed-addons`, or in another place that `signing.cachesDir` names, so the directory of the program holds nothing else and may be emptied. `installMacosProgram` answers `current` when nothing changed: a build that is installed after every edit starts the service again only when it has to.

**The launcher keeps the rights of the service from other code.** `BUN_BE_BUN=1` turns every program compiled by Bun into Bun itself, `BUN_OPTIONS` loads a file into it and `NODE_PATH` gives it packages. When such a program is the main one of an app, whoever starts it with a variable has everything macOS allows the service. Here the app is the launcher: it drops `BUN_*`, `DYLD_*`, `NODE_OPTIONS` and `NODE_PATH`, and starts only the program of this service. One name of Bun passes, because it only sets a number: `BUN_GC_TIMER_INTERVAL`, the milliseconds between two looks for memory to free. A service that idles all day wakes the processor less often with `environment: { BUN_GC_TIMER_INTERVAL: '10000' }`.

**The launcher starts no other program.** Each product of a developer has a launcher and programs with the same certificate, and the program of one would have the rights of another. So `programIdentifiers` names what the program is signed as, the `signing.identifier` of `buildBunProgram`. Any other program ends with code 77 before any of it runs, also the launcher of another product. Its links, such as `home-guard`, are the same file and have the same signature.

To change the identifier, build the app with the new one and install both together. When programs under the old one are still installed without a new app, name both until none is left.

**The launcher starts the program only with its own commands.** Every program of the person can write a launchd job for the app of the service, with arguments, variables and a directory of its choice, and macOS gives the rights of the app to whatever comes of it. So `commands` is written into the signed launcher, and any other arguments end with code 77 before the program runs:

```ts
program: {
  kind: 'launcher',
  product: 'home',
  commands: [
    ['serve'],
    ['agent', '--config', { home: '.config/home/node.json' }],
    ['publish', '--name', { any: 'word' }],
  ],
  programIdentifiers: ['com.example.home.service.program'],
  environment: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
  variables: ['HOME_PORT'],
},
```

| Part of a command | What fits |
|---|---|
| `'serve'` | this word |
| `{ home: '.config/home/node.json' }` | this one file in the home directory of the account |
| `{ any: 'word' }` | one value of letters, digits and `._,:=@+-` that does not begin with a hyphen |
| `{ any: 'path' }` | any absolute path, for a place nobody can know before |

With `{ any: 'path' }` the program reads a file that somebody else may have written, or runs it when it is code: check it in the program, and take `home` where the place is known.

The launcher does not believe the job about the rest either:

- **`HOME`, `TMPDIR`, `USER` and `SHELL`** are what the system says about the account, and `PATH` is that of the system. `environment` sets others; it is part of the signature.
- **Other variables of the job** reach the program only when `variables` names them, besides the language and what StitchKit sets. Somebody else can write them: do not start what such a variable names.
- **The directory** is `/`, or `workingDirectory` of the launcher. `workingDirectory: { any: 'path' }` takes the one of the job, for a program that runs nothing it finds there.

`install` compares the service with its launcher before it replaces the program or restarts anything, and says with `INVALID_CONFIG` what the launcher would refuse. A program signed under another identifier is refused before the service is restarted, and the one before is put back. A launcher from an earlier version of StitchKit takes every command, so an app with one is refused: build it again.

`commands: 'any'` is for an app whose purpose is to run commands of others. It takes the arguments, the variables and the directory of the job, so every program of the person can run any code with what macOS allows the app. Allow such an app nothing.

Do not let the program find out from a variable whether it runs as the service: a job can leave one out. Start foreign code with [`rights: 'own'`](#start-code-that-is-not-yours) always.

**The program stands outside the app.** macOS takes every program inside an app for that app, whatever it is signed as, so one that is started there without the launcher would have the rights of the service. The same goes for `helpers`. Outside, with an `identifier` of its own, the program has none.

A program compiled by Bun runs JavaScript, so under the hardened runtime it needs the entitlements `com.apple.security.cs.allow-jit` and `com.apple.security.cs.allow-unsigned-executable-memory`. `signing` of `buildBunProgram` gives it both; `entitlementsPath` replaces them. A program of `kind: 'file'` needs them in `signing.entitlementsPath` of `buildMacosApp`.

`helpers` puts further programs beside the main one, in `Contents/MacOS`. A command with the name of the app, `home` in `Home.app`, is the same file there for a Mac: put it into a directory of its own with `helpers: { home: { path, directory: 'Helpers' } }`.

`extensions` builds what macOS itself starts for the app, such as its widgets:

```ts
extensions: {
  HomeWidgets: {
    point: 'com.apple.widgetkit-extension',
    program: { kind: 'swift', sources: ['/path/to/project/macos/Widgets/HomeWidgets.swift'] },
    displayName: 'Home',
    entitlementsPath: '/path/to/project/macos/Widgets.entitlements',
  },
},
```

Each gets into the app as `Contents/PlugIns/HomeWidgets.appex`, compiled for the same processors and signed before the app. Its identifier is `com.example.home.HomeWidgets`; another one has to begin with the identifier of the app too. macOS starts an extension only in the sandbox and says nothing when it does not start one, so entitlements without `com.apple.security.app-sandbox` are refused. Without `entitlementsPath` it gets the sandbox and nothing else.

A button of a widget does what an App Intent says, and macOS performs it by a description that the Swift compiler does not write. Without it the button is drawn, takes the press and does nothing. So when a source of the extension has `import AppIntents`, `buildMacosApp` writes `Metadata.appintents` into it. The tool for that comes with Xcode only: the command line tools alone build widgets without intents, and one with intents is refused there with `COMMAND_FAILED`. The compiler may still be the one of the command line tools. Intents of the app itself are not described.

The app and its widgets share files through a group: `com.apple.security.application-groups` in the entitlements of both. A group whose name begins with your Team ID, as `ABCDE12345.com.example.home`, needs no provisioning profile, only a Developer ID signature. An app signed ad hoc is refused the folder.

`program.configuration` says what the build is for:

| Configuration | How it compiles | For |
|---|---|---|
| `release` | optimised as a whole, from nothing each time | what other people get; the default |
| `local` | optimised file by file, only what changed | the app you install on your own Mac |
| `debug` | not optimised, only what changed | checks and pictures |

The last two compile several files at once and keep what they made in `.swift-cache` beside the result. Delete that directory to start from nothing.

On a machine where [StitchDevKit](https://github.com/max-listov/stitchdevkit) gives heavy runs their turn, the Swift compiler waits for its own, for up to two hours or for the `queueWaitMs` of the program. The time of the compiler begins when it starts. A build that has only a few changed files to compile does not wait and takes four processors at most. `BUILD_NOT_STARTED` says that a build got no turn. `STITCHKIT_NODE_QUEUE=0` starts it at once, and so does a `runner` of your own.

A build that fails leaves the previous app as it was. End the output directory in `.noindex`, or Spotlight shows the build as a second installed app.

### See an edit at once

While an agent or a person works on the app, `runMacosAppLive` shows each edit in the running window:

```ts
import { runMacosAppLive } from 'stitchkit/service-host/macos';
import { macosAppSources, macosLiveSources } from 'stitchkit-macos';

await runMacosAppLive({
  workDirectory: '/path/to/project/macos/.live.noindex',
  app: () => ({
    name: 'Home Dev',
    bundleIdentifier: 'com.example.home.dev', // not the one of the installed app
    version: '1.0.0',
    presence: 'menu-bar',
    program: {
      kind: 'swift',
      sources: [...macosAppSources(), ...macosLiveSources(), ...swiftFiles()],
      generated: generateSwiftSDK({ services, unixSocket: true }),
    },
  }),
  onEvent: (event) => console.log(event),
});
```

A new function body is compiled alone and put into the app, also of a private or generic type and of several files at once; the window, its fields and its scroll position stay. When the shape of the code changed, such as a stored property, an import or a new file, only what changed is compiled and the app starts again in the same place, without taking the keyboard from another app. A build that fails leaves the window as it is and shows the reason beside it. The first build compiles everything and waits for its turn like every [build of an app](#build-an-app). The event `building` says so, because that can take minutes.

Views need no preparation: a live build adds the line that draws them again. `app` is asked again after every edit, so it sees new files and what is generated. An app that wants its open section back says so in the lines for a [live build](https://github.com/max-listov/stitchkit/tree/main/packages/macos#while-you-work-on-it).

What an edit cannot change without a new start is what already ran: `init`, the start of the app, and menus that AppKit made once.

### See an edit in the installed app

`runMacosAppLive` starts an app of its own, for made-up data. `keepMacosAppLive` puts every edit into the app the person has open, with their own data. The process, the window and the item in the menu bar stay:

```ts
import { keepMacosAppLive } from 'stitchkit/service-host/macos';
import { macosAppSources, macosInstalledLiveSources } from 'stitchkit-macos';

await keepMacosAppLive({
  bundlePath: '/Users/example-user/Applications/Home.app',
  workDirectory: '/path/to/project/macos/.live.noindex',
  live: macosInstalledLiveSources(),
  app: () => ({
    name: 'Home',
    bundleIdentifier: 'com.example.home', // the one of the installed app
    version: '1.0.0',
    presence: 'menu-bar',
    program: {
      kind: 'swift',
      sources: [...macosAppSources(), ...swiftFiles(), '/path/to/project/macos/App/Live/Handover.swift'],
      generated: generateSwiftSDK({ services, unixSocket: true }),
    },
  }),
  quietArgs: ['--menu-only'],
  behindArgs: ['--behind'],
  onEvent: (event) => console.log(event),
});
```

The installed app becomes a small program that holds a library with all of the app in it. An edit is compiled into another library, only what changed, and loaded beside the one that runs. The new build reads its data first, waits until no word is being typed and no sheet is open, and then takes the window. Any edit arrives this way, also a new file or a new property.

- **A build that fails changes nothing.** So does one macOS refuses: the hardened runtime stays on, so the app loads only libraries with the signature of its developer, and `verifyPeerApp` accepts it as before.
- **The first time starts the app once**, behind the app the person works in when `behindArgs` is given, also when it did not run before. So does another icon, `Info.plist` or helper, and every edit of an extension: macOS starts a widget from its file. An app the person has closed is not opened.
- **The checkout may go away.** The last build it was installed with is inside the app. An ordinary `installMacosApp` puts the ordinary app back.
- **Edits do not wait in the queue** for heavy runs. The first build compiles everything and does.

What one build hands to the next only the app knows; it says so in [one more file](https://github.com/max-listov/stitchkit/tree/main/packages/macos#in-the-installed-app) that a release does not have. `once: true` brings the app up to date and answers.

### Show a place in the window

`home show devices --item Lamp` lets an agent open the place that a person should see. The product declares
its screens and what a place has besides one. The command, its answer, its refusals and the way to the window
and back are shared.

```ts
import { defineContract } from 'stitchkit/contract';
import { defineMacosWindow } from 'stitchkit/service-host/macos/contract';
import { z } from 'zod';

export const appWindow = defineMacosWindow({
  // The text says what opens there by its name, and `null` that nothing does.
  screens: { home: null, devices: 'a device or a board', camera: 'a camera' },
  place: { device: z.string().nullable() },
  // What the answer says of an open thing besides its `id` and `name`.
  item: {},
});
export type Place = z.infer<typeof appWindow.place>;
export const windowContract = defineContract(
  { prefix: 'window', scope: 'owner' },
  appWindow.endpoints,
);
```

This entrypoint loads in a browser too, so every client can read the contract. The rest runs on the Mac:

```ts
import {
  askMacosWindow,
  createMacosWindowAsks,
  findMacosWindowItem,
} from 'stitchkit/service-host/macos';

// In the service. `asks` is a stream that the app keeps open, and `tell` takes its answer.
const window = createMacosWindowAsks<Place>({
  describe: ({ screen }) => screen,
  startHint: 'Start it: home app install',
});
implement(windowContract, {
  async show({ input: { screen, item, front } }) {
    // A camera has a window of its own, so its screen always needs one.
    const opensOne = item !== undefined || screen === 'camera';
    const device = opensOne ? findMacosWindowItem(devices(), item).id : null;
    const { stands, place } = await window.show(screen ? { screen, device } : null, { front });
    const open = devices().find(({ id }) => id === place?.device);
    return { stands, screen: place?.screen ?? null, item: open ?? null };
  },
  asks: ({ signal }) => window.listen(signal),
  tell({ input }) {
    window.tell(input);
    return { ok: true };
  },
});

// In the command: a closed app is started behind whatever a person does.
await askMacosWindow({
  ask: () => client.window.show(input),
  app: { bundlePath, bundleIdentifier: 'com.example.home' },
  updateHint: 'Update it: home app install',
});
```

The answer says what is open and where the window stands. A window that shows something else is the refusal
`WINDOW_ELSEWHERE`, and one in which a person fills in a sheet is `WINDOW_BUSY`: nothing was changed there.
`findMacosWindowItem` without a name takes the only thing there is, and otherwise refuses with `ITEM_NEEDED` and
the list. A name for a screen that opens nothing by its name is refused before the service is asked.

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

It sends the app, waits up to `timeoutMs` (half an hour), attaches the answer and checks it. `notarytool` ends with code 0 also when Apple refuses; here a refusal is `MacosAppError` with `NOTARIZATION_REFUSED`, its text has the command that shows the reasons, and `error.submissionId` names the submission. No answer in time is `NOTARIZATION_PENDING`: Apple goes on, `error.submissionId` names that submission too, and the text has the command that waits for it. The credentials are in neither.

`path` may be a `.dmg` too, or a signed program without an app. Nothing can be attached to a bare program, so `stapled` is `false` and macOS asks Apple at the first start. Build with Apple's timestamp, which is the default of `buildMacosApp`.

Apple also looks into archives inside the app or the image: every program and native module in a `.tar.gz` there needs a Developer ID signature and a timestamp of its own. The modules of StitchKit have both.

### Give the disk image a window

`buildSignedDmg` puts an app into a signed `.dmg`. Without more, Finder shows it as any other folder. `window` says how it opens:

```ts
import { buildSignedDmg } from 'stitchkit/service-host/macos';

await buildSignedDmg({
  appPath: app.appPath,
  outputPath: '/Users/example-user/dist/Home.dmg',
  window: {
    size: { width: 640, height: 428 },
    app: { x: 170, y: 200 },
    applications: { x: 470, y: 200 },
    background: '/Users/example-user/home/installer.tiff',
  },
});
```

- **Places** are points from the top left corner below the title bar, and an icon stands there with its centre. The picture starts at the same corner. `size` is the whole window: a title bar takes 32 points of its height.
- **`iconSize`** is 128 when you leave it out.
- **`background`** is a `.png`, `.jpg` or `.tiff`. For a sharp picture on every screen join both sizes into one file: `tiffutil -cathidpicheck installer.png installer@2x.png -out installer.tiff`. Without a picture the window has the colour of the theme.
- **Draw the picture light.** Finder writes the names under the icons in black on it, also in the dark theme (seen on macOS 27.2).
- **Leave the lowest 60 points empty.** Whoever keeps the path bar and the status bar of Finder on has them there, inside the size you gave.

Nothing opens while the image is built, and macOS asks for nothing, so it works on a build server. A place outside the window, or a link to Applications without a place, is refused before the build starts. See [ADR 0403](../decisions/0403-the-window-of-a-disk-image-is-written-not-staged.md).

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

The new app is copied and its signature is checked before the running app is asked to quit, so a damaged or foreign build changes nothing and the screen is empty for the shortest time. With `open`, the previous app starts again when the new one could not take its place. An app of another product at that place is refused with `FOREIGN_OWNER`. `inspectMacosApp` reads what is installed; `uninstallMacosApp` quits and removes it.

A release has to carry the licenses of what is in its programs. `inputs` of the answer names every file the program is made of, with those of its packages.

A program can carry the app in itself, so there is one file to download. Give the packed app to `files` of `buildBunProgram`, and name it as the source:

```ts
await installMacosApp({
  source: { embedded: 'Home.app.zip' },
  bundlePath: '/Users/example-user/Applications/Home.app',
  bundleIdentifier: 'com.example.home',
});
```

Without `teamIdentifier` the app has to be signed by the developer who signed the running program. The same goes for `installMacosProgram` and for `bundle` of `createMacosService`, so a product writes its Team ID nowhere. A program from source is signed by nobody, or by the developer of Bun: name the Team ID there. `SOURCE_MISSING` says that there is no such file, as in a program that was built without the app. `embeddedFile('Home.app.zip')` gives any file of `files`, and `readMacosSignature()` what this program is signed as.

An app that ran with a window while the person worked in another one is started in the background after an update. `behindArgs` are the arguments with which its window opens without taking the keyboard, `['--behind']` for `StitchApp`.

Otherwise `open: true` opens the app as a person does, so a menu bar app shows its window after every update. Give the arguments with which it starts without one, and an app that ran without a Dock icon stays that way:

```ts
await installMacosApp({ ...options, open: true, quietArgs: ['--menu-only'] });
```

With `open: 'behind'` the app never comes to the front by itself, not even when it did not run before; only one that was in front comes back there.

`StitchApp` of [`stitchkit-macos`](https://github.com/max-listov/stitchkit/tree/main/packages/macos#readme) understands `--menu-only` and `--behind`; another app has to read the argument itself.

### Run the service

A product on a Mac has three parts, and the person sees only the last one:

| Part | Place |
|---|---|
| The program: the code of the service, and the command line when it has one | `~/.local/libexec/com.example.home.service.programs`, or `~/.local/bin` |
| The app of the service: its name, its icon and its rights in macOS | `~/.local/libexec/Home Service.app` |
| The app of the person | `~/Applications/Home.app` |

Everything in an Applications folder is shown to the person, also an app that is marked as a background one, so `createMacosService` keeps the app of the service out of it. macOS does not look for apps in a hidden directory, so `install` tells it about this one each time.

```ts
import { createMacosService, installMacosProgram } from 'stitchkit/service-host/macos';

const teamIdentifier = service.signature.teamIdentifier;
const home = createMacosService({
  label: 'com.example.home.service',
  bundle: {
    name: 'Home', // ~/.local/libexec/Home Service.app
    identifier: 'com.example.home.service',
    teamIdentifier,
    install: (bundlePath) =>
      installMacosApp({
        source: service.appPath,
        bundlePath,
        bundleIdentifier: 'com.example.home.service',
        teamIdentifier,
        running: 'leave', // launchd would start it again
      }),
  },
  processes: { product: 'home', helpers: ['watcher'] },
  program: {
    args: ['serve'],
    install: (path) =>
      installMacosProgram({
        source: program.path,
        path, // beside the app, as home-service
        identifier: 'com.example.home.service.program',
        teamIdentifier,
      }),
  },
  logPath: '/Users/example-user/Library/Logs/home.log',
  ready: async (signal) => {
    const { build } = await askHome(signal); // your own call over the socket
    return build === thisBuild ? 'current' : 'outdated';
  },
});

await home.install(); // also the update; 'unchanged' when nothing had to be done
await home.status(); // { installed, running, pid, lastExit, … }
await home.restart();
await home.stop(); // stays installed
await home.install({ keepStopped: true }); // updates it and leaves it stopped, when somebody stopped it
await home.uninstall({ app: 'remove' });
await home.app(); // { path, installed, registered, copies }, for a check of the installation
```

`ready` asks once. While the service starts, the call fails, and `ready` is asked again every 200 ms: write no loop. When `readyTimeoutMs` is over, the last failure is in the message. A process that ends before it answered is not waited for: the installation fails at once and the earlier build comes back.

Several services can share one app: give each its own `label` and `program` and the same `bundle`. `uninstall({ app: 'remove' })` leaves the app while another one runs from it.

#### Start it from time to time

A program that does its work and ends, for example every hour, needs no process in between:

```ts
const cleanup = createMacosService({
  label: 'com.example.home.cleanup',
  bundle, // the same app as the service above
  processes: { product: 'home', role: 'cleanup' },
  program: { args: ['cleanup'], install },
  logPath: '/Users/example-user/Library/Logs/home-cleanup.log',
  schedule: { everySeconds: 3600 },
});
await cleanup.install();
```

`schedule` stands in the place of `ready`: `install` ends when launchd has the job, and nothing waits for a run. Every call works as before. `status()` says `running: false` between two runs, and `lastExit` how the last one ended. `cleanup` has to be one of the `commands` of the launcher.

- **The first run comes after `everySeconds`.** `atLoad: true` runs it at once and at every login too.
- **launchd starts nothing while a run goes on**, and one run for all that a sleeping Mac has missed.
- **An update ends a run that goes on**, as `restart` and `stop` do. Work that must not stop half way needs a way to go on.
- **A service that ran all the time gets a schedule by `install`**, under the same label, and the other way round. The earlier one comes back when the new one cannot be installed.

On Linux `installSystemdTimerPair` does this.

### Name its processes

macOS calls a process by the name of its file, so a service with helpers is a row of equal names, or of `bun`. With `processes` each has its own:

| Process | What it is |
|---|---|
| `home-launcher` | the app of the service: launchd starts it and macOS gives it the rights |
| `home-service` | the service |
| `home-watcher` | a helper it starts |
| `home-guard` | ends the helper when the service is killed; `runNativeCommand` starts it with `ownerLoss: 'terminate'`. A small file of its own when the program was [built with one](#give-it-a-small-guard) |

The service starts a helper as itself with other arguments:

```ts
import { runNativeCommand, serviceHelper } from 'stitchkit/process';

await runNativeCommand({
  ...serviceHelper('watcher', ['watch', 'front-door']),
  ownerLoss: 'terminate',
});
```

In a checkout, on Linux and without `processes` the same line works, and the process has the name of the program.

- **The names take no room.** They are links to the one program, in `com.example.home.service.programs` beside the app. `install` makes them; in an archive they would become copies of the whole program.
- **A name has 31 characters at most**, small letters, digits and hyphens. macOS cuts the rest, so a longer one is refused.
- **Several services of one app** say what each does with `role`: `{ product: 'home', role: 'journal' }` is `home-journal`.
- **A program with a `path` of its own has them too**, for example a command line in `~/.local/bin`. Whatever replaces that file has to call `install` or `restart` then: until that the names mean the previous program, also when launchd starts the service again by itself.
- **The working directory is `/`** and not the home directory, unless the launcher was built with another. A compiled program looks for a package it does not contain in `node_modules` there and above, and every program of the person can write to the home directory.

A service that ran before without names moves to them by `install` in the same place. Keep its bundle identifier and Team ID.

### Start code that is not yours

macOS gives every process below the launcher the rights of the service: the local network, the microphone, a folder the person allowed. Code of somebody else must not have them. That is `ffmpeg` from Homebrew, which any program of the person can replace, so a full path or a fixed `PATH` does not help, a script of the person, a command of an agent, and a helper of yours that runs extensions. Start it with `rights: 'own'`:

```ts
import { runNativeCommand, serviceHelper } from 'stitchkit/process';
import { bootstrapPackageProcess } from 'stitchkit/process/bootstrap';

// At the start of the program, before its own code:
if (!bootstrapPackageProcess()) await main();

await runNativeCommand({
  executable: '/opt/homebrew/bin/ffmpeg',
  args: ['-i', camera, output],
  rights: 'own',
  ownerLoss: 'terminate',
});

await runNativeCommand({
  ...serviceHelper('extension', ['run', path]),
  rights: 'own',
  ownerLoss: 'terminate',
});
```

The service starts itself once more, macOS makes that process responsible for itself, and it becomes the command. The PID, the input, the output, the group, the exit code and the guard are those of the command, and Activity Monitor shows its name. What it starts has no rights of the service either.

- **It asks macOS afterwards** who is responsible for the process, because Apple does not document the function. If that is not the process itself, it ends there with 126 and says why, and the command never runs.
- **The environment of the command acts on the command alone.** `BUN_OPTIONS` or `NODE_OPTIONS` in it would otherwise load a file with the rights of the service.
- **A program that is not there** is `COMMAND_UNAVAILABLE`, as for every other command. A name without a slash is looked for on the `PATH` of the command.
- **The program needs `bootstrapPackageProcess()`**; without it the command is refused. Import the modules that hold foreign code after it, with `import()`: a module imported before it runs with the rights.
- **Sources in a terminal, and every system but macOS**, have nothing to give up, and the command starts directly. The service of a checkout does give them up when it was installed with `processes`.
- **It costs two starts of your program**, about 0.1 s. A tool of macOS that runs nothing of the person, such as `/bin/ps`, does not need it.

`streamNativeCommand`, `launchWork` and `workCommand` take the same `rights`.

#### Find the programs of the person

launchd and systemd start a service with the folders of the system alone, so `brew`, `ffmpeg` or `bun` are not there. `serviceSearchPath` is a `PATH` that has them, the same wherever the service was started:

```ts
import { serviceSearchPath } from 'stitchkit/process';

const PATH = serviceSearchPath({ homeDirectory: homedir() });
const ffmpeg = Bun.which('ffmpeg', { PATH });
```

It holds the folders of `first`, `~/.local/bin` and `~/.bun/bin` of `homeDirectory`, Homebrew on a Mac, and the system. A folder stands where it is named first, so `first: ['/usr/bin', '/bin', '/usr/sbin', '/sbin']` puts the programs of the system before those of Homebrew. Without `homeDirectory` it names no folder of the person. Give it to a launcher as `environment: { PATH: serviceSearchPath() }`.

#### Start a program that outlives the service

An updater that stops the service cannot be its child: `runNativeCommand` holds the output and the life of the command. Start it with `startDetachedCommand`:

```ts
import { startDetachedCommand } from 'stitchkit/service-host/work';

const { pid } = await startDetachedCommand({
  executable: '/opt/homebrew/bin/brew',
  args: ['upgrade', 'home'],
  env: { HOME: homedir(), PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
  rights: 'own',
  outputPath: join(logs, 'update.log'),
});
```

It has a process group of its own, and launchd ends only the group of the service. systemd ends everything the service has started, so there the command gets a scope of its own, and it is refused with a `WorkLaunchError` where it would end with the service. The output goes to a file, because a pipe would end with the service and the updater at its next line. The file is emptied first: read it for the outcome after the restart.

### Give the service commands

The person installs, stops and repairs the service with your command. `explainHostRefusal` gives them the words of the system and the next step:

```ts
import { defineCliCommand } from 'stitchkit/cli';
import { explainHostRefusal } from 'stitchkit/service-host';
import { z } from 'zod';

const hints = {
  NOT_INSTALLED: 'Run: home install',
  FOREIGN_OWNER: 'Use that installation, or uninstall it there and run this command again.',
  NOT_READY: `The reason is in ${logPath}`,
};

defineCliCommand({
  name: 'restart',
  description: 'Restart the installed service.',
  input: z.object({}),
  output: z.looseObject({ running: z.boolean(), pid: z.number().nullable() }),
  handler: () => explainHostRefusal(() => service.restart(), hints),
});
```

Without it the terminal says only `Internal server error`: the CLI hides an error it does not know, because its text may not be meant for the caller. The codes are the same on a Mac and on Linux. `details` has the message, `earlierIsBack` when an update went back, and the `owner` of another installation. Whoever runs such a command owns the machine, so do not wrap a handler that someone else can call.

### When an update does not answer

`install` waits `readyTimeoutMs` for the new build. When it does not answer, the service is as it was: the app, the program, the names of the processes and the definition from before, and it runs again if it ran. The call fails with `NOT_READY` when the earlier service answers again, so whatever asks it next gets an answer. It has `readyTimeoutMs` for that too, and `outdated` from `ready` is enough. The message says what became of it. `restart` does the same for the names, when the program at `program.path` was replaced.

There is nothing to go back to, and the new build stays, when:

- **the earlier service did not run** either, as one that ended again and again;
- **something else had replaced the program** before the call. Let `program.install` or `bundle.install` do it, and the build from before is kept until the new one answers.

`error.earlierIsBack` says the same to a program: `true` when the earlier service is in its place, `false` when it is not, and `undefined` when there was none to go back to.

An installer that is killed half way can do none of this. `status().unfinished` is `true` then: the service is down and nobody stopped it, and the next `install` finishes the work. After `stop` it is `false`, so whatever repairs services leaves that one alone.

What the new build did to its data stays. A migration that the earlier build cannot read needs a way back of its own.

### Move a service

`install` moves a service that an earlier release put somewhere else. It starts the service at the new place, waits until it answers and removes the old app; when the new one does not answer, the old one [is there again](#when-an-update-does-not-answer). `status().movePending` is `true` until then.

An old app is recognized by its bundle identifier and its Team ID, wherever it stands. When the service was part of the person's app, or a file without an app, name that program; it stays where it is:

```ts
createMacosService({
  // …
  movedFrom: ['/Applications/Home.app/Contents/MacOS/Home'],
});
```

A service may also have run in a program of another developer, such as a script that launchd started with Bun. Say whose program it was:

```ts
movedFrom: [{ path: '/Users/example-user/.bun/bin/bun', teamIdentifier: '7FRXF46ZSN' }],
```

Keep the bundle identifier and the Team ID of a service, or macOS asks the person again for what it had allowed.

### An app around a program that updates itself

When the program is one file in `~/.local/bin`, name it with `path`. The app with the launcher is the same: it is built, signed and notarized once, and works for every home directory:

```ts
createMacosService({
  // … with `bundle` and `processes` as above
  program: { path: '/Users/example-user/.local/bin/home', args: ['serve'] },
});
```

The `args` have to be one of the [`commands`](#build-an-app) of the launcher.

`install` also restarts the service when the program was replaced at the same path. The launcher passes signals on and ends the way the program ended. It is the process launchd started, so the `pid` of `status` is its own.

macOS gives the rights of the app to whatever the launcher starts, so it starts only a program signed by the same developer as one of `programIdentifiers`, and checks the process before any of it runs. Another one ends with code 77 and a line in the log. Compile and sign the program with [`buildBunProgram`](#build-an-app), under another identifier than the app. A `path` inside an app is refused.

`otherTeams` lets it start programs of other developers too, under the same `programIdentifiers`. For an interpreter that means every script the account can write, so prefer a compiled program.

### Ask which process answers

A service that answers on a port may be a stranger: a program somebody started in a terminal took the port first. Let the answer carry its PID, and ask `owns` in `ready`:

```ts
ready: async (signal, { owns }) => {
  const { pid, build } = await askHome(signal);
  if (!(await owns(pid))) throw new Error('Another program answers on the port');
  return build === thisBuild ? 'current' : 'outdated';
},
```

`owns` also knows the program that a launcher started, so compare no parents yourself. `ready` is not told the PID of the service, because a build that starts and then says nothing has one too. Ask for something only a working service can answer. One without a socket of its own is asked where its work arrives, for example at the service that receives it: "has your worker reported since it started?"

`home.owns(pid)` answers the same at any time, and `home.isCurrent()` whether the running service is the build that is installed: an updater may have put a new one there without a restart.

### Keep it running

launchd starts the service at login and again after a crash. After `stop` it starts with `restart`, `install` or the next login. `install` leaves a service alone that is up to date and answers; one that hangs is started again. It waits for `ready` and otherwise fails with `NOT_READY` and the path of the log; the service stays installed, so the log can be read. Set `processType: 'Interactive'` for a service that has to answer a person or a device in time; without it macOS puts light limits on its processor and disk use. `umask: '0077'` closes the files that the service and its commands write to every other account.

In a checkout, `bundle.install` can call `ensureSignedBundle`, which makes a small signed launcher around `bun`. Two things are then different:

- **The code changes and the app does not.** Let `ready` compare builds and answer `outdated`; `install` then restarts the service.
- **Every checkout has the same app.** Name yours with `installation: '/path/to/checkout'`. The service of another one is refused with `FOREIGN_OWNER` and not replaced; `error.owner` says whose it is. If that checkout is gone, `uninstall({ owner: 'any' })` removes its service. A product whose service now has one place whatever marked it before takes over the marked ones with `earlierInstallations: 'any'`, or with a list of the marks.

**A command line program can be the service itself.** macOS then shows it by its file name, or by the name of the developer. Leave `bundle` out and name the signed file with `program.path`:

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

A changed `HOME` is refused with `FOREIGN_HOME`, on a Mac and for the service of a user on Linux: the system has one list of services for an account, and a test in another home directory would replace the real one. A question has an answer there: `status()` says that nothing is installed, and `uninstall()` answers `false`. So a program that asks for its service at the first start needs no catch.

An app in `/Applications` is kept from a changed `HOME` in the same way: `inspectMacosApp` finds none there, and `installMacosApp` is refused. An app in the `Applications` folder of that home is its own.

### Keep a secret from the programs of the person

A service of the person's account hides nothing from the other programs of that account. Give the service an account of its own, and nobody but it reads its files:

```bash
sudo sysadminctl -addUser _home -UID 480 -roleAccount
id _home
```

`sysadminctl -h` says which numbers such an account may have; on macOS 27 they are 450 to 499. With another number it makes no account and still ends with code 0, so the second command asks for the account itself.

```ts
const home = createMacosService({
  label: 'com.example.home.service',
  runAs: '_home',
  homeDirectory: '/private/var/home-service',
  umask: '0077',
  bundle: {
    name: 'Home', // /Library/PrivilegedHelperTools/Home Service.app
    identifier: 'com.example.home.service',
    teamIdentifier,
    install: (bundlePath) =>
      installMacosApp({ ...app, bundlePath, running: 'leave', owner: 'root' }),
  },
  processes: { product: 'home' },
  program: {
    args: ['serve'],
    install: (path) => installMacosProgram({ ...signedProgram, path }),
  },
  logPath: '/private/var/home-service/service.log',
  ready,
});
```

`install` makes `homeDirectory` closed to everybody else, gives it to the account and passes it to the program as `HOME`. The home the system keeps for such an account is always `/var/empty`; an account with another one is refused, because the launcher would give the program that.

macOS starts it with the Mac, also when nobody logs in. The service belongs to the whole machine, so `install`, `restart`, `stop` and `uninstall` need root and otherwise answer `ROOT_REQUIRED`; `status` is for everybody. The program must not be one that the person's programs can replace: a file, or a directory above it, that somebody else than root can change is refused.

When a service of the person's account gives its TCP port to one with `runAs`, remove the old one first and let the new one try again for a while: macOS does not give the port to another user before the last client has closed its connection, and says `EADDRINUSE`. A test as root does not show that.

Clients of the person reach it over a socket with [`allowedUids`](#know-the-program-that-calls), and `verifyPeerApp` tells the person's app from the rest.

### Look after it while it runs

```ts
import { keepServiceLogShort, onWake } from 'stitchkit/local-service';

keepServiceLogShort({ path: '/Users/example-user/Library/Logs/home.log' });
onWake(() => home.readEverythingAgain());
```

launchd never cuts the log. `keepServiceLogShort` runs in the service itself and leaves the newest megabyte of a file that passed five; started from a terminal it does nothing. It looks at the log at most once a minute, and only after something was written. A log that cannot be cut, on a full disk for example, does not end the service; `onError` hears of it once. `onWake` tells the service that the computer slept: a connection that was open and a command that waited mean nothing then.

A computer also falls asleep in the middle of the work of a service. `keepAwake` prevents that until the function it returns is called:

```ts
import { keepAwake } from 'stitchkit/local-service';

const maySleep = keepAwake();
try {
  await record();
} finally {
  maySleep();
}
```

Any number of callers can hold it at a time. The screen may go dark, and the person can still close the computer. It works on macOS and on Linux with systemd, and ends with the process that asked, however that ends.

### Test the service

`createTestMac` of `stitchkit/testing/macos` stands in for launchd, the keychain and Apple's tools, on a Mac and on Linux alike. Files are real, so a test reads on the disk what an installation left there. Nothing starts, and waiting costs no time.

```ts
import { createTestMac } from 'stitchkit/testing/macos';

const mac = createTestMac();
const service = notesService({ home, runner: mac.runner, adapter: mac.launchd, teamIdentifier: mac.team });

writeFileSync(built, 'one');
mac.sign(built, { identifier: 'com.example.notes.service.program' });
await service.install();
expect(mac.job).toMatchObject({ label: 'com.example.notes' });

// A build that ends at once: the one before it comes back.
mac.started = (job) => {
  if (readFileSync(program, 'utf8') === 'two') job.pid = null;
};
writeFileSync(built, 'two');
mac.sign(built, { identifier: 'com.example.notes.service.program' });
await expect(service.install()).rejects.toMatchObject({ code: 'NOT_READY' });
expect(readFileSync(program, 'utf8')).toBe('one');
```

- **`notesService`** is your own function around `createMacosService`. It passes the two on as `runner` and `adapter`, and so do `installMacosApp`, `installMacosProgram` and `buildMacosApp` with `runner`.
- **A signature belongs to the contents.** A file that changes after `mac.sign` is not signed, and an app with another file in `Contents/MacOS` is not intact. `sign` takes another `team` for the program of a stranger.
- **`mac.starts`** has the program of every start, `mac.calls` every command, and `mac.changes` what was changed in launchd. Set `mac.calls.length = 0` before a second `install`, and expect `mac.changes` to be empty.
- **`mac.load`** loads a definition that an earlier version of your program left behind.
- **`mac.answer`** is asked first about every command. Let it refuse a notarization, or hand `clang` to the real Mac.
- **`installMacosApp`** exchanges two apps in one step, which only a Mac can do. Give it `adapter: mac.swap` when the test also runs on Linux.

`createTestSystemd` of `stitchkit/testing/systemd` does the same for Linux, also on a Mac:

```ts
import { createTestSystemd } from 'stitchkit/testing/systemd';

const systemd = createTestSystemd();
const service = notesService({ home, adapter: systemd.adapter });

await service.install();
expect(systemd.unit).toMatchObject({ name: 'notes.service', enabled: true });
```

It is asked the same way: `starts`, `calls`, `changes`, `started`, `stopped`, `answer` and `load`. `systemd.unit.pid = null` is a program that has ended by itself. A timer has no process: `active` says that it runs. `systemd.lingers` says whether the services of the account start with the machine; an installation asks for it, and `answer` can refuse that.

What such a test cannot say is whether Apple accepts the result. Keep one run on a real Mac for that, with a service and an identifier of its own.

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

## Run it on Linux

`createSystemdService` has the calls of [`createMacosService`](#run-the-service), so the commands of a product are the same on both systems:

```ts
import { createSystemdService, installProgram } from 'stitchkit/service-host';

const home = createSystemdService({
  name: 'home', // home.service
  program: {
    path: '/home/example-user/.local/bin/home',
    args: ['serve'],
    install: (path) => installProgram({ source: '/path/to/the/new/home', path }),
  },
  processes: { product: 'home', helpers: ['watcher'] },
  unit: {
    description: 'Home',
    environment: { PATH: '/usr/local/bin:/usr/bin:/bin' },
    umask: '0077',
  },
  ready: async (signal) => {
    const { build } = await askHome(signal);
    return build === thisBuild ? 'current' : 'outdated';
  },
});

await home.install(); // 'installed', 'updated' or 'unchanged'
await home.status(); // { installed, running, pid, lastExit, startsAtBoot, unfinished, … }
await home.restart();
await home.stop();
await home.uninstall();
```

`unit` takes everything else [`renderSystemdServiceUnit`](../api/reference.md) does. Where it says nothing, the service comes back five seconds after it ended, however often that happens, and has 25 seconds to stop.

- **Root installs a service of the machine, anybody else one of their own**, without root. `scope` says it explicitly.
- **The service of a user ends with the last logout**, unless the user may linger. `install` asks for that, which most systems allow without a password. `startsAtBoot` is `false` when it was not allowed; then somebody with root runs `loginctl enable-linger <user>`.
- **It works from a shell of `sudo -u` or `su`** too, which do not say where the systemd of the user listens.
- **An update that does not answer is replaced by the build from before.** The program and the unit are back, it runs again, and the call waits until it answers. The error is `NOT_READY`, and `rolledBack` says whether that worked. The program comes back when `install` of `program` replaced it; when something else did, that has to keep the earlier one. The earlier unit stays also when its program is not back yet: systemd goes on starting it, and the error has the reason in `rollbackError`.
- **What the owner of the machine set beside the unit stays.** Limits, a slice or variables in `home.service.d/*.conf` are accepted, and the service runs with them. A file there that sets `ExecStart=` starts another program, so it is refused with `FOREIGN_DROP_IN`.
- **A service that was stopped stays stopped** with `install({ keepStopped: true })`. The new build runs from `restart` or the next start of the machine. For an updater that nobody watches this is the right call.
- **Its files can be closed.** `protectSystem: 'strict'` makes everything read-only for the service, and `readWritePaths` names what it writes: `['/srv/home', { path: '/srv/later', ignoreMissing: true }]`. What `stateDirectory` names needs no entry.
- **Its processes have names of their own** with `processes`, as [on a Mac](#name-its-processes): `home-service`, `home-watcher` and `home-guard`. `serviceHelper` starts a helper the same way on both systems. This is for a program compiled into one file, which `buildBunProgram({ target: 'bun-linux-x64' })` makes on any system. A program that Bun runs from its sources has Bun as its `path`, the file as the first of its `args` and no `processes`.
- **The service of another installation is refused** with `FOREIGN_OWNER`, when the unit starts a program at another path. Name the paths your service had before with `movedFrom`; a program that is gone needs no name.
- **The log** is in the journal: `logCommand` is the command that shows it.

## Pause a product while its data is copied

When an updater backs up or restores a product's data before starting a new build (or rolling back
a broken one), use `createProductPause` and `servicePart` from `stitchkit/service-host` (plus
`macosAppPart` from `stitchkit/service-host/macos` on a Mac):

```ts
import { createProductPause, servicePart } from 'stitchkit/service-host';
import { macosAppPart } from 'stitchkit/service-host/macos';

const pause = createProductPause({
  file: '/home/example-user/.local/state/example/paused.json',
  parts: {
    service: servicePart(home),
    app: macosAppPart({
      bundlePath: '/Users/example-user/Applications/Home.app',
      bundleIdentifier: 'com.example.home',
    }),
  },
});

await pause.pause(); // { stopped: ['service', 'app'], recorded: ['service', 'app'] }
// back up or restore data here
await pause.resume(); // { resumed: true, started: ['service', 'app'] }
```

- **Recorded before stopping.** Under an exclusive lock, `pause()` writes the `0600` JSON record
  atomically before calling `stop()` on any part, so a crash mid-pause still lets `resume()` bring
  every recorded part back.
- **One owner-stopped rule.** `servicePart` reads `status().stopped` — the exact same rule
  `install({ keepStopped: true })` uses on both `createSystemdService` and `createMacosService`.
  A service stopped by the owner is not recorded and stays stopped after `resume()`; a crashing
  service waiting to restart or a half-installed (`unfinished`) service is recorded and resumed.
- **Repeat `pause()` never loses prior entries.** Calling `pause()` again merges any newly active
  part into the existing record without dropping parts already recorded.
- **`resume()` clears the record last.** It starts every recorded part from whatever definition
  and build stand now (calling `service.restart()` and `startMacosAppQuietly` so no window jumps to
  the front) and deletes the record only once every part is ready. If a part fails to start,
  `ProductPauseError('START_FAILED')` names the part and cause and keeps the record so `resume()`
  can be retried. Without a record, `resume()` returns `{ resumed: false, started: [] }`.
- **Corrupt records and unknown parts fail loudly.** Invalid JSON or schema throws
  `ProductPauseError('CORRUPT_RECORD')` with the file path; an unknown part name throws
  `ProductPauseError('UNKNOWN_PART')` naming the unknown part(s). See
  [ADR 0413](../decisions/0413-product-pause-records-before-stopping.md).
