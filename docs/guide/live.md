---
title: Live data — announcements, watched reads, keyspaces and the trust fence
description: How to declare events beside the operation contract, share one server-side read between every browser asking the same question, keep authoritative memory in front of a durable backend, and refuse a request whose authority you never agreed to answer on.
type: guide
status: active
created: 2026-09-02
updated: 2026-09-02
---

# Live data

Five things an application builds by hand the second time it needs them.
`stitchkit/live` is **evolving**: it ships from its own entrypoint so that is
visible rather than discovered in a minor.

- [Announcements — `defineEvents`](#announcements)
- [Watched reads — `createWatchHub` / `createWatchClient`](#watched-reads)
- [Live feeds — `createLiveFeed` / `followLiveFeed`](#live-feeds)
- [Keyspaces — `defineKeyspace`](#keyspaces)
- [The trust fence — `createTrustFence`](#the-trust-fence)

---

## Announcements

`defineContract` says what a caller may **ask**. `defineEvents` says what the
server may **announce**.

```ts
import { defineEvents } from 'stitchkit/live';
import { z } from 'zod';

export const events = defineEvents(
  { prefix: 'notes' },
  {
    'changed': { schema: z.object({ folder: z.string() }), mode: 'emit' },
    'archiving': {
      schema: z.object({ folder: z.string() }),
      mode: 'decision',
      whenAllDefer: 'allow',
      listenerTimeoutMs: 2_000,
    },
  },
);
// events.topics has the keys 'notes.changed' and 'notes.archiving'
```

A topic has exactly one name: the prefixed one. It is the key of `topics`, the
event on the wire, and the string you pass to `on`. The short key in the literal
is where the full name is *built*, not a second name for the same topic.

### The wire is the socket you already run

`toRealtimeContract` projects the declaration onto `RealtimeContract`. Everything
after that is the machinery StitchKit already ships — validation both ways,
rejection reporting, rooms, and the client's `retain:` replay.

```ts
import { bindRealtimeServer } from 'stitchkit/server';
import { bindRealtimeClient } from 'stitchkit';
import { toRealtimeContract } from 'stitchkit/live';

const realtime = bindRealtimeServer(toRealtimeContract(events), { io });
realtime.emit('notes.changed', { folder: 'inbox' });

// browser
const live = bindRealtimeClient(toRealtimeContract(events), socket);
live.on('notes.changed', (payload) => { /* payload is typed */ });
```

There is no `bindEvents`. Subscribing to an announcement is `bindRealtimeClient`,
because a second `on()` over the same socket would be a second name for one
thing.

Two details worth knowing before you meet them:

- A rejected announcement is reported **at the peer that refused it**, through
  `onRejected`. A fire-and-forget event has no acknowledgement channel to carry
  a refusal back to the sender.
- An issue path names the tuple position — a bad `revision` field appears as
  `0.revision`, because event arguments are a tuple and one payload sits at
  index 0 of it.

### Delivery modes are about **this process**

A browser cannot delay or veto a server's announcement, so a mode says nothing
about the wire. It says what the server's own listeners may do.

| mode | what the caller gets back | a listener that fails |
|---|---|---|
| `emit` | nothing; announce and continue | isolated, reported, the others still run |
| `serial` | a promise for the whole sequence | reported at its deadline; the next still runs |
| `decision` | a promise for `allow` / `deny` | **denies**, with the reason |

Pass the declaration to the bus and it enforces the mode:

```ts
import { createEventBus } from 'stitchkit/server';
import type { EventPayloads } from 'stitchkit/live';

const bus = createEventBus<EventPayloads<typeof events>>({ topics: events.topics });

bus.on('notes.archiving', async () =>
  (await runsOpen()) ? { outcome: 'deny', reason: 'a run is still open' } : { outcome: 'allow' },
);

const decision = await bus.decide('notes.archiving', { folder: 'inbox' });
bus.emit('notes.archiving', …);   // throws: that topic is delivered with decide()
```

The asymmetry in the table is deliberate and is the point of the mode. For
`emit`, isolating a failing listener means "the others carry on". For a vote, the
same isolation would mean "counted as consent" — so a listener that throws, times
out, or returns something that is not a decision **denies**. A listener that was
asked and did not answer has not agreed.

`whenAllDefer` and `listenerTimeoutMs` have no defaults, and that is on purpose:
either default would be a standing `allow`/`deny`, or an unbounded wait, applied
to every topic whose author never thought about it.

---

## Watched reads

A watched read is a GET the server re-runs when a topic announces a change,
pushing the new answer to everyone watching it.

```ts
// server
import { createWatchHub } from 'stitchkit/application';

const hub = createWatchHub({
  read: ({ operation, args, signal }) => api[operation.action].withOptions(args, { signal }),
  watchable: (operation) => operation.service === 'notes',
  invalidatedBy: () => ['notes.changed'],
  subscribe: (topic, listener) => bus.on(topic, listener),
  holdMs: 30_000,
});
```

```ts
// browser
import { createWatchClient, watchTransport } from 'stitchkit/live';

// `live` is the bound realtime client. It goes through `watchTransport`, and
// that is not ceremony: its `on` is generic over the contract it was bound to,
// and TypeScript will not relate that signature to the one a watch client
// declares. The conversion lives in the framework so it is written once rather
// than in every application.
const watch = createWatchClient(notesContract, {
  transport: watchTransport(live),
  holdMs: 30_000,
});

const handle = watch.list({ folder: 'inbox' });
const stop = handle.subscribe({
  value: (value) => render(value),
  state: (state) => {
    if (state.phase === 'unavailable') showBanner(state.message);
  },
});
```

Two browsers asking the same question are **one read**. The identity of a
question is `(service, action, digest of arguments)`, and the digest is
order-independent — `{a, b}` and `{b, a}` are the same question, which a plain
`JSON.stringify` key would get wrong exactly when two components happen to build
their argument object in a different order.

### Read the value by its contract

`value` is `unknown`: a watched read carries the answer and does not check it. Read it by the `output`
of the operation, through `forgivingSchema`. The author's schema alone would refuse an answer that
gained a field, and a released app would lose the screen instead of the field.

```ts
import { forgivingSchema } from 'stitchkit/contract';

const Notes = forgivingSchema(notesContract.endpoints.list.output);

handle.subscribe({
  value: (value) => {
    const notes = Notes.safeParse(value);
    if (notes.success) render(notes.data);
    else report(notes.error); // a required field is missing, and its path is in `issues`
  },
});
```

`createClient` and a client on a socket read by this rule already. The same call serves any answer that
reaches the application unread: one carried by another transport, or a copy kept from an earlier run.

### Narrow the topic to the arguments

`invalidatedBy` is given the arguments as well as the operation, so a topic can
name what the answer actually depends on:

```ts
invalidatedBy: (operation, args) => [`chat.transcript:${args.address}`],
```

Without that, one address changing wakes every watcher of the operation. Twenty
conversations open means twenty reads for one change — nineteen of them publish
nothing, because nothing changed, and the read is paid anyway.

The digest is a plain 128-bit hash computed in JavaScript, on purpose. It used
to be SHA-256 through Web Crypto, which exists **only in a secure context** — so
every watched read threw on a page served over plain HTTP from a LAN name, while
`localhost` (secure by definition) and every test kept saying the code was fine.
The key identifies a question; it does not protect one, and an attacker who can
choose your watch arguments can already ask the question directly.

### Who shares with whom

A key is `(service, action, digest of arguments)`, and everyone on that key gets
one read. So the question a sharing primitive has to answer is what keeps one
caller's answer from reaching another — and here the answer is structural:
`read` is **given no subscriber**. An answer that depends on who is asking has to
carry the asker in its arguments, and the arguments are what the digest is taken
over, so two callers who differ get two keys and two reads.

The one way to defeat that is to resolve an identity from ambient state *inside*
`read` — a request-scoped context, a module-level "current user". Then every
subscriber on that key receives whatever the first read happened to resolve.
Put the identity in the arguments instead.

### A read stops when nobody waits for it

`read` receives one request, `{ operation, args, scope, signal }`, and the
`signal` belongs to that read alone. It stays live while anyone watches the key:
one of three panels closing changes nothing. It aborts when the last subscriber
leaves — its scope revoked included — or the hub closes. `holdMs` keeps the last
value warm for a returning page; it does not keep work running that nobody waits
for.

Pass the signal to whatever performs the read. What the read settles with after
the abort, an answer or an error, is dropped: it is not published, not announced
as `unavailable`, not logged and does not move the retry backoff, because nobody
asked for it any more. A subscriber that arrives meanwhile gets a fresh read,
never the abandoned answer. A read that ignores the signal still finishes, and
the next read of its key waits for it: one read per question holds even then.

The hub sets no deadline of its own, so a read that never settles holds its key
for good. Give the read one where it is performed —
`AbortSignal.any([signal, AbortSignal.timeout(10_000)])` — and a timeout is then
an ordinary failure: `unavailable`, then a retry.

The pause after a failed read belongs to the key, not to whoever is watching. A
subscriber that leaves and comes back while the source is down is told the known
state at once and gets the next read when the pause ends, not on arrival; an
abandoned read does not shorten the following pause either. A failed key is kept
for the length of its pause even with no subscribers and no `holdMs`.

### Three states, not two

`state.phase` comes from `LiveStatePhase`, the vocabulary the live-state
controller already uses. The one to notice is `opening`: subscribed, nothing read
yet. It is neither healthy nor broken, and rendering it as "unavailable" tells a
user something is wrong when the truth is that it is early.

A failed read arrives as `unavailable` with the read's own `code` and `message`.
The hub retries on its own backoff, and a success clears the state without anyone
asking.

### Across a reconnect

The hub releases a connection's keys when it detaches, so everything opened over
the old socket is gone the moment it drops. The client recovers on its own: on a
drop your `state` listener gets `unavailable` / `source-unavailable`, and on the
next connection every key that still has a listener is re-opened and the values
resume. That is what `onConnectionChange` on the transport is for, and why it is
required rather than optional — a client that cannot be told has no way to
notice, and the face stops updating without a word.

Nothing an open can fail with escapes as a rejected promise: a disconnected
socket, a timeout, a refusal all arrive as `unavailable` carrying the error's own
code and message, and the next connection retries.

The re-open carries what the client still holds, so a reconnection is usually
cheap: the hub answers with a difference, or with nothing at all when the answer
has not moved. That needs the key to still exist on the server — set `holdMs`
past your reconnect delay, or the last detach releases the source and the page
pays the whole value once.

### Relaying watches to multiple local windows (`createWatchFanout`)

When one local desktop host holds a single upstream watch socket to the cloud and
serves several local windows, forwarding raw `WATCH_OPEN` and `WATCH_CLOSE` frames
breaks twice: a second window opening an already-held key receives `{ accepted: true }`
with no value frame, and one window closing a key drops it for every other window.

`createWatchFanout` (`stitchkit/live`) multiplexes one shared upstream subscription per
`(service, action, digest)` across any number of downstream clients while preserving
each client's own `WatchKey.instance`, maintaining a verified host copy (`applyWatchDelta`
+ fingerprint check), translating upstream revision resets onto a monotonic downstream
counter so windows stay live across a cloud restart, and resyncing upstream if a delta
base mismatches without corrupting the host copy:

```ts
import {
  createWatchFanout,
  WATCH_CLOSE,
  WATCH_OPEN,
  WATCH_STATE,
  WATCH_VALUE,
} from 'stitchkit/live'

const fanout = createWatchFanout<string>({
  upstream: {
    open: (input) => cloudSocket.request(WATCH_OPEN, input, { timeoutMs: 10_000 }),
    close: (key) => cloudSocket.emit(WATCH_CLOSE, { key }),
  },
  deliver: {
    value: (client, frame) => hostClients.sendTo(client, WATCH_VALUE, frame),
    state: (client, frame) => hostClients.sendTo(client, WATCH_STATE, frame),
  },
})

// Wire downstream open/close/disconnect and upstream frames/reconnect:
hostClients.on(WATCH_OPEN, async (caller, input, ack) => ack(await fanout.open(caller.client, input)))
hostClients.on(WATCH_CLOSE, (caller, payload) => fanout.close(caller.client, payload.key))
cloudSocket.on(WATCH_VALUE, (frame) => fanout.value(frame))
cloudSocket.on(WATCH_STATE, (frame) => fanout.state(frame))
cloudSocket.onConnectionChange((connected) => {
  if (!connected) fanout.forget('upstream disconnected')
  else void fanout.reopen()
})
```

If a downstream window calls `fanout.open` while the upstream socket is down (so `upstream.open`
throws or rejects with an error other than `openTimeoutMs`, or `forget()` arrives while the open is
in flight), the fanout keeps the holder registered with `unavailable` (`source-unavailable`) state
and returns `{ accepted: true }` (unless `deliver.state` itself throws, which rolls back the new
holder), so the subsequent `fanout.reopen()` opens the key once upstream recovers. Explicit
protocol refusals (`{ accepted: false }` from upstream) and `openTimeoutMs` still roll back the new
holder and free the slot, and `createWatchClient` resets its `opened` flag on `{ accepted: false }`
so the next `onConnectionChange(true)` retries cleanly. Set optional `maxKeysPerClient` to cap each
downstream client independently (`this client is already watching N reads (limit N)`) without
affecting upstream or other clients sharing the same relay; pair it with per-connection
`WatchAdmissionScope.maxWatches` on the server hub when one relay socket multiplexes multiple
windows.

### Large answers cross as differences

A frame carries the value, a **difference** to a revision this subscriber already
holds, or `unchanged`. The hub chooses per subscriber and sends a difference only
when it is genuinely smaller; your `value` listener sees the rebuilt value either
way and needs no code for this.

It matters when an answer is large and moves a little: a ~75 KB list in which two
timestamps change, republished every fifteen seconds, was a megabyte per
subscriber per minute before and is a frame under a kilobyte now.

```ts
createWatchHub({
  // Superseded values kept per key, so a difference has something to be taken
  // against. Default 262144. Set 0 to send whole values only.
  deltaMemoryBytes: 256 * 1024,
  holdMs: 30_000,
  // …
});
```

Reassembly is checked against the server's fingerprint on every frame. If a
difference will not apply — a client that missed a revision, a hub that restarted
— that **one key** resynchronises: your `state` listener sees `resync-required`
and the whole value follows. Other keys on the same socket are untouched.

Both ends must come from the same major release: a client older than 0.90 reads a
difference frame as a value of `undefined`.

### `watch` or `createLiveStateController`?

> **If you would have written `applyEvent` as `(_, next) => next`, you want
> `watch`: whatever crosses the wire, what your `value` listener receives is the
> whole answer.** `createLiveStateController` is for a server whose *protocol* is
> deltas that your code folds. `watch` may send a difference too, but it folds it
> for you and hands you the value — so applying both to one value is always a
> mistake.

### What it cannot promise

One source per **process**. Two processes behind a balancer are two reads, and no
test can show you otherwise from inside one of them.

---

## Live feeds

A watched read needs Socket.IO. A service that listens on a Unix socket has none, and a Swift app has no client for it. A live feed is for them: one state and its changes, over an ordinary contract stream.

```ts
import { createLiveFeed, followLiveFeed, liveFeedStream } from 'stitchkit/live';

const HomeSchema = z.object({ lamps: z.record(z.string(), z.boolean()) });
const ChangeSchema = z.object({ lamp: z.string(), on: z.boolean() });

export const homeContract = defineContract(
  { prefix: 'home' },
  {
    watch: {
      method: 'GET',
      path: '/watch',
      desc: 'Every lamp, and each change',
      stream: liveFeedStream({ state: HomeSchema, change: ChangeSchema }),
    },
  },
);
```

On the server, one feed serves every reader:

```ts
const lamps: Record<string, boolean> = {};
const feed = createLiveFeed<z.infer<typeof HomeSchema>, z.infer<typeof ChangeSchema>>({
  state: () => ({ lamps: { ...lamps } }),
});

const home = implement(homeContract, { watch: () => feed.open() });

function lampChanged(lamp: string, on: boolean) {
  lamps[lamp] = on;
  feed.publish({ lamp, on }); // no `await` between the two lines
}
```

Change the state and publish in one turn of the event loop. A reader that opens in between would get the change twice.

Call `feed.close()` when the service stops.

### Give each reader its own part

`open` takes a view: what this reader is given of the state and of each change.

```ts
const home = implement(homeContract, {
  watch: (ctx) => {
    // Refuses a client that was revoked, also while it reads.
    const maySeeGuard = () => clients.authenticate(ctx.req ?? '').policy.guard;
    return feed.open({
      state: (state) => (maySeeGuard() ? state : withoutGuard(state)),
      change: (change) => (maySeeGuard() || change.lamp !== 'guard' ? change : undefined),
    });
  },
});

clients.onChange(() => feed.refresh());
```

The view runs when an item is handed over, so it goes by the rights of that moment. Call `feed.refresh()` when rights change: every reader is given the state again, and one that may see less no longer holds what it had. An error in the view ends that reader; with `retryable: false` the reader does not open the feed again.

### Let a new change replace an unread one

```ts
const feed = createLiveFeed<Home, Change>({ state, key: (change) => change.lamp });
```

A slider makes dozens of changes to one lamp. With a `key`, a reader that is behind gets the last of them and not each one.

### Follow it

```ts
const api = createClient(homeContract, { baseUrl: 'http://home', fetch: transport.fetch });
const home = followLiveFeed<z.infer<typeof HomeSchema>, z.infer<typeof ChangeSchema>>({
  open: (signal) => api.watch.withOptions({ signal }),
  apply: (state, change) => ({ lamps: { ...state.lamps, [change.lamp]: change.on } }),
});

await home.ready();
home.subscribe(() => {
  const { phase, state } = home.getSnapshot();
  // 'live': the state is current. Anything else: the last one known, show it as old.
});
```

`getSnapshot` and `subscribe` fit `useSyncExternalStore` as they are. `apply` returns a new value.

| What happens | What the reader does |
|---|---|
| The connection breaks or the service restarts | `phase` is `unavailable` with the last state; it opens the stream again after 50 ms, then after longer pauses up to two seconds, and starts from the new state |
| A change is missing, or comes from another life of the service | the same |
| The reader was too slow | the service sends the whole state again; `phase` stays `live` |
| The service refuses for good, for example a revoked key | `onBreak` with `final: true`, then `phase` is `closed` and `ready()` rejects |

A refusal is final when its `retryable` is `false`. Without that field, any `4xx` but `408` and `429` is final. `isFinal` changes the rule.

### In Swift

`generateSwiftSDK` adds a reader beside every feed:

```swift
for try await home in client.home.followWatch(apply: { $0.lamps[$1.lamp] = $1.on }) {
    show(home.state, isOld: !home.isCurrent)
}
```

It opens the stream again by the same rules. `isCurrent` turns false when that fails, or when the new state is not there within a second, so a connection that is only replaced is not seen. Only the newest state waits for a slow screen. The loop ends with an error when the service refuses for good.

### Limits

- Each reader has a queue of `maxQueuedChanges`, 256 by default. A reader that falls further behind loses the queue and gets the state; the others are not delayed.
- An item, the whole state included, has to fit `maxFrameBytes`, 256 KiB by default.


## Keyspaces

Authoritative memory in front of a durable backend: read synchronously, write
through one serialised chain.

```ts
import { defineKeyspace, keyspaceResource, sqliteKeyspaceBackend } from 'stitchkit/application';

const sessions = defineKeyspace('sessions', {
  schema: SessionSchema,
  key: (session) => session.id,
});

createApplication({
  resources: [
    keyspaceResource(sessions, {
      backend: sqliteKeyspaceBackend(sessions, { database }),
      onChanged: (change) => bus.emit('sessions.changed', { id: change.key }),
      dependsOn: ['database'],
    }),
  ],
});
```

The order is **backend, then memory, then the change event**, and it is the whole
point:

- Backend first is what makes the memory authoritative — a reader can never
  observe a value that did not survive. The reverse order makes writes feel
  instant and makes every rejected write a lie somebody already read.
- The event last, after memory, because a subscriber woken by it reads
  immediately. An event emitted before the memory update is a wake-up to the old
  value.

Where there is no kernel — a server that binds its own signals and closes what
it holds in an order it wrote — open it directly instead:

```ts
const opened = await openKeyspace(sessions, { backend });
opened.keyspace.get(id);                       // synchronous, from memory
// on shutdown, in the order you chose:
opened.stopAdmission();
await opened.drain();
await opened.close();
```

The resource is a thin wrapper over exactly that, so there is one implementation
and two lifecycles, not two keyspaces.

Where there **is** a kernel it is a **resource**, read with `context.use(...)`,
rather than a function you call wherever you need it. The kernel resolves its resource graph in the constructor
and cannot register one afterwards, so a keyspace opened by a bare call inside
another resource's `start` is never drained, never closed, and never ordered
against the things that write to it.

"Durable" means the backend's `put` resolved. It does **not** mean `fsync` —
SQLite in WAL mode with `synchronous = NORMAL` returns success before the data
reaches the disk. What an acknowledgement is worth is the backend's to state and
yours to configure. In the same spirit, a keyspace that closes with writes still
queued reports how many through `onUnwritten`, because a graceful close is
deadline-bounded and a forced one can cut a drain short.

---

## The trust fence

Compare the authority a request addressed against a list you declared, and refuse
before anything is dispatched.

```ts
import { createTrustFence } from 'stitchkit/server';

const fence = createTrustFence({
  trustedHosts: ['app.internal', 'localhost:5180', '192.168.1.10:5180'],
  logger,
});

createServer({
  services,
  hooks: composeLifecycleHooks(fence.hooks, applicationHooks),
  socket: { io, allowRequest: fence.allowRequest },
});
```

### A UI on one port, an API on the next

The most ordinary arrangement in development is also the one the fence refuses by
default: a UI dev server on `:5180` calling an API on `:5181`. The browser sends
`Origin: http://localhost:5180` to `Host: localhost:5181`, they differ, and both
lanes answer 403. Declare the second origin:

```ts
createTrustFence({
  trustedHosts: ['localhost:5181'],
  trustedOrigins: ['localhost:5180'],
});
```

Same entry format as `trustedHosts`, compared against the `Origin`'s authority.
Declaring one does not widen anything else: an undeclared origin is still
refused, and `trustedHosts` still decides which authority the server answers on.

### Cross-site public read routes (`publicReads`)

Some HTTP routes are meant to be opened from any site — signed download URLs,
public avatars, or read-only shared resources whose capability token travels in
the URL or a header. Rather than stripping `Origin` and `Sec-Fetch-Site` in a
manual wrapper around `fence.check`, declare a synchronous predicate on the
fence:

```ts
createTrustFence({
  trustedHosts: ['app.example'],
  publicReads: (request) => {
    const { pathname } = new URL(request.url);
    return pathname.startsWith('/api/public/');
  },
});
```

When `publicReads(request)` returns strictly `true`, `cross-site` and
`origin-mismatch` are skipped — under strict fail-closed boundaries:

- **`Host` is always enforced first:** `missing-host` and `untrusted-host` are
  never bypassed, so DNS rebinding remains refused.
- **HTTP safe reads only:** evaluated only on the HTTP lane for exact `GET` and
  `HEAD` requests with no `Upgrade` header. `POST`, `PUT`, `PATCH`, `DELETE`,
  `OPTIONS`, raw WebSocket `Upgrade` handshakes, and the entire Socket.IO lane
  (`allowRequest` / `'socket'`) ignore `publicReads` and never call it.
- **Fail-closed on error:** if the predicate throws or returns anything other
  than `true` (including a `Promise`), the request falls through to the normal
  bare 403 refusal and logs an error via `logger.error` (or `console.error`).
- **Not CORS:** `publicReads` only admits `GET`/`HEAD` past the trust fence; it
  does not add `Access-Control-Allow-Origin` headers or exempt `OPTIONS`
  preflights. Configure `cors` alongside the fence when cross-site browser code
  reads the response or sends custom headers.

### Cross-site capability write routes (`capabilityWrites`)

Some write routes carry a short-lived capability grant in the URL itself — for
example a signed object upload (`PUT /api/storage/:token`) and its CORS preflight
(`OPTIONS`) sent from a native shell WebView (`Origin: null` or a dev-server
origin, `Sec-Fetch-Site: cross-site`). Declare explicit method-scoped rules on
the fence instead of stripping `Origin` and `Sec-Fetch-Site` in a wrapper:

```ts
createTrustFence({
  trustedHosts: ['api.example'],
  publicReads: (request) => /^\/api\/storage\/[^/]+$/.test(new URL(request.url).pathname),
  capabilityWrites: [
    {
      methods: ['PUT', 'OPTIONS'],
      match: (request) => /^\/api\/storage\/[^/]+$/.test(new URL(request.url).pathname),
    },
  ],
});
```

`capabilityWrites` enforces the same fail-closed invariants as `publicReads`:

- **`Host` is always enforced first:** `missing-host` and `untrusted-host` are
  never bypassed.
- **HTTP-only, explicit methods, no `Upgrade`:** only evaluated on `lane === 'http'`
  when no `Upgrade` header is present and `request.method` matches one of the
  declared uppercase methods (`PUT`, `POST`, `PATCH`, `DELETE`, `OPTIONS`; `GET`
  and `HEAD` belong in `publicReads`). Undeclared methods, WebSocket upgrades,
  and the entire Socket.IO lane (`allowRequest` / `'socket'`) never call `match`.
- **Fail-closed on error:** each `match` predicate must be synchronous and return
  strictly `true`; a thrown error, non-boolean, or thenable logs via
  `logger.error` (or `console.error`) and immediately refuses with a bare 403.
- **CORS interaction:** `capabilityWrites` does not emit `Access-Control-Allow-*`
  headers. When global `cors` is configured on `createHandler` or `createServer`,
  `OPTIONS` preflights are answered before `hooks.onRequest`, so declaring
  `'OPTIONS'` applies to route-scoped CORS without global `cors` or direct
  `fence.check` calls before the handler.

It is worth knowing what the `Origin` check is for, because it is not what most
people assume. It is **not** the DNS-rebinding defence — that attack is
same-origin by construction, so it sends a matching `Origin` or none at all, and
`trustedHosts` is what refuses it. What the `Origin` check stops is a plain
cross-origin request from a page that never needs to read the reply: CORS governs
whether a response can be *read*, never whether the request is *sent*, so a
state-changing endpoint is reachable without it.

### Install **both** halves

`fence.hooks` fences HTTP. `fence.allowRequest` fences the Socket.IO lane — and
that lane never reaches `hooks.onRequest` on either runtime: on Bun the fetch
handler answers the socket prefix before the contract handler exists, and on Node
`socket.attach` hands the upgrade to Socket.IO directly. A fence installed only
in `hooks` leaves open the lane a live application pushes its data over.

Order matters too: `composeLifecycleHooks` stops at the first hook that answers,
so the fence goes **first**. Behind a hook that returns a maintenance page, it
never runs.

### What it does not do

- **It does not gate operations.** "Only from this machine" is a property of an
  operation, and an operation is known after routing, not before it. Write it as
  an auth rule over `ctx.ipAddress` — `isLoopbackAddress` is exported for
  exactly that — where it composes with your other rules. Behind a proxy on the
  same host every peer is loopback: resolve the visitor with `trustProxy` first
  ([server guide](./server.md#client-ip-behind-a-proxy)).
- **It does not re-check an open connection.** Both lanes check at admission.
- **It does not see an `OPTIONS` preflight** when `cors` is configured; that is
  answered earlier. The preflight carries no operation and no body, and the
  DNS-rebinding attack the fence exists for is same-origin and sends none.

An entry is `host` or `host:port` — no scheme, no path, no wildcard — and an
entry that is not a readable authority stops startup naming itself, rather than
quietly matching nothing. There is no implicit `localhost`: list it when you want
it.

Every refusal answers the same bare 403. A response that said *which* rule
refused would let a caller learn your trusted list one guess at a time; the
reason goes to `onRefused` and the log, where you are.

### Group hooks

A route group cannot declare `onRequest`: the framework dispatches only the
server-level hook, and a group hook would need group prefixes matched a second
time, ahead of the real router. Use the
server-level `hooks.onRequest` to refuse before dispatch, or the group's
`authorize` to gate once the endpoint is known.
