---
title: "ADR 0385 — The processes of a service are links beside its app"
description: "A service is one program with a hard link for each process, started by a launcher that alone holds the rights of the app."
type: decision
status: accepted
amendedBy: ["0434"]
created: 2026-12-25
updated: 2026-12-30
---

# ADR 0385 — The processes of a service are links beside its app

**Relations:** Serves **I4**, **I8**. Builds on [ADR 0380](0380-the-app-of-a-service-is-not-in-the-list-of-apps.md).

## Context

macOS calls a process by the name of its file and cuts the name after 31 characters. A service that starts itself again as a helper or a guard is a row of equal names; one that runs from a checkout is a row of `bun`. A symbolic link does not change the name. A hard link does.

A program compiled by Bun is a runtime with a program in it. `BUN_BE_BUN=1` makes it the runtime alone, `BUN_OPTIONS=--preload` and `NODE_PATH` load files into it, and a `bunfig.toml` in the directory it starts in does the same. When such a program is the main one of a signed app, macOS gives the rights of the app to whoever starts it that way.

An identifier of its own does not help a program inside the app. A consuming project measured it: such a program, started by launchd without the launcher, was the app of the service for `tccd`. A nested app with a bundle identifier of its own was no better. A program outside was itself.

## Decision

1. The app of a service holds a launcher and nothing else that runs. The launcher stays: it is the process macOS holds responsible, and it drops the variables that run other code, whether the program is written into it or given by launchd. What else it takes from launchd is [ADR 0386](0386-a-launcher-does-not-believe-the-job-that-starts-it.md).
2. The program stands outside every app, signed with an identifier of its own. `createMacosService` refuses one inside an app when the service has names. A file has one identity under all its names, so a link outside to a program inside is refused too.
3. The program stands once, in `<label>.programs` beside the app or at a path its product chose. `install` makes a hard link for each process there. In an archive a link would become a second copy.
4. The names are `<product>-<role>`, and the caller gives the two parts. `launcher`, `service` and `guard` mean the same in every product. (amended by [ADR 0434](0434-a-program-for-a-mac-has-a-small-guard-of-its-own.md): `guard` is a link to the native guard when one stands beside the program.)
5. A program finds its other names by a variable that `createMacosService` sets, and uses one only when it is the same file as itself. A command that inherits the variable is another program.
6. A service without a named directory starts in `/` when it has names. A compiled program looks for packages it does not contain in `node_modules` from its working directory upwards, so the directory is part of what the launcher decides.
7. Every installation keeps the build from before until the new one answers: a copy of the app, and one more link to each program. When it does not answer, all of it and the definition are put back. The app is copied and not linked, because macOS may name a file by any of its links and the rights belong to the app at its path. When the earlier program was gone before, or did not run, there is no way back and the new build stays.
8. The launcher holds the bundle identifier of its app. The linker makes `LC_UUID` from the contents, macOS uses it to tell programs apart on the local network, and one launcher for every product would have one.
9. Every native addon in a signed program is signed with its certificate during the build. Bun writes an addon into the folder for temporary files and loads the file that is there without comparing it. The library validation of the hardened runtime is what refuses a replaced one, so the program keeps it and gets no entitlement that ends it.
10. A command has the rights of the service unless it says `rights: 'own'`. Then the service starts itself, becomes the same program again in that process with `responsibility_spawnattrs_setdisclaim`, and after a check becomes the command with `execve`. Starting it so from outside would need another parent than the guard, which would then not see it end. Apple does not describe the function, so the process asks macOS who is responsible for it and ends before any other code when it is not itself. A program that never calls the bootstrap would keep the rights unnoticed, so there the command is refused.

    This is an option of the command and not a function that rewrites its arguments. The rewritten arguments looked like any other command, and started by anything but the two functions of the package they ended with 126. Three consuming projects had each wrapped that function to ask whether the program is compiled and whether the file exists; the option answers both.
11. The environment of a command acts on the command and on no process of the package before it: the guard, a work root and the first process of a helper without rights are the service's own program with its rights, and `BUN_OPTIONS` or `NODE_OPTIONS` would load a file into them. The whole environment is carried under other names and put back for the command. A list of dangerous names would have to know each one that every version of the runtime adds. A helper whose environment was not carried does not run.

## Consequences

- A program that is replaced at a path of its own is another file than its links. Its updater calls `install` or `restart`; a start by launchd alone runs the previous program.
- The names and the program are on one volume. Another one is refused, not copied.
- `proc_pidpath` may answer any of the names of a file, so a peer has a `name` beside its `executable`.
- One small process more for each service.

## Rejected

- **The program inside the app of the service, with an identifier of its own.** One archive and one signature, and the rights of the service for whoever starts it without the launcher.
- **An app of its own for the program.** It works, but needs an `Info.plist`, a name and a place for a program nobody opens, and its signature does not hold under another name outside the app.
- **A file for each process.** Each one is the whole runtime again, on the disk and in the download.
