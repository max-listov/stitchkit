---
title: "ADR 0410 — An installed program says what it is"
description: "A program puts one file with its command in the list of a machine, and answers the rest itself: its version, build, servers and whether a key is kept."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0410 — An installed program says what it is

**Relations:** Serves **I1**. Extends the brief status of [ADR 0373](0373-an-installer-knows-the-release-contract-and-no-product.md).

## Context

A person has a dozen programs on one machine, some from a release and some from a working tree, each set up for one server or for two. Nothing tells which of them are there, which build runs and where a key is missing. `status --brief --json` answered for programs with a service. A program that only talks to a server had no such answer, or asked for a profile first.

## Decision

1. The brief status has optional fields: `build`, `servers`, `mcp` and `problem`. A program with a service puts them beside `daemonState`.
2. `defineStatusCommand` gives this answer to a program without a service. The program names it in `commands`, as it does `shown`. It is not added to every CLI, because `status` is an ordinary name for an operation of a server.
3. The answer needs no sign-in, no profile and no network, and exits with 0. No server, several without a chosen one and a broken profile are states of a machine, not mistakes of the caller.
4. A key is told as kept, absent or unknown. Whether the server accepts it is not said, because nobody asked the server.
5. A reason is a sentence of our own. The words of the error are left out: they hold the path with the name of the owner, and a JSON parser quotes the file it failed on.
6. An address is told without a password, a query and a fragment, where a key can stand.
7. The file in the list of a machine holds the name and the command. The version, the servers and the build are asked of the program, because a copy is wrong after the first update.
8. The program that reads the list owns its folder, so the caller passes it. A program makes the folder when it is absent, because the reader may be installed after it, and then has no other way to find it. The last program to leave removes an empty folder, so a machine without the reader keeps nothing.
9. A removal takes the file away only when it names the program that is removed.
10. A program registers itself. The shared installer is a shell script that knows neither the name for a person nor the folder of the list, so it starts the installed program once, with a closed input, and an update does the same. The installation stands whatever the program answers, because a build from before this command refuses it.

11. A list that cannot be written is an answer with its reason. An exception stopped an installer in the middle and rolled back a version that worked, for the sake of an entry nobody needs to run it.

## Consequences

A reader of the list runs one command for each program and gets one shape. A program that keeps its servers in another way than a profile store gives them itself, by the same schema.
