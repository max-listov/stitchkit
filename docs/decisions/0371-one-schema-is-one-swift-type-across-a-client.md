---
title: "ADR 0371 — One schema is one Swift type across a client that outlives its contract"
description: "generateSwiftSDK takes several contracts, writes the files of one Swift module, names each shape once, keeps values a newer server adds, and reaches the server through one transport protocol."
type: decision
status: accepted
amends: ["0358"]
amendedBy: ["0415", "0418", "0432"]
created: 2026-12-22
updated: 2026-12-22
---

# ADR 0371 — One schema is one Swift type across a client that outlives its contract

**Relations:** Serves **I1**, **I3**, **I8**. Amends [ADR 0358](0358-native-snapshot-and-swift-projection.md).

## Context

The first Swift generator took one contract and refused whatever it could not map one to one. On a consuming project's contracts it accepted 47 of 97 operations: literals other than strings, unions, empty inputs, dictionaries and a field named `self` each stopped it. Every operation declared its own copy of a shared object, so a value from one response could not be passed to the next call. A refusal arrived as a bare status. And a response failed whole when an enum gained a value, although a native application is updated later than the server it talks to.

## Decision

1. **A client is made of services.** `services` maps a property of the client to a contract and its selection. Contracts usually repeat the keys `get` and `list`, so methods stand under their service instead of in one list.
2. **A type is a shape.** Two schemas are one Swift type when Swift would declare them alike. Patterns, lengths and ranges do not take part: the server checks them. A schema's `.meta({ id })` is part of its shape, so two named schemas stay two types.
3. **Names an application depends on do not move.** Every operation has `Input`, `Output`, `Params` or `Item` under its own name, as a type or as an alias. An input is the form of its own call, so equal inputs of two operations stay two types. Other types take the name given in `types`, then the schema's id, then the name of its export in `schemas`, then the field they stand under. Two exports of one shape are no name rather than an error: a new release of a contract package may add one at any time.
4. **A response stays open, a request does not.** Unknown fields are skipped. An unknown enum value or union variant is kept as `unrecognized` and encodes back as it arrived. A missing required field still fails, with its path. So does another value in place of a literal: an enum is a list that may grow, a literal is what the caller was promised, and `accepted: false` must not pass for a success.
5. **A union has to be decidable from its JSON.** The generator proves for every pair of variants which literal, required field or JSON type separates them, and writes exactly those tests. It never tries variants in turn: with skipped fields the first one would match too much. A pair it cannot separate is refused. A value with the marks of two variants is neither, and is kept whole.
6. **The initializer writes single-value strings and numbers, and asks for single-value booleans.** `kind: "managed"` says nothing the type does not. `confirm: true` is a statement, and filling it in would make it for the caller.
7. **Transport is one protocol with one method.** It returns the head and a stream of the body, so calls and streams share it. The client owns deadlines, status codes and decoding, and a transport only has to honour cancellation (amended by ADR 0415: a request also says how long the other side may take, and a connection that knows services by name is one function). WebSocket snapshots need `URLSession` and have their own client.
8. **The Unix socket transport uses POSIX sockets, not Network.framework.** The same code then runs on Linux, where the whole client is tested against a real server.
9. **An operation is a value.** Its id, method, timeout and repeatability are a `StitchOperation`, and the method calls through it. A stub answers by the same value, so previews and tests have no second client.
10. **What is repeated is what the TypeScript client repeats**, by the same rule, only when no answer began, and within one deadline.
11. **Silence ends a stream.** The limit is three heartbeats and at least 30 seconds. It stays in an installed application while the server may change its heartbeat, so it is far from one interval.
12. **The output is a set of files, `internal` by default.** One file per service and per family of operations keeps a diff readable and lets the compiler work in parallel. (amended by [ADR 0432](0432-a-large-group-of-swift-types-is-split-by-name.md): a large family of types is several files.) `internal` lets it drop what is not used, which halved a release build of the largest known client.

13. **Absent and `null` differ where something is sent.** A field that may be either is a double optional in an input and in a type that inputs share. In a type that only answers use it is one optional: readers did not need the difference, and chains of double optionals made SwiftUI expressions too slow to type-check.

## Consequences

- The entry point takes one options object and returns files by name, and the generated API changes with it. There is no second form; the migration is in [upgrading](../guide/upgrading.md).
- The files need Swift 6.1: every declaration is `nonisolated`, so a module that is on the main actor by default can hold them.
- A shared type without a name in `types` may be renamed when the selection grows. The compiler finds every such place.
- Recursive schemas, tuples, SSE and multipart are refused with the path. None of them is ruled out by this design.
- A type that only answers use encodes such a `null` as an absent field. Selecting an operation that sends the type gives the field its second optional. (amended by ADR 0418: a field that may be absent and may be `null` has both optionals in every type.)
- `z.unknown()` becomes `StitchJSON`. The contract leaves the value open, and the Swift type says the same.
- A stream over `URLSession` on Darwin is read through `bytes(for:)`. `suspend()` looks like the way to hold a fast server back, and Apple's own OpenAPI transport uses it, but on macOS 15.8 a suspended task went on delivering in 23 of 24 runs: 146–346 MB for a reader that took five lines. `bytes(for:)` stayed at 5–7 MB there. Blocking the delegate callback also held, but it takes a thread per stream and a session of its own.
- The `URLSession` path differs between Darwin, where a task has its own delegate, and Linux, where Foundation ignores it. The Darwin lane of CI compiles and runs the same test.

## Alternatives

- **Nominal types by Zod instance.** An instance does not survive `.describe()` or a second copy of a package, and the shared conversion works on JSON Schema.
- **`String` in place of enums.** It reads a newer server too, but loses exhaustive switches and the list of values.
- **One layer of shapes for several languages and OpenAPI.** Shapes leave out constraints, which OpenAPI needs, and names follow Swift. A second language would share the reading of schemas, and nothing asks for one yet.
- **`Date` for `date-time`.** Decoding loses the text that was sent, and a value could not be sent back as it came.
- **A Swift package as the runtime.** It would add a dependency and a second version to keep in step with the generated file.
