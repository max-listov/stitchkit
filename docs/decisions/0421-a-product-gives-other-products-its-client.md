---
title: "ADR 0421 — A product gives other products its client"
description: "The local-service template packs a typed client from the contract and uses it itself; connectLocalService opens nothing before the first call."
type: decision
status: accepted
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0421 — A product gives other products its client

**Relations:** Serves **I1**, **I8**.

## Context

Products on one machine use each other: an assistant switches a lamp, a panel starts a player. A service made from the `local-service` template could be called only from its own repository. Four consuming projects wrote the packaging of a client by hand, each from the one before, and two of them wrote the same wrapper around `connectLocalService` and the same function that turns the name of a program into a file name.

The wrapper existed because `connectLocalService` got the key before it answered. A client made at the start of a program then waited for a service that the program might never call.

## Decision

1. **The template packs `@<product>/sdk`.** `bun run sdk:pack` builds it from the contract with `buildClientPackage` and proves it in an empty project. The packaging is a declaration in the project and not a function of the kit: names, entries and what must stay at home differ, and everything else is already in `buildClientPackage`.
2. **One entry, `create<Product>Client({ name, policy })`.** The scaffolder writes the product into the name, as the owner spells it. The command line and the MCP server of the product use the same client.
3. **`connectLocalService` is synchronous.** The first call gets the key and dials. Calls made together share one key, a call that is given up does not take it from the others, and a failure is not remembered. There is no second function and no option for the old way.
4. **`programKeyPath` belongs to the kit.** The name of a program is text for a person. As a file name it could leave the folder, and on a Mac two spellings would be one file.
5. **The client reads no environment variable.** It runs inside another product, which can be made from the same template and have a `STATE_DIR` of its own. The program that starts passes the folder.
6. **The version of the client is the version of the product,** and its peers begin at the versions it was proven with. A lower version is a promise nobody has checked.

## Consequences

- A key file that others may read, or a service that does not start, fails the first call and not the connecting.
- A program appears in the owner's list with its first call.
- The owner's operations are refused in the client by `forbiddenModules`, because a program that asks must not be able to answer.
- A project that exists keeps its files. It takes the new ones from a fresh project when it wants to be called by others.

## Alternatives

- **An option `lazy`.** Two behaviours of one function, and every client of a product would need the same one.
- **A function of the kit that packs a local service.** It would repeat the options of `buildClientPackage` and hide the list of what must stay at home, which is the part a product has to think about.
- **The generic client with the contract as a separate package.** Then every consumer writes the socket, the key and the repetition of commands again.
