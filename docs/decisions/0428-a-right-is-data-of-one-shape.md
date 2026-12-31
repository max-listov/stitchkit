---
title: "ADR 0428 — A right is data of one shape"
description: "A local service keeps what each program may do as rows of one shape: who, where, which ability, which action and for how long. One store asks the owner, answers before an action, takes a right back and counts its uses."
type: decision
status: accepted
amends: ["0375"]
created: 2026-12-29
updated: 2026-12-29
---

# ADR 0428 — A right is data of one shape

**Relations:** Amends [ADR 0375](0375-a-local-service-keeps-clients-receipts-and-journal-in-its-own-database.md) (beside the policy of a client stand rights of their own, and a journal entry names the right that allowed it). Serves **I3**, **I8**, **I10**.

## Context

`createLocalClientStore` keeps one policy for each client, and its meaning is the application's. Four services of one owner wrote that meaning four times: a list of words for the whole home, phones with actions and people, sites with modes, accounts with chats. Each had its own table or its own fields, its own question to the owner and its own check. None of the first three had an end of a right or a count of its uses.

A list of words also gave too much. The word `camera` opened every camera, so a program that needed one picture beside a film got them all. The first answer to that was a permission of its own for one camera, with a table and operations of its own. The next ability would have needed the same again.

## Decision

1. A right is `{ clientId, where, ability, action, once, until, reason, confirmedBy }`. `where` is the schema of the product. `ability` and `action` are values of a declaration that also carries their words. A new ability is one more line of it: no table, no operation, no request of its own.
2. `defineAccess` makes that declaration and the schemas of a contract. It is a leaf for browsers, `stitchkit/local-service/contract`, because the clients of a service read the same words. Input refuses an ability that is not declared; what is read takes any word, so an older client reads the list of a newer service.
3. `use` is the one question before an action. What is not in the table is closed. By default a right holds in its own place alone; the product says with `covers` when one place stands for others.
4. `clients.find` says which client stands for the machine a program works on. A program on another machine needs the right itself, and its machine needs it too. A right of the machine alone gives its programs nothing.
5. A right for one use is spent when a command succeeds, when a reader leaves a stream or when the source ends. It is not spent when the work fails or the service stops. That a right is in use is kept in memory only, so a service that was killed has spent nothing.
6. When a right ends, `signal` of each use that stands on it aborts with the refusal the program is to get. A use goes on when another right still allows it.
7. A use is a journal entry with `grantId`, and the count is read from the journal. There is no counter beside it: a count that disagrees with the list below it cannot exist.
8. The same question of a program is one request while it waits, and gets the same refusal for ten minutes after one. The owner answers with exactly what they give, which may be less or another place. `adds` names what of it is new, and `requireConfirmation` asks for that part.

9. A program may come under several holders, such as a session, its project and its machine. The caller of `use` names them all, the program first, and the right of one is enough. The store keeps no groups: who belongs where is verified by the application at each call. The first holder stays the limit, by its machine and by being stopped.
10. `confirmedBy` is a word of the product for how the owner said yes. It is shown and never asked.

## Signatures

One of the four services signs each row with a key from the keychain, so that a program that writes into the database file gives itself nothing. The store does not sign.

- A signature of a row does not see a row that was put back. A right that was revoked holds again when its older row returns with its older signature, and a copy of the whole file brings back everything.
- On Linux the key lies beside the database and belongs to the same account.
- Whoever writes into that file as the same user can also read the key files of the programs and call with the rights of any of them.

What does protect the rows is that the programs of the person cannot open the file: a service under an account of its own, `createMacosService({ runAs })` or a system unit. It covers the rights, the keys and the journal together.

## Consequences

- A product that sits between two machines can hold rights for a machine and for a program on it in the same table.
- The connection of a reader that is lost looks like a reader that left, so it spends a right for one use.
- `close` has to come before the server closes its streams. The other way round the end of a stream would read as a reader that left.
- The count reaches as far back as the journal does. A product that reads very often sets `retention.reads` accordingly or marks the action `uncounted`.
- The policy of a client stays for what is said of a client as a whole, such as the machine it belongs to.

## Rejected

- **A table of groups and their members.** One of the four services gets its callers from another machine and never registers them. A stored membership would be a second answer to what it verifies at each call.
- **A policy schema with a term and a place in it.** The question, the check, the end and the count would still be written by every product.
- **A right for a list of actions.** Taking one of them back would be a change and not a revocation, and the count would not say which one was used.
- **Refusing to give a program what its machine lacks.** The right of the machine can end later, so the check has to know that case anyway. `open` shows it to the owner.
- **Writing down that a right for one use began.** After a crash nobody could tell a use that went on from one that was over, and the owner would be asked again for what they had allowed.
