---
title: "ADR 0408 — The owner answers inside the call that asked"
description: "A service holds the call while its signed app asks the owner, takes one answer for one action, and lets only the app at its place hear or answer."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0408 — The owner answers inside the call that asked

**Relations:** Serves **I8**. Stands on [ADR 0382](0382-the-socket-knows-the-user-and-the-program-that-connects.md), which names the program on the other end of a socket.

## Context

Some calls of a local service only its owner may allow, and the call often comes from a terminal or another program. The proof is Touch ID, and only a signed app of the product can bring it. Two consuming projects had written the way from the call to that app and back, each in another shape:

- One refused the call with the number of a question, started a second process of the app with that number, and ran the command again with the number in a header.
- One put the decision on a stream. The app asked, and then carried the decision out itself with its own right. The caller got no answer and had to look later.

Both are a boundary of security, so a mistake would have to be found twice.

## Decision

1. `createMacosOwnerAsks` holds the call. The service goes on in the same call after a yes, and the app only answers. No number, header or second call exists that a program could send by itself.
2. One yes allows one action. A second call with the same `key` gets `already-asked` at once, and never the answer of the first.
3. Only the app hears a question and only the app answers. Each time the process is checked: it runs from the place of the installed app, with the bundle identifier and the Team ID.
4. One question is on the stream at a time, the oldest. Two windows of Touch ID over each other are impossible, whatever the app does.
5. What the owner did is a result, and only `confirmed` allows. That the owner could not be asked is an error with its reason.
6. The words come from the service. Line breaks in the reason and marks that turn text around are taken out, because a text of somebody else may be part of it.
7. A closed app is opened quietly. The question waits in the state of the stream, so an app that connects later finds it.
8. Cancelling the task of `StitchOwnerCheck.pass` closes its window, so a question that was taken back does not stay on the screen.

## Consequences

- A caller waits up to two minutes, so its timeouts have to allow it.
- When to ask stays with the product. A service that asks for every call of a program lets that program put windows on the screen.
- A development build cannot answer for the installed service, also when the same developer signed it.
- A Mac without the app needs another way, which the product chooses.

## Rejected

- **The same answer for every call with one key.** One touch would then send a message twice.
- **The app carries the decision out.** The right to act and the right to agree would be in one place, and the caller would not learn what came of it.
- **All open questions on the stream.** The app would have to keep them from covering each other, and many of them would not fit into one frame.
