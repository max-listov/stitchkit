---
title: "ADR 0377 — A live feed is a contract stream that knows its place"
description: "Live state over a Unix socket is an ordinary NDJSON contract stream whose items carry an epoch and a number; the server sends the whole state after any gap, and the reader opens the stream again after any break."
type: decision
status: accepted
created: 2026-12-23
updated: 2026-12-23
---

# ADR 0377 — A live feed is a contract stream that knows its place

**Relations:** Serves **I1**, **I5**, **I8**, **I10**, **I13**. Builds on [ADR 0153](0153-a-watched-read-is-one-read-per-question.md).

## Context

A watched read travels over Socket.IO, and Socket.IO does not listen on a Unix socket. A service on the owner's machine opens no port, so its programs had no live state from StitchKit. One consuming project wrote a WebSocket client in its app and a feed with a fixed pause of 80 ms on its server.

A contract stream already works there: NDJSON over TCP or a Unix socket, typed on both ends, in TypeScript and in Swift. It does not say whether a reader has seen every item, and it leaves opening it again to the application.

## Decision

1. `liveFeedStream({ state, change })` declares the items of a contract stream: the whole state, or the change that follows. There is no second transport and no new endpoint kind; every surface that reads a contract stream can read a feed.
2. Each item has a place, `epoch` and `seq`. The epoch is new in every feed, so a restarted service cannot continue the numbers of the last one. The number counts what this reader was given: a change it may not see, or one that a later change replaced, leaves no gap.
3. The server repairs a gap by sending the state again. Each reader has a bounded queue. When it is full, the queue is dropped and the reader is owed the state, which is read when it asks and not when it fell behind. Other readers are not touched.
4. What a reader may see is decided when an item is handed over, by a view of its own, and not when it opened. When that changes, the application calls `refresh`, and every reader is given the state again. An error of the view ends that reader alone.
5. A reader that opens again is given the state, never the changes it missed. Keeping a history to replay would save one state per break on a local socket and cost a bounded log, its retention and a protocol for asking.
6. The TypeScript reader is a source of the existing live-state controller (`createLiveStateController`), with the rule for opening the next stream around it. Its phase says whether the state is current; the last state stays readable and is never `live` after a break.
7. The Swift generator recognises a feed by the schema `liveFeedStream` made and adds `follow…` beside the operation. Only the newest state waits for a slow screen.
8. A refusal ends the reader when the service says that another attempt is useless (`retryable`), or, without that word, by its status. Everything else is tried again with a growing pause.

## Consequences

- The state has to fit one frame, 256 KiB unless the feed declares more.
- The application changes its state and publishes the change in one turn of the event loop. A reader that opens between the two would count the change twice; nothing can detect that from outside.
- A watched read stays the right tool in a browser: it shares one server-side read between equal questions, and it needs no change type.
