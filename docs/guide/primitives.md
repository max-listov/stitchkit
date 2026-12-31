---
title: Generic application primitives
description: Declare lifecycle, access, exact values, audit, delivery and exports without moving application infrastructure into StitchKit.
type: guide
status: active
created: 2026-09-01
updated: 2026-12-17 12:21 +04:00
---

# Generic application primitives

`stitchkit/primitives` is an optional browser-safe leaf. It declares values and policies; it does
not own a database, transaction, scheduler, durable queue, transport or document generator.

## Lifecycle and access

```ts
import { defineLifecycle, defineOwnerScope, definePermissionMatrix } from 'stitchkit/primitives';
import { z } from 'zod';

const lifecycle = defineLifecycle({
  name: 'document',
  states: ['draft', 'published'],
  roles: ['author'],
  transitions: {
    publish: {
      from: 'draft',
      to: 'published',
      by: ['author'],
      payload: z.object({ note: z.string() }),
    },
  },
});

const permissions = definePermissionMatrix({
  roles: ['reader', 'author'],
  operations: ['read', 'publish'],
  grants: {
    reader: { read: true, publish: false },
    author: { read: true, publish: true },
  },
});
```

Persist `transition(...).event` in the same application transaction as the next state. A state is
an immutable branded value; `transition()` produces the next one. `availableTransitions()` and
`transition()` read the same declaration.

`defineOwnerScope` resolves one owner from authenticated identity. Reading across owners is a
separate `acrossAllOwners(identity)` call and permission. Pass the resulting branded `OwnerScope`
to the data adapter. This proves the scope was explicit; StitchKit cannot prove what SQL an
arbitrary adapter emits. `scanOwnerFilterRisks` maps existing caller-named manual filters before a
migration.

## Exact values and deadlines

`defineMoney(currency)` stores integer minor units as a JSON string. Arithmetic keeps the currency
literal in the type; division and rational shares return an explicit remainder. It does not own
exchange rates.

`moneyFromDecimal('RUB', '5041.82', 2)` and `moneyToDecimal(value, 2)` cross between major units and
minor ones with the currency's scale as a parameter, and a value finer than that scale is refused
rather than cut. `multiplyMoneyByDecimal(price, '2.5', policy)` computes the exact product and rounds it
once. `roundMoney(value, policy)` brings an amount to a table's steps:

```ts
const shelfPrice = defineRoundingPolicy({
  mode: 'half-up', // or 'half-even', 'up', 'down'
  tiers: [{ below: '100000', step: '100' }, { step: '1000' }], // minor units
})
roundMoney(moneyFromDecimal('RUB', '5041.82', 2), shelfPrice) // { minor: '504000', currency: 'RUB' }
```

A policy is data, so it can be stored with the prices it produced. `roundDecimal(value, policy)` is
the same table over a plain decimal. `DecimalStringSchema` accepts one canonical spelling and refuses a
JSON number; `DecimalInputSchema` takes a spelling such as a database's `10.50` to the canonical one.

`defineUnitSystem` stores exact canonical decimal strings. Every conversion is an application
rational with an id. A converted `QuantityProjection` is `derived` and carries both its source and
conversion id; a form/database value can be marked `recorded`. Whether a derived projection is
persisted or recomputed is an application decision.

`defineDeadlinePolicy` requires an explicit `now`, IANA timezone and elapsed/calendar-day boundary.
It returns the due instant, signed remaining days, overdue days and caller-owned category key.
`queryBoundary(now)` returns instants suitable for a data-adapter predicate; reminders and
escalations are not included.

## Order keys

```ts
import { orderKeyBetween } from 'stitchkit/primitives'

const first = orderKeyBetween(null, null)    // 'a0' — the first row of an empty list
const next = orderKeyBetween(first, null)    // 'a1' — appended
const between = orderKeyBetween(first, next) // 'a0V' — inserted between them
```

