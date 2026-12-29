---
title: "ADR 0419 — A token accepted once may be shorter"
description: "defineOpaqueToken({ use: 'once' }) allows 16 random bytes for a code in a QR or a link; every other token and every API key keeps its 32."
type: decision
status: accepted
amends: ["0359"]
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0419 — A token accepted once may be shorter

**Relations:** Serves **I8**, **I12**. Amends [ADR 0359](0359-auth-crypto-primitives-apple-oidc-and-trust-fence-guards.md).

## Context

`defineOpaqueToken` refuses fewer than 32 random bytes. The floor protects a digest that lies in storage for months. A code that a phone reads from a QR lives for minutes and opens one door once, and there each byte makes the picture denser and harder to scan. Two consuming projects drew 16 and 24 bytes for such a code by hand and hashed it by hand, next to a library function that does the rest of the work.

`createOneTimeCodeCodec` is no answer: it is for a code typed by hand, which is short enough to guess, so it needs a master secret. A code of 128 random bits needs none.

## Decision

1. **The use sets the floor.** `use: 'once'` allows 16 bytes and draws 16 by default. `'repeated'`, the default, keeps 32.
2. **An API key has no such choice.** `definePrefixedApiKey` does not take `use`.
3. **The application keeps the promise.** One use and the time limit are a condition in its storage, in the statement that consumes the code. The token does not know that it was used.

## Consequences

- A call with `bytes: 16` and no `use` is refused as before. The shorter code is named where it is made, so a reader can check that it is consumed once.
- 128 bits cannot be guessed over a network, and the digest is worth nothing once the code is used or expired.

## Alternatives

- **Lower the floor for all.** One mistyped number would weaken a key that lives for a year.
- **A store with time and one use inside.** Both projects consume the code in a transaction of their own with what it opens. A second store beside that one would be a second truth.
