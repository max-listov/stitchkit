---
title: "ADR 0375 — A local service keeps clients, receipts and journal in its own database"
description: "stitchkit/local-service works on the application's SQLite handle: a wider policy waits for the owner, one run owns a command from claim to outcome, and sent() decides what a crash means."
type: decision
status: accepted
amendedBy: ["0428"]
created: 2026-12-23
updated: 2026-12-29
---

# ADR 0375 — A local service keeps clients, receipts and journal in its own database

**Relations:** Serves **I4**, **I8**, **I10**, **I12**, **I13**. Extends [ADR 0346](0346-local-control-socket-trust-model-and-consent-key-issuance.md).

## Context

A local service is one process on the owner's machine that holds something other programs want: a browser, an account, the devices of a home. Three consuming projects have this shape. Two of them each wrote the same layer by hand: clients with hashed keys, the owner's approval, a journal, and what to say about a call the process did not survive.

StitchKit had parts of it. `createLocalConsentKeyIssuance` asks a person and issues a key, but keeps nothing. `idempotent` lets a client repeat a call, but the server does not recognise the repeat. For a service that switches a pump this is the dangerous half: the client is allowed to send again, and the second command runs.

## Decision

1. The layer works on the database handle the application already opened, through `SqliteDatabase`. Its tables are one more migration list with its own ledger. It opens, configures and closes nothing. Each step is a savepoint, so it can stand inside the application's transaction.
2. StitchKit does not know what a policy says (I4). The application gives a schema and one function, `widens(current, next)`. Only `false` skips the owner, and a function that calls a policy wider than itself is refused at start, because that is a function written the wrong way round. (amended by [ADR 0428](0428-a-right-is-data-of-one-shape.md): what the owner allows a program are rights in a store of their own, and the policy is what is said of the client as a whole)
3. A client has one waiting request. A new one closes the old one, so the owner's «yes» always belongs to the request that was shown.
4. A command has one public call, `run`. Separate `claim`, `sent` and `finish` calls were the first draft. They let an application forget the last one, and a forgotten `finish` looks exactly like a crash.
5. The command itself writes `sent()` before anything leaves for the device. That line is the only thing that can tell «nothing happened» from «nobody knows» after a crash. An error after it is `unknown` whatever its code is, because a timeout carries a code too; the other side's refusal is said explicitly with `command.failed(…)`.
6. A receipt that is still open and is not running in this process belongs to a process that is gone. It is settled when the service starts, or when the command is repeated, and it is never run again.
7. A client at its limit of remembered commands is refused. Forgetting the oldest instead would let a repeat run twice, silently.
8. In the journal the client is the one the key proved. Agent, session and project are the caller's own words and stand in their own fields. (amended by [ADR 0428](0428-a-right-is-data-of-one-shape.md): an entry also names the right that allowed the call)
9. Changes and reads have separate limits, so a program that polls cannot push out the history of what was done.
10. The program's half is `sendCommand`. A connection that breaks after a command left is not a failure of the command, so it asks again with the same ID and at worst answers `unknown`. An error of a repeat counts as the outcome only when the application says so: a refusal of the asking would otherwise read as «not done».

## Consequences

- One process at a time owns the database for commands. Two processes would each take the other's running command for an interrupted one. A second process may read clients and the journal as long as it does not call `recover`.
- A repeat that comes after the retention runs again. The default is seven days.
- `sent()` is on disk against a killed process. Against a power cut it is as durable as the application's `PRAGMA synchronous`: with WAL and `NORMAL` the last commits can be lost, with `FULL` they are not.
- Approval of single calls, not of a policy, stays in the application: what the owner has to see there is domain content.
