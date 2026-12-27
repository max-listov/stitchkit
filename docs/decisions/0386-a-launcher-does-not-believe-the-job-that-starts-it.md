---
title: "ADR 0386 — A launcher does not believe the job that starts it"
description: "The commands of a Mac service are written into its signed launcher, which decides on variables and the directory itself."
type: decision
status: accepted
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0386 — A launcher does not believe the job that starts it

**Relations:** Serves **I4**, **I9**. Builds on [ADR 0385](0385-the-processes-of-a-service-are-links-beside-its-app.md).

## Context

macOS gives the rights of a signed app to what its launcher starts. The launcher checked who signed the program, and launchd gave it the arguments, the variables and the directory. Any program of the person can write a launchd job.

Two consuming projects showed what that means. A program with `bootstrapPackageProcess()` started any command through the private argument of the package for a work root, before a line of its own code. Another product had a command of its own that runs a file, and ran a foreign one. In both cases macOS held the launcher of the service responsible, although the launcher refused the same command when it was given directly.

A refusal of the private arguments alone would have closed the first case and not the second. A refusal in the program depends on what each product wrote, and on variables that the same job chooses.

## Decision

1. The commands of the program are written into the launcher and signed with it. Everything else ends with code 77 before the program is started. `commands` has no default.
2. A part that differs from one Mac to another has a form: one file of the account, one word, or any absolute path. None of them can be an option.
3. The launcher asks the system for `HOME`, `TMPDIR`, `USER` and `SHELL`, and takes no `PATH` from the job. A home directory from the job would make a file in it any file.
4. An account whose home is `/var/empty` gets `HOME` from its job. Only root can write a job for such an account.
5. Other variables go on when they are known to run nothing, or when the build named them. The list says what passes and not what is dropped, because nobody knows every variable that runs code.
6. The program starts in `/` or in the directory written into the launcher.
7. `commands: 'any'` gives all of this up, by name, for an app whose purpose is to run commands of others.
8. What the program is signed as is written into the launcher too, as `programIdentifiers`, and has no default. The same developer is not enough: every program of theirs would then have the rights of each of their services, also the launcher of another product that takes any command. The identifier of the app itself is refused, because macOS would take such a program for the app.
9. The launcher carries its commands and these identifiers as readable text too. `createMacosService` compares the service with it before anything is replaced, and refuses a launcher without that text: it is one that takes every command. The text decides nothing in the launcher itself.

## Consequences

- A new command of a service needs a new build of its app, and so does a new signing identifier of its program. While programs under both are installed, the launcher names both.
- A launcher that was built before stays what it is, also when an old copy of the app is kept somewhere. Only a new build closes it.
- Whoever can write the files of the account can still change the settings a service reads there. This decision is about what a launchd job can start.
- The service starts itself again for its guard, its work roots and its helpers without the launcher, so their private arguments work as before.

## Rejected

- **Refusing the arguments of the package alone.** It leaves the commands of every product.
- **The hash of the program in the launcher.** It would tie every build of the program to a new app, and an app updated alone would stop the service.
- **A check in the bootstrap of the program.** It would have to know that it runs below a launcher, and only the job could tell it.