An order key is the place of a row among its siblings, stored as text and sorted by plain string
comparison — JavaScript's `<`, `COLLATE "C"` in PostgreSQL, SQLite's default collation. There is
always a key between two others, so a list is never renumbered: a key written once stays. Appending
or prepending counts an integer up or down and keeps keys a few characters long; only inserts into
one gap grow them, by about one character per five inserts.

The format is the one the `fractional-indexing` package makes with its default alphabets, and for
the same ascending bounds the key is the same, so keys an application already stores read as well-formed and
new keys sort among them. One case differs: below the integer next to the smallest one the package
returns a bare integer it then refuses as a bound; here the key carries a fraction.
`orderKeyBetween` refuses bounds that are not strictly ascending (`OrderKeyError`, `reason: 'order'`)
or not well-formed (`'malformed'`); `isOrderKey` and `OrderKeySchema` check a key arriving at a
boundary. Who assigns the key a row is stored with — the server, from the neighbours an edit names —
is the application's decision.

## Record ids

```ts
import { createId } from 'stitchkit/primitives'

const id = createId() // 'k3v0q8x1m2c7d9f4h6j5n0p2' — 24 characters, a letter first
```

`createId` makes the ids an application keys its rows, files and links with, in the shape of the
`@paralleldrive/cuid2` package's default `createId()`: a lowercase letter, then 23 of `a-z0-9`.
Every check that accepts those ids today accepts these — `z.cuid2()`, a pattern such as
`/^[a-z0-9]+$/`, a 24-character column or a length budget — so replacing the package changes no
stored value and no validator. A UUID would fail each of them.

- **Random, not ordered.** The characters come from `crypto.getRandomValues`, about 123 bits, each
  character equally likely. The shape is cuid2's, the algorithm is not: an id carries no time,
  counter or host, so ids do not sort by creation.
- **Browser-safe.** It runs in a page on a plain `http:` origin, where `crypto.randomUUID` is
  missing, and in Bun, Node and React Native with a `getRandomValues` polyfill; without one it
  throws a `TypeError` that names it.
- **Not a secret.** An id travels in URLs, logs and pages. An API key, a session or a reset link is
  a credential: issue it as an opaque token — `defineOpaqueToken` in `stitchkit/server` draws at
  least 32 random bytes, gives the application a digest to store and verifies in constant time.
  A code in a QR that opens one door within minutes may be shorter: `defineOpaqueToken({ use: 'once' })`
  draws 16. That it is used once and in time is for the application to keep.

## Audit and delivery

Put an audit decision beside each operation:

```ts
meta: { audit: audit.record(z.object({ changed: z.array(z.string()) })) }
// or
meta: { audit: audit.omit('read-only projection') }
```

`assertAuditDeclared(contract)` refuses silence. `createAuditRecord()` validates the change and
returns a `DomainEvent`; the same id/value can feed both the journal and delivery.

`defineDomainEventDelivery().plan(event)` is pure. Save that event and its destinations in the
application's transaction. After commit, call `dispatch(event.id)`: the dispatcher accepts only an
id and obtains actual work from `DomainEventOutbox.claim`. A transport returns `delivered`,
`retryable`, `terminal` or `unknown`; the dispatcher calls the matching outbox transition. Only
`retry` may schedule another claim, while `unknown` is held for inspection instead of guessed into
a retry. The application owns retention and scheduling. There is deliberately no scheduler or
distributed lease.

## Exports

`defineExportOperation` supplies one input and one result schema to an ordinary contract endpoint.
A small result can be `ready` with a `ManagedFileRef`; a larger result can be `pending` with the id
of the application's existing async operation. The input, scope, metadata and tool identity do not
change. The application creates bytes and owns operation persistence; the managed-file boundary
streams them.

## At most N at once

```ts
import { mapConcurrently } from 'stitchkit/primitives'

const posters = await mapConcurrently(films, {
  limit: 4,
  signal: request.signal,
  run: (film, { signal }) => fetchPoster(film.id, { signal }),
})
```

