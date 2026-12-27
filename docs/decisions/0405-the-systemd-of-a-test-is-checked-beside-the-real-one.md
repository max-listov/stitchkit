---
title: "ADR 0405 — The systemd of a test is checked beside the real one"
description: "A product tests the installation of its Linux service on `createTestSystemd`, whose answers are compared with a real systemd at every step."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0405 — The systemd of a test is checked beside the real one

**Relations:** Serves **I4**, **I8**. Builds on [ADR 0389](0389-the-mac-of-a-test-is-one-object-over-real-files.md).

## Context

[ADR 0389](0389-the-mac-of-a-test-is-one-object-over-real-files.md) gave the tests of a product one Mac. The Linux half of the same products had none: two consuming projects had each written a systemd of about a hundred lines over a folder of the test. One said that a unit changed on the disk still was the one it had read, so its tests could not see a missing `daemon-reload`.

A service asks one question that no adapter answered: whether the process still runs the file that stands at its path. It read `/proc`, where the process of a test does not exist, so on such a systemd a service whose processes have names was never current, and any other always was.

## Decision

1. `createTestSystemd` of `stitchkit/testing/systemd` is the only one. It has the shape of `createTestMac`: `starts`, `calls`, `changes`, `started`, `stopped`, `answer`, `load`.
2. Files are real, and so are the links that `systemctl enable` makes. Only processes and the clock are not.
3. What systemd read and what stands on the disk are two things. A unit changed without `daemon-reload` says `NeedDaemonReload=yes` and starts what it said before.
4. A test of this repository takes one unit through its life on it and on the real systemd at the same time, and the answers have to be equal. A Mac of a test cannot be checked so, because nobody has a second launchd to spare.
5. `runsWhatStands` is a function of the adapter, for an adapter whose processes are not real. Without it `/proc` is asked.

## Consequences

- A new question to systemd comes with its answer here, and with a step in that comparison.
- A drop-in beside a unit is not known to it. A test about one answers `show` itself.

## Rejected

- **A systemd in a container.** It is the real thing, and it needs privileges that a test on a developer's machine does not have.
- **The fake of this repository's own tests.** Its files are in memory and each test writes the answers, which is right for a refusal that systemd gives once in a thousand and wrong for a product that wants to know whether its service works.
