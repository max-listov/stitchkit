---
title: "ADR 0425 — A contract of many products lets their refusals through"
description: "`refusesOthers: true` beside `refuses` says that the list is not whole. The server then answers with the code a product threw, and the descriptors say so. `spoken.run` declares it."
type: decision
status: accepted
amends: ["0330", "0420"]
created: 2026-12-29
updated: 2026-12-29
---

# ADR 0425 — A contract of many products lets their refusals through

**Relations:** Serves **I1**, **I9**. Amends [ADR 0330](0330-a-contract-operation-declares-its-refusals.md) and [ADR 0420](0420-a-product-declares-what-it-can-be-asked-for.md).

## Context

An operation with `refuses` is held to its list: an `AppError` with another code leaves as `INTERNAL_SERVER_ERROR` (ADR 0330). That works where one team writes the contract and the handler. A new code shows up as a 500 in a test, and the contract is corrected.

`spoken.run` has one contract for every product (ADR 0420). It names the four codes the kit refuses with, and cannot know that a phone is locked. So a phone that threw `PHONE_LOCKED` told the assistant about an internal error, and the person heard nothing they could act on. Two consuming projects had each written the same way around it.

## Decision

1. **`refusesOthers: true` stands beside `refuses`** and says that programs this contract does not know serve it and refuse with codes of their own. An `AppError` then leaves as it was thrown, on every transport.
2. **An error that is no `AppError` stays hidden,** as on every operation.
3. **`refusal(error)` reads the declared codes alone.** Nobody promised the reader a type for the details of another code. The code, the message and the details are on the `ApiError`.
4. **Each descriptor says that the list is not whole:** `MethodDef`, `x-stitchkit-refuses-others` in OpenAPI, the surface manifest and the fingerprint. Nothing changes in them for an operation without it.
5. **It is refused without `refuses`.** An operation that declares nothing lets every code through already.
6. **`spoken.run` declares it.**

## Rejected

- **To take `refuses` away from `spoken.run`.** The reader would lose the types of the four codes it acts on.
- **A list of the product's codes, given to `createSpokenCommandsContract`.** A command calls operations of the product, and each has codes of its own. A forgotten one would be an internal error again, and only the person would notice.
- **One code for all, with the product's own in `details`.** That is what both projects had written, and each reader would have to know it.
