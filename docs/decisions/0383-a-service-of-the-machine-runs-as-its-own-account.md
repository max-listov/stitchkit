---
title: "ADR 0383 — A service of the machine runs as its own account"
description: "createMacosService takes runAs: launchd starts the service with the Mac under an account of its own, only root changes it, and a program that somebody else could replace is refused."
type: decision
status: accepted
created: 2026-12-24
updated: 2026-12-24
---

# ADR 0383 — A service of the machine runs as its own account

**Relations:** Serves **I5**, **I8**. Builds on [ADR 0380](0380-the-app-of-a-service-is-not-in-the-list-of-apps.md) and [ADR 0382](0382-the-socket-knows-the-user-and-the-program-that-connects.md).

## Context

`createMacosService` installs a service for the person who is logged in. Whatever such a service keeps, any program of that person can read, an agent with a shell included. A consuming project keeps the login of its owner and a master key, and wants them out of reach.

On a Mac that takes another account, and launchd starts a job of another account only from the `system` domain.

## Decision

1. The same function does it, with one option: `runAs`. The definition goes to `/Library/LaunchDaemons`, the domain is `system`, and macOS starts the service with the Mac, whoever logs in. Installing, moving back after a failure, waiting for `ready` and the refusals stay one implementation.
2. Only root changes such a service; another caller gets `ROOT_REQUIRED` before anything happens. Everybody may read its status.
3. The app stands in `/Library/PrivilegedHelperTools`, where only root writes. Before launchd is touched, the app or the program and every directory above it are checked: one that somebody else than root can change is refused. Without that the account would protect nothing, because the person's programs could put their own in place of the service.
4. `installMacosApp` takes `owner: 'root'`, because `ditto` keeps the owner a file had in the checkout or the download.
5. The account is made by the product, not by us. It is one command, and who may have it, what its number is and when it goes are decisions of the installer.

## Consequences

- An update of such a service needs the password of an administrator. A service that updates itself without one would be a service that the person's programs can replace.
- `homeDirectory` is required with `runAs`. macOS gives every such account `/var/empty` as its home, so `install` makes the directory of the service, closed and owned by the account, below directories only root can change.
- LaunchServices keeps its list for each user, so the app is not registered there, and `app().registered` tells about root.
