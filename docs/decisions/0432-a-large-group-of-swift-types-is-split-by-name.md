---
title: "ADR 0432 — A large group of Swift types is split by name"
description: "generateSwiftSDK halves a large group of types by a hash of their names until each file fits, so the compiler uses every core and a new type changes one file."
type: decision
status: accepted
amends: ["0371"]
created: 2026-12-30
updated: 2026-12-30
---

# ADR 0432 — A large group of Swift types is split by name

**Relations:** Amends [ADR 0371](0371-one-schema-is-one-swift-type-across-a-client.md), decision 12. Serves **I8**.

## Context

The types that several families of operations use went into one file. In a consuming project that file grew to 30 000 lines. The compiler gives a file to one core, so a debug build waited for that core while the others stood idle, and one changed type compiled all of it again.

## Decision

1. A group of types with more than 2000 lines is halved by the first binary digit of a hash of each name, and each half by the next digit, until every file fits. The digits end the name of the file: `API+SharedTypes010.swift`. A smaller group keeps its one file.
2. The place of a type depends on its name and on how full its file is, never on the other types before it. A new type changes one file. When that file was full, it alone becomes two.
3. This holds for every group of types and has no option. The files are one module, so where a type stands changes nothing for the code that uses it.

## Measured

33 000 lines of types from a contract made for the purpose, Swift 6.4 on Linux, eight cores, one run each, in seconds:

| Lines in a file, at most | Clean debug build | After one more type | Release build |
|---|---:|---:|---:|
| no limit | 34.4 | 32.6 | 43.5 |
| 3000 | 9.8 | 6.2 | 42.9 |
| 2000 | 7.6 | 5.1 | 43.7 |
| 1200 | 7.0 | 4.2 | 42.6 |

A release build optimises the module as a whole and gains nothing. Below 2000 lines little is won for twice the files.

## Rejected

- **Cut by position.** One new name near the front of the alphabet moves every type after it, and all the files are compiled again.
- **A fixed number of files by hash.** It is stable, but the number is wrong for most contracts, and changing it moves everything.
- **By domain or by the start of a name.** The sizes differ too much, and the largest domain is again one long file.
