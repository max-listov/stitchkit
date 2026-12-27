---
title: "ADR 0387 — A stdio MCP server ends with its client"
description: "The end of the connection runs the same close chain as a signal, and waiting for a signal keeps a process alive."
type: decision
status: accepted
amends: ["0084"]
created: 2026-12-25
updated: 2026-12-25
---

# ADR 0387 — A stdio MCP server ends with its client

**Relations:** Serves **I13**. Amends [ADR 0084](0084-stdio-signals-are-close-only.md).

## Context

A client stops a stdio MCP server by closing the input of the process; a signal is only its next step. The binding of ADR 0084 knew signals alone. The official transport closed on the end of input, and `await binding.promise` went on waiting: the process stayed for good, or, on Node and on Bun since 1.5, ended with code 13 because a pending `await` is not work. Two consuming projects watched `process.stdin` themselves, each with the same lines, and a third left its servers behind.

The same rule of the runtime ended an application that had nothing to do but wait for its signal through `bindProcessSignals`.

## Decision

1. The handle of `createStdioMcpServer` has `closed`, which resolves once the connection has closed, whoever closed it.
2. `bindStdioProcessSignals` runs its one chain when the connection closes without a signal. `onClose` gets the reason: the signal, or `closed`. A signal that comes later finds the chain running and escalates as before.
3. Reading `promise` of `bindProcessSignals` keeps the process running until it settles. The binding alone does not: an application whose start failed and which never waited must be able to end.
4. The stdio binding holds nothing. An open input is what keeps such a server running, and its end is the end of the server.

## Consequences

- `await binding.promise` is all a stdio executable needs; watching `process.stdin` beside it is a second owner of the same fact.
- A server started with a closed or empty input ends at once.
- What a tool was still doing for the client gets no answer out, because the official transport closes with the input. Work that has to outlive the client does not belong in its stdio server.
