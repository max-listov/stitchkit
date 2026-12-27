---
title: "ADR 0395 — A private release is read with the account of gh"
description: "A release of a private repository is read by gh when GitHub refuses without an account, and a second product of one repository names its own tags."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0395 — A private release is read with the account of gh

**Relations:** Serves **I8**, **I11**. Extends [ADR 0373](0373-an-installer-knows-the-release-contract-and-no-product.md) and [ADR 0390](0390-a-product-decides-when-it-updates-and-stitchkit-remembers.md).

## Context

`stitchkit/products` read every release by its public address. GitHub answers 404 there for a private repository, so a product with one could not be planned, installed by a button or updated by itself. Each such product had an installer of its own that called `gh`.

A repository may also release two products. Their tags differ, and the release GitHub calls the latest belongs to one of them. The other was offered the wrong release, and its files were looked for under a tag that does not exist.

## Decision

**GitHub is asked without an account first, and `gh` is asked where that is refused.** The person has signed in with `gh` once, and it keeps the account. StitchKit reads no token, stores none and has no setting for one.

- `gh` is asked after 401, 403, 404 and 429, and after nothing else: no network is no network.
- What it answers is checked like any release, by the signature. The account opens the door and proves nothing.
- Without `gh`, or without an account in it, the refusal names both possibilities: there is no such release, or the repository is private.
- A release that is there without the files read here has a refusal of its own: it was made for another installer. The release itself is asked for, because the words of `gh` are not a contract, and to sign in would not help.
- `gh` is somebody else's program and does not get what a person allowed the service on a Mac.
- `gh: false` of `createProductInstaller` asks nobody, and a path names another program.

**A product that shares its repository names its tags: `tagPrefix`.** Its newest release is that of the highest tag with that start that has one, without trial versions. A publication sends its tag first and opens the release last. While it runs, or after it broke off, the newest tag has no release, and the one before is the newest. Five tags are looked at, and only a missing release leads to the next: any other refusal is told. An `install.sh` follows the same rule, so a button and a script name the same version. Without `tagPrefix` nothing changes: the tag is `v<version>`, and the newest is the latest release.

## Rejected

- **A token in the settings of a program.** One more secret in every product, and `gh` already has it.
- **The feed of releases for the second product.** It holds only the last few, so a product that releases often hides the other.

## Consequences

- An application on a server without `gh` reads a private release from a folder, as before.
- An `install.sh` downloads the rest itself, so for a private repository it needs the same step.

## Verification

`packages/core/tests/products-github.test.ts`: a `gh` that is signed in, one that is not, a release with a foreign signature, the tags of a second product, and a newest tag without a release. On 2026-12-25 the newest versions of two products of one private repository were read from GitHub, and with `gh: false` both were refused.