The answers keep the order of the items, and so does a failure: the caller gets the error of the
first item in the list that fails, as from a loop, whichever failed first by the clock. After a
failure nothing further starts, the open calls of later items are told through their `signal`, and
those of earlier items run to their end. Pass that `signal` on, or the caller waits for work nobody
needs. When every item should be
tried whatever happens to the others, let `run` return the failure as a value.

## Why it failed

```ts
import { causesOf, errnoOf, findCause } from 'stitchkit/primitives'

if (errnoOf(error) === 'ENOENT') return undefined

const refused = findCause(error, (link) => (link instanceof PaymentRefused ? link : undefined))
const reasons = causesOf(error).map(String)
```

`errnoOf` reads the text `code` of a thrown value, `undefined` without one. `causesOf` lists the value
and what caused it, from the outside in, and `findCause` returns what your function answers for the
first link it knows. What was thrown may be anything: a circle of causes, a chain without an end or an
object that throws when it is read ends the list instead of failing your error path. At most 16 links
are read; `maxDepth` changes that. The errors inside an `AggregateError` are not causes and are not read.

`stitchkit/primitives/errors` holds these three alone, for a small program that loads no schema.

## May it be sent again

A call that failed carries `delivery`, a `DeliveryState`: a `UnixClientTransportError` and a
`DeviceRelayError` say it in the same words.

| `delivery` | What happened | Send it again |
|---|---|---|
| `not-dispatched` | Nothing left | Yes |
| `possibly-dispatched` | It may have arrived and run | Only what is safe to run twice |
| `response-received` | The other side answered | By what the answer says |

`DeliveryStateSchema` is the same as a schema, for an application that stores or sends the state.

## Canonical JSON

```ts
import { canonicalJson } from 'stitchkit/primitives'

const bytes = canonicalJson({ '2': 'two', '10': 'ten', optional: undefined, nested: [1, null] }, {
  maxDepth: 20, maxNodes: 10_000, maxBytes: 64 * 1024,
})
// {"10":"ten","2":"two","nested":[1,null]}
// Native crypto or browser WebCrypto hashes these same UTF-8 bytes.
```

`canonicalJson` is the one serializer behind the digests: object keys sort by UTF-16 code unit,
integer-like keys included; array order is kept; object members that are `undefined` are omitted.
It refuses, before serializing, a top-level or array `undefined`, sparse arrays, functions, symbols,
BigInt, non-finite numbers, negative zero, cycles, user prototypes, accessors and non-enumerable or
symbol members. Validate your own schema first; the canonical boundary does not replace it.

Defaults: depth 100 (the maximum), nodes 100 000, UTF-8 bytes 1 MiB. Invalid options throw a Zod
validation error. A refused value throws `CanonicalJsonError`, a `TypeError` whose `reason` is a
`CanonicalJsonRefusal`; branch on the reason, never on the message:

| `reason` | Meaning |
|---|---|
| `depth` | The value is nested deeper than `maxDepth`. |
| `nodes` | The value has more nodes than `maxNodes`. |
| `bytes` | The output is longer than `maxBytes` in UTF-8. |
| `cycle` | The value contains a cycle. |
| `negative-zero` | The value contains `-0`, which JSON cannot carry. |
| `not-json` | The value is not bounded plain JSON: sparse arrays, non-finite numbers, non-plain objects, accessors. |

`depth`, `nodes` and `bytes` are the caller's limits being exceeded; the other three say the value is
not JSON data at all.

```ts
import { CanonicalJsonError, canonicalJson } from 'stitchkit/primitives'

try {
  canonicalJson(payload, { maxBytes: 4096 })
} catch (error) {
  if (error instanceof CanonicalJsonError && error.reason === 'bytes') {
    // too large: reject the request
  } else throw error
}
```

The leaf is browser-safe: no Node, Bun or crypto, no `agent-runtime/testing`, no optional peers. Native
and browser code run the same algorithm; hashing stays a platform adapter. A consumer that needs the
same bytes moves only the serializer recursion and keeps its own proof schemas and verification
boundary.
