---
title: "ADR 0373 — An installer knows the release contract and no product"
description: "stitchkit/products installs, updates and reads any product that releases by one signed contract; a product describes itself, the application lists what it installs, and StitchKit names nobody."
type: decision
status: accepted
created: 2026-12-22
updated: 2026-12-22
---

# ADR 0373 — An installer knows the release contract and no product

**Relations:** Serves **I4**, **I8**, **I12**, **I13**. Extends [ADR 0357](0357-generic-ed25519-release-manifest-signing.md).

## Context

Several applications install the same command-line products. Each wrote its own check of a signature, its own plan and its own reading of a status, because each product released in its own form. `stitchkit/cli` lets one binary update itself; it does not install a product that is not there, or one that is a package with a service.

A first draft kept a list of products with their repositories and keys inside StitchKit. That made a new product, or a new key, a StitchKit release, and gave private products a second way in.

## Decision

1. StitchKit owns the contract: the files of a release, what `install.sh` takes and answers, the brief status. It names no product. The product exports its description, and the application passes the ones it installs. Open and private products come in alike.
2. The signature stands over `SHA256SUMS`, which any shell can check, and not over a canonical JSON manifest as in ADR 0357: the installer has to repeat the check on a machine that has neither Bun nor Node yet.
3. A signature names neither the product nor the version. The reader compares both with the signed manifest, so an old signed set under a new tag is refused.
4. `SHA256SUMS.sig` may hold two signatures. That is enough to change a key without breaking applications built before the change. A signed key list with its own root was left out: it needs a floor stored on every machine.
5. Planning changes nothing. Applying plans again and runs only the plan whose digest was shown; the digest covers the machine and the sealed bytes of every step.
6. A request is a list, and the list has one plan and one digest. Calling the installer once per product was the alternative: after the first installation the digest of the second plan is already another one, so a person would have to agree again, and each application would write its own order and its own rule for a failure in the middle. Requirements give the order. A step that is not done holds back only what requires it.
7. What a step did is read back from the machine. An end that nobody saw is `unknown`. A machine that is not as the plan saw it is left alone.
8. A machine is one function that runs a bash script, and one read covers any number of products, because a run may be a new SSH connection. SSH, permissions and the order of machines belong to the application (I11).
9. The schemas live apart from the installer, in an entry without Node code, because release scripts and screens need them too.

## Consequences

- A product has to release by the contract before it can be installed; no older form is read. The version of an installed older product is still found through `--version`, so it can be updated.
- Bun is the one runtime the installer knows, because releases require it. Its archive is trusted through HTTPS and its published checksums, not through a pinned key.
- A stolen key is not revoked by a release. It takes an update of the applications that pin it.
