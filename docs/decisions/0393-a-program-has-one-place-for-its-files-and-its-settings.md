---
title: "ADR 0393 — A program has one place for its files and its settings"
description: "stitchkit/program gives an installed program its folders on Linux and macOS, settings that a command changes and reads back, and one move out of older folders."
type: decision
status: accepted
amendedBy: ["0406", "0430"]
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0393 — A program has one place for its files and its settings

**Relations:** Serves **I3**, **I8**, **I9**. Uses the mark of `secret()` from [ADR 0363](0363-the-environment-is-declared-once-and-loaded-without-writing-process-env.md).

## Context

Seven consuming projects install a program on a machine. Together they build a path to a folder of their own in about 140 places, and a person changes a setting by editing a JSON file.

One command wrote the priorities of a queue to one folder and answered that they were written. The queue read another folder, so nothing changed and nobody was told. Three of the programs also read `XDG_*`, which a terminal may have and a launchd service does not.

## Decision

1. `programFolders({ name, kind })` gives the folders. They are the same on Linux and macOS, because the command, the documentation and the person are the same. The folders of a machine service are those of Linux; any system can name them, because a server is often set up from another computer, and only Linux makes them.
2. The home comes from the account, not from `HOME`, and `XDG_*` is not read. Both differ between a service and a terminal. (amended by [ADR 0406](0406-a-program-works-in-the-home-it-is-given.md): `HOME` is read unless its folder belongs to another account.)
3. `defineSettings` describes each setting once. The program, the command and a window use the same read and the same change. (amended by [ADR 0430](0430-a-window-learns-a-setting-from-its-declaration.md): the description also holds what a window needs, and says which change gives more rights.)
4. A change is read back by the code the program reads with. A value that is not there after the write puts the file before back, and the answer is a refusal.
5. A bad value closes only itself. A broken file closes all of them: the defaults would look like settings.
6. A change says why. The journal answers the question a person has a month later.
7. `moveProgramFolders` copies, compares, and only then gives up the old place. The old files are kept for a time and then deleted by the program, because nobody comes back to delete them by hand.

## Consequences

- A program that relied on `XDG_CONFIG_HOME` has to move its files once.
- A setting that has a time limit, or that belongs to one run, is state and not a setting.
- The settings of a machine that hold a secret cannot be read by other accounts. A program that needs both keeps the secret in a file of its own.

## Rejected

- **`~/Library/Application Support` on a Mac.** A person who works on both systems would look for the same file in two places, and a path with a space breaks scripts.
- **A file for each setting.** A change of two values that belong together would not be one change.
- **Reading the old and the new place for a while.** Two places are how a value was written to one and read from the other.
