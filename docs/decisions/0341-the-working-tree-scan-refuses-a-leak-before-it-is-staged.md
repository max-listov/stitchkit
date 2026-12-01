---
title: "ADR 0341 — The working-tree privacy scan refuses a leak before it is staged"
type: decision
status: accepted
created: 2026-12-01
updated: 2026-12-01
amends:
  - "0164"
---

# ADR 0341 — The working-tree privacy scan refuses a leak before it is staged

**Relations:** Amends [ADR 0164](0164-a-local-gate-refuses-ci-only-reports.md): the push scan of the index stays as it was, outside the memo; a second scan of the working tree joins `bun run lint`. Serves **P**.

## Context

ADR 0164 moved the publication-privacy scan out of the `verify` memo and onto every push, reading the index. That closed the hole it was written for, and opened the opposite one: `verify` itself no longer looked at what it was about to call green. A release prepared four URLs with credentials in files that were written but not yet staged; `bun run verify` was green, and the push that followed refused them. The gate that is run on purpose, before anything is staged, said yes to a tree the push said no to.

## Decision

`bun run lint` runs `bun scripts/check-publication-privacy.ts --worktree` (`lint:privacy`). `lint` is in every `verify` profile and in CI, so a leak in the working tree refuses there, before it is staged.

The working-tree scan reads what the next `git add --all` would carry: the index plus files nobody staged yet, minus what `.gitignore` keeps out, read from disk — a symlink as its target, a file deleted but not yet staged, a submodule and anything git does not store (a FIFO, a socket) left out. That is exactly the set `worktreeTreeHash` keys the memo on, so memoising it is sound: the memo cannot hold green for a tree whose scanned content changed.

The push scan is unchanged: it reads the index, runs on every push, and is never memoised. The two answer different questions — "is a leak about to be staged" and "is one about to enter history" — and neither replaces the other.

## Consequence

- An untracked file that is not ignored **is** flagged by `lint` (amending 0164's "An untracked file is still not flagged"); ignored scratch still is not.
- `scripts/publication-privacy.test.ts` holds the wiring (`lint` runs `lint:privacy --worktree`) and the edges (unstaged edit, new file, ignored file, deleted file, a directory turned file, FIFO, symlink).
- The scan costs about three seconds on each `lint`.
