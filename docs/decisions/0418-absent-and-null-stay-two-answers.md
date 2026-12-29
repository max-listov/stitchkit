---
title: "ADR 0418 — Absent and null stay two answers"
description: "A field of a generated Swift client that may be absent and may be null is a double optional in answers too, so a delta can say unchanged and unknown."
type: decision
status: accepted
amends: ["0371"]
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0418 — Absent and null stay two answers

**Relations:** Serves **I1**, **I3**. Amends [ADR 0371](0371-one-schema-is-one-swift-type-across-a-client.md).

## Context

A field that is both optional and nullable was `T??` in a type that a call sends and `T?` in a type that only answers use. The reasoning was that a reader has no use for "absent" beside `null`. A live feed of changes disproved it: there an absent field means "as before" and `null` means "no longer known". The client read both as `nil`, so it either kept a stale value or dropped a good one, and nothing said so.

## Decision

1. **Such a field is `T??` wherever it stands.** `nil` is absent, `.some(nil)` is `null`.
2. **A type is the same for whoever sends and whoever reads it.** Which operations are selected no longer changes the fields of a type.

## Consequences

- An answer goes out again as it came: a `null` is encoded as `null`.
- A reader that does not care writes `row.owner ?? nil`.
- `row.owner == nil` still compiles and now means "absent" alone. The migration names it, because the compiler does not.

## Alternatives

- **Only the types of a feed's changes keep both.** The contract does not say which type is a change; a guess by name or place would be wrong silently.
- **An enum with `absent`, `null` and a value.** It reads better once and needs unwrapping everywhere; the double optional is what Swift has, and calls use it already.
